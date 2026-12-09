//! Disposable, channel-local text projections of the one raw spool. A character belongs
//! to the page containing its final raw byte, even if another channel intervened.
use super::*;
use encoding_rs::{Decoder, DecoderResult, Encoding};
use std::collections::BTreeMap;

#[derive(Default)]
pub(super) struct Boundaries(HashMap<String, ProjectionIndex>);
#[derive(Default)]
struct ProjectionIndex {
    checkpoints: BTreeMap<u64, [ChannelSnapshot; 2]>,
    recent: Option<Projection>,
}
#[derive(Clone, Default)]
struct ChannelSnapshot {
    started: bool,
    encoding: Option<&'static Encoding>,
    source: &'static str,
    pending: Vec<(u64, u8)>,
    ended: bool,
}
struct Channel {
    state: ChannelSnapshot,
    decoder: Option<Decoder>,
    scratch: String,
}
impl Channel {
    fn restore(state: ChannelSnapshot) -> Self {
        let mut decoder = state.encoding.map(Encoding::new_decoder_without_bom_handling);
        if state.started {
            if let Some(decoder) = &mut decoder {
                let pending = state.pending.iter().map(|(_, byte)| *byte).collect::<Vec<_>>();
                let mut ignored = String::with_capacity(32);
                let _ = decoder.decode_to_string_without_replacement(&pending, &mut ignored, false);
            }
        }
        Self { state, decoder, scratch: String::with_capacity(128) }
    }
    fn select(&mut self, encoding: &'static Encoding, source: &'static str) {
        self.state.encoding = Some(encoding);
        self.state.source = source;
        self.decoder = Some(encoding.new_decoder_without_bom_handling());
    }
}
struct Projection {
    cursor: u64,
    channels: [Channel; 2],
}
impl Projection {
    fn restore(cursor: u64, state: [ChannelSnapshot; 2]) -> Self {
        Self { cursor, channels: state.map(Channel::restore) }
    }
    fn snapshot(&self) -> Option<[ChannelSnapshot; 2]> {
        // Stateful escape codecs keep their actual decoder in the sequential projection.
        // Random access replays from the start, rather than inventing a restart state.
        if self.channels.iter().any(|c| c.state.encoding == Some(encoding_rs::ISO_2022_JP)) { return None; }
        Some(std::array::from_fn(|i| self.channels[i].state.clone()))
    }
}
struct Selection {
    explicit: Option<&'static Encoding>,
    source: &'static str,
    fallback: Option<&'static Encoding>,
}
impl Selection {
    fn automatic(&self, bytes: &[u8]) -> (&'static Encoding, &'static str) {
        let line = bytes.split_inclusive(|byte| *byte == b'\n').next().unwrap_or(bytes);
        let utf8 = std::str::from_utf8(line);
        if utf8.is_ok() || utf8.is_err_and(|error| error.error_len().is_none() && error.valid_up_to() > 0
            && !line[..error.valid_up_to()].is_ascii()) { return (encoding_rs::UTF_8, "utf8"); }
        if let Some(legacy) = self.fallback.filter(|encoding| *encoding != encoding_rs::UTF_8) {
            // A complete GBK prompt may also be an unfinished UTF-8 prefix. Choose now
            // when the source hint explains it; do not wait indefinitely for a newline.
            if legacy.decode_without_bom_handling_and_without_replacement(line).is_some() {
                return (legacy, "system_code_page");
            }
            if std::str::from_utf8(line).is_err_and(|error| error.error_len().is_some()) {
                return (legacy, "system_code_page");
            }
        }
        (encoding_rs::UTF_8, "utf8")
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceRange { offset: u64, byte_length: u64 }
struct Piece {
    channel: usize,
    encoding: &'static Encoding,
    source: &'static str,
    text: Option<String>,
    raw: Vec<u8>,
    ranges: Vec<SourceRange>,
}
impl Piece {
    fn value(self) -> Value {
        let mut value = json!({"channel":if self.channel == 0 { "stdout" } else { "stderr" },
            "offset":self.ranges[0].offset,"byteLength":self.raw.len(),"sourceRanges":self.ranges,
            "bytesBase64":BASE64.encode(self.raw),"encoding":self.encoding.name().to_lowercase(),"encodingSource":self.source});
        if let Some(text) = self.text { value["text"] = json!(text); }
        else {
            value["rawAvailable"] = json!(true);
            value["encodingReason"] = json!("This channel contains invalid or incomplete encoded bytes. Original bytes remain available in mode: raw.");
        }
        value
    }
}
fn piece_for<'a>(channel: usize, state: &ChannelSnapshot, text: Option<&str>, chunks: &'a mut Vec<Piece>) -> &'a mut Piece {
    let encoding = state.encoding.unwrap_or(encoding_rs::UTF_8);
    let join = chunks.last().is_some_and(|previous| previous.channel == channel
        && previous.encoding == encoding && previous.source == state.source && previous.text.is_some() && text.is_some());
    if !join {
        chunks.push(Piece { channel, encoding, source:state.source, text:text.map(|_|String::new()), raw: Vec::new(), ranges:Vec::new() });
    }
    let piece = chunks.last_mut().unwrap();
    if let (Some(previous), Some(text)) = (piece.text.as_mut(), text) { previous.push_str(text); }
    piece
}

fn extend_range(piece: &mut Piece, offset: u64, length: u64) {
    if let Some(range) = piece.ranges.last_mut().filter(|range| range.offset + range.byte_length == offset) {
        range.byte_length += length;
    } else {
        piece.ranges.push(SourceRange { offset, byte_length: length });
    }
}

fn emit(channel: usize, state: &mut ChannelSnapshot, text: Option<&str>, cursor: u64, chunks: &mut Vec<Piece>) {
    let Some(&(last, _)) = state.pending.last() else { return; };
    if last < cursor { state.pending.clear(); return; }
    let piece = piece_for(channel, state, text, chunks);
    for (offset, byte) in state.pending.drain(..) {
        piece.raw.push(byte);
        extend_range(piece, offset, 1);
    }
}

fn malformed(channel: &mut Channel, which: usize, bad: u8, after: u8, observed_at: u64, cursor: u64, chunks: &mut Vec<Piece>) {
    let tail = channel.state.pending.len().saturating_sub(after as usize);
    let suffix = channel.state.pending.split_off(tail);
    let start = channel.state.pending.len().saturating_sub(bad as usize);
    let invalid = channel.state.pending.split_off(start);
    if !channel.scratch.is_empty() { emit(which, &mut channel.state, Some(&channel.scratch), cursor, chunks); }
    else { channel.state.pending.clear(); }
    channel.state.pending = invalid;
    // Discovery may require a later byte than the invalid unit itself. Report its
    // actual source range even when that range precedes the requested raw cursor.
    if observed_at >= cursor { emit(which, &mut channel.state, None, 0, chunks); }
    else { channel.state.pending.clear(); }
    channel.state.pending = suffix;
}
fn decode_byte(channel: &mut Channel, which: usize, offset: u64, byte: u8, cursor: u64, chunks: &mut Vec<Piece>) {
    let source = [byte];
    let mut consumed_byte = false;
    loop {
        channel.scratch.clear();
        let input = if consumed_byte { &[][..] } else { &source[..] };
        let (result, consumed) = channel.decoder.as_mut().expect("selected channel codec")
            .decode_to_string_without_replacement(input, &mut channel.scratch, false);
        if consumed > 0 { channel.state.pending.push((offset, byte)); consumed_byte = true; }
        match result {
            DecoderResult::Malformed(bad, after) => {
                malformed(channel, which, bad, after, offset, cursor, chunks);
                // Retain the decoder: bytes_after can contain an already consumed
                // valid code unit (e.g. UTF-16 high surrogate followed by 'A').
                // Drain buffered output before submitting another raw byte.
            }
            _ => {
                if !channel.scratch.is_empty() { emit(which, &mut channel.state, Some(&channel.scratch), cursor, chunks); }
                if consumed_byte { break; }
            }
        }
    }
}
fn decode_ascii(channel: &mut Channel, which: usize, offset: u64, bytes: &[u8], cursor: u64, chunks: &mut Vec<Piece>) {
    channel.scratch.clear();
    channel.scratch.reserve(bytes.len() + 32);
    let (result, consumed) = channel.decoder.as_mut().unwrap()
        .decode_to_string_without_replacement(bytes, &mut channel.scratch, false);
    debug_assert_eq!(result, DecoderResult::InputEmpty);
    debug_assert_eq!(consumed, bytes.len());
    // Replay builds decoder state but must not re-emit already consumed characters.
    let skip = usize::try_from(cursor.saturating_sub(offset)).unwrap_or(usize::MAX).min(bytes.len());
    if skip != bytes.len() {
        let piece = piece_for(which, &channel.state, Some(&channel.scratch[skip..]), chunks);
        piece.raw.extend_from_slice(&bytes[skip..]);
        extend_range(piece, offset + skip as u64, (bytes.len() - skip) as u64);
    }
}
fn feed(channel: &mut Channel, which: usize, offset: u64, byte: u8, lookahead: &[u8], automatic: (&'static Encoding, &'static str), selection: &Selection, cursor: u64, chunks: &mut Vec<Piece>) {
    if !channel.state.started {
        channel.state.pending.push((offset, byte));
        let initial = channel.state.pending.iter().map(|(_, byte)| *byte).collect::<Vec<_>>();
        let boms: [&[u8]; 3] = [&[0xef, 0xbb, 0xbf], &[0xff, 0xfe], &[0xfe, 0xff]];
        if boms.iter().any(|bom| bom.starts_with(&initial) && bom.len() > initial.len()) { return; }
        channel.state.started = true;
        if let Some((encoding, _)) = Encoding::for_bom(&initial) {
            let selected = selection.explicit.unwrap_or(encoding);
            channel.select(selected, if selection.explicit.is_some() { selection.source } else { "bom" });
            if selected == encoding { channel.state.pending.clear(); return; }
        }
        let pending = std::mem::take(&mut channel.state.pending);
        if channel.decoder.is_none() {
            let (encoding, source) = selection.explicit.map(|encoding| (encoding, selection.source)).unwrap_or_else(|| {
                let mut sample = initial;
                sample.extend_from_slice(lookahead.get(1..).unwrap_or_default());
                selection.automatic(&sample)
            });
            channel.select(encoding, source);
        }
        for (offset, byte) in pending { decode_byte(channel, which, offset, byte, cursor, chunks); }
        return;
    }
    if channel.state.pending.is_empty() && selection.explicit.is_none() && channel.state.source != "bom"
        && channel.state.encoding != Some(encoding_rs::ISO_2022_JP) {
        let (encoding, source) = automatic;
        if channel.state.encoding != Some(encoding) { channel.select(encoding, source); }
        else { channel.state.source = source; }
    }
    decode_byte(channel, which, offset, byte, cursor, chunks);
}
fn finish(channel: &mut Channel, which: usize, offset: u64, cursor: u64, chunks: &mut Vec<Piece>) {
    if channel.state.ended { return; }
    channel.state.ended = true;
    if channel.decoder.is_some() {
        loop {
            channel.scratch.clear();
            let (result, _) = channel.decoder.as_mut().unwrap().decode_to_string_without_replacement(&[], &mut channel.scratch, true);
            if let DecoderResult::Malformed(bad, after) = result {
                malformed(channel, which, bad, after, offset, cursor, chunks);
                continue;
            }
            if !channel.scratch.is_empty() { emit(which, &mut channel.state, Some(&channel.scratch), cursor, chunks); }
            channel.state.pending.clear();
            break;
        }
    }
    if !channel.state.pending.is_empty() {
        if offset >= cursor { emit(which, &mut channel.state, None, 0, chunks); }
        else { channel.state.pending.clear(); }
    }
}

pub(super) fn read(live: &OutputHandle, cursor: u64, limit: usize, label: Option<&str>, record: &Value) -> Result<Value, KernelError> {
    let label = label.or_else(|| record["outputEncoding"].as_str());
    super::text::validate_encoding(label).map_err(failure)?;
    let pty = record["mode"] == "pty";
    let explicit = label.filter(|label| !label.eq_ignore_ascii_case("auto")).and_then(|label| Encoding::for_label(label.as_bytes()))
        .or_else(|| pty.then_some(encoding_rs::UTF_8));
    let source = if label.is_some_and(|label| !label.eq_ignore_ascii_case("auto")) { "requested" } else { "pty_utf8" };
    let fallback = (!pty).then(|| record["outputCodePage"].as_u64()).flatten()
        .and_then(|page| u32::try_from(page).ok()).and_then(super::text::code_page_encoding);
    let selection = Selection { explicit, source, fallback };
    let snapshot = OutputSnapshot::capture(live);
    let target = snapshot.target(cursor, limit)?;
    let mut cache = live.shared.text_pages.lock().map_err(|_| failure("text projection poisoned"))?;
    let index = cache.0.entry(format!("{}:{}", explicit.map_or("auto", Encoding::name), fallback.map_or("", Encoding::name))).or_default();
    let mut state = if index.recent.as_ref().is_some_and(|state| state.cursor == cursor) {
        index.recent.take().unwrap()
    } else {
        let (offset, channels) = index.checkpoints.range(..=cursor).next_back().map(|(offset, channels)| (*offset, channels.clone()))
            .unwrap_or_else(|| (0, Default::default()));
        Projection::restore(offset, channels)
    };
    let mut chunks = Vec::new();
    while state.cursor < target {
        // Lookahead uses only already-retained bytes, never waits on a producer.
        // It helps Auto preserve UTF-8/legacy line detection across small pages.
        let lookahead = snapshot.target(state.cursor, CHUNK_BYTES + 4)?;
        let raw = read_output_chunks(live, state.cursor, lookahead, snapshot.file_end)?;
        let mut samples: [Vec<u8>; 2] = Default::default();
        let mut channel_lengths = [0usize; 2];
        let frames = raw.into_iter().map(|RawOutputChunk { channel, offset, bytes }| {
            let which = usize::from(channel == "stderr");
            let sample_offset = channel_lengths[which];
            channel_lengths[which] += bytes.len();
            if selection.explicit.is_none() { samples[which].extend_from_slice(&bytes); }
            (which, offset, bytes, sample_offset)
        }).collect::<Vec<_>>();
        let hints: [Vec<(usize, &'static Encoding, &'static str)>; 2] = std::array::from_fn(|which| {
            if let Some(encoding) = selection.explicit { return vec![(channel_lengths[which], encoding, selection.source)]; }
            let mut offset = 0;
            samples[which].split_inclusive(|byte| *byte == b'\n').map(|line| {
                offset += line.len();
                let pending = &state.channels[which].state.pending;
                let first = offset == line.len();
                let (encoding, source) = if first && !pending.is_empty() {
                    let mut joined = pending.iter().map(|(_, byte)| *byte).collect::<Vec<_>>();
                    joined.extend_from_slice(line);
                    selection.automatic(&joined)
                } else { selection.automatic(line) };
                (offset, encoding, source)
            }).collect()
        });
        let mut hint_indices = [0usize; 2];
        for (which, offset, bytes, sample_offset) in frames {
            let length = bytes.len().min(target.saturating_sub(offset) as usize);
            let mut i = 0;
            while i < length {
                while hints[which][hint_indices[which]].0 <= sample_offset + i { hint_indices[which] += 1; }
                let (hint_end, encoding, source) = hints[which][hint_indices[which]];
                let channel = &mut state.channels[which];
                if channel.state.started && channel.state.pending.is_empty() && selection.explicit.is_none()
                    && channel.state.source != "bom" && channel.state.encoding != Some(encoding_rs::ISO_2022_JP) {
                    if channel.state.encoding != Some(encoding) { channel.select(encoding, source); }
                    else { channel.state.source = source; }
                }
                let ascii_codec = channel.state.encoding.is_some_and(|encoding| encoding.is_ascii_compatible() && encoding != encoding_rs::ISO_2022_JP);
                if channel.state.started && channel.state.pending.is_empty() && ascii_codec && bytes[i].is_ascii() {
                    let checkpoint_distance = CHUNK_BYTES - (offset as usize + i) % CHUNK_BYTES;
                    let max = (length - i).min(checkpoint_distance).min(hint_end - sample_offset - i);
                    let count = bytes[i..i + max].iter().position(|byte| !byte.is_ascii()).unwrap_or(max);
                    decode_ascii(channel, which, offset + i as u64, &bytes[i..i + count], cursor, &mut chunks);
                    i += count;
                } else {
                    let sample = if selection.explicit.is_none() { &samples[which][sample_offset + i..] } else { &[] };
                    feed(channel, which, offset + i as u64, bytes[i], sample, (encoding, source), &selection, cursor, &mut chunks);
                    i += 1;
                }
                state.cursor = offset + i as u64;
                if state.cursor % CHUNK_BYTES as u64 == 0 {
                    if let Some(snapshot) = state.snapshot() { index.checkpoints.insert(state.cursor, snapshot); }
                }
            }
        }
    }
    for which in 0..2 {
        let channel = if which == 0 { "stdout" } else { "stderr" };
        let ended = snapshot.channel_ends.iter().find(|end| end["channel"] == channel)
            .and_then(|end| end["offset"].as_u64()).filter(|offset| *offset <= target)
            .or_else(|| (snapshot.output_complete && target == snapshot.end).then_some(target));
        if let Some(offset) = ended { finish(&mut state.channels[which], which, offset, cursor, &mut chunks); }
    }
    // A zero-byte EOF can diagnose a previously consumed partial unit. Keep that
    // observation repeatable at the same raw cursor by rebuilding its failed tail.
    index.recent = if chunks.iter().any(|piece| piece.text.is_none()) { None } else { Some(state) };
    let mut page = snapshot.into_value(target, chunks.into_iter().map(Piece::value).collect());
    page["textProjected"] = json!(true);
    page["requestedCursor"] = json!(cursor);
    page["actualCursor"] = json!(cursor);
    Ok(page)
}
