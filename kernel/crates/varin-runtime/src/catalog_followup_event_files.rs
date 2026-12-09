//! Original-file ingress and reads. References are facts, not permission to read bytes.
use super::super::attachments::Attachment;
use super::*;
use crate::{content::ContentStore, output::ContentRef};
use base64::{Engine, engine::general_purpose::STANDARD};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EventFileInput {
    pub file_id: String,
    pub filename: String,
    pub mime_type: String,
    pub bytes_base64: String,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct StoredEventFile {
    pub file_id: String,
    pub attachment: Attachment,
    pub content_ref: ContentRef,
    pub content_hash: String,
    pub chunk_lengths: Vec<u64>,
}
pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE followup_event_file_refs(ref TEXT PRIMARY KEY,event_id TEXT NOT NULL REFERENCES followup_events(id) ON DELETE CASCADE,file_index INTEGER NOT NULL);
        CREATE INDEX followup_event_file_refs_event ON followup_event_file_refs(event_id);")?;
    Ok(())
}
pub(super) fn validate_store(db: &Connection) -> Result<()> {
    db.prepare("SELECT ref,event_id,file_index FROM followup_event_file_refs")?;
    Ok(())
}
pub(super) fn publish_files(
    db: &Connection,
    event_id: &str,
    files: &[StoredEventFile],
) -> Result<()> {
    for (index, file) in files.iter().enumerate() {
        db.execute(
            "INSERT INTO followup_event_file_refs(ref,event_id,file_index) VALUES(?1,?2,?3)",
            params![
                file.attachment.reference,
                event_id,
                sql_number(index as u64)?
            ],
        )?;
    }
    Ok(())
}
pub(super) fn prepare_files(
    content: &ContentStore,
    event_id: &str,
    files: &[EventFileInput],
) -> Result<Vec<StoredEventFile>> {
    use sha2::{Digest, Sha256};
    let mut ids = std::collections::BTreeSet::new();
    files
        .iter()
        .map(|file| {
            if file.file_id.trim().is_empty()
                || file.file_id.contains('\0')
                || !ids.insert(&file.file_id)
                || file.filename.trim().is_empty()
                || matches!(file.filename.as_str(), "." | "..")
                || file
                    .filename
                    .chars()
                    .any(|c| c == '/' || c == '\\' || c.is_control())
            {
                return Err(RuntimeError::Invalid(
                    "event file identity or filename is invalid".into(),
                ));
            }
            let mime_token = |s: &str| {
                !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b))
            };
            if !file
                .mime_type
                .split_once('/')
                .is_some_and(|(a, b)| mime_token(a) && mime_token(b))
            {
                return Err(RuntimeError::Invalid(
                    "event file MIME type is invalid".into(),
                ));
            }
            let bytes = STANDARD
                .decode(&file.bytes_base64)
                .map_err(|_| RuntimeError::Invalid("event file bytes are not base64".into()))?;
            if STANDARD.encode(&bytes) != file.bytes_base64 {
                return Err(RuntimeError::Invalid(
                    "event file bytes are not canonical base64".into(),
                ));
            }
            let content_ref: ContentRef = serde_json::from_value(content.save_bytes(&bytes)?)?;
            let identity = encode(&(event_id, &file.file_id))?;
            let attachment = Attachment { model_ref: None,
                reference: format!(
                    "attachment:event_{}",
                    hex::encode(Sha256::digest(identity.as_bytes()))
                ),
                filename: file.filename.clone(),
                mime_type: file.mime_type.clone(),
                byte_length: bytes.len() as u64,
            };
            attachment.validate()?;
            Ok(StoredEventFile {
                file_id: file.file_id.clone(),
                attachment,
                content_ref,
                content_hash: format!("sha256-{}", hex::encode(Sha256::digest(&bytes))),
                chunk_lengths: ContentStore::byte_chunk_lengths(&bytes),
            })
        })
        .collect()
}
pub(super) fn hydrate_files(
    content: &ContentStore,
    files: &[StoredEventFile],
) -> Result<Vec<EventFileInput>> {
    files
        .iter()
        .map(|file| {
            Ok(EventFileInput {
                file_id: file.file_id.clone(),
                filename: file.attachment.filename.clone(),
                mime_type: file.attachment.mime_type.clone(),
                bytes_base64: STANDARD.encode(
                    content.load_bytes(&serde_json::to_value(&file.content_ref)?, &|| false)?,
                ),
            })
        })
        .collect()
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EventAttachmentReadInput {
    pub thread_id: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub offset: u64,
    pub length: u64,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EventAttachmentReadView {
    pub attachment: Attachment,
    pub content_hash: String,
    pub offset: u64,
    pub next_offset: u64,
    pub eof: bool,
    pub bytes_base64: String,
}
pub struct PreparedEventAttachmentRead {
    input: EventAttachmentReadInput,
    file: StoredEventFile,
    content: ContentStore,
    _publication: crate::content::ContentPublication,
}
impl PreparedEventAttachmentRead {
    /// Original ContentStore chunks are verified individually; no entire-file copy under Catalog.
    pub fn load(self) -> Result<EventAttachmentReadView> {
        let end = self
            .input
            .offset
            .saturating_add(self.input.length)
            .min(self.file.attachment.byte_length);
        let mut bytes = Vec::new();
        let mut position = 0u64;
        let reference = serde_json::to_value(&self.file.content_ref)?;
        let mut index = 0;
        if self.file.chunk_lengths.iter().sum::<u64>() != self.file.attachment.byte_length {
            return Err(RuntimeError::Invalid(
                "event file chunk index is invalid".into(),
            ));
        }
        while index < self.file.chunk_lengths.len()
            && position + self.file.chunk_lengths[index] <= self.input.offset
        {
            position += self.file.chunk_lengths[index];
            index += 1;
        }
        while position < end {
            let chunk = self.content.load_chunk(&reference, index)?;
            if chunk.total_bytes != self.file.attachment.byte_length
                || chunk.chunk_count != self.file.chunk_lengths.len()
                || chunk.bytes.len() as u64 != self.file.chunk_lengths[index]
            {
                return Err(RuntimeError::Conflict(
                    "event file byte length changed".into(),
                ));
            }
            let next = position + chunk.bytes.len() as u64;
            if next > self.input.offset {
                let first = self.input.offset.saturating_sub(position) as usize;
                let last = (end - position).min(chunk.bytes.len() as u64) as usize;
                bytes.extend_from_slice(&chunk.bytes[first..last]);
            }
            position = next;
            index += 1;
        }
        Ok(EventAttachmentReadView {
            attachment: self.file.attachment.clone(),
            content_hash: self.file.content_hash,
            offset: self.input.offset,
            next_offset: end,
            eof: end == self.file.attachment.byte_length,
            bytes_base64: STANDARD.encode(bytes),
        })
    }
}
impl Catalog {
    pub fn prepare_event_attachment_read(
        &self,
        input: EventAttachmentReadInput,
    ) -> Result<PreparedEventAttachmentRead> {
        if input.length == 0 || !input.reference.starts_with("attachment:event_") {
            return Err(RuntimeError::Invalid(
                "select an original event attachment and positive read length".into(),
            ));
        }
        let delivered: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM attachment_deliveries d,json_each(d.body,'$.attachments') a WHERE d.thread_id=?1 AND json_extract(a.value,'$.ref')=?2)",params![input.thread_id,input.reference],|r|r.get(0))?;
        if !delivered {
            return Err(RuntimeError::Invalid(
                "event attachment has not been delivered to this Thread".into(),
            ));
        }
        let raw: Option<String> = self.db.query_row("SELECT json_extract(e.body,'$.files[' || f.file_index || ']') FROM followup_event_file_refs f JOIN followup_events e ON e.id=f.event_id WHERE f.ref=?1",[&input.reference],|r|r.get(0)).optional()?;
        let file: StoredEventFile =
            serde_json::from_str(&raw.ok_or_else(|| {
                RuntimeError::Invalid("original event file is unavailable".into())
            })?)?;
        if input.offset > file.attachment.byte_length {
            return Err(RuntimeError::Invalid(
                "event attachment read offset is out of range".into(),
            ));
        }
        Ok(PreparedEventAttachmentRead {
            input,
            file,
            content: self.content.clone(),
            _publication: self.content.begin_publication(),
        })
    }
}
