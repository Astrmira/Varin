//! Bounded file pages. Legacy byte boundaries are discovered from a known
//! boundary, not by pretending GBK trail bytes are UTF-8 continuations.
use super::*;
use std::io::{BufReader, Read, Seek, SeekFrom};

#[derive(Clone, Copy)]
pub(crate) struct PageRequest {
    pub offset: u64,
    pub length: Option<u64>,
    pub lines: Option<(u64, u64)>,
    pub raw: bool,
}

impl PageRequest {
    pub(crate) fn from_params(params: &Value) -> Self {
        Self {
            offset: params["offset"].as_u64().unwrap_or(0),
            length: params["length"].as_u64(),
            lines: params["startLine"].as_u64().map(|first| (first, params["endLine"].as_u64().unwrap_or(u64::MAX))),
            raw: params["raw"] == true,
        }
    }

    fn byte_range(self, size: u64) -> (u64, u64) {
        let start = self.offset.min(size);
        let end = start.saturating_add(self.length.unwrap_or(size - start)).min(size);
        (start, end)
    }
}

/// Capture the requested portion while the file owner already has the bytes for
/// hashing and codec detection. Decode it only if the completed probe chose UTF-8.
pub(crate) struct Utf8Page {
    bytes: Vec<u8>,
    base: u64,
    end: u64,
    lines: Option<(u64, u64)>,
    line: u64,
    last_selected: Option<u64>,
    after_cr: bool,
    overflow: bool,
}
impl Utf8Page {
    pub(crate) fn new(request: PageRequest, size: u64) -> Self {
        let (start, end) = request.byte_range(size);
        Self {
            bytes: vec![],
            base: start.saturating_sub(3),
            end: end.saturating_add(3), // One partial UTF-8 scalar on either side.
            lines: request.lines,
            line: 1,
            last_selected: None,
            after_cr: false,
            // An initial BOM is omitted from text. All remaining bytes in
            // this requested interval must fit even before scalar alignment.
            overflow: request.lines.is_none()
                && end.saturating_sub(start.max(3))
                    > crate::protocol::MAX_BLOB_RESPONSE_BYTES as u64,
        }
    }
    pub(crate) fn push(&mut self, at: u64, chunk: &[u8]) {
        if self.overflow {
            return;
        }
        if let Some((first, last)) = self.lines {
            for (i, &byte) in chunk.iter().enumerate() {
                if self.after_cr && byte != b'\n' {
                    self.line += 1;
                }
                if self.line > last {
                    break;
                }
                if self.line >= first {
                    if self.bytes.is_empty() {
                        self.base = at + i as u64;
                    }
                    self.last_selected = Some(self.line);
                    if self.bytes.len() == crate::protocol::MAX_BLOB_RESPONSE_BYTES + 3 {
                        self.overflow = true;
                        self.bytes = Vec::new();
                        return;
                    }
                    self.bytes.push(byte);
                }
                self.after_cr = byte == b'\r';
                if byte == b'\n' {
                    self.line += 1;
                }
            }
        } else {
            let from = self.base.saturating_sub(at).min(chunk.len() as u64) as usize;
            let to = self.end.saturating_sub(at).min(chunk.len() as u64) as usize;
            if from < to {
                // The capture includes up to three bytes on each side for scalar
                // boundaries. finish() checks the exact decoded response length.
                if self.bytes.len() + (to - from) > crate::protocol::MAX_BLOB_RESPONSE_BYTES + 6 {
                    self.overflow = true;
                    self.bytes = Vec::new();
                    return;
                }
                self.bytes.extend_from_slice(&chunk[from..to]);
            }
        }
    }
    pub(crate) fn finish(
        &self,
        request: PageRequest,
        size: u64,
        format: &Format,
        check: &impl Fn() -> Result<(), KernelError>,
    ) -> Result<Value, KernelError> {
        check()?;
        let too_big = || {
            KernelError::Operation("Requested text exceeds one response frame; request fewer lines or a smaller byte range".into())
        };
        if self.overflow {
            return Err(too_big());
        }
        let bom = if format.bom { 3u64 } else { 0 };
        let (start, end) = request.byte_range(size);
        let (from, to) = if self.lines.is_some() {
            (bom.saturating_sub(self.base) as usize, self.bytes.len())
        } else if start >= end || end <= bom {
            (0, 0)
        } else {
            let mut from = (start.max(bom) - self.base) as usize;
            let mut to = (end - self.base) as usize;
            while from > 0 && self.bytes[from] & 0xc0 == 0x80 {
                from -= 1;
            }
            while to < self.bytes.len() && self.bytes[to] & 0xc0 == 0x80 {
                to += 1;
            }
            (from, to)
        };
        let text = if from >= to {
            ""
        } else {
            std::str::from_utf8(&self.bytes[from..to])
                .map_err(|_| KernelError::Operation("Invalid UTF-8 character".into()))?
        };
        if text.len() > crate::protocol::MAX_BLOB_RESPONSE_BYTES {
            return Err(too_big());
        }
        let (offset, next) = if text.is_empty() {
            if self.lines.is_some() {
                (size, size)
            } else {
                (start, end)
            }
        } else {
            let at = self.base + from as u64;
            (
                if at == bom && start == 0 { 0 } else { at },
                self.base + to as u64,
            )
        };
        let mut result = json!({"byteLength":size,"offset":offset,"nextOffset":next,"returnedBytes":next-offset,"eof":next>=size,"text":text,"format":format});
        if let Some((first, _)) = self.lines {
            let last = self.last_selected.filter(|_| !text.is_empty());
            result["startLine"] = json!(first);
            result["endLine"] = json!(last);
            result["nextLine"] = json!(last.filter(|_| next < size).map(|n| n + 1));
        }
        Ok(result)
    }
}

#[cfg(test)]
#[test]
fn oversized_utf8_byte_ranges_stop_retaining_chunks() {
    let limit = crate::protocol::MAX_BLOB_RESPONSE_BYTES;
    let size = (limit * 4) as u64;
    let chunk = vec![b'x'; 128 * 1024];
    for request in [json!({}), json!({"offset":7,"length":u64::MAX})] {
        let mut page = Utf8Page::new(PageRequest::from_params(&request), size);
        for at in (0..size).step_by(chunk.len()) {
            page.push(at, &chunk);
            assert!(page.bytes.len() <= limit + 6);
        }
        assert!(page.overflow && page.bytes.is_empty());
    }
}

#[cfg(test)]
#[test]
fn captured_utf8_pages_match_reader_at_scalar_and_line_boundaries() {
    for input in ["", "abc", "🐈春\r\nxyz\r第\n", "\u{feff}猫\n🐈\r\n"] {
        let bytes = input.as_bytes();
        let format = probe(&mut std::io::Cursor::new(bytes), &json!({}), &|| Ok(()))
            .unwrap()
            .unwrap();
        let size = bytes.len() as u64;
        let mut requests = Vec::new();
        for start in 0..=size + 1 {
            for length in [0, 1, 4, size] {
                requests.push(json!({"offset":start,"length":length}));
            }
        }
        for first in 1..=6 {
            for last in first..=7 {
                requests.push(json!({"startLine":first,"endLine":last}));
            }
        }
        for args in requests {
            let selection = PageRequest::from_params(&args);
            let mut captured = Utf8Page::new(selection, size);
            for (i, chunk) in bytes.chunks(2).enumerate() {
                captured.push((i * 2) as u64, chunk);
            }
            let expected = page(
                &mut std::io::Cursor::new(bytes),
                size,
                &args,
                Ok(format.clone()),
                &|| Ok(()),
            )
            .unwrap();
            assert_eq!(
                captured
                    .finish(selection, size, &format, &|| Ok(()))
                    .unwrap_or_else(|e| panic!("{input:?} {args}: {e}")),
                expected,
                "{input:?} {args}"
            );
        }
    }
}

pub(crate) fn probe<R: Read + Seek + ?Sized>(
    reader: &mut R,
    params: &Value,
    check: &impl Fn() -> Result<(), KernelError>,
) -> Result<Result<Format, Failure>, KernelError> {
    reader.seek(SeekFrom::Start(0))?;
    let mut probe = Probe::with_encoding(
        params["encoding"].as_str(),
        params["defaultEncoding"].as_str(),
    );
    let mut buffer = [0u8; 128 * 1024];
    loop {
        check()?;
        let n = reader.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        probe.push(&buffer[..n]);
    }
    let format = probe.finish(
        params["encoding"].as_str(),
        params["defaultEncoding"].as_str(),
    );
    validate(reader, format, check)
}

/// Complete strict validation of the actual chosen codec, with bounded memory.
/// No sample or successful range read authorizes overwriting malformed bytes.
pub(crate) fn validate<R: Read + Seek + ?Sized>(
    reader: &mut R,
    format: Result<Format, Failure>,
    check: &impl Fn() -> Result<(), KernelError>,
) -> Result<Result<Format, Failure>, KernelError> {
    let format = match format {
        Ok(f) => f,
        Err(e) => return Ok(Err(e)),
    };
    if !matches!(format.source.as_str(), "detected" | "declaration") {
        return Ok(Ok(format));
    }
    let mut validation = Validation::new(&format.encoding).map_err(Failure::kernel)?;
    reader.seek(SeekFrom::Start(0))?;
    let mut buffer = [0u8; 128 * 1024];
    loop {
        check()?;
        let n = reader.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        validation.push(&buffer[..n], false);
    }
    validation.push(&[], true);
    Ok(validation.format(format.encoding, format.bom, &format.source))
}

/// A decoder emission owns a raw interval, rather than assuming one byte unit
/// always yields one scalar (Big5 can yield two). The same decoder stays alive
/// across ISO-2022 escape sequences and page boundaries.
pub(super) struct Unit {
    pub start: usize,
    pub end: usize,
    bytes: [u8; 32],
    length: usize,
}
impl Unit {
    pub fn text(&self) -> &str {
        std::str::from_utf8(&self.bytes[..self.length]).expect("decoder UTF-8")
    }
}
pub(super) struct Units<R: Read> {
    reader: BufReader<R>,
    decoder: encoding_rs::Decoder,
    profile: ByteProfile,
    label: String,
    position: usize,
    start: usize,
    finished: bool,
    since_check: usize,
    utf8: bool,
}
impl<R: Read> Units<R> {
    pub fn new(reader: R, label: &str, start: usize) -> Result<Self, Failure> {
        Ok(Self {
            reader: BufReader::new(reader),
            decoder: codec(label)?.new_decoder_without_bom_handling(),
            profile: ByteProfile::new(label),
            label: label.into(),
            position: start,
            start,
            finished: false,
            since_check: 0,
            utf8: codec(label)? == UTF_8,
        })
    }
    pub fn next(
        &mut self,
        check: &impl Fn() -> Result<(), KernelError>,
    ) -> Result<Option<Unit>, KernelError> {
        while !self.finished {
            if self.since_check >= 128 * 1024 {
                check()?;
                self.since_check = 0;
            }
            let mut byte = [0u8; 1];
            let n = self.reader.read(&mut byte)?;
            self.finished = n == 0;
            // Validated UTF-8 keeps its cheap local-boundary path. Other codecs
            // use the continuous decoder, never a guessed byte-width table.
            if self.utf8 {
                if self.finished {
                    return Ok(None);
                }
                let width = match byte[0] {
                    0..=0x7f => 1,
                    0xc2..=0xdf => 2,
                    0xe0..=0xef => 3,
                    0xf0..=0xf4 => 4,
                    _ => return Err(KernelError::Operation("Invalid UTF-8 boundary".into())),
                };
                let mut bytes = [0u8; 32];
                bytes[0] = byte[0];
                self.reader.read_exact(&mut bytes[1..width])?;
                std::str::from_utf8(&bytes[..width])
                    .map_err(|_| KernelError::Operation("Invalid UTF-8 character".into()))?;
                let start = self.position;
                self.position += width;
                self.start = self.position;
                self.since_check += width;
                return Ok(Some(Unit {
                    start,
                    end: self.position,
                    bytes,
                    length: width,
                }));
            }
            self.profile.push(&byte[..n]);
            let mut output = [0u8; 32];
            let (result, read, written) = self.decoder.decode_to_utf8_without_replacement(
                &byte[..n],
                &mut output,
                self.finished,
            );
            self.position += read;
            self.since_check += read;
            if matches!(result, DecoderResult::Malformed(..))
                || !self.profile.valid
                || (self.finished && !self.profile.finish())
            {
                return Err(KernelError::Operation(format!(
                    "File is not valid {} text",
                    self.label
                )));
            }
            if matches!(result, DecoderResult::OutputFull) || read != n {
                return Err(KernelError::Operation(
                    "Text decoder made incomplete scalar progress".into(),
                ));
            }
            if written > 0 {
                let mut unit = Unit {
                    start: self.start,
                    end: self.position,
                    bytes: output,
                    length: written,
                };
                if self.label == "gb2312-strict" {
                    if let Cow::Owned(text) = codecs::profile_text(unit.text(), &self.label) {
                        unit.length = text.len();
                        unit.bytes[..text.len()].copy_from_slice(text.as_bytes());
                    }
                }
                self.start = self.position;
                return Ok(Some(unit));
            }
        }
        Ok(None)
    }
}

pub(crate) fn page<R: Read + Seek + ?Sized>(
    reader: &mut R,
    total: u64,
    params: &Value,
    format: Result<Format, Failure>,
    check: &impl Fn() -> Result<(), KernelError>,
) -> Result<Value, KernelError> {
    page_with_request(reader, total, PageRequest::from_params(params), format, check)
}

pub(crate) fn page_with_request<R: Read + Seek + ?Sized>(
    reader: &mut R,
    total: u64,
    request: PageRequest,
    format: Result<Format, Failure>,
    check: &impl Fn() -> Result<(), KernelError>,
) -> Result<Value, KernelError> {
    let (start, end) = request.byte_range(total);
    if request.raw && request.lines.is_some() && format.is_ok() {
        let mut value = page_with_request(reader, total, PageRequest { raw: false, ..request }, format, check)?;
        let offset = value["offset"].as_u64().unwrap();
        let end = value["nextOffset"].as_u64().unwrap();
        reader.seek(SeekFrom::Start(offset))?;
        let mut bytes = raw_response_buffer(end - offset)?;
        reader.read_exact(&mut bytes)?;
        value.as_object_mut().unwrap().remove("text");
        value.as_object_mut().unwrap().remove("format");
        value["bytesBase64"] = json!(STANDARD.encode(bytes));
        value["encoding"] = json!("base64");
        return Ok(value);
    }
    if request.raw || format.is_err() {
        if request.lines.is_some() {
            return Err(KernelError::Operation("Cannot locate text lines in uninterpretable bytes; use an explicit encoding or an offset/length raw range".into()));
        }
        reader.seek(SeekFrom::Start(start))?;
        let mut bytes = raw_response_buffer(end - start)?;
        for part in bytes.chunks_mut(128 * 1024) {
            check()?;
            reader.read_exact(part)?;
        }
        let mut value = json!({"byteLength":total,"offset":start,"nextOffset":end,"returnedBytes":end-start,"eof":end>=total,"bytesBase64":STANDARD.encode(bytes),"encoding":"base64"});
        if let Err(error) = format {
            value["textError"] = error.value();
        }
        return Ok(value);
    }
    let format = format.unwrap();
    let enc = codec(&format.encoding).map_err(Failure::kernel)?;
    let first = request.lines.map(|(first, _)| first);
    let last = request.lines.map(|(_, last)| last).unwrap_or(u64::MAX);
    let skip = if format.bom {
        marker(enc).len() as u64
    } else {
        0
    };
    let mut position = skip;
    // UTF-8 can start in a tiny local window. GBK and UTF-16 use a known
    // boundary and bounded BufReader, so overlapping lead/trail ranges are safe.
    if first.is_none() && enc == UTF_8 && start > skip {
        position = start.saturating_sub(3).max(skip);
        reader.seek(SeekFrom::Start(position))?;
        let mut b = [0u8; 1];
        while position < start {
            reader.read_exact(&mut b)?;
            if b[0] & 0xc0 != 0x80 {
                reader.seek(SeekFrom::Start(position))?;
                break;
            }
            position += 1;
        }
    } else {
        reader.seek(SeekFrom::Start(position))?;
    }
    let mut units =
        Units::new(reader, &format.encoding, position as usize).map_err(Failure::kernel)?;
    let mut text = String::new();
    let mut actual_start = None;
    let mut actual_end = if start < skip { skip } else { start };
    let mut line = 1u64;
    let mut last_line = None;
    let mut previous_cr = false;
    while let Some(unit) = units.next(check)? {
        let at = unit.start as u64;
        position = unit.end as u64;
        if previous_cr && !unit.text().starts_with('\n') {
            line = line.saturating_add(1);
            previous_cr = false;
        }
        let selected = if let Some(first) = first {
            line >= first && line <= last
        } else {
            start < end && position > start && at < end
        };
        if selected {
            actual_start.get_or_insert(if at == skip && start == 0 { 0 } else { at });
            actual_end = position;
            last_line = Some(line);
            text.push_str(unit.text());
            if text.len() > crate::protocol::MAX_BLOB_RESPONSE_BYTES {
                return Err(KernelError::Operation("Requested text exceeds one response frame; request fewer lines or a smaller byte range".into()));
            }
        }
        for scalar in unit.text().chars() {
            if scalar == '\n' {
                line = line.saturating_add(1);
                previous_cr = false;
            } else if scalar == '\r' {
                previous_cr = true;
            }
        }
        if first.is_some() {
            if line > last {
                break;
            }
        } else if position >= end {
            break;
        }
    }
    check()?;
    let actual_start = actual_start.unwrap_or(if first.is_some() { total } else { start });
    if text.is_empty() {
        actual_end = if first.is_some() { total } else { end };
    }
    // Trailing state reset bytes belong to EOF, not to an empty extra page.
    if units.finished && actual_end == position {
        actual_end = total;
    }
    let mut result = json!({"byteLength":total,"offset":actual_start,"nextOffset":actual_end,"returnedBytes":actual_end-actual_start,"eof":actual_end>=total,"text":text,"format":format});
    if let Some(first) = first {
        result["startLine"] = json!(first);
        result["endLine"] = json!(last_line);
        result["nextLine"] = json!(if actual_end < total {
            last_line.map(|n| n + 1)
        } else {
            None
        });
    }
    Ok(result)
}

fn raw_response_buffer(length: u64) -> Result<Vec<u8>, KernelError> {
    if length > crate::protocol::MAX_BLOB_RESPONSE_BYTES as u64 {
        return Err(KernelError::Operation("Requested bytes exceed one response frame; request a smaller range".into()));
    }
    Ok(vec![0; length as usize])
}
