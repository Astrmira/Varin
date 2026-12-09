//! File codec catalog. Library aliases and explicit strict profiles have one owner.
use super::*;
use encoding_rs::*;
use std::collections::HashMap;
use std::sync::OnceLock;

const ENCODINGS: &[&Encoding] = &[
    UTF_8,
    UTF_16LE,
    UTF_16BE,
    GBK,
    GB18030,
    BIG5,
    SHIFT_JIS,
    EUC_JP,
    EUC_KR,
    ISO_2022_JP,
    WINDOWS_1252,
    WINDOWS_1250,
    WINDOWS_1251,
    WINDOWS_1253,
    WINDOWS_1254,
    WINDOWS_1255,
    WINDOWS_1256,
    WINDOWS_1257,
    WINDOWS_1258,
    WINDOWS_874,
    IBM866,
    KOI8_R,
    KOI8_U,
    ISO_8859_2,
    ISO_8859_3,
    ISO_8859_4,
    ISO_8859_5,
    ISO_8859_6,
    ISO_8859_7,
    ISO_8859_8,
    ISO_8859_8_I,
    ISO_8859_10,
    ISO_8859_13,
    ISO_8859_14,
    ISO_8859_15,
    ISO_8859_16,
    MACINTOSH,
    X_MAC_CYRILLIC,
    X_USER_DEFINED,
];

pub(crate) fn codec(label: &str) -> Result<&'static Encoding, Failure> {
    let label = label.trim().to_ascii_lowercase();
    let label = match label.as_str() {
        "gb2312-strict" => "gbk",
        "cp936" | "windows-936" => "gbk",
        "cp932" | "windows-932" => "shift_jis",
        "cp949" | "windows-949" => "euc-kr",
        "cp950" | "windows-950" => "big5",
        "cp54936" => "gb18030",
        "cp65001" => "utf-8",
        "cp1200" => "utf-16le",
        "cp1201" => "utf-16be",
        "utf8" => "utf-8",
        "utf_16le" => "utf-16le",
        "utf_16be" => "utf-16be",
        other => other,
    };
    Encoding::for_label_no_replacement(label.as_bytes())
        .filter(|encoding| ENCODINGS.contains(encoding))
        .ok_or_else(|| Failure::invalid(format!("Unsupported file encoding: {label}")))
}

pub(crate) fn canonical(label: &str) -> Result<String, Failure> {
    if label.trim().eq_ignore_ascii_case("gb2312-strict") {
        return Ok("gb2312-strict".into());
    }
    Ok(name(codec(label)?))
}

pub(super) fn registry() -> Value {
    let mut entries: Vec<Value> = ENCODINGS.iter().map(|enc| json!({
        "encoding": name(enc), "label": enc.name(), "read": true, "write": true,
        "bom": !marker(enc).is_empty(), "defaultBom": **enc == *UTF_16LE || **enc == *UTF_16BE,
        "stateful": **enc == *ISO_2022_JP
    })).collect();
    entries.insert(
        5,
        json!({"encoding":"gb2312-strict","label":"GB2312 (strict)",
        "read":true,"write":true,"bom":false,"defaultBom":false,"stateful":false}),
    );
    json!(entries)
}

// Unicode's complete GB2312-80 mapping, not a GBK byte-range approximation.
// Provenance and redistribution notice are kept beside this binary table.
const GB2312: &[u8; 17672] = include_bytes!("gb2312.bin");
fn gb2312(lead: u8, trail: u8) -> Option<char> {
    if !(0xa1..=0xfe).contains(&lead) || !(0xa1..=0xfe).contains(&trail) {
        return None;
    }
    let index = ((lead as usize - 0xa1) * 94 + trail as usize - 0xa1) * 2;
    let code = u16::from_le_bytes([GB2312[index], GB2312[index + 1]]);
    (code != 0).then(|| char::from_u32(code.into()).unwrap())
}
pub(super) fn encode_gb2312(text: &str, format: &Format) -> Result<Vec<u8>, Failure> {
    static REVERSE: OnceLock<HashMap<char, [u8; 2]>> = OnceLock::new();
    let index = REVERSE.get_or_init(|| {
        let mut index = HashMap::new();
        for lead in 0xa1..=0xfe {
            for trail in 0xa1..=0xfe {
                if let Some(c) = gb2312(lead, trail) {
                    index.insert(c, [lead, trail]);
                }
            }
        }
        index
    });
    let mut result = Vec::with_capacity(text.len());
    let mut position = 0;
    for c in text.chars() {
        if c.is_ascii() {
            result.push(c as u8);
        } else if let Some(bytes) = index.get(&c) {
            result.extend_from_slice(bytes);
        } else {
            return Err(Failure {
                kind: "unrepresentable",
                message: format!(
                    "Character U+{:04X} at UTF-16 position {position} cannot be saved as {}",
                    c as u32, format.encoding
                ),
                encoding: Some(format.encoding.clone()),
                position: Some(position),
                character: Some(c.to_string()),
            });
        }
        position += c.len_utf16();
    }
    Ok(result)
}

/// GBK's library decoder deliberately accepts GB18030 sequences. Keep the
/// declared file profile honest, including while input is split across chunks.
#[derive(Default)]
pub(super) struct ByteProfile {
    strict: bool,
    gbk: bool,
    lead: Option<u8>,
    pub valid: bool,
}
impl ByteProfile {
    pub(super) fn new(label: &str) -> Self {
        Self {
            strict: label == "gb2312-strict",
            gbk: label == "gbk",
            valid: true,
            ..Self::default()
        }
    }
    pub(super) fn push(&mut self, bytes: &[u8]) {
        if !self.gbk && !self.strict {
            return;
        }
        for &b in bytes {
            if let Some(lead) = self.lead.take() {
                self.valid &= if self.strict {
                    gb2312(lead, b).is_some()
                } else {
                    (0x40..=0xfe).contains(&b) && b != 0x7f
                };
            } else if (0x81..=0xfe).contains(&b) {
                self.lead = Some(b);
            } else if b >= 0x80 && (self.strict || b != 0x80) {
                self.valid = false;
            }
        }
    }
    pub(super) fn finish(&self) -> bool {
        self.valid && self.lead.is_none()
    }
}

pub(super) fn decode_payload<'a>(bytes: &'a [u8], label: &str) -> Result<Cow<'a, str>, Failure> {
    let encoding = codec(label)?;
    let mut profile = ByteProfile::new(label);
    profile.push(bytes);
    if !profile.finish() {
        return Err(Failure::invalid(format!("File is not valid {label} text")));
    }
    if label == "gb2312-strict" {
        let mut text = String::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] < 0x80 {
                text.push(bytes[i] as char);
                i += 1;
            } else {
                text.push(gb2312(bytes[i], bytes[i + 1]).unwrap());
                i += 2;
            }
        }
        return Ok(Cow::Owned(text));
    }
    encoding
        .decode_without_bom_handling_and_without_replacement(bytes)
        .ok_or_else(|| Failure::invalid(format!("File is not valid {label} text")))
}

pub(super) fn profile_text<'a>(text: &'a str, label: &str) -> Cow<'a, str> {
    // These are the only differing assigned mappings, checked against all 7,445
    // cells in the profile test. A strict profile never admits GBK extensions.
    if label == "gb2312-strict" && text.contains(['\u{00b7}', '\u{2014}']) {
        Cow::Owned(
            text.replace('\u{00b7}', "\u{30fb}")
                .replace('\u{2014}', "\u{2015}"),
        )
    } else {
        Cow::Borrowed(text)
    }
}

/// Some legacy encoders map accepted input to different Unicode (notably
/// ISO-2022-JP half-width katakana). A successful library call must still save
/// the requested text. Compare incrementally without allocating a second body.
pub(super) fn verify_encoded_text(text: &str, bytes: &[u8], label: &str) -> Result<(), Failure> {
    let mut decoder = codec(label)?.new_decoder_without_bom_handling();
    let mut input = bytes;
    let mut position = 0;
    let mut output = [0u8; 8192];
    loop {
        let (result, read, written) =
            decoder.decode_to_utf8_without_replacement(input, &mut output, true);
        let expected = &text.as_bytes()[position..];
        if written > expected.len() || output[..written] != expected[..written] {
            let different = output[..written]
                .iter()
                .zip(expected)
                .position(|(a, b)| a != b)
                .unwrap_or(expected.len());
            let mut at = (position + different).min(text.len());
            while !text.is_char_boundary(at) {
                at -= 1;
            }
            let character = text[at..].chars().next();
            let position = text[..at].encode_utf16().count();
            return Err(Failure {
                kind: "unrepresentable",
                message: format!(
                    "Text at UTF-16 position {position} does not round-trip through {label}"
                ),
                encoding: Some(label.into()),
                position: Some(position),
                character: character.map(|c| c.to_string()),
            });
        }
        position += written;
        input = &input[read..];
        match result {
            DecoderResult::InputEmpty if position == text.len() => return Ok(()),
            DecoderResult::OutputFull => {}
            _ => {
                return Err(Failure::invalid(format!(
                    "Encoded {label} text does not match the requested content"
                )))
            }
        }
    }
}
