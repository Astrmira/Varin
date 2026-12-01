//! Immutable content primitives shared with the system kernel. Conversation objects have a
//! separate lifetime: the replaceable kernel catalog must never collect user assets.
pub(crate) const CONTENT_FORMAT: i64 = 4;
use crate::catalog::RuntimeError;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::fs::File;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, Ordering},
    },
};

type Result<T> = std::result::Result<T, RuntimeError>;

/// The same object identity/layout as kernel file content, with strict traversal rejection.
pub fn object_path(root: &Path, hash: &str) -> std::io::Result<PathBuf> {
    let hex = hash
        .strip_prefix("sha256-")
        .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "malformed content hash")
        })?;
    Ok(root.join("objects").join(&hex[..2]).join(&hex[2..]))
}
fn identity(bytes: &[u8]) -> String {
    format!("sha256-{}", hex::encode(Sha256::digest(bytes)))
}
fn content_chunks(bytes: &[u8]) -> Vec<&[u8]> {
    let mut chunks = Vec::new();
    let (mut start, mut rolling) = (0, 0u64);
    for (index, byte) in bytes.iter().enumerate() {
        rolling = rolling
            .rotate_left(1)
            .wrapping_add((*byte as u64 + 1).wrapping_mul(0x9e3779b185ebca87));
        let size = index + 1 - start;
        if size >= 16 * 1024 && (rolling & 0xffff == 0 || size >= 256 * 1024) {
            chunks.push(&bytes[start..=index]);
            start = index + 1;
            rolling = 0;
        }
    }
    if start < bytes.len() {
        chunks.push(&bytes[start..]);
    }
    chunks
}
fn sync_directory(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        File::open(path)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    version: u32,
    bytes: u64,
    chunks: Vec<String>,
    dependencies: Vec<String>,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Reference {
    content_object: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history_text: Option<text::TextIndex>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history_view: Option<HistoryViewReferences>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    dispatch: Option<DispatchReference>,
}
/// Derived receipts on an immutable history reference. Some(empty) is indexed;
/// None belongs to a legacy reference and is resolved from its original payload.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct HistoryViewReferences {
    pub(crate) request: Option<String>,
    pub(crate) operation: Option<(String, bool)>,
}
impl HistoryViewReferences {
    fn from_content(content: &Value) -> Self {
        let request = content.get("id").and_then(Value::as_str)
            .and_then(crate::execution::model_request_from_history_id)
            .map(str::to_owned);
        let result = &content["content"]["result"];
        let completion = &result["completion"];
        let operation = if content["content"]["kind"] == "tool_result" {
            if completion["kind"] == "job_accepted" {
                completion["operation_id"].as_str().map(|id| (id.into(), false))
            } else if completion["kind"] == "result" && matches!(
                completion["effect"].as_str(), Some("dispatched" | "partial" | "confirmed" | "unknown")
            ) {
                result["request_id"].as_str().zip(result["call_id"].as_str())
                    .map(|(request, call)| (format!("{request}:tool:{call}"), true))
            } else { None }
        } else if content["provenance"]["kind"] == "policy_tool_data"
            && content["content"]["kind"] == "output"
        {
            let r = &content["provenance"]["reference"];
            r["action_id"].as_str().zip(r["node_id"].as_str())
                .map(|(action, node)| format!("{action}:node:{node}"))
                .filter(|id| content["content"]["output"]["data"]["operationId"].as_str() == Some(id))
                .map(|id| (id, true))
        } else { None };
        Self { request, operation }
    }
}
#[derive(Default)]
struct LegacyHistoryViews {
    entries: HashMap<String, HistoryViewReferences>,
    order: VecDeque<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DispatchReference {
    request_id: String,
    run_id: String,
    child_dispatch: Option<Box<Reference>>,
}

#[derive(Clone)]
pub(crate) struct ContentStore {
    root: Arc<PathBuf>,
    coordination: Arc<ContentCoordination>,
}
#[derive(Default)]
struct PublicationState {
    active: usize,
    readers: usize,
    sequence: u64,
    collector: Option<Arc<AtomicBool>>,
}
#[derive(Default)]
struct ContentCoordination {
    // Never held while waiting for the I/O gate. A collector holds it only
    // for a single checked unlink, not scans, hashing, or directory sync.
    state: Mutex<PublicationState>,
    io: RwLock<()>,
    verified_objects: Mutex<VerifiedObjects>,
    legacy_history_views: Mutex<LegacyHistoryViews>,
    #[cfg(test)]
    write_hook: Mutex<Option<Arc<dyn Fn(&Path) + Send + Sync>>>,
    #[cfg(test)]
    history_read_hook: Mutex<Option<Arc<dyn Fn(&str) + Send + Sync>>>,
}

/// Keep a bounded working set of successful publications and verified objects.
/// Rotation keeps the write path constant-time without retaining a second copy of object bodies.
#[derive(Default)]
struct VerifiedObjects {
    active: HashSet<String>,
    previous: HashSet<String>,
}

impl VerifiedObjects {
    const GENERATION_CAPACITY: usize = 4096;

    fn touch(&mut self, hash: &str) -> bool {
        if self.active.contains(hash) {
            return true;
        }
        if let Some(hash) = self.previous.take(hash) {
            self.insert(hash);
            return true;
        }
        false
    }

    fn insert(&mut self, hash: String) {
        if self.active.contains(&hash) {
            return;
        }
        self.previous.remove(&hash);
        if self.active.len() == Self::GENERATION_CAPACITY {
            self.previous.clear();
            std::mem::swap(&mut self.active, &mut self.previous);
        }
        self.active.insert(hash);
    }

    fn remove(&mut self, hash: &str) {
        self.active.remove(hash);
        self.previous.remove(hash);
    }
}
/// Registered under Catalog ownership, retained across worker I/O and reference commit.
/// Registration never waits for sweep; its sequence invalidates any older mark.
pub(crate) struct ContentPublication(Arc<ContentCoordination>, bool);
impl Drop for ContentPublication {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        if self.1 {
            state.readers -= 1;
        } else {
            state.active -= 1;
        }
    }
}
#[path = "content_collection.rs"]
pub(crate) mod collection;
#[path = "content_text.rs"]
mod text;
pub use collection::{ContentCollection, ContentCollectionAdmission};
pub struct ContentChunk {
    pub content_ref: String,
    pub chunk_index: usize,
    pub chunk_count: usize,
    pub total_bytes: u64,
    pub bytes: Vec<u8>,
}
impl ContentStore {
    #[cfg(test)]
    pub(crate) fn set_write_hook(&self, hook: Option<Arc<dyn Fn(&Path) + Send + Sync>>) {
        *self.coordination.write_hook.lock().unwrap() = hook;
    }
    #[cfg(test)]
    pub(crate) fn set_history_read_hook(&self, hook: Option<Arc<dyn Fn(&str) + Send + Sync>>) {
        *self.coordination.history_read_hook.lock().unwrap() = hook;
    }
    /// Catalog calls this while owning its mutation lock. A prepared publication can
    /// already own model-reference holders whose input/history rows are not committed.
    pub(crate) fn publication_active(&self) -> bool {
        let state = self.coordination.state.lock().unwrap_or_else(|e| e.into_inner());
        state.active > 0 || state.readers > 0
    }
    pub(crate) fn begin_publication(&self) -> ContentPublication {
        let mut state = self
            .coordination
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        state.sequence = state
            .sequence
            .checked_add(1)
            .expect("content publication sequence exhausted");
        state.active += 1;
        ContentPublication(self.coordination.clone(), false)
    }
    /// A reader pins even a pre-commit SQLite snapshot without invalidating marks.
    /// Acquire before resolving the first reference and hold through final content I/O.
    pub(crate) fn begin_read(&self) -> ContentPublication {
        let mut state = self.coordination.state.lock().unwrap_or_else(|e| e.into_inner());
        state.readers += 1;
        ContentPublication(self.coordination.clone(), true)
    }
    /// Synchronous fixture conveniences must never wait for a collector while holding Catalog.
    /// Real execution captures an owned preparation/read and performs I/O after unlocking Catalog.
    pub(crate) fn begin_synchronous(&self) -> Result<ContentPublication> {
        let mut state = self
            .coordination
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if state.collector.is_some() {
            return Err(RuntimeError::Conflict(
                "synchronous content access during collection; use the prepared worker API".into(),
            ));
        }
        state.sequence = state
            .sequence
            .checked_add(1)
            .expect("content publication sequence exhausted");
        state.active += 1;
        Ok(ContentPublication(self.coordination.clone(), false))
    }
    pub(crate) fn cancel_collection(&self) {
        let state = self
            .coordination
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(cancel) = &state.collector {
            cancel.store(true, Ordering::Release);
        }
    }
    pub(crate) fn projected_chunk(
        reference: &Value,
        bytes: &[u8],
        index: usize,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<ContentChunk> {
        if cancelled() {
            return Err(RuntimeError::DispatchCancelled);
        }
        let reference: Reference = serde_json::from_value(reference.clone())?;
        let chunks = content_chunks(bytes);
        let chunk = chunks
            .get(index)
            .ok_or_else(|| RuntimeError::Invalid("content chunk index out of range".into()))?;
        if cancelled() {
            return Err(RuntimeError::DispatchCancelled);
        }
        Ok(ContentChunk {
            content_ref: reference.content_object,
            chunk_index: index,
            chunk_count: chunks.len(),
            total_bytes: bytes.len() as u64,
            bytes: chunk.to_vec(),
        })
    }
    pub(crate) fn load_chunk(&self, reference: &Value, index: usize) -> Result<ContentChunk> {
        let _publication = self.begin_read();
        let _io = self
            .coordination
            .io
            .read()
            .unwrap_or_else(|error| error.into_inner());
        let reference: Reference = serde_json::from_value(reference.clone())?;
        let manifest: Manifest =
            serde_json::from_slice(&self.read_bytes(&reference.content_object)?)?;
        if manifest.version != 2 {
            return Err(RuntimeError::Invalid("unsupported content manifest".into()));
        }
        let hash = manifest
            .chunks
            .get(index)
            .ok_or_else(|| RuntimeError::Invalid("content chunk index out of range".into()))?;
        let bytes = self.read_bytes(hash)?;
        Ok(ContentChunk {
            content_ref: reference.content_object,
            chunk_index: index,
            chunk_count: manifest.chunks.len(),
            total_bytes: manifest.bytes,
            bytes,
        })
    }

    pub(crate) fn open(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(root.join("objects"))?;
        fs::create_dir_all(root.join("staging"))?;
        sync_directory(&root)?;
        if let Some(parent) = root.parent() {
            sync_directory(parent)?;
        }
        Ok(Self {
            root: Arc::new(root),
            coordination: Arc::new(ContentCoordination::default()),
        })
    }
    fn put_bytes(&self, bytes: &[u8]) -> Result<String> {
        let hash = identity(bytes);
        let target = object_path(&self.root, &hash)?;
        if target.try_exists()? {
            let verified = self.verified_objects().touch(&hash);
            if !verified {
                self.read_bytes(&hash)?;
                self.verified_objects().insert(hash.clone());
            }
            return Ok(hash);
        }
        // A removed object is not reusable even if its former identity was cached.
        self.verified_objects().remove(&hash);
        let shard = target.parent().expect("object shard");
        fs::create_dir_all(shard)?;
        sync_directory(&self.root.join("objects"))?;
        let staging = self
            .root
            .join("staging")
            .join(uuid::Uuid::new_v4().to_string());
        let result = (|| -> Result<()> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&staging)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            #[cfg(test)]
            {
                let hook = self.coordination.write_hook.lock().unwrap().clone();
                if let Some(hook) = hook {
                    hook(&staging);
                }
            }
            // A hard link installs without replacing an existing immutable object. Both paths
            // are inside one filesystem; unlike rename this never clobbers concurrent content.
            match fs::hard_link(&staging, &target) {
                Ok(()) => (),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    self.read_bytes(&hash)?;
                }
                Err(e) => return Err(e.into()),
            }
            sync_directory(shard)?;
            fs::remove_file(&staging)?;
            sync_directory(&self.root.join("staging"))?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&staging);
        }
        result?;
        self.verified_objects().insert(hash.clone());
        Ok(hash)
    }
    fn verified_objects(&self) -> std::sync::MutexGuard<'_, VerifiedObjects> {
        self.coordination
            .verified_objects
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }
    fn read_bytes(&self, hash: &str) -> Result<Vec<u8>> {
        let bytes = match fs::read(object_path(&self.root, hash)?) {
            Ok(bytes) => bytes,
            Err(error) => {
                self.verified_objects().remove(hash);
                return Err(error.into());
            }
        };
        if identity(&bytes) != hash {
            self.verified_objects().remove(hash);
            return Err(RuntimeError::Invalid(format!(
                "corrupt content object {hash}"
            )));
        }
        Ok(bytes)
    }
    /// Content-defined chunks preserve unchanged history across newly appended request snapshots.
    /// Serialization still visits the full provider request; only changed chunks need durable writes.
    pub(crate) fn save(&self, value: &Value) -> Result<Value> {
        self.save_with_dependencies(value, Vec::new())
    }
    pub(crate) fn save_with_dependencies<T: Serialize + ?Sized>(
        &self,
        value: &T,
        dependencies: Vec<String>,
    ) -> Result<Value> {
        self.save_payload(&serde_json::to_vec(value)?, dependencies)
    }
    /// Owning writers may persist this original layout for bounded byte-range reads.
    pub(crate) fn byte_chunk_lengths(bytes: &[u8]) -> Vec<u64> {
        content_chunks(bytes).iter().map(|chunk|chunk.len() as u64).collect()
    }
    pub(crate) fn save_bytes(&self, bytes: &[u8]) -> Result<Value> {
        self.save_payload(bytes, Vec::new())
    }
    fn save_payload(&self, bytes: &[u8], mut dependencies: Vec<String>) -> Result<Value> {
        let _publication = self.begin_publication();
        let _io = self
            .coordination
            .io
            .read()
            .unwrap_or_else(|error| error.into_inner());
        dependencies.sort();
        dependencies.dedup();
        // Dependency identities originate only in typed owning writers, never arbitrary JSON.
        for dependency in &dependencies {
            object_path(&self.root, dependency)?;
        }
        let chunks = content_chunks(bytes)
            .into_iter()
            .map(|chunk| self.put_bytes(chunk))
            .collect::<Result<Vec<_>>>()?;
        let manifest = Manifest {
            version: 2,
            bytes: bytes.len() as u64,
            chunks,
            dependencies,
        };
        let hash = self.put_bytes(&serde_json::to_vec(&manifest)?)?;
        Ok(serde_json::to_value(Reference {
            content_object: hash,
            ..Reference::default()
        })?)
    }
    pub(crate) fn reference(value: &Value) -> Result<Value> {
        Self::payload_reference(&serde_json::to_vec(value)?, Vec::new())
    }
    pub(crate) fn payload_reference(bytes: &[u8], mut dependencies: Vec<String>) -> Result<Value> {
        dependencies.sort();
        dependencies.dedup();
        let manifest = Manifest {
            version: 2,
            bytes: bytes.len() as u64,
            chunks: content_chunks(bytes).into_iter().map(identity).collect(),
            dependencies,
        };
        Ok(serde_json::to_value(Reference {
            content_object: identity(&serde_json::to_vec(&manifest)?),
            ..Reference::default()
        })?)
    }
    pub(crate) fn load(&self, reference: &Value) -> Result<Value> {
        self.load_cancellable(reference, &|| false)
    }
    pub(crate) fn load_cancellable(
        &self,
        reference: &Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Value> {
        Ok(serde_json::from_slice(
            &self.load_bytes(reference, cancelled)?,
        )?)
    }
    pub(crate) fn load_bytes(
        &self,
        reference: &Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Vec<u8>> {
        if cancelled() {
            return Err(RuntimeError::DispatchCancelled);
        }
        let _publication = self.begin_read();
        let _io = self
            .coordination
            .io
            .read()
            .unwrap_or_else(|error| error.into_inner());
        let reference: Reference = serde_json::from_value(reference.clone())?;
        let manifest: Manifest =
            serde_json::from_slice(&self.read_bytes(&reference.content_object)?)?;
        if manifest.version != 2 {
            return Err(RuntimeError::Invalid("unsupported content manifest".into()));
        }
        let mut bytes = Vec::new();
        for hash in manifest.chunks {
            if cancelled() {
                return Err(RuntimeError::DispatchCancelled);
            }
            bytes.extend(self.read_bytes(&hash)?);
        }
        if bytes.len() as u64 != manifest.bytes {
            return Err(RuntimeError::Invalid(
                "content manifest length mismatch".into(),
            ));
        }
        if cancelled() {
            return Err(RuntimeError::DispatchCancelled);
        }
        Ok(bytes)
    }
    pub(crate) fn save_history(
        &self,
        content: &Value,
        provider: &Option<crate::types::ProviderOriginal>,
    ) -> Result<Value> {
        let payload = serde_json::json!({"format":"data", "content": content, "provider": provider});
        self.index_history_text(self.save(&payload)?, &payload)
    }
    pub(crate) fn save_conversation(
        &self,
        item: &crate::execution::ConversationItem,
        provider: &Option<crate::types::ProviderOriginal>,
    ) -> Result<Value> {
        self.save_conversation_with_dependencies(item,provider,Vec::new())
    }
    pub(crate) fn save_conversation_with_dependencies(
        &self,
        item: &crate::execution::ConversationItem,
        provider: &Option<crate::types::ProviderOriginal>,
        dependencies: Vec<String>,
    ) -> Result<Value> {
        self.save_conversation_with_metadata(item, provider, None, dependencies)
    }
    /// Private delivery metadata is kept outside the model-facing conversation body.
    pub(crate) fn save_conversation_with_metadata(
        &self,
        item: &crate::execution::ConversationItem,
        provider: &Option<crate::types::ProviderOriginal>,
        metadata: Option<Value>,
        mut dependencies: Vec<String>,
    ) -> Result<Value> {
        let stored = item.clone().map_media(|media| {
            let stored = self.store_media(media)?;
            dependencies.push(stored.content_ref.content_object.clone());
            Ok::<_, RuntimeError>(stored)
        })?;
        let mut payload = serde_json::json!({"format":"conversation", "content":stored,"provider":provider});
        if let Some(metadata) = metadata { payload["metadata"] = metadata; }
        self.index_history_text(self.save_with_dependencies(&payload, dependencies)?, &payload)
    }
    pub(crate) fn save_user_history(&self, input_id: &str, input: &Value) -> Result<Value> {
        self.save_stored_user_history(&self.store_user_input(input_id, input)?)
    }
    pub(crate) fn load_stored_history_payload(
        &self,
        reference: &Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<(Value, Option<crate::types::ProviderOriginal>)> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Payload {
            format: String,
            content: Value,
            provider: Option<crate::types::ProviderOriginal>,
            #[serde(default, rename = "metadata")]
            _metadata: Option<Value>,
        }
        let payload: Payload =
            serde_json::from_value(self.load_cancellable(reference, cancelled)?)?;
        if !matches!(
            payload.format.as_str(),
            "data" | "conversation" | "user_input"
        ) {
            return Err(RuntimeError::Invalid(
                "unsupported history body format".into(),
            ));
        }
        Ok((payload.content, payload.provider))
    }
    /// A warm legacy view only uses its immutable body identity. Return the body on
    /// the first lookup so a full-window caller need not read it a second time.
    pub(crate) fn history_view_references(
        &self,
        item: &crate::types::HistoryItem,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<(HistoryViewReferences, Option<crate::types::HistoryItem>)> {
        if let Some(index) = item.content.get("history_view") {
            return Ok((serde_json::from_value(index.clone())?, None));
        }
        let hash = item.content.get("content_object").and_then(Value::as_str)
            .ok_or_else(|| RuntimeError::Invalid("history content reference missing".into()))?;
        let mut cache = self.coordination.legacy_history_views.lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(index) = cache.entries.get(hash) {
            return Ok((index.clone(), None));
        }
        drop(cache);
        let loaded = self.load_stored_history_item(item.clone(), cancelled)?;
        let index = HistoryViewReferences::from_content(&loaded.content);
        cache = self.coordination.legacy_history_views.lock().unwrap_or_else(|e| e.into_inner());
        if !cache.entries.contains_key(hash) {
            if cache.entries.len() >= 2048 {
                if let Some(old) = cache.order.pop_front() { cache.entries.remove(&old); }
            }
            cache.entries.insert(hash.into(), index.clone());
            cache.order.push_back(hash.into());
        }
        Ok((index, Some(loaded)))
    }
    pub(crate) fn hydrate_history(
        &self,
        item: crate::types::HistoryItem,
    ) -> Result<crate::types::HistoryItem> {
        self.hydrate_history_cancellable(item, &|| false)
    }
    pub(crate) fn hydrate_history_cancellable(
        &self,
        item: crate::types::HistoryItem,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<crate::types::HistoryItem> {
        self.load_history_item(item, cancelled, false)
    }
    /// Public conversation views retain media holders; only provider history resolves bytes.
    pub(crate) fn load_stored_history_item(
        &self,
        item: crate::types::HistoryItem,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<crate::types::HistoryItem> {
        self.load_history_item(item, cancelled, true)
    }
    fn load_history_item(
        &self,
        mut item: crate::types::HistoryItem,
        cancelled: &dyn Fn() -> bool,
        stored: bool,
    ) -> Result<crate::types::HistoryItem> {
        if cancelled() { return Err(RuntimeError::DispatchCancelled); }
        #[cfg(test)]
        {
            let hook = self.coordination.history_read_hook.lock().unwrap().clone();
            if let Some(hook) = hook {
                hook(&item.id);
            }
        }
        let (content, provider) = if stored {
            self.load_stored_history_payload(&item.content, cancelled)?
        } else {
            self.load_history_payload_cancellable(&item.content, cancelled)?
        };
        item.content = content;
        item.provider = provider;
        Ok(item)
    }
    pub(crate) fn load_history_payload(
        &self,
        reference: &Value,
    ) -> Result<(Value, Option<crate::types::ProviderOriginal>)> {
        self.load_history_payload_cancellable(reference, &|| false)
    }
    pub(crate) fn load_history_payload_cancellable(
        &self,
        reference: &Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<(Value, Option<crate::types::ProviderOriginal>)> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Payload {
            format: String,
            content: Value,
            provider: Option<crate::types::ProviderOriginal>,
            #[serde(default, rename = "metadata")]
            _metadata: Option<Value>,
        }
        let mut payload: Payload =
            serde_json::from_value(self.load_cancellable(reference, cancelled)?)?;
        match payload.format.as_str() {
            "data" => (),
            "conversation" => {
                let item: crate::execution::ConversationItem<crate::output::StoredMedia> =
                    serde_json::from_value(payload.content)?;
                payload.content = serde_json::to_value(
                    item.map_media(|media| self.resolve_media_cancellable(media, cancelled))?,
                )?;
            }
            "user_input" => {
                if let Some(attachments) = payload.content.get_mut("attachments") {
                    let stored: Vec<crate::output::StoredMedia> =
                        serde_json::from_value(attachments.take())?;
                    *attachments = serde_json::to_value(
                        stored
                            .into_iter()
                            .map(|media| self.resolve_media_cancellable(media, cancelled))
                            .collect::<Result<Vec<_>>>()?,
                    )?;
                }
            }
            _ => {
                return Err(RuntimeError::Invalid(
                    "unsupported history body format".into(),
                ));
            }
        }
        Ok((payload.content, payload.provider))
    }
    pub(crate) fn save_originals(
        &self,
        originals: &[crate::types::ProviderOriginal],
    ) -> Result<Vec<crate::types::ProviderOriginal>> {
        originals
            .iter()
            .cloned()
            .map(|mut original| {
                original.item = self.save(&original.item)?;
                Ok(original)
            })
            .collect()
    }
    pub(crate) fn hydrate_originals(
        &self,
        originals: &mut [crate::types::ProviderOriginal],
    ) -> Result<()> {
        for original in originals {
            original.item = self.load(&original.item)?;
        }
        Ok(())
    }
}

/// Validate the current content domain after Catalog upgrades, before recovery or collection.
pub(crate) fn initialize(db: &Connection, _content: &ContentStore) -> Result<()> {
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    let format: i64 = db.query_row(
        "SELECT version FROM runtime_content_format WHERE id=1",
        [],
        |r| r.get(0),
    )?;
    if version != crate::catalog::FORMAT || format != CONTENT_FORMAT {
        return Err(RuntimeError::Invalid(
            "unsupported content format; data was preserved".into(),
        ));
    }
    db.prepare("SELECT input_id,body FROM input_history_content")?;
    Ok(())
}

#[cfg(test)]
#[path = "content_tests.rs"]
mod tests;
