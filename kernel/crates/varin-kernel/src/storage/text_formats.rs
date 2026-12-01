//! A committed file operation owns its encoding evidence. One current choice per
//! root/path survives release of the original operation. Indexed queries select
//! only the evidence needed by a read, a branch publication, or a restore.
use super::*;
use crate::text::Format;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Source {
    workspace: String,
    execution_workspace: String,
    grant: String,
    run: Option<String>,
    epoch: String,
    host: String,
    root: String,
    canonical_root: PathBuf,
}
impl Source {
    fn new(grant: &Grant, root: &FileRoot) -> Self {
        Self {
            workspace: root.owning_workspace_id.clone(),
            execution_workspace: root.execution_workspace_id.clone(),
            grant: grant.grant_id.clone(),
            run: grant.run_id.clone(),
            epoch: grant.kernel_epoch.clone(),
            host: grant.host_id.clone(),
            root: root.root_id.clone(),
            canonical_root: root.canonical_root.clone(),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TextAdmission {
    source: Source,
    branch: Option<String>,
    base_root: Option<String>,
    branch_path: Option<String>,
    policy_root: Option<String>,
    source_mode: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RestoredText {
    grant: String,
    epoch: String,
    format: Format,
    original_format: Option<Format>,
    explicit_encoding: bool,
    branch: Option<String>,
    policy_root: Option<String>,
    source_mode: varin_runtime::SourceMode,
    conversion: Option<super::text_commit::EncodingChange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    admission: Option<TextAdmission>,
}

pub(super) struct RestoreTextMetadata {
    pub safety: Option<Format>,
    pub changed: bool,
    pub intent: Option<RestoredText>,
}

impl RestoreTextMetadata {
    /// Retain the original layout for the durable file-restore operation and
    /// its per-file request hashes. New combined recovery stores RestoredText.
    pub(super) fn legacy_record(&self) -> Value {
        let mut result = json!({"changed":self.changed});
        if let Some(format) = &self.safety {
            result["safety"] = json!(format);
        }
        if let Some(intent) = &self.intent {
            result["target"] = json!(intent.format);
            result["intent"] = Value::Object(intent.legacy_fields());
        }
        result
    }
}

impl RestoredText {
    /// Frozen file-only restoration receipts include this original layout.
    pub(super) fn legacy_fields(&self) -> serde_json::Map<String, Value> {
        let mut fields = serde_json::Map::from_iter([
            ("__textFormat".into(), json!(self.format)),
            ("__nativeGrantId".into(), json!(self.grant)),
            ("__nativeEpoch".into(), json!(self.epoch)),
            ("__textSourceMode".into(), json!(self.source_mode)),
        ]);
        for (key, field) in [
            ("__textSourceFormat", json!(self.original_format)),
            ("__textBranchId", json!(self.branch)),
            ("__textPolicyRoot", json!(self.policy_root)),
            ("__textConversion", json!(self.conversion)),
        ] {
            if !field.is_null() { fields.insert(key.into(), field); }
        }
        fields
    }
}

/// Immutable admission snapshot. Workers compare their actual raw hash before
/// consulting the format; an explicit per-read codec still takes precedence.
#[derive(Clone, Default)]
pub(crate) struct Snapshot(Arc<BTreeMap<String, (String, Format)>>);
impl Snapshot {
    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    /// This only disables an early NUL/binary filter. Actual interpretation still
    /// requires the complete raw-content hash through `format`.
    pub(crate) fn may_be_utf16(&self, path: &str) -> bool {
        self.0
            .get(path)
            .is_some_and(|(_, format)| matches!(format.encoding.as_str(), "utf-16le" | "utf-16be"))
    }
    pub(crate) fn format(&self, path: &str, raw_hash: &str) -> Option<&Format> {
        self.0
            .get(path)
            .filter(|(hash, _)| hash == raw_hash)
            .map(|(_, format)| format)
    }
}

/// Candidate-time metadata passed to the publication worker. Attaching formats
/// to the large result document happens beside body/diff work, never at COMMIT.
#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct WorkingSnapshot(BTreeMap<String, WorkingPath>);
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct WorkingPath {
    base: Option<(String, Format)>,
    child: Option<(String, Format)>,
    #[serde(default)]
    choice_revision: Option<u64>,
}
impl WorkingSnapshot {
    pub(super) fn apply_choice_revisions(
        &self,
        snapshot: &mut BranchSnapshot,
        document: &Value,
    ) -> Result<(), KernelError> {
        for (path, selected) in &self.0 {
            if let (Some(revision), Some((_, format)), Some(actual)) = (
                selected.choice_revision,
                selected.child.as_ref(),
                document["textFormats"][path].get("child"),
            ) {
                if serde_json::to_value(format)? == *actual {
                    let policy = snapshot.policy.get_or_insert_with(|| json!({}));
                    if !policy["choiceRevisions"].is_object() {
                        policy["choiceRevisions"] = json!({});
                    }
                    policy["choiceRevisions"][path] = json!(revision);
                }
            }
        }
        Ok(())
    }
    pub(super) fn attach(
        &self,
        document: &mut Value,
        mut raw_hash: impl FnMut(&str, &str) -> Result<Option<String>, KernelError>,
    ) -> Result<(), KernelError> {
        let mut formats = document["textFormats"]
            .as_object()
            .cloned()
            .unwrap_or_default();
        for (path, selected) in &self.0 {
            let mut pair = formats
                .get(path)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            for (key, state, format) in [
                ("base", "baseStates", &selected.base),
                ("child", "pathStates", &selected.child),
            ] {
                if let Some((hash, format)) = format {
                    let selected = match document[state][path]["objectHash"].as_str() {
                        Some(hash) if !super::file_content::is_range(hash) => Some(hash.to_owned()),
                        _ => raw_hash(if key == "base" { "baseRoot" } else { "root" }, path)?,
                    };
                    if selected.as_deref() == Some(hash.as_str()) {
                        pair.insert(key.into(), serde_json::to_value(format)?);
                    }
                }
            }
            if !pair.is_empty() {
                formats.insert(path.clone(), Value::Object(pair));
            }
        }
        if !formats.is_empty() {
            document["textFormats"] = Value::Object(formats);
        }
        Ok(())
    }
}

/// Public interpretation metadata owned by an immutable branch revision, not by
/// a private result document. No body/blob references are retained here.
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct BranchSnapshot {
    root: String,
    policy: Option<Value>,
    formats: BTreeMap<String, (String, Format)>,
}
impl BranchSnapshot {
    pub(super) fn inherit(
        &self,
        document: &mut Value,
        side: &str,
        mut state: impl FnMut(&str) -> Result<Option<String>, KernelError>,
    ) -> Result<(), KernelError> {
        for (path, (hash, format)) in &self.formats {
            if state(path)?.as_deref() == Some(hash) {
                if !document["textFormats"].is_object() {
                    document["textFormats"] = json!({});
                }
                if !document["textFormats"][path].is_object() {
                    document["textFormats"][path] = json!({});
                }
                document["textFormats"][path][side] = serde_json::to_value(format)?;
            }
        }
        Ok(())
    }
    pub(super) fn published(
        &self,
        root: &str,
        document: &Value,
        mut state: impl FnMut(&str) -> Result<Option<String>, KernelError>,
    ) -> Result<Self, KernelError> {
        let mut result = Self {
            root: root.into(),
            policy: self.policy.clone(),
            formats: BTreeMap::new(),
        };
        if let Some(paths) = document["textFormats"].as_object() {
            for (path, pair) in paths {
                if let (Some(format), Some(hash)) = (pair.get("child"), state(path)?) {
                    let format: Format = serde_json::from_value(format.clone())?;
                    result.policy.get_or_insert_with(|| json!({}));
                    let policy = result.policy.as_mut().unwrap();
                    if !policy["files"].is_object() {
                        policy["files"] = json!({});
                    }
                    policy["files"][path] = json!(format.encoding);
                    result.formats.insert(path.clone(), (hash, format));
                }
            }
        }
        Ok(result)
    }
}
/// Captured under the same native session boundary as namespace and dirty ranges.
#[derive(Clone)]
pub(super) struct CheckpointText {
    baseline: BranchSnapshot,
    original: BranchSnapshot,
    working: WorkingSnapshot,
    sequence: i64,
    receipts: Snapshot,
    receipt_revisions: BTreeMap<String, u64>,
    policy_is_relative: bool,
    pub(super) requested_policy: Option<Value>,
}
impl CheckpointText {
    pub(super) fn set_policy(&mut self, policy: crate::text::Policy) -> Result<(), KernelError> {
        let policy = Storage::normalize_text_policy(&serde_json::to_value(policy)?)?;
        if self.baseline.policy.is_none() {
            self.baseline.policy = Some(policy.clone());
            self.policy_is_relative = true;
        }
        self.requested_policy = Some(policy);
        Ok(())
    }
    pub(super) fn freeze_candidate(&self, candidate: &mut Value) -> Result<(), KernelError> {
        candidate["__textBaseline"] = serde_json::to_value(&self.original)?;
        candidate["__textPrevious"] = serde_json::to_value(&self.baseline)?;
        candidate["__textFormats"] = serde_json::to_value(&self.working)?;
        candidate["__textReceiptSequence"] = json!(self.sequence);
        Ok(())
    }
    pub(super) fn prepare(
        &self,
        storage: &Path,
        original: &str,
        installed: &[(Vec<String>, u32, super::workspace_files::InstalledFile)],
        selected: &str,
        cancel: &AtomicBool,
    ) -> Result<BranchSnapshot, KernelError> {
        let connection = Connection::open_with_flags(
            storage.join("catalog.sqlite"),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let nodes = super::state_tree::ImmutableNodes::default();
        let reader = super::workspace_metadata::Reader {
            connection: &connection,
            cancel,
            nodes: &nodes,
        };
        let mut overrides = BTreeMap::new();
        for (paths, mode, file) in installed {
            for path in paths {
                overrides.insert(path.clone(), file.state(*mode));
            }
        }
        let state = |path: &str| -> Result<PathState, KernelError> {
            overrides
                .get(path)
                .cloned()
                .map(Ok)
                .unwrap_or_else(|| reader.state(original, path))
        };
        let relative = |path: &str| -> Option<String> {
            if selected.is_empty() {
                Some(path.into())
            } else {
                path.strip_prefix(selected)
                    .and_then(|tail| tail.strip_prefix('/'))
                    .map(str::to_owned)
            }
        };
        let raw_hash = |object: &str, length: u64| -> Result<String, KernelError> {
            if !super::file_content::is_range(object) {
                return Ok(object.into());
            }
            let mut file = super::file_content::Reader::open(
                storage,
                object,
                length,
                Arc::new(AtomicBool::new(false)),
            )?;
            let mut hash = Sha256::new();
            let mut buffer = [0u8; 128 * 1024];
            loop {
                if cancel.load(Ordering::Acquire) {
                    return Err(KernelError::Cancelled);
                }
                let count = file.read(&mut buffer)?;
                if count == 0 {
                    break;
                }
                hash.update(&buffer[..count]);
            }
            Ok(format!("sha256-{}", hex::encode(hash.finalize())))
        };
        let mut formats = BTreeMap::new();
        let mut verified_receipts = BTreeMap::new();
        for (path, (hash, format)) in &self.baseline.formats {
            let Some(relative) = relative(path) else {
                continue;
            };
            let PathState::RegularFile {
                object_hash,
                byte_length,
                ..
            } = state(path)?
            else {
                continue;
            };
            let matches = if object_hash == *hash {
                true
            } else {
                match reader.state(&self.baseline.root, path)? {
                    PathState::RegularFile {
                        object_hash: old,
                        byte_length: old_length,
                        ..
                    } if old == *hash => {
                        raw_hash(&old, old_length)? == raw_hash(&object_hash, byte_length)?
                    }
                    _ => false,
                }
            };
            if matches {
                formats.insert(relative, (object_hash, format.clone()));
            }
        }
        for (path, (raw, format)) in self.receipts.0.iter() {
            let Some(relative) = relative(path) else {
                continue;
            };
            if cancel.load(Ordering::Acquire) {
                return Err(KernelError::Cancelled);
            }
            let PathState::RegularFile {
                object_hash,
                byte_length,
                ..
            } = state(path)?
            else {
                continue;
            };
            if raw_hash(&object_hash, byte_length)? == *raw {
                verified_receipts.insert(
                    relative.clone(),
                    self.receipt_revisions.get(path).copied().unwrap_or(0),
                );
                formats.insert(relative, (object_hash, format.clone()));
            }
        }
        let mut policy = self.baseline.policy.clone();
        if !selected.is_empty() && !self.policy_is_relative {
            if let Some(policy) = &mut policy {
                for field in ["files", "choiceRevisions"] {
                    if let Some(values) = policy[field].as_object() {
                        let mut mapped = serde_json::Map::new();
                        let mut ancestor: Option<(usize, Value)> = None;
                        for (path, value) in values {
                            if field == "files"
                                && (path == "./"
                                    || (path.ends_with('/')
                                        && (selected == path.trim_end_matches('/')
                                            || selected.starts_with(path))))
                            {
                                let length = if path == "./" { 0 } else { path.len() };
                                if ancestor
                                    .as_ref()
                                    .is_none_or(|(previous, _)| length > *previous)
                                {
                                    ancestor = Some((length, value.clone()));
                                }
                            } else if let Some(path) = relative(path) {
                                mapped.insert(path, value.clone());
                            }
                        }
                        if let Some((_, value)) = ancestor {
                            mapped.insert("./".into(), value);
                        }
                        policy[field] = Value::Object(mapped);
                    }
                }
                if let Some(root) = policy["root"].as_str() {
                    policy["root"] = json!(format!("{}/{selected}", root.trim_end_matches('/')));
                }
            }
        }
        // Only a newer explicit choice for this captured source/path replaces
        // its baseline. Project defaults and other files remain frozen.
        if !self.policy_is_relative {
            if let (Some(policy), Some(requested)) = (&mut policy, &self.requested_policy) {
                if let Some(revisions) = requested["choiceRevisions"].as_object() {
                    for (path, value) in revisions {
                        let Some(revision) = value.as_u64() else {
                            continue;
                        };
                        if revision > policy["choiceRevisions"][path].as_u64().unwrap_or(0) {
                            if !policy["files"].is_object() {
                                policy["files"] = json!({});
                            }
                            if !policy["choiceRevisions"].is_object() {
                                policy["choiceRevisions"] = json!({});
                            }
                            if let Some(encoding) = requested["files"].get(path) {
                                policy["files"][path] = encoding.clone();
                            } else {
                                policy["files"].as_object_mut().unwrap().remove(path);
                            }
                            policy["choiceRevisions"][path] = json!(revision);
                            if verified_receipts.get(path) != Some(&revision) {
                                formats.remove(path);
                            }
                        }
                    }
                }
            }
        }
        // An uncaptured native source also carries current manual/reset versions
        // in its selected policy. Older same-byte receipts cannot reverse them.
        if let Some(policy) = &policy {
            formats.retain(|path, _| {
                verified_receipts.get(path).is_none_or(|revision| {
                    policy["choiceRevisions"][path].as_u64().unwrap_or(0) <= *revision
                })
            });
        }
        if !formats.is_empty() {
            let policy = policy.get_or_insert_with(|| json!({}));
            if !policy["files"].is_object() {
                policy["files"] = json!({});
            }
            for (path, (_, format)) in &formats {
                policy["files"][path] = json!(format.encoding);
                if let Some(revision) = verified_receipts.get(path) {
                    if !policy["choiceRevisions"].is_object() {
                        policy["choiceRevisions"] = json!({});
                    }
                    policy["choiceRevisions"][path] = json!(revision);
                }
            }
        }
        Ok(BranchSnapshot {
            root: String::new(),
            policy,
            formats,
        })
    }
}

/// The binding is already native-scope relative; only the child selection is
/// projected here. Related-source handoffs must use that source's own capture.
pub(crate) fn scope_text_policy(
    policy: &crate::text::Policy,
    selected: &str,
) -> Result<crate::text::Policy, KernelError> {
    let mut policy = policy.clone();
    if selected.is_empty() {
        return Ok(policy);
    }
    let relative = |path: &str| {
        path.strip_prefix(selected)
            .and_then(|tail| tail.strip_prefix('/'))
            .map(str::to_owned)
    };
    if let Some(files) = policy.files.take() {
        let mut mapped = BTreeMap::new();
        let mut ancestor: Option<(usize, String)> = None;
        for (path, encoding) in files {
            if path == "./"
                || (path.ends_with('/')
                    && (selected == path.trim_end_matches('/') || selected.starts_with(&path)))
            {
                let len = if path == "./" { 0 } else { path.len() };
                if ancestor.as_ref().is_none_or(|(old, _)| len > *old) {
                    ancestor = Some((len, encoding));
                }
            } else if let Some(path) = relative(&path) {
                mapped.insert(path, encoding);
            }
        }
        if let Some((_, encoding)) = ancestor {
            mapped.insert("./".into(), encoding);
        }
        policy.files = Some(mapped);
    }
    if let Some(revisions) = policy.choice_revisions.take() {
        policy.choice_revisions = Some(
            revisions
                .into_iter()
                .filter_map(|(path, revision)| Some((relative(&path)?, revision)))
                .collect(),
        );
    }
    if let Some(root) = &mut policy.root {
        *root = format!("{}/{selected}", root.trim_end_matches('/'));
    }
    Ok(policy)
}

fn branch_text_prefix(branch: &str) -> String {
    format!(
        "branch-text-format-v1:{}:",
        hex::encode(Sha256::digest(branch.as_bytes()))
    )
}
fn branch_text_key(branch: &str, revision: i64) -> String {
    format!("{}{revision}", branch_text_prefix(branch))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Evidence {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    explicit_choice: bool,
    source: Source,
    path: String,
    /// Assigned at the sole owner's commit boundary, never inferred from clocks.
    pub(super) sequence: i64,
    source_hash: Option<String>,
    target_hash: String,
    before: Option<Format>,
    after: Format,
    branch: Option<String>,
    base_root: Option<String>,
    branch_path: String,
    first_branch_source: bool,
    checkpoint: Option<String>,
    first_checkpoint_source: bool,
    policy_root: Option<String>,
    source_mode: Option<String>,
    conversion: Option<Conversion>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Conversion {
    operation_id: String,
    source_encoding: String,
    target_encoding: String,
    choice_revision: u64,
}

const CURRENT_PREFIX: &str = "file-text-format-v1:";
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CurrentFact {
    operation_id: String,
    evidence: Evidence,
}
fn current_key(evidence: &Evidence) -> Result<String, KernelError> {
    Ok(format!(
        "{CURRENT_PREFIX}{}",
        hash_json(&json!([root_key(&evidence.source), evidence.path]))?
    ))
}

type RootKey = (String, String, String, String);
fn root_key(source: &Source) -> RootKey {
    (
        source.workspace.clone(),
        source.execution_workspace.clone(),
        source.host.clone(),
        source.root.clone(),
    )
}

#[derive(Default)]
pub(super) struct Projection {
    pub(super) sequence: i64,
    fixed: std::cell::RefCell<HashMap<(String, i64), BranchSnapshot>>,
}

impl Storage {
    fn current_text_fact(
        &self,
        source: &Source,
        path: &str,
    ) -> Result<Option<CurrentFact>, KernelError> {
        let key = format!(
            "{CURRENT_PREFIX}{}",
            hash_json(&json!([root_key(source), path]))?
        );
        let value: Option<String> = self
            .conn
            .query_row("SELECT value FROM metadata WHERE key=?1", [&key], |r| {
                r.get(0)
            })
            .optional()?;
        let fact = value
            .map(|body| serde_json::from_str::<CurrentFact>(&body))
            .transpose()?;
        if let Some(fact) = &fact {
            if root_key(&fact.evidence.source) != root_key(source) || fact.evidence.path != path {
                return Err(KernelError::Storage(
                    "Current text format identity is corrupt".into(),
                ));
            }
        }
        Ok(fact)
    }

    /// SQLite supplies the original retained operation or its surviving current fact.
    /// The caller selects the scope and ordering; only those receipts are decoded.
    fn visit_text_evidence(
        &self,
        sql: &str,
        args: impl rusqlite::Params,
        mut visit: impl FnMut(Evidence),
    ) -> Result<(), KernelError> {
        let mut stmt = self.conn.prepare_cached(sql)?;
        let mut rows = stmt.query(args)?;
        while let Some(row) = rows.next()? {
            let body = row
                .get_ref(0)?
                .as_str()
                .map_err(|_| KernelError::Storage("Invalid text receipt evidence".into()))?;
            visit(serde_json::from_str(body)?);
        }
        Ok(())
    }

    fn one_text_evidence(
        &self,
        sql: &str,
        args: impl rusqlite::Params,
    ) -> Result<Option<Evidence>, KernelError> {
        let mut evidence = None;
        self.visit_text_evidence(sql, args, |entry| evidence = Some(entry))?;
        Ok(evidence)
    }

    fn latest_path_evidence(
        &self,
        source: &Source,
        path: &str,
    ) -> Result<Option<Evidence>, KernelError> {
        self.one_text_evidence("SELECT evidence FROM file_text_history WHERE root=?1 AND workspace=?2 AND path=?3
            AND json_extract(evidence,'$.source.executionWorkspace')=?4 AND json_extract(evidence,'$.source.host')=?5
            ORDER BY sequence DESC LIMIT 1", params![source.root,source.workspace,path,source.execution_workspace,source.host])
    }

    pub(super) fn text_format_for_path(
        &self,
        grant: &Grant,
        root: &FileRoot,
        path: &str,
    ) -> Result<Snapshot, KernelError> {
        if self.text_formats.sequence == 0 {
            return Ok(Snapshot::default());
        }
        let source = Source::new(grant, root);
        let current = self.current_text_fact(&source, path)?;
        let entry = if let Some(fact) = current {
            let e = fact.evidence;
            (e.source == source
                || e.explicit_choice
                    && root.native.is_none()
                    && e.source_mode.as_deref() == Some("live_root")
                    && e.source.canonical_root == source.canonical_root)
                .then_some(e)
        } else {
            self.latest_path_evidence(&source, path)?
                .filter(|e| e.source == source)
        };
        Ok(Snapshot(Arc::new(
            entry
                .into_iter()
                .map(|e| (e.path, (e.target_hash, e.after)))
                .collect(),
        )))
    }

    pub(crate) fn text_format_receipts(
        &self,
        grant: &Grant,
        root_id: &str,
    ) -> Result<Snapshot, KernelError> {
        let source = Source::new(grant, &self.admitted_file_root(root_id, grant)?);
        let mut paths = BTreeMap::new();
        self.visit_text_evidence("SELECT evidence FROM (
            SELECT evidence, row_number() OVER (PARTITION BY path ORDER BY sequence DESC) AS rank
            FROM file_text_history WHERE root=?1 AND workspace=?2 AND json_extract(evidence,'$.source.host')=?3
              AND json_extract(evidence,'$.source.executionWorkspace')=?4) WHERE rank=1",
            params![root_id,source.workspace,source.host,source.execution_workspace], |e| {
            if e.source==source { paths.insert(e.path,(e.target_hash,e.after)); }
        })?;
        Ok(Snapshot(Arc::new(paths)))
    }

    /// A new Run may consume the interpretation frozen with this exact
    /// published result, never a materialized copy's later receipt. Raw ranges
    /// remain exact object references; they are not aliases of content digests.
    pub(crate) fn text_format_receipts_for_fixed(
        &self,
        grant: &Grant,
        branch: &str,
        revision: i64,
        root: &str,
    ) -> Result<Snapshot, KernelError> {
        let workspace: Option<String> = self
            .conn
            .query_row(
                "SELECT workspace_id FROM branches WHERE branch_id=?1",
                [branch],
                |row| row.get(0),
            )
            .optional()?;
        let Some(workspace) = workspace else {
            return Ok(Snapshot::default());
        };
        if grant.owning_workspace.as_deref() != Some(workspace.as_str())
            && !grant.capabilities.contains("storage.admin")
        {
            return Err(KernelError::Authorization(
                "Fixed text interpretation belongs to another workspace".into(),
            ));
        }
        let actual: Option<String> = self
            .conn
            .query_row(
                "SELECT root_hash FROM revisions WHERE branch_id=?1 AND revision=?2",
                params![branch, revision],
                |row| row.get(0),
            )
            .optional()?;
        if actual.as_deref() != Some(root) {
            return Ok(Snapshot::default());
        }
        let selected = self.branch_text_snapshot(branch, revision, root)?;
        Ok(Snapshot(Arc::new(selected.formats)))
    }

    pub(super) fn checkpoint_text_snapshot(
        &self,
        grant: &Grant,
        branch: &str,
        head: &BranchRow,
    ) -> Result<CheckpointText, KernelError> {
        let root: String = self.conn.query_row(
            "SELECT root_hash FROM revisions WHERE branch_id=?1 AND revision=?2",
            params![branch, head.head_revision],
            |row| row.get(0),
        )?;
        let sequence = self.text_receipt_sequence();
        let working = self.working_text_snapshot(
            &head.workspace_id,
            branch,
            &head.base_root,
            Some(sequence),
            grant,
        )?;
        let mut receipts = BTreeMap::new();
        let mut receipt_revisions = BTreeMap::new();
        self.visit_text_evidence("SELECT evidence FROM file_text_history WHERE workspace=?1 AND branch=?2 AND sequence<=?3
            AND json_extract(evidence,'$.baseRoot')=?4 AND json_extract(evidence,'$.sourceMode')='native_workspace' ORDER BY sequence",
            params![head.workspace_id,branch,sequence,head.base_root], |e| {
            receipt_revisions.insert(e.branch_path.clone(), e.conversion.as_ref().map_or(0,|c|c.choice_revision));
            receipts.insert(e.branch_path,(e.target_hash,e.after));
        })?;
        Ok(CheckpointText {
            baseline: self.branch_text_snapshot(branch, head.head_revision, &root)?,
            original: self.branch_text_snapshot(branch, 0, &head.base_root)?,
            working,
            sequence,
            receipts: Snapshot(Arc::new(receipts)),
            receipt_revisions,
            policy_is_relative: false,
            requested_policy: None,
        })
    }
    pub(super) fn commit_checkpoint_text_snapshot(
        &self,
        branch: &str,
        root: &str,
        snapshot: &BranchSnapshot,
    ) -> Result<(), KernelError> {
        let mut snapshot = snapshot.clone();
        snapshot.root = root.into();
        self.persist_branch_text_snapshot(branch, 0, &snapshot)
    }
    pub(super) fn normalize_text_policy(value: &Value) -> Result<Value, KernelError> {
        let policy: crate::text::Policy = serde_json::from_value(value.clone())?;
        let mut value = serde_json::to_value(policy)?;
        value
            .as_object_mut()
            .expect("policy object")
            .retain(|_, value| !value.is_null());
        Ok(value)
    }
    pub(super) fn branch_text_snapshot(
        &self,
        branch: &str,
        revision: i64,
        root: &str,
    ) -> Result<BranchSnapshot, KernelError> {
        let key = (branch.to_owned(), revision);
        if let Some(snapshot) = self.text_formats.fixed.borrow().get(&key) {
            return Ok(if snapshot.root == root {
                snapshot.clone()
            } else {
                BranchSnapshot::default()
            });
        }
        let value: Option<String> = self
            .conn
            .query_row(
                "SELECT value FROM metadata WHERE key=?1",
                [branch_text_key(branch, revision)],
                |row| row.get(0),
            )
            .optional()?;
        let snapshot: BranchSnapshot = value
            .map(|value| serde_json::from_str(&value))
            .transpose()?
            .unwrap_or_default();
        if snapshot.root != root {
            return Ok(BranchSnapshot::default());
        }
        self.text_formats
            .fixed
            .borrow_mut()
            .insert(key, snapshot.clone());
        Ok(snapshot)
    }
    pub(super) fn persist_branch_text_snapshot(
        &self,
        branch: &str,
        revision: i64,
        snapshot: &BranchSnapshot,
    ) -> Result<(), KernelError> {
        self.conn.execute(
            "INSERT OR REPLACE INTO metadata(key,value) VALUES(?1,?2)",
            params![
                branch_text_key(branch, revision),
                serde_json::to_string(snapshot)?
            ],
        )?;
        // Clearing is safe even if the containing transaction rolls back.
        self.text_formats
            .fixed
            .borrow_mut()
            .remove(&(branch.into(), revision));
        Ok(())
    }
    pub(super) fn release_branch_text_snapshots(&self, branch: &str) -> Result<(), KernelError> {
        let prefix = branch_text_prefix(branch);
        self.conn.execute(
            "DELETE FROM metadata WHERE key>=?1 AND key<?2",
            params![prefix, format!("{prefix}~")],
        )?;
        self.clear_fixed_text_snapshots();
        Ok(())
    }
    pub(super) fn branch_text_policy(
        &self,
        branch: &str,
        revision: i64,
        root: &str,
        scopes: Option<&[String]>,
    ) -> Result<Option<Value>, KernelError> {
        let mut policy = self.branch_text_snapshot(branch, revision, root)?.policy;
        if let (Some(policy), Some(scopes)) = (&mut policy, scopes) {
            for field in ["files", "choiceRevisions"] {
                if let Some(files) = policy.get_mut(field).and_then(Value::as_object_mut) {
                    files.retain(|path, _| {
                        if path == "./" {
                            return true;
                        }
                        let directory = path.ends_with('/');
                        let path = path.trim_end_matches('/');
                        crate::authority::path_allowed_scopes(scopes, path)
                            || (directory
                                && crate::authority::path_metadata_allowed_scopes(scopes, path))
                    });
                }
            }
        }
        Ok(policy)
    }
    /// Called only after the original branch source/root and content ownership
    /// have been admitted. A naked root hash never selects another branch's policy.
    pub(super) fn capture_branch_text_snapshot(
        &self,
        branch: &str,
        root: &str,
        source: Option<&str>,
        explicit: Option<&Value>,
    ) -> Result<(), KernelError> {
        let mut snapshot = if let Some(reference) = source {
            let selected: Option<(String, i64, String)> =
                if let Some(pin) = reference.strip_prefix("pin:") {
                    self.conn
                        .query_row(
                            "SELECT branch_id,revision,root_hash FROM pins WHERE pin_id=?1",
                            [pin],
                            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                        )
                        .optional()?
                } else if let Some((branch, revision)) = reference.rsplit_once('@') {
                    let revision = revision.parse::<i64>().map_err(|_| {
                        KernelError::Operation("Invalid text source revision".into())
                    })?;
                    let selected = self
                        .conn
                        .query_row(
                            "SELECT root_hash FROM revisions WHERE branch_id=?1 AND revision=?2",
                            params![branch, revision],
                            |row| row.get::<_, String>(0),
                        )
                        .optional()?;
                    selected.map(|root| (branch.into(), revision, root))
                } else {
                    None
                };
            match selected {
                Some((branch, revision, root)) => {
                    self.branch_text_snapshot(&branch, revision, &root)?
                }
                None => BranchSnapshot::default(),
            }
        } else {
            BranchSnapshot::default()
        };
        let mut retained = BTreeMap::new();
        for (path, (hash, format)) in snapshot.formats {
            if self
                .root_get(root, &path)?
                .and_then(|state| state.object_hash().map(str::to_owned))
                .as_deref()
                == Some(&hash)
            {
                retained.insert(path, (hash, format));
            }
        }
        snapshot.formats = retained;
        if let Some(policy) = explicit {
            snapshot.policy = Some(Self::normalize_text_policy(policy)?);
        }
        snapshot.root = root.into();
        if snapshot.policy.is_some() || !snapshot.formats.is_empty() {
            self.persist_branch_text_snapshot(branch, 0, &snapshot)?;
        }
        Ok(())
    }

    /// Metadata candidates only. Callers must independently read the current raw
    /// version and compare rawHash before changing a project preference.
    pub(super) fn file_text_conversions(
        &self,
        params: &Value,
        grant: &Grant,
    ) -> Result<Value, KernelError> {
        require_capability(grant, "file.text.conversions")?;
        let root_id = params["rootId"]
            .as_str()
            .ok_or_else(|| KernelError::Operation("rootId is required".into()))?;
        let root = self.admitted_file_root(root_id, grant)?;
        if params["workspaceId"].as_str() != Some(root.owning_workspace_id.as_str()) {
            return Err(KernelError::Authorization(
                "Text conversion query workspace differs from its root".into(),
            ));
        }
        let source = Source::new(grant, &root);
        let cursor = params["cursor"].as_str().unwrap_or("");
        let size = params["pageSize"].as_u64().unwrap_or(128).clamp(1, 512) as usize;
        let requested = params["path"]
            .as_str()
            .map(|path| {
                super::file_resources::normalized_relative_path(path, false).map(|(path, _)| path)
            })
            .transpose()?;
        let selector = if requested.is_some() {
            "path=?5"
        } else {
            "path>?5"
        };
        let sql = format!("SELECT path,operation,evidence FROM file_text_current WHERE root=?1 AND workspace=?2
            AND json_extract(evidence,'$.source.host')=?3 AND json_extract(evidence,'$.source.executionWorkspace')=?4 AND {selector}
            ORDER BY path LIMIT ?6");
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let mut rows = stmt.query(params![
            source.root,
            source.workspace,
            source.host,
            source.execution_workspace,
            requested.as_deref().unwrap_or(cursor),
            size as i64 + 1
        ])?;
        let mut conversions = Vec::new();
        let mut next_cursor = None;
        let mut last_path = None;
        let mut examined = 0;
        while let Some(row) = rows.next()? {
            if examined == size {
                next_cursor = last_path;
                break;
            }
            examined += 1;
            let path: String = row.get(0)?;
            last_path = Some(path.clone());
            if !path_allowed(grant, &path) {
                continue;
            }
            let operation: String = row.get(1)?;
            let receipt: Evidence = serde_json::from_str(&row.get::<_, String>(2)?)?;
            let Some(conversion) = &receipt.conversion else {
                continue;
            };
            // Logical native roots retain branch/scope identity across mount
            // generations; physical roots must retain the canonical directory.
            let same_root = if let Some((branch, _, _)) = self.native_file_roots.get(root_id) {
                receipt.branch.as_deref() == Some(branch.as_str())
            } else {
                receipt.source.canonical_root == root.canonical_root
            };
            if !same_root {
                continue;
            }
            conversions.push(json!({"operationId":operation,"conversionOperationId":conversion.operation_id,
                "path":path,"rawHash":receipt.target_hash,"sourceEncoding":conversion.source_encoding,"targetEncoding":conversion.target_encoding,
                "choiceRevision":conversion.choice_revision,"runId":receipt.source.run,"policyRoot":receipt.policy_root,
                "canonicalRoot":root.canonical_root,"originalCanonicalRoot":receipt.source.canonical_root,"sourceMode":receipt.source_mode}));
        }
        Ok(json!({"conversions":conversions,"nextCursor":next_cursor}))
    }

    pub(super) fn clear_fixed_text_snapshots(&self) {
        self.text_formats.fixed.borrow_mut().clear();
    }

    pub(super) fn delete_branch_text_facts(&self, branch: &str) -> Result<(), KernelError> {
        self.conn.execute("DELETE FROM metadata WHERE key IN (SELECT fact_key FROM file_text_current WHERE branch=?1)", [branch])?;
        Ok(())
    }

    pub(super) fn delete_directory_text_facts(
        &self,
        workspace: &str,
        directory: &Path,
    ) -> Result<(), KernelError> {
        let mut stmt = self.conn.prepare("SELECT fact_key,json_extract(evidence,'$.source.canonicalRoot') FROM file_text_current WHERE workspace=?1")?;
        let rows = stmt.query_map([workspace], |r| {
            Ok((
                r.get::<_, String>(0)?,
                PathBuf::from(r.get::<_, String>(1)?),
            ))
        })?;
        let mut keys = Vec::new();
        for row in rows {
            let (key, root) = row?;
            if root.starts_with(directory) {
                keys.push(key);
            }
        }
        for key in keys {
            self.conn
                .execute("DELETE FROM metadata WHERE key=?1", [key])?;
        }
        Ok(())
    }

    pub(super) fn freeze_candidate_text_formats(
        &self,
        candidate: &mut Value,
    ) -> Result<(), KernelError> {
        let field = |name: &str| {
            candidate[name].as_str().ok_or_else(|| {
                KernelError::Storage(format!("Text format candidate omitted {name}"))
            })
        };
        let owner = self.load_grant(field("ownerGrantId")?)?;
        let selected = self.working_text_snapshot(
            field("workspaceId")?,
            field("branchId")?,
            field("baseRoot")?,
            Some(self.text_receipt_sequence()),
            &owner,
        )?;
        let branch = self.branch(field("branchId")?)?;
        let previous_root: String = self.conn.query_row(
            "SELECT root_hash FROM revisions WHERE branch_id=?1 AND revision=?2",
            params![field("branchId")?, branch.head_revision],
            |row| row.get(0),
        )?;
        let baseline = self.branch_text_snapshot(field("branchId")?, 0, &branch.base_root)?;
        let previous =
            self.branch_text_snapshot(field("branchId")?, branch.head_revision, &previous_root)?;
        candidate["__textBaseline"] = serde_json::to_value(baseline)?;
        candidate["__textPrevious"] = serde_json::to_value(previous)?;
        candidate["__textFormats"] = serde_json::to_value(selected)?;
        candidate["__textReceiptSequence"] = json!(self.text_receipt_sequence());
        Ok(())
    }

    pub(super) fn text_receipt_sequence(&self) -> i64 {
        self.text_formats.sequence
    }

    pub(super) fn admit_text_receipt(&self, intent: &mut Value) -> Result<(), KernelError> {
        let text = super::text_commit::Journal::of(intent);
        if text.format().is_null() {
            return Ok(());
        }
        let field = |name: &str| {
            intent[name]
                .as_str()
                .ok_or_else(|| KernelError::Storage(format!("Text intent omitted {name}")))
        };
        if text.choice() == &false && self.text_formats.sequence == 0 {
            return Ok(());
        }
        let grant = self.load_grant(
            text.grant()
                .as_str()
                .ok_or_else(|| KernelError::Storage("Text intent omitted its grant".into()))?,
        )?;
        let root = self.admitted_file_root(field("rootId")?, &grant)?;
        if field("workspaceId")? != root.owning_workspace_id
            || text.epoch().as_str() != Some(&grant.kernel_epoch)
        {
            return Err(KernelError::Authorization(
                "Text receipt source differs from its original grant".into(),
            ));
        }
        let source = Source::new(&grant, &root);
        // Keep explicit format choices as the bytes evolve; ordinary codec detection is reproducible.
        if text.choice() == &false {
            let previous = self.current_text_fact(&source, field("path")?)?;
            if !previous
                .is_some_and(|f| f.evidence.explicit_choice || f.evidence.conversion.is_some())
            {
                return Ok(());
            }
        }
        let branch = text.branch().as_str().map(str::to_owned).or_else(|| {
            self.native_file_roots
                .get(&root.root_id)
                .map(|(branch, _, _)| branch.clone())
        });
        let base_root = branch
            .as_deref()
            .map(|branch| {
                let selected = self.branch(branch)?;
                if selected.workspace_id != source.workspace {
                    return Err(KernelError::Authorization(
                        "Text receipt branch belongs to another workspace".into(),
                    ));
                }
                Ok(selected.base_root)
            })
            .transpose()?;
        let path = field("path")?;
        let branch_path = intent["__textBranchPath"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| {
                match self
                    .native_file_roots
                    .get(&root.root_id)
                    .map(|(_, _, scope)| scope.as_str())
                    .filter(|scope| !scope.is_empty())
                {
                    Some(scope) => format!("{scope}/{path}"),
                    None => path.to_owned(),
                }
            });
        let admission = serde_json::to_value(TextAdmission {
            source,
            branch,
            base_root,
            branch_path: Some(branch_path),
            policy_root: text.policy_root().as_str().map(str::to_owned),
            source_mode: text.source_mode().as_str().map(str::to_owned),
        })?;
        if let Some(text) = intent.get_mut("textMutation") {
            text["admission"] = admission;
        } else if let Some(text) = intent.get_mut("restoredText") {
            text["admission"] = admission;
        } else {
            intent["__textAdmission"] = admission;
        }
        Ok(())
    }

    /// Three indexed maxima also cover released operations retained only by a current
    /// choice or an already frozen publication candidate.
    pub(super) fn load_text_sequence(&mut self) -> Result<(), KernelError> {
        self.text_formats.sequence=self.conn.query_row("SELECT max(
            coalesce((SELECT max(coalesce(json_extract(result_json,'$.provenance.evidence.sequence'),json_extract(result_json,'$.__textReceipt.sequence')))
                FROM operations INDEXED BY text_receipt_sequence WHERE kind='file.apply' AND state='committed'
                AND coalesce(json_type(result_json,'$.provenance.evidence'),json_type(result_json,'$.__textReceipt'))='object'),0),
            coalesce((SELECT max(json_extract(value,'$.evidence.sequence')) FROM metadata INDEXED BY text_fact_sequence WHERE key GLOB 'file-text-format-v1:*'),0),
            coalesce((SELECT max(json_extract(result_json,'$.__textReceiptSequence')) FROM operations INDEXED BY text_candidate_sequence WHERE kind='working.result.prepare' AND state='committed'),0))",[],|r|r.get(0))?;
        Ok(())
    }

    /// Prepare evidence while the original intent is available. It is committed
    /// in that operation's receipt together with the current per-path fact.
    pub(super) fn text_receipt_evidence(
        &self,
        operation: &str,
        intent: &Value,
        result: &Value,
    ) -> Result<Option<Evidence>, KernelError> {
        let text = super::text_commit::Journal::of(intent);
        if result["status"] != "applied" || text.format().is_null() {
            return Ok(None);
        }
        let field = |name: &str| {
            intent[name]
                .as_str()
                .ok_or_else(|| KernelError::Storage(format!("Text intent omitted {name}")))
        };
        // The admission belongs to the original intent. Finishing a dispatched
        // effect does not re-admit a root that may now be closing or revoked.
        let Some(admission) = intent["textMutation"]
            .get("admission")
            .or_else(|| intent["restoredText"].get("admission"))
            .or_else(|| intent.get("__textAdmission"))
        else {
            return Ok(None);
        };
        let TextAdmission { source, branch, base_root, branch_path, policy_root, source_mode } =
            TextAdmission::deserialize(admission)?;
        let path = field("path")?.to_owned();
        let expected: Value = serde_json::from_str(field("expectedJson")?)?;
        let state: Value = serde_json::from_str(
            result["stateJson"]
                .as_str()
                .ok_or_else(|| KernelError::Storage("Text outcome omitted file state".into()))?,
        )?;
        let Some(target_hash) = state["objectHash"].as_str() else {
            return Ok(None);
        };
        let branch_path = branch_path.unwrap_or_else(|| path.clone());
        let first_branch_source = if let (Some(branch), Some(base_root)) = (&branch, &base_root) {
            let mut statement = self.conn.prepare_cached(
                "SELECT json_extract(evidence,'$.source') FROM file_text_history
                 WHERE workspace=?1 AND branch=?2 AND root=?3 AND json_extract(evidence,'$.baseRoot')=?4
                   AND json_extract(evidence,'$.branchPath')=?5 AND json_extract(evidence,'$.source.grant')=?6")?;
            let mut rows = statement.query(params![source.workspace,branch,source.root,base_root,branch_path,source.grant])?;
            let mut first = true;
            while let Some(row) = rows.next()? {
                if serde_json::from_str::<Source>(&row.get::<_, String>(0)?)? == source {
                    first = false;
                    break;
                }
            }
            first
        } else {
            false
        };
        let checkpoint = text.turn()["checkpointId"].as_str().map(str::to_owned);
        let first_checkpoint_source = match &checkpoint {
            Some(checkpoint) => self.conn.query_row("SELECT mutation_id=?4 AND after_json IS NULL FROM recovery_changes WHERE workspace_id=?1 AND checkpoint_id=?2 AND path=?3", params![source.workspace, checkpoint, path, operation], |row| row.get::<_, bool>(0)).optional()?.unwrap_or(false),
            None => false,
        };
        let before: Option<Format> = Some(text.original_format())
            .filter(|value| !value.is_null())
            .map(|value| serde_json::from_value(value.clone()))
            .transpose()?;
        let after: Format = serde_json::from_value(text.format().clone())?;
        let source_hash = expected["objectHash"].as_str().map(str::to_owned);
        let conversion = if let Some(choice) = text.conversion().as_object() {
            if choice["rawHash"].as_str() != Some(target_hash)
                || choice["targetEncoding"].as_str() != Some(after.encoding.as_str())
                || choice["sourceEncoding"].as_str()
                    != before.as_ref().map(|format| format.encoding.as_str())
            {
                return Err(KernelError::Storage(
                    "Text conversion choice differs from the committed bytes or codec".into(),
                ));
            }
            Some(Conversion {
                operation_id: operation.into(),
                source_encoding: choice["sourceEncoding"].as_str().unwrap().into(),
                target_encoding: after.encoding.clone(),
                choice_revision: choice["choiceRevision"].as_u64().unwrap_or(0),
            })
        } else {
            // A later edit may retain an explicit choice only through an exact
            // before/after raw-state chain in the same original source scope.
            self.latest_path_evidence(&source, &path)?
                .filter(|e| e.source == source)
                .filter(|prior| {
                    source_hash.as_deref() == Some(prior.target_hash.as_str())
                        && prior.after.encoding == after.encoding
                        && prior.policy_root == policy_root
                        && prior.source_mode == source_mode
                })
                .and_then(|prior| prior.conversion.clone())
        };
        let explicit_choice = text.choice() == &true
            || text.tool() == "file_restore"
            || self.current_text_fact(&source, &path)?.is_some_and(|fact| {
                fact.evidence.explicit_choice
                    && source_hash.as_deref() == Some(&fact.evidence.target_hash)
                    && after.encoding == fact.evidence.after.encoding
            });
        Ok(Some(Evidence {
            explicit_choice,
            source,
            path,
            sequence: self
                .text_formats
                .sequence
                .checked_add(1)
                .ok_or_else(|| KernelError::Storage("Text receipt sequence overflow".into()))?,
            source_hash,
            target_hash: target_hash.into(),
            before,
            after,
            branch,
            base_root,
            branch_path,
            first_branch_source,
            checkpoint,
            first_checkpoint_source,
            policy_root,
            source_mode,
            conversion,
        }))
    }
    pub(super) fn persist_current_text_format(
        &self,
        operation: &str,
        evidence: Option<Evidence>,
    ) -> Result<(), KernelError> {
        if let Some(evidence) = evidence {
            let key = current_key(&evidence)?;
            let fact = CurrentFact {
                operation_id: operation.into(),
                evidence,
            };
            self.conn.execute("INSERT INTO metadata(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![key,serde_json::to_string(&fact)?])?;
        }
        Ok(())
    }
    fn working_text_snapshot(
        &self,
        workspace: &str,
        branch: &str,
        base_root: &str,
        sequence: Option<i64>,
        owner: &Grant,
    ) -> Result<WorkingSnapshot, KernelError> {
        let Some(sequence) = sequence else {
            return Ok(WorkingSnapshot::default());
        };
        let mut selected = BTreeMap::<String, WorkingPath>::new();
        let mut first_sources = BTreeSet::new();
        self.visit_text_evidence("SELECT evidence FROM file_text_history WHERE workspace=?1 AND branch=?2 AND sequence<=?3
            AND json_extract(evidence,'$.baseRoot')=?4 ORDER BY sequence",params![workspace,branch,sequence,base_root],|e| {
            if e.source_mode.as_deref()!=Some("native_workspace") && !(e.source.run==owner.run_id && e.source.host==owner.host_id
                && owner.execution_workspace.as_ref().or(owner.owning_workspace.as_ref())==Some(&e.source.execution_workspace)) { return; }
            let first=e.first_branch_source && first_sources.insert(e.branch_path.clone());
            let path=selected.entry(e.branch_path).or_insert(WorkingPath{base:None,child:None,choice_revision:None});
            if first { path.base=e.source_hash.zip(e.before); }
            path.child=Some((e.target_hash,e.after));
            path.choice_revision=e.conversion.map(|c|c.choice_revision);
        })?;
        Ok(WorkingSnapshot(selected))
    }

    /// A restore uses exact point metadata for its target and the current
    /// admitted root's hash-matched fact for its safety image. Neither is part
    /// of RecoveryState equality or a guessed hash-global interpretation.
    pub(super) fn restore_text_metadata(
        &self,
        grant: &Grant,
        root: &str,
        path: &str,
        safety: &Value,
        target: &Value,
        target_format: Option<&Value>,
        mode: varin_runtime::SourceMode,
    ) -> Result<RestoreTextMetadata, KernelError> {
        let root = self.admitted_file_root(root, grant)?;
        let source = Source::new(grant, &root);
        let fact = self.current_text_fact(&source, path)?;
        let current = fact.as_ref().map(|f| &f.evidence).filter(|fact| {
            (fact.source.canonical_root == root.canonical_root || root.native.is_some())
                && safety["objectHash"].as_str() == Some(fact.target_hash.as_str())
        });
        let safety = current.map(|current| current.after.clone());
        let Some((target_format, hash)) = target_format.zip(target["objectHash"].as_str()) else {
            return Ok(RestoreTextMetadata { safety, changed: false, intent: None });
        };
        let target_format: Format = serde_json::from_value(target_format.clone())?;
        let changed = current.is_none_or(|current| {
            current.after.encoding != target_format.encoding || current.after.bom != target_format.bom
                || current.after.line_ending != target_format.line_ending
                || current.after.default_line_ending != target_format.default_line_ending
        });
        let conversion = current.filter(|current| current.after.encoding != target_format.encoding).map(|current| {
            super::text_commit::EncodingChange {
                source_encoding: current.after.encoding.clone(),
                target_encoding: target_format.encoding.clone(),
                raw_hash: hash.to_owned(),
                choice_revision: current.conversion.as_ref().map(|choice| choice.choice_revision).unwrap_or(0),
            }
        });
        let intent = RestoredText {
            grant: grant.grant_id.clone(), epoch: grant.kernel_epoch.clone(), format: target_format,
            original_format: safety.clone(), explicit_encoding: true,
            branch: current.and_then(|current| current.branch.clone()),
            policy_root: current.and_then(|current| current.policy_root.clone()),
            source_mode: mode, conversion, admission: None,
        };
        Ok(RestoreTextMetadata { safety, changed, intent: Some(intent) })
    }

    pub(super) fn enrich_recovery_text_formats(
        &self,
        change: &mut Value,
    ) -> Result<(), KernelError> {
        let (Some(workspace), Some(checkpoint), Some(path), Some(operation)) = (
            change["workspaceId"].as_str(),
            change["checkpointId"].as_str(),
            change["path"].as_str(),
            change["mutationId"].as_str(),
        ) else {
            return Ok(());
        };
        let first=self.one_text_evidence("SELECT evidence FROM file_text_history WHERE checkpoint=?1 AND workspace=?2 AND path=?3
            AND json_extract(evidence,'$.firstCheckpointSource')=1 ORDER BY sequence LIMIT 1",params![checkpoint,workspace,path])?;
        let before = first
            .as_ref()
            .filter(|first| {
                first
                    .source_hash
                    .as_deref()
                    .is_some_and(|hash| change["before"]["objectHash"].as_str() == Some(hash))
            })
            .and_then(|first| first.before.as_ref())
            .map(serde_json::to_value)
            .transpose()?;
        let last=self.one_text_evidence("SELECT evidence FROM file_text_history WHERE operation=?1 AND checkpoint=?2 AND workspace=?3 AND path=?4
            ORDER BY sequence DESC LIMIT 1",params![operation,checkpoint,workspace,path])?;
        let after = last
            .as_ref()
            .filter(|last| {
                last.source.workspace == workspace
                    && last.path == path
                    && last.checkpoint.as_deref() == Some(checkpoint)
                    && change["after"]["objectHash"].as_str() == Some(&last.target_hash)
            })
            .map(|last| serde_json::to_value(&last.after))
            .transpose()?;
        if let Some(format) = before {
            change["beforeFormat"] = format;
        }
        if let Some(format) = after {
            change["afterFormat"] = format;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::file_mutations::{FileWriteArgs, TextMutation, read_version};
    use varin_runtime::catalog::journal::JournalAnchor;

    struct Fixture {
        storage: Storage,
        directory: PathBuf,
        root: String,
        grant: Grant,
    }
    impl Fixture {
        fn new() -> Self {
            let directory = std::env::temp_dir().join(format!("text-receipts-{}", Uuid::new_v4()));
            fs::create_dir_all(directory.join("files")).unwrap();
            let mut storage = Storage::open(&directory.join("store"), "host").unwrap();
            storage.issue_grant(&json!({"grantId":"actor","hostGeneration":"generation","owningWorkspace":"workspace",
                "executionWorkspace":"workspace","threadId":"thread","runId":"run","pathScopes":[""],
                "capabilities":["storage.read","storage.write","recovery"]}),"host","generation",&storage.root.to_string_lossy().to_string(),"epoch").unwrap();
            let grant = storage.load_grant("actor").unwrap();
            let root = storage.file_root_register(&json!({"workspaceId":"workspace","executionWorkspaceId":"workspace","canonicalRoot":directory.join("files")}), &grant).unwrap()["rootId"].as_str().unwrap().to_owned();
            Self {
                storage,
                directory,
                root,
                grant,
            }
        }
        fn invoke(&mut self, method: &str, value: Value) -> Value {
            self.invoke_as("actor", method, value)
        }
        fn invoke_as(&mut self, actor: &str, method: &str, value: Value) -> Value {
            let (grant, params) = self
                .storage
                .authorize(Some(actor), "epoch", "host", "generation", method, &value)
                .unwrap();
            self.storage
                .dispatch(method, &params, Some(actor), &grant)
                .unwrap()
        }
        fn compute_read(
            &mut self,
            actor: &str,
            branch: &str,
            revision: i64,
            encoding: Option<&str>,
        ) -> Value {
            self.compute_source(
                actor,
                json!({"branchId":branch,"revision":revision}),
                encoding,
            )
        }
        fn compute_source(&mut self, actor: &str, source: Value, encoding: Option<&str>) -> Value {
            let job = Uuid::new_v4().to_string();
            let mut params = json!({"workspaceId":"workspace","jobId":job,"operation":"read","lane":"foreground",
                "paths":["a.txt"],"files":[{"path":"a.txt"}],"textEncoding":{"files":{"a.txt":"gbk"}}});
            for (key, value) in source.as_object().unwrap() {
                params[key] = value.clone();
            }
            if let Some(encoding) = encoding {
                params["encoding"] = json!(encoding);
            }
            let mut page = self.invoke_as(actor, "compute.start", params);
            let mut records = Vec::new();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
            loop {
                records.extend(page["records"].as_array().unwrap().iter().cloned());
                if !matches!(page["status"].as_str().unwrap(), "queued" | "running")
                    && page["nextCursor"] == page["endCursor"]
                {
                    break;
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "fixed computation did not settle: {page}"
                );
                std::thread::sleep(std::time::Duration::from_millis(2));
                page = self.invoke_as(
                    actor,
                    "compute.read",
                    json!({"workspaceId":"workspace","jobId":job,"cursor":page["nextCursor"]}),
                );
            }
            assert_eq!(page["status"], "ready", "{page}");
            self.invoke_as(
                actor,
                "compute.release",
                json!({"workspaceId":"workspace","jobId":job}),
            );
            records
                .into_iter()
                .find(|record| record["kind"] == "text")
                .expect("fixed source produced text")
        }
        fn upload(&mut self, bytes: &[u8]) -> Value {
            let id = Uuid::new_v4().to_string();
            let params = json!({"workspaceId":"workspace","operationId":id,"streamId":id,"byteLength":bytes.len()});
            self.storage.begin_blob_stream(&params, "actor").unwrap();
            self.storage
                .stream_blob_bytes(&id, 0, bytes, "actor")
                .unwrap();
            self.storage.finish_blob_stream(&params, "actor").unwrap()
        }
        fn branch(&mut self, name: &str, bytes: &[u8]) {
            let blob = self.upload(bytes);
            let id = format!("create-{name}");
            self.invoke("branch.create.begin", json!({"operationId":id,"builderId":id,"workspaceId":"workspace","branchId":name,"draftBasePaths":[],"captureScopes":[]}));
            self.invoke("branch.create.append", json!({"builderId":id,"sequence":0,"entries":[{"path":"a.txt","state":{"kind":"regular-file","objectHash":blob["hash"],"byteLength":bytes.len(),"mode":420},"ownerId":blob["ownerId"]}]}));
            self.invoke(
                "branch.create.finish",
                json!({"operationId":id,"builderId":id}),
            );
        }
        fn publish(&mut self, branch: &str, publication: &str) -> Value {
            let observed = self.storage.branch(branch).unwrap();
            let operation = format!("result-prepare:{publication}");
            self.invoke("branch.write.begin",json!({"operationId":operation,"builderId":operation,"branchId":branch,"expectedWriteRevision":observed.write_revision}));
            self.invoke("working.result.prepare",json!({"operationId":operation,"publicationId":publication,"builderId":operation,"expectedRoot":observed.head_root}));
            self.invoke("working.result.publish",json!({"operationId":publication,"workspaceId":"workspace","branchId":branch,"candidateOperationId":operation}))
        }
        fn mutation(
            &mut self,
            id: &str,
            content: &str,
            source: &str,
            target: &str,
            branch: Option<&str>,
            journal: bool,
        ) -> (TextMutation, Value) {
            let resource = self
                .storage
                .resolve_file_resource(&self.root, "a.txt", &self.grant, false)
                .unwrap();
            let state = self.storage.capture_file_state(&resource).unwrap();
            let bytes = fs::read(self.directory.join("files/a.txt")).unwrap();
            let format = crate::text::decode(&bytes, Some(source), None).unwrap().1;
            let mutation = TextMutation::Write(FileWriteArgs {
                path: "a.txt".into(),
                read_version: read_version(&self.root, "a.txt", &state).unwrap(),
                content: content.into(),
                mode: None,
                source_format: Some(format),
                target_format: Some(crate::text::TargetFormat {
                    encoding: Some(target.into()),
                    bom: None,
                    line_ending: None,
                }),
            });
            let anchor = JournalAnchor {
                execution_id: "run:input".into(),
                thread_id: "thread".into(),
                branch_id: "main".into(),
                run_id: "run".into(),
                entry_id: "input".into(),
                epoch: 1,
            };
            let task = self
                .storage
                .prepare_text_mutation(
                    "workspace",
                    &self.root,
                    id,
                    &mutation,
                    &self.grant,
                    if journal { Some(&anchor) } else { None },
                    varin_runtime::SourceMode::LiveRoot,
                    None,
                    Arc::new(AtomicBool::new(false)),
                )
                .unwrap()
                .with_text_branch(branch.map(str::to_owned))
                .with_text_policy(Some(crate::text::Policy {
                    root: Some(self.directory.join("files").to_string_lossy().into_owned()),
                    choice_revisions: Some(BTreeMap::from([("a.txt".into(), 7)])),
                    ..Default::default()
                }));
            let result = task.run_local(&mut self.storage, &mut false).unwrap();
            assert_eq!(result["status"], "applied");
            (mutation, result)
        }
        fn reopen(&mut self) {
            let mut replacement =
                Storage::open(&self.directory.join("replacement"), "host").unwrap();
            std::mem::swap(&mut replacement, &mut self.storage);
            drop(replacement);
            self.storage = Storage::open(&self.directory.join("store"), "host").unwrap();
            self.grant = self.storage.load_grant("actor").unwrap();
            let root = self.storage.file_root_register(&json!({"workspaceId":"workspace","executionWorkspaceId":"workspace","canonicalRoot":self.directory.join("files")}), &self.grant).unwrap();
            assert_eq!(root["rootId"], self.root);
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.directory);
        }
    }

    #[test]
    fn text_write_ref_tracks_bytes_through_permission_changes_and_rejects_an_external_edit() {
        let mut f = Fixture::new();
        let path = f.directory.join("files/a.txt");
        fs::write(&path, "version A").unwrap();
        let reader = f.storage.prepare_file_read(&json!({"workspaceId":"workspace","rootId":f.root,"path":"a.txt"}),
            &f.grant,Arc::new(AtomicBool::new(false))).unwrap();
        let read = f.storage.finish_file_read(&reader,reader.run(),&f.grant).unwrap();
        let version = read["readVersion"].as_str().unwrap().to_owned();
        assert!(super::file_mutations::read_basis(&version).0.starts_with("content-v1:"));
        let write = |f: &mut Fixture, id: &str, version: String, content: &str| {
            let mutation = TextMutation::Write(FileWriteArgs {
                path:"a.txt".into(),read_version:version,content:content.into(),mode:None,source_format:None,target_format:None
            });
            f.storage.file_mutate("workspace",&f.root,id,&mutation,&f.grant,None,
                varin_runtime::SourceMode::LiveRoot,true,&mut false,None).unwrap()
        };
        let file = OpenOptions::new().write(true).open(&path).unwrap();
        file.set_modified(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000)).unwrap();
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o750)).unwrap();
        }
        #[cfg(windows)]
        let stream = {
            let mut name = path.as_os_str().to_owned();
            name.push(":varin-content-test");
            match fs::write(&name,b"alternate stream") {
                Ok(()) => Some(name),
                Err(error) if matches!(error.raw_os_error(), Some(1 | 50 | 123)) => None,
                Err(error) => panic!("{error}"),
            }
        };
        let result=write(&mut f,"content-mtime",version,"version B");
        assert_eq!(result["status"],"applied");
        assert!(result.get("attachment").is_none());
        assert!(f.storage.text_format_receipts(&f.grant, &f.root).unwrap().is_empty());
        #[cfg(unix)]
        assert_eq!(super::file_resources::file_mode(&fs::metadata(&path).unwrap()),0o750);
        #[cfg(windows)]
        if let Some(name) = stream { assert_eq!(fs::read(name).unwrap(),b"alternate stream"); }
        let next=result["readVersion"].as_str().unwrap().to_owned();
        fs::write(&path,"version C").unwrap();
        assert_eq!(write(&mut f,"conflict",next,"version D")["status"],"conflict");
        assert_eq!(fs::read(&path).unwrap(),b"version C");
    }

    #[test]
    #[ignore = "manual before/after measurement of a real journalled text write"]
    fn repeated_text_write_timing() {
        let mut f = Fixture::new();
        let mut content = "line of UTF-8 text\n".repeat(32_768);
        fs::write(f.directory.join("files/a.txt"), &content).unwrap();
        let start = std::time::Instant::now();
        for n in 0..8 {
            content.push('x');
            f.mutation(&format!("timing-{n}"), &content, "utf-8", "utf-8", None, true);
        }
        eprintln!("8 journalled replacements ({} bytes): {:?}", content.len(), start.elapsed());
    }

    #[test]
    fn generic_file_codecs_survive_real_writes_and_read_version_binding() {
        let mut f=Fixture::new();
        for (index,encoding,text) in [(0,"gb18030","中文𠀀🙂\r\n"),(1,"shift_jis","日本語\r\n"),(2,"gb2312-strict","中文・―\r\n"),(3,"iso-2022-jp","日本語\r\n")] {
            let format=crate::text::Format {encoding:encoding.into(),bom:false,line_ending:"crlf".into(),default_line_ending:"crlf".into(),source:"explicit".into()};
            let bytes=crate::text::encode(text,&format).unwrap();fs::write(f.directory.join("files/a.txt"),&bytes).unwrap();
            let content=format!("{text}next\r\n");
            let (_,receipt)=f.mutation(&format!("codec-{index}"),&content,encoding,encoding,None,false);
            let saved=fs::read(f.directory.join("files/a.txt")).unwrap();
            assert_eq!(crate::text::decode(&saved,Some(encoding),None).unwrap().0,content);
            let version=crate::storage::file_mutations::text_read_version("raw-version",encoding);
            let args=FileWriteArgs {path:"a.txt".into(),read_version:version,content:content.clone(),mode:None,source_format:Some(format),target_format:None};
            assert_eq!(TextMutation::Write(args).read_encoding(),Some(encoding));
            assert_eq!(receipt["status"],"applied");
        }
    }

    #[test]
    fn committed_receipts_are_source_hash_scoped_and_survive_reopen_without_replaying_choices() {
        let mut f = Fixture::new();
        let bytes = encoding_rs::GBK.encode("中文").0.into_owned();
        fs::write(f.directory.join("files/a.txt"), &bytes).unwrap();
        let (first, first_receipt) = f.mutation("first", "text", "gbk", "utf-8", None, true);
        // A previous kernel kept the writer and codec in flat receipt fields.
        // Exercise that actual persisted shape alongside the next current receipt.
        let raw: String = f.storage.conn.query_row(
            "SELECT result_json FROM operations WHERE operation_id='first'", [], |row| row.get(0),
        ).unwrap();
        let saved: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(saved["fileRecordVersion"], 1);
        assert!(saved.get("textMutation").is_none());
        let previous = super::super::file_operation_record::decode(&raw, false).unwrap();
        f.storage.conn.execute("UPDATE operations SET result_json=json_remove(json_set(?1,
            '$.__nativeRequestHash',json_extract(?1,'$.textMutation.requestHash'),
            '$.__nativeGrantId',json_extract(?1,'$.textMutation.grant'),
            '$.__nativeEpoch',json_extract(?1,'$.textMutation.epoch'),
            '$.__textFormat',json_extract(?1,'$.textMutation.format'),
            '$.__textSourceFormat',json_extract(?1,'$.textMutation.originalFormat'),
            '$.__textConversion',json_extract(?1,'$.textMutation.conversion'),
            '$.__recoveryTurn',json_extract(?1,'$.textMutation.recovery.turn'),
            '$.__recoveryTool',json_extract(?1,'$.textMutation.recovery.tool')),
            '$.textMutation') WHERE operation_id='first'",[previous.to_string()]).unwrap();
        let first_hash = first_receipt["state"]["objectHash"]
            .as_str()
            .unwrap()
            .to_owned();
        let admitted = f.storage.text_format_receipts(&f.grant, &f.root).unwrap();
        assert_eq!(
            admitted.format("a.txt", &first_hash).unwrap().encoding,
            "utf-8"
        );
        assert!(admitted.format("a.txt", "wrong-hash").is_none());
        assert!(admitted.format("other.txt", &first_hash).is_none());
        let mut other = f.grant.clone();
        other.run_id = Some("other-run".into());
        assert!(
            f.storage
                .text_format_receipts(&other, &f.root)
                .unwrap()
                .is_empty()
        );
        other = f.grant.clone();
        other.grant_id = "other-grant".into();
        assert!(
            f.storage
                .text_format_receipts(&other, &f.root)
                .unwrap()
                .is_empty()
        );
        let (_, second) = f.mutation("second", "text", "utf-8", "gbk", None, true);
        assert_eq!(
            first_receipt["state"]["objectHash"], second["state"]["objectHash"],
            "ASCII format-only choice keeps the same bytes"
        );
        assert_eq!(
            f.storage
                .text_format_receipts(&f.grant, &f.root)
                .unwrap()
                .format("a.txt", &first_hash)
                .unwrap()
                .encoding,
            "gbk"
        );
        // An already admitted read keeps the interpretation selected at admission.
        assert_eq!(
            admitted.format("a.txt", &first_hash).unwrap().encoding,
            "utf-8"
        );
        let anchor = JournalAnchor {
            execution_id: "run:input".into(),
            thread_id: "thread".into(),
            branch_id: "main".into(),
            run_id: "run".into(),
            entry_id: "input".into(),
            epoch: 1,
        };
        let replay = f
            .storage
            .file_mutate(
                "workspace",
                &f.root,
                "first",
                &first,
                &f.grant,
                Some(&anchor),
                varin_runtime::SourceMode::LiveRoot,
                true,
                &mut false,
                None,
            )
            .unwrap();
        assert_eq!(replay["format"]["encoding"], "utf-8");
        assert_eq!(
            f.storage
                .text_format_receipts(&f.grant, &f.root)
                .unwrap()
                .format("a.txt", &first_hash)
                .unwrap()
                .encoding,
            "gbk"
        );
        f.reopen();
        assert_eq!(
            f.storage
                .text_format_receipts(&f.grant, &f.root)
                .unwrap()
                .format("a.txt", &first_hash)
                .unwrap()
                .encoding,
            "gbk"
        );
        assert_eq!(
            f.storage
                .operation_release(&json!({"workspaceId":"workspace","operationId":"second"}))
                .unwrap()["released"],
            true
        );
        assert!(
            f.storage
                .operation_get(&json!({"operationId":"second"}))
                .unwrap()
                .is_null()
        );
        f.reopen();
        assert_eq!(
            f.storage
                .text_format_receipts(&f.grant, &f.root)
                .unwrap()
                .format("a.txt", &first_hash)
                .unwrap()
                .encoding,
            "gbk",
            "releasing the latest receipt must never revive an older same-hash codec"
        );
        let changes = f.storage.recovery_change_list(&json!({"workspaceId":"workspace","conversation":{"kind":"thread","threadId":"thread","branchId":"main"}}),"actor").unwrap();
        assert_eq!(
            changes["changes"][0]["beforeFormat"]["encoding"], "gbk",
            "first raw before-image, not the later UTF-8 intermediate"
        );
        assert_eq!(changes["changes"][0]["afterFormat"]["encoding"], "gbk");
        fs::create_dir_all(f.directory.join("other")).unwrap();
        let other_root = f.storage.file_root_register(&json!({"workspaceId":"workspace","executionWorkspaceId":"workspace","canonicalRoot":f.directory.join("other")}),&f.grant).unwrap();
        assert!(
            f.storage
                .text_format_receipts(&f.grant, other_root["rootId"].as_str().unwrap())
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            f.storage
                .operation_release(&json!({"workspaceId":"workspace","operationId":"first"}))
                .unwrap()["released"],
            true
        );
        let changes = f.storage.recovery_change_list(&json!({"workspaceId":"workspace","conversation":{"kind":"thread","threadId":"thread","branchId":"main"}}),"actor").unwrap();
        assert!(
            changes["changes"][0].get("beforeFormat").is_none(),
            "released first evidence must not be replaced with an intermediate source format"
        );
    }

    #[test]
    fn released_current_formats_do_not_accumulate_superseded_receipts() {
        let mut f = Fixture::new();
        fs::write(f.directory.join("files/a.txt"), b"original").unwrap();
        for index in 0..8 {
            let id = format!("save-{index}");
            f.mutation(&id, &format!("text {index}"), "gbk", "gbk", None, false);
            f.storage
                .operation_release(&json!({"workspaceId":"workspace","operationId":id}))
                .unwrap();
            let entries: i64=f.storage.conn.query_row("SELECT count(*) FROM file_text_history",[],|r|r.get(0)).unwrap();
            assert_eq!(entries,1,"only the current choice survives release");
            if index == 3 {
                f.reopen();
            }
        }
        f.reopen();
        let directory = fs::canonicalize(f.directory.join("files")).unwrap();
        f.storage.delete_directory_text_facts("workspace",&directory).unwrap();
        assert!(f.storage.text_format_receipts(&f.grant,&f.root).unwrap().is_empty());
    }

    #[test]
    fn conversion_candidates_survive_restart_and_continue_only_an_exact_same_source_chain() {
        let mut f = Fixture::new();
        fs::write(
            f.directory.join("files/a.txt"),
            encoding_rs::GBK.encode("中文").0,
        )
        .unwrap();
        f.mutation("conversion", "text", "gbk", "utf-8", None, false);
        let (_, latest) = f.mutation("continuing-edit", "next", "utf-8", "utf-8", None, false);
        let params = json!({"workspaceId":"workspace","rootId":f.root,"pageSize":1});
        let before = f.invoke("file.text.conversions", params.clone());
        assert_eq!(before["conversions"].as_array().unwrap().len(), 1);
        let candidate = &before["conversions"][0];
        assert_eq!(candidate["conversionOperationId"], "conversion");
        assert_eq!(candidate["operationId"], "continuing-edit");
        assert_eq!(candidate["rawHash"], latest["state"]["objectHash"]);
        assert_eq!(candidate["targetEncoding"], "utf-8");
        assert_eq!(candidate["choiceRevision"], 7);
        assert_eq!(
            candidate["policyRoot"],
            f.directory.join("files").to_string_lossy().as_ref()
        );
        assert_eq!(candidate["sourceMode"], "live_root");
        let mut exact = params.clone();
        exact["path"] = json!("a.txt");
        exact["cursor"] = json!("z.txt");
        assert_eq!(
            f.invoke("file.text.conversions", exact.clone()),
            before,
            "exact path lookup ignores pagination cursor"
        );
        exact["path"] = json!("missing.txt");
        assert!(
            f.invoke("file.text.conversions", exact)["conversions"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        f.reopen();
        assert_eq!(f.invoke("file.text.conversions", params.clone()), before);
        let facts: i64 = f
            .storage
            .conn
            .query_row(
                "SELECT count(*) FROM metadata WHERE key GLOB 'file-text-format-v1:*'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            facts, 1,
            "one current fact per root/path, not a second history ledger"
        );
        f.storage.issue_grant(&json!({"grantId":"next-reader","hostGeneration":"generation","owningWorkspace":"workspace",
            "executionWorkspace":"workspace","threadId":"thread","runId":"next-run","pathScopes":["a.txt"],
            "capabilities":["storage.read"]}),"host","generation",&f.storage.root.to_string_lossy().to_string(),"epoch").unwrap();
        let (grant, authorized) = f
            .storage
            .authorize(
                Some("next-reader"),
                "epoch",
                "host",
                "generation",
                "file.text.conversions",
                &params,
            )
            .unwrap();
        assert_eq!(
            f.storage
                .dispatch(
                    "file.text.conversions",
                    &authorized,
                    Some("next-reader"),
                    &grant
                )
                .unwrap(),
            before
        );
        let mut wrong = params.clone();
        wrong["workspaceId"] = json!("unrelated");
        assert!(f.storage.file_text_conversions(&wrong, &grant).is_err());
        let mut restricted = grant.clone();
        restricted.path_scopes = vec!["other.txt".into()];
        assert!(
            f.storage
                .file_text_conversions(&params, &restricted)
                .unwrap()["conversions"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        // The metadata query is not a claim about the current filesystem. The
        // caller must raw-hash check; a later witnessed external gap also ends
        // propagation of the original explicit encoding choice.
        fs::write(f.directory.join("files/a.txt"), "external").unwrap();
        assert_eq!(f.invoke("file.text.conversions", params.clone()), before);
        f.mutation(
            "after-external-change",
            "changed",
            "utf-8",
            "utf-8",
            None,
            false,
        );
        assert!(
            f.invoke("file.text.conversions", params)["conversions"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn released_operation_id_reuse_selects_the_new_commit_even_with_identical_ascii_bytes() {
        let mut f = Fixture::new();
        fs::write(f.directory.join("files/a.txt"), "text").unwrap();
        let (_, first) = f.mutation("reused", "text", "gbk", "utf-8", None, false);
        assert_eq!(
            f.storage
                .operation_release(&json!({"workspaceId":"workspace","operationId":"reused"}))
                .unwrap()["released"],
            true
        );
        f.mutation("reused", "text", "utf-8", "gbk", None, false);
        let hash = first["state"]["objectHash"].as_str().unwrap();
        assert_eq!(
            f.storage
                .text_format_receipts(&f.grant, &f.root)
                .unwrap()
                .format("a.txt", hash)
                .unwrap()
                .encoding,
            "gbk"
        );
        f.reopen();
        assert_eq!(
            f.storage
                .text_format_receipts(&f.grant, &f.root)
                .unwrap()
                .format("a.txt", hash)
                .unwrap()
                .encoding,
            "gbk"
        );
    }

    #[test]
    fn branch_policy_read_and_fork_preserve_absent_and_populated_optional_fields() {
        let mut f = Fixture::new();
        for (index, policy) in [
            None,
            Some(json!({})),
            Some(json!({"root":"/original"})),
            Some(json!({"defaultEncoding":"gbk"})),
            Some(json!({"files":{"a.txt":"gbk"}})),
            Some(json!({"root":"/original","defaultEncoding":"utf-8",
                "files":{"a.txt":"gbk"},"choiceRevisions":{"a.txt":9}})),
        ]
        .into_iter()
        .enumerate()
        {
            let branch = format!("policy-{index}");
            let operation = format!("branch-create:{branch}");
            let mut create = json!({"operationId":operation,"builderId":operation,
                "workspaceId":"workspace","branchId":branch,"draftBasePaths":[],"captureScopes":[]});
            if let Some(policy) = &policy {
                create["textEncoding"] = policy.clone();
            }
            f.invoke("branch.create.begin", create);
            f.invoke(
                "branch.create.finish",
                json!({"operationId":operation,"builderId":operation}),
            );
            let selected = f.invoke(
                "branch.read",
                json!({"branchId":branch,"revision":0,"includeEntries":false}),
            );
            assert_eq!(selected.get("textEncoding"), policy.as_ref(), "{selected}");
            // Reuse the actual read projection exactly as the Host prepares
            // the child's source-provenance object and branch.fork request.
            let projected = selected
                .get("textEncoding")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let provenance = json!({"consistency":"fixed-root","root":selected["root"],"textEncoding":projected});
            let uploaded = f.upload(&serde_json::to_vec(&provenance).unwrap());
            let pin = f.invoke(
                "branch.pin",
                json!({"operationId":format!("pin:{branch}"),
                "branchId":branch,"revision":0,"pinId":format!("selected:{branch}")}),
            );
            let child = format!("child:{branch}");
            f.invoke(
                "branch.fork",
                json!({"operationId":format!("branch-fork:{child}"),
                "workspaceId":"workspace","sourceBranchId":branch,"sourcePinId":pin["pinId"],
                "branchId":child,"draftBasePaths":[],"captureScopes":[],"textEncoding":projected,
                "sourceProvenance":{"objectHash":uploaded["hash"],"ownerId":uploaded["ownerId"]}}),
            );
            let forked = f.invoke(
                "branch.read",
                json!({"branchId":child,"revision":0,"includeEntries":false}),
            );
            assert_eq!(forked["root"], selected["root"]);
            assert_eq!(forked["textEncoding"], projected, "{forked}");
        }
    }

    #[test]
    fn unchanged_range_backed_result_keeps_its_exact_interpretation_for_a_new_run() {
        let mut f = Fixture::new();
        let bytes = b"text";
        fs::write(f.directory.join("files/a.txt"), bytes).unwrap();
        let raw = f.upload(bytes);
        let version = super::super::file_content::Version {
            format: 1,
            byte_length: bytes.len() as u64,
            ranges: vec![super::super::file_content::Range {
                offset: 0,
                length: bytes.len() as u64,
                object_hash: raw["hash"].as_str().unwrap().into(),
                object_offset: 0,
                object_length: bytes.len() as u64,
            }],
        };
        let descriptor = serde_json::to_vec(&version).unwrap();
        let reference = format!("ranges-sha256-{}", hex::encode(Sha256::digest(&descriptor)));
        assert_ne!(
            reference.strip_prefix("ranges-"),
            raw["hash"].as_str(),
            "range references hash descriptors, not raw content"
        );
        let upload = json!({"workspaceId":"workspace","operationId":"range","streamId":"range","byteLength":descriptor.len(),"expectedHash":reference});
        f.storage.begin_blob_stream(&upload, "actor").unwrap();
        f.storage
            .stream_blob_bytes("range", 0, &descriptor, "actor")
            .unwrap();
        let ranged = f.storage.finish_blob_stream(&upload, "actor").unwrap();
        f.invoke("branch.create.begin",json!({"operationId":"ascii-create","builderId":"ascii-create","workspaceId":"workspace","branchId":"ascii","draftBasePaths":[],"captureScopes":[],"textEncoding":{"files":{"a.txt":"gbk","private.txt":"shift_jis","dir/":"gbk"}}}));
        f.invoke("branch.create.append",json!({"builderId":"ascii-create","sequence":0,"entries":[{"path":"a.txt","state":{"kind":"regular-file","objectHash":ranged["hash"],"byteLength":bytes.len(),"mode":420},"ownerId":ranged["ownerId"]}]}));
        f.invoke(
            "branch.create.finish",
            json!({"operationId":"ascii-create","builderId":"ascii-create"}),
        );
        f.mutation("format-only", "text", "gbk", "utf-8", Some("ascii"), false);
        let branch = f.storage.branch("ascii").unwrap();
        f.invoke("branch.write.begin",json!({"operationId":"result-prepare:ascii-result","builderId":"result-prepare:ascii-result","branchId":"ascii","expectedWriteRevision":branch.write_revision}));
        f.invoke("working.result.prepare",json!({"operationId":"result-prepare:ascii-result","publicationId":"ascii-result","builderId":"result-prepare:ascii-result","expectedRoot":branch.head_root}));
        let published=f.invoke("working.result.publish",json!({"operationId":"ascii-result","workspaceId":"workspace","branchId":"ascii","candidateOperationId":"result-prepare:ascii-result"}));
        let result = f.invoke(
            "working.result.get",
            json!({"workspaceId":"workspace","recordId":published["recordId"]}),
        );
        assert_eq!(result["record"]["changedPaths"], json!([]));
        assert_eq!(
            result["record"]["textFormats"]["a.txt"]["base"]["encoding"],
            "gbk"
        );
        assert_eq!(
            result["record"]["textFormats"]["a.txt"]["child"]["encoding"],
            "utf-8"
        );
        f.storage.issue_grant(&json!({"grantId":"future","hostGeneration":"generation","owningWorkspace":"workspace","executionWorkspace":"workspace",
            "threadId":"thread","runId":"future-run","pathScopes":[""],"capabilities":["storage.read"]}),"host","generation",&f.storage.root.to_string_lossy().to_string(),"epoch").unwrap();
        // The full result stays private to the producing Run. The immutable
        // branch's small interpretation projection has branch-read authority.
        f.storage
            .conn
            .execute(
                "UPDATE domain_records SET run_id='run' WHERE record_id=?1",
                [published["recordId"].as_str().unwrap()],
            )
            .unwrap();
        let (grant, params) = f
            .storage
            .authorize(
                Some("future"),
                "epoch",
                "host",
                "generation",
                "working.result.get",
                &json!({"workspaceId":"workspace","recordId":published["recordId"]}),
            )
            .unwrap();
        assert!(
            f.storage
                .dispatch("working.result.get", &params, Some("future"), &grant)
                .is_err(),
            "private result body is not made public"
        );
        assert_eq!(
            f.invoke_as(
                "future",
                "branch.read",
                json!({"branchId":"ascii","revision":0,"includeEntries":false})
            )["textEncoding"]["files"]["a.txt"],
            "gbk"
        );
        assert_eq!(
            f.invoke_as(
                "future",
                "branch.read",
                json!({"branchId":"ascii","revision":1,"includeEntries":false})
            )["textEncoding"]["files"]["a.txt"],
            "utf-8"
        );
        let implicit = f.compute_read("future", "ascii", 1, None);
        assert_eq!(implicit["data"]["text"], "text");
        assert_eq!(implicit["data"]["format"]["encoding"], "utf-8");
        let explicit = f.compute_read("future", "ascii", 1, Some("gbk"));
        assert_eq!(explicit["data"]["format"]["encoding"], "gbk");
        f.storage.issue_grant(&json!({"grantId":"scoped","hostGeneration":"generation","owningWorkspace":"workspace","executionWorkspace":"workspace","threadId":"thread","runId":"future-run","pathScopes":["a.txt"],"capabilities":["storage.read"]}),"host","generation",&f.storage.root.to_string_lossy().to_string(),"epoch").unwrap();
        let scoped = f.invoke_as(
            "scoped",
            "branch.read",
            json!({"branchId":"ascii","revision":1,"includeEntries":false}),
        );
        assert_eq!(scoped["textEncoding"]["files"], json!({"a.txt":"utf-8"}));
        let pin = f.invoke(
            "branch.pin",
            json!({"operationId":"ascii-pin","branchId":"ascii","revision":1,"pinId":"ascii-selected"}),
        );
        f.invoke("branch.fork",json!({"operationId":"fork-result","workspaceId":"workspace","sourceBranchId":"ascii","sourcePinId":pin["pinId"],"branchId":"ascii-child","draftBasePaths":[],"captureScopes":[]}));
        assert_eq!(
            f.invoke_as(
                "future",
                "branch.read",
                json!({"branchId":"ascii-child","revision":0,"includeEntries":false})
            )["textEncoding"]["files"]["a.txt"],
            "utf-8"
        );
        assert_eq!(
            f.compute_read("future", "ascii-child", 0, None)["data"]["format"]["encoding"],
            "utf-8"
        );
        let future = f.storage.load_grant("future").unwrap();
        let snapshot = f
            .storage
            .text_format_receipts_for_fixed(&future, "ascii", 1, &branch.head_root)
            .unwrap();
        assert_eq!(
            snapshot.format("a.txt", &reference).unwrap().encoding,
            "utf-8"
        );
        assert!(
            snapshot
                .format("a.txt", raw["hash"].as_str().unwrap())
                .is_none(),
            "tree snapshot keys remain exact object references"
        );
        assert!(
            f.storage
                .text_format_receipts_for_fixed(&future, "ascii", 0, &branch.head_root)
                .unwrap()
                .is_empty(),
            "identical raw root does not turn original revision into a converted result"
        );
        assert!(
            f.storage
                .text_format_receipts_for_fixed(&future, "ascii", 1, "wrong-root")
                .unwrap()
                .is_empty()
        );
        f.mutation("later-format", "text", "utf-8", "gbk", Some("ascii"), false);
        assert_eq!(
            f.storage
                .operation_release(&json!({"workspaceId":"workspace","operationId":"format-only"}))
                .unwrap()["released"],
            true
        );
        f.reopen();
        let future = f.storage.load_grant("future").unwrap();
        assert_eq!(
            f.storage
                .text_format_receipts_for_fixed(&future, "ascii", 1, &branch.head_root)
                .unwrap()
                .format("a.txt", &reference)
                .unwrap()
                .encoding,
            "utf-8"
        );
    }

    #[test]
    fn ascii_format_only_restore_and_undo_replace_current_fact_across_restart() {
        let mut f = Fixture::new();
        fs::write(f.directory.join("files/a.txt"), b"text").unwrap();
        f.mutation("convert-ascii", "text", "gbk", "utf-8", None, true);
        let source = json!({"rootId":f.root,"textEncoding":{"files":{"a.txt":"utf-8"}}});
        assert_eq!(
            f.compute_source("actor", source.clone(), None)["data"]["format"]["encoding"],
            "utf-8"
        );
        let anchor = JournalAnchor {
            execution_id: "run:input".into(),
            thread_id: "thread".into(),
            branch_id: "main".into(),
            run_id: "run".into(),
            entry_id: "input".into(),
            epoch: 1,
        };
        let restored = f
            .storage
            .restore_recorded_files(
                "workspace",
                &f.root,
                "thread",
                "restore-ascii",
                &super::super::recovery_points::FileRestoreArgs {
                    point: Some("current:before".into()),
                    undo: None,
                    paths: None,
                    overwrite_paths: None,
                    blocked_paths: None,
                },
                Some(&anchor),
                varin_runtime::SourceMode::LiveRoot,
                &f.grant,
                &mut false,
            )
            .unwrap();
        assert_eq!(restored["status"], "applied", "{restored}");
        assert_eq!(fs::read(f.directory.join("files/a.txt")).unwrap(), b"text");
        assert_eq!(
            f.compute_source("actor", source.clone(), None)["data"]["format"]["encoding"],
            "gbk"
        );
        let candidate = f.invoke(
            "file.text.conversions",
            json!({"workspaceId":"workspace","rootId":f.root,"path":"a.txt"}),
        );
        assert_eq!(candidate["conversions"][0]["sourceEncoding"], "utf-8");
        assert_eq!(candidate["conversions"][0]["targetEncoding"], "gbk");
        assert_eq!(candidate["conversions"][0]["choiceRevision"], 7);
        f.reopen();
        assert_eq!(
            f.compute_source("actor", source.clone(), None)["data"]["format"]["encoding"],
            "gbk"
        );
        let undone = f
            .storage
            .restore_recorded_files(
                "workspace",
                &f.root,
                "thread",
                "undo-ascii",
                &super::super::recovery_points::FileRestoreArgs {
                    point: None,
                    undo: Some("restore-ascii".into()),
                    paths: None,
                    overwrite_paths: None,
                    blocked_paths: None,
                },
                Some(&anchor),
                varin_runtime::SourceMode::LiveRoot,
                &f.grant,
                &mut false,
            )
            .unwrap();
        assert_eq!(undone["status"], "applied", "{undone}");
        assert_eq!(
            f.compute_source("actor", json!({"rootId":f.root}), None)["data"]["format"]["encoding"],
            "utf-8"
        );
        f.reopen();
        assert_eq!(
            f.compute_source("actor", json!({"rootId":f.root}), None)["data"]["format"]["encoding"],
            "utf-8"
        );
    }

    #[test]
    fn checkpoint_fork_freezes_format_before_later_same_hash_publication() {
        use super::super::workspace_session::{Session, StoragePort};
        let mut f = Fixture::new();
        fs::write(f.directory.join("files/a.txt"), b"text").unwrap();
        f.branch("checkpoint-source", b"text");
        f.branch("uncaptured-source", b"text");
        f.mutation(
            "checkpoint-first",
            "text",
            "gbk",
            "utf-8",
            Some("checkpoint-source"),
            false,
        );
        f.publish("checkpoint-source", "checkpoint-first-result");
        let resource = f
            .storage
            .resolve_file_resource(&f.root, "a.txt", &f.grant, false)
            .unwrap();
        let state = f.storage.capture_file_state(&resource).unwrap();
        let mutation = TextMutation::Write(FileWriteArgs {
            path: "a.txt".into(),
            read_version: read_version(&f.root, "a.txt", &state).unwrap(),
            content: "text".into(),
            mode: None,
            source_format: Some(crate::text::decode(b"text", Some("utf-8"), None).unwrap().1),
            target_format: Some(crate::text::TargetFormat {
                encoding: Some("gbk".into()),
                bom: None,
                line_ending: None,
            }),
        });
        let later = f
            .storage
            .prepare_text_mutation(
                "workspace",
                &f.root,
                "checkpoint-later",
                &mutation,
                &f.grant,
                None,
                varin_runtime::SourceMode::LiveRoot,
                None,
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap()
            .with_text_branch(Some("checkpoint-source".into()));
        let replacement = Storage::open(&f.directory.join("replacement"), "host").unwrap();
        let owner = Arc::new(std::sync::Mutex::new(std::mem::replace(
            &mut f.storage,
            replacement,
        )));
        let shared = owner.clone();
        let port = StoragePort::new(move |command| {
            let mut storage = shared
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            command(Some(&mut storage));
            Ok(())
        });
        let session =
            Session::open(port.clone(), "checkpoint-source".into(), f.grant.clone()).unwrap();
        // A real dirty native generation changes object identity to a range
        // descriptor even though the logical bytes happen to remain ASCII.
        let node = session.lookup("a.txt").unwrap();
        session.write(&node, Some(1), b"ex").unwrap();
        let checkpoint = session.checkpoint().unwrap();
        let reset_manual = session
            .checkpoint()
            .unwrap()
            .with_text_policy(Some(crate::text::Policy {
                files: Some(BTreeMap::new()),
                choice_revisions: Some(BTreeMap::from([("a.txt".into(), 9)])),
                ..Default::default()
            }))
            .unwrap();
        let newer_manual = session
            .checkpoint()
            .unwrap()
            .with_text_policy(Some(crate::text::Policy {
                files: Some(BTreeMap::from([("a.txt".into(), "gbk".into())])),
                choice_revisions: Some(BTreeMap::from([("a.txt".into(), 8)])),
                ..Default::default()
            }))
            .unwrap();
        let equal_manual = session
            .checkpoint()
            .unwrap()
            .with_text_policy(Some(crate::text::Policy {
                files: Some(BTreeMap::from([("a.txt".into(), "gbk".into())])),
                choice_revisions: Some(BTreeMap::from([("a.txt".into(), 7)])),
                ..Default::default()
            }))
            .unwrap();
        assert_eq!(
            later
                .run(port.clone())
                .unwrap_or_else(|failure| panic!("{}", failure.error))["status"],
            "applied"
        );
        let later_boundary = session.checkpoint().unwrap();
        later_boundary
            .prepare_result(
                "checkpoint-later-result",
                f.grant.clone(),
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap();
        {
            let mut storage = owner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let value = json!({"operationId":"checkpoint-later-result","workspaceId":"workspace","branchId":"checkpoint-source","candidateOperationId":"result-prepare:checkpoint-later-result"});
            let (grant, params) = storage
                .authorize(
                    Some("actor"),
                    "epoch",
                    "host",
                    "generation",
                    "working.result.publish",
                    &value,
                )
                .unwrap();
            storage
                .dispatch("working.result.publish", &params, Some("actor"), &grant)
                .unwrap();
        }
        later_boundary.release().unwrap();
        let fork = checkpoint
            .fork(
                "checkpoint-fixed",
                "checkpoint-fork",
                &AtomicBool::new(false),
            )
            .unwrap();
        assert_eq!(
            checkpoint
                .fork(
                    "checkpoint-fixed",
                    "checkpoint-fork",
                    &AtomicBool::new(false)
                )
                .unwrap(),
            fork,
            "original checkpoint replay is unchanged"
        );
        reset_manual
            .fork(
                "checkpoint-reset",
                "checkpoint-reset-fork",
                &AtomicBool::new(false),
            )
            .unwrap();
        reset_manual.release().unwrap();
        // A format-only native mutation needs no OS mount byte write, but does
        // run the real native root/session metadata and committed receipt owners.
        let uncaptured =
            Session::open(port.clone(), "uncaptured-source".into(), f.grant.clone()).unwrap();
        let native_root = owner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .register_native_file_root(
                "uncaptured-source",
                &uncaptured.identity().to_string(),
                fs::canonicalize(f.directory.join("files")).unwrap(),
                "",
                &f.grant,
            )
            .unwrap();
        let admitted = owner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .admitted_file_root(&native_root, &f.grant)
            .unwrap();
        let observed = super::super::capture_resources::observe_effect(
            &admitted,
            "a.txt",
            &f.grant,
            &AtomicBool::new(false),
        )
        .unwrap();
        let mutation = TextMutation::Write(FileWriteArgs {
            path: "a.txt".into(),
            read_version: read_version(&native_root, "a.txt", &observed).unwrap(),
            content: "text".into(),
            mode: None,
            source_format: Some(crate::text::decode(b"text", Some("gbk"), None).unwrap().1),
            target_format: Some(crate::text::TargetFormat {
                encoding: Some("utf-8".into()),
                bom: None,
                line_ending: None,
            }),
        });
        let native_task = owner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .prepare_text_mutation(
                "workspace",
                &native_root,
                "uncaptured-conversion",
                &mutation,
                &f.grant,
                None,
                varin_runtime::SourceMode::NativeWorkspace,
                None,
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap()
            .with_text_branch(Some("uncaptured-source".into()))
            .with_text_policy(Some(crate::text::Policy {
                choice_revisions: Some(BTreeMap::from([("a.txt".into(), 8)])),
                ..Default::default()
            }));
        assert_eq!(
            native_task
                .run(port.clone())
                .unwrap_or_else(|failure| panic!("{}", failure.error))["status"],
            "applied"
        );
        let fallback = uncaptured
            .checkpoint()
            .unwrap()
            .with_text_policy(Some(crate::text::Policy {
                files: Some(BTreeMap::from([("a.txt".into(), "gbk".into())])),
                choice_revisions: Some(BTreeMap::from([("a.txt".into(), 9)])),
                ..Default::default()
            }))
            .unwrap();
        fallback
            .fork(
                "checkpoint-fallback",
                "checkpoint-fallback-fork",
                &AtomicBool::new(false),
            )
            .unwrap();
        fallback.release().unwrap();
        uncaptured.close().unwrap();
        drop(uncaptured);
        drop(admitted);
        drop(native_task);
        newer_manual
            .fork(
                "checkpoint-manual",
                "checkpoint-manual-fork",
                &AtomicBool::new(false),
            )
            .unwrap();
        equal_manual
            .fork(
                "checkpoint-equal",
                "checkpoint-equal-fork",
                &AtomicBool::new(false),
            )
            .unwrap();
        newer_manual.release().unwrap();
        equal_manual.release().unwrap();
        checkpoint.release().unwrap();
        session.close().unwrap();
        drop(node);
        drop(session);
        drop(port);
        let mut storage = Arc::try_unwrap(owner)
            .ok()
            .expect("session released Storage port")
            .into_inner()
            .unwrap();
        std::mem::swap(&mut f.storage, &mut storage);
        drop(storage);
        f.storage.issue_grant(&json!({"grantId":"future","hostGeneration":"generation","owningWorkspace":"workspace","executionWorkspace":"workspace","threadId":"thread","runId":"future-run","pathScopes":[""],"capabilities":["storage.read"]}),"host","generation",&f.storage.root.to_string_lossy().to_string(),"epoch").unwrap();
        let selected = f.invoke_as(
            "future",
            "branch.read",
            json!({"branchId":"checkpoint-fixed","revision":0,"paths":["a.txt"]}),
        );
        assert!(
            selected["entries"][0]["state"]["objectHash"]
                .as_str()
                .unwrap()
                .starts_with("ranges-sha256-"),
            "{selected}"
        );
        assert_eq!(selected["textEncoding"]["files"]["a.txt"], "utf-8");
        let reset = f.invoke_as(
            "future",
            "branch.read",
            json!({"branchId":"checkpoint-reset","revision":0,"includeEntries":false}),
        );
        assert!(
            reset["textEncoding"]["files"].get("a.txt").is_none(),
            "{reset}"
        );
        assert_eq!(reset["textEncoding"]["choiceRevisions"]["a.txt"], 9);
        let fallback = f.invoke_as(
            "future",
            "branch.read",
            json!({"branchId":"checkpoint-fallback","revision":0,"includeEntries":false}),
        );
        assert_eq!(fallback["textEncoding"]["files"]["a.txt"], "gbk");
        assert_eq!(fallback["textEncoding"]["choiceRevisions"]["a.txt"], 9);
        assert_eq!(
            f.compute_read("future", "checkpoint-fallback", 0, None)["data"]["format"]["encoding"],
            "gbk"
        );
        let manual = f.invoke_as(
            "future",
            "branch.read",
            json!({"branchId":"checkpoint-manual","revision":0,"includeEntries":false}),
        );
        assert_eq!(manual["textEncoding"]["files"]["a.txt"], "gbk");
        assert_eq!(manual["textEncoding"]["choiceRevisions"]["a.txt"], 8);
        assert_eq!(
            f.invoke_as(
                "future",
                "branch.read",
                json!({"branchId":"checkpoint-equal","revision":0,"includeEntries":false})
            )["textEncoding"]["files"]["a.txt"],
            "utf-8"
        );
        assert_eq!(
            f.invoke_as(
                "future",
                "branch.read",
                json!({"branchId":"checkpoint-source","revision":2,"includeEntries":false})
            )["textEncoding"]["files"]["a.txt"],
            "gbk"
        );
        assert_eq!(
            f.compute_read("future", "checkpoint-fixed", 0, None)["data"]["format"]["encoding"],
            "utf-8"
        );
        assert_eq!(
            f.compute_read("future", "checkpoint-fixed", 0, Some("gbk"))["data"]["format"]["encoding"],
            "gbk"
        );
        f.reopen();
        assert_eq!(
            f.compute_read("future", "checkpoint-fixed", 0, None)["data"]["format"]["encoding"],
            "utf-8"
        );
    }

    #[test]
    fn working_result_freezes_original_branch_formats_at_candidate_not_later_same_hash_write() {
        let mut f = Fixture::new();
        let original = encoding_rs::GBK.encode("中文").0.into_owned();
        fs::write(f.directory.join("files/a.txt"), &original).unwrap();
        f.branch("branch", &original);
        f.branch("unrelated", &original);
        f.mutation("first", "text", "gbk", "utf-8", Some("branch"), false);
        let bytes = fs::read(f.directory.join("files/a.txt")).unwrap();
        let blob = f.upload(&bytes);
        let branch = f.storage.branch("branch").unwrap();
        f.invoke("branch.write.begin",json!({"operationId":"result-prepare:publish","builderId":"result-prepare:publish","branchId":"branch","expectedWriteRevision":branch.write_revision}));
        f.invoke("branch.write.append",json!({"builderId":"result-prepare:publish","sequence":0,"changes":[{"path":"a.txt","state":{"kind":"regular-file","objectHash":blob["hash"],"byteLength":bytes.len(),"mode":420},"ownerId":blob["ownerId"]}]}));
        // Another Run edits a different physical copy of the same baseline.
        // Its same-hash codec choice is not this result's source provenance.
        fs::create_dir_all(f.directory.join("other-copy")).unwrap();
        fs::write(f.directory.join("other-copy/a.txt"), &bytes).unwrap();
        f.storage.issue_grant(&json!({"grantId":"other-copy","hostGeneration":"generation","owningWorkspace":"workspace","executionWorkspace":"workspace",
            "threadId":"thread","runId":"other-run","pathScopes":[""],"capabilities":["storage.read","storage.write"]}),"host","generation",&f.storage.root.to_string_lossy().to_string(),"epoch").unwrap();
        let original_grant = f.grant.clone();
        let original_root = f.root.clone();
        f.grant = f.storage.load_grant("other-copy").unwrap();
        f.root=f.storage.file_root_register(&json!({"workspaceId":"workspace","executionWorkspaceId":"workspace","canonicalRoot":f.directory.join("other-copy")}),&f.grant).unwrap()["rootId"].as_str().unwrap().into();
        f.mutation(
            "other-copy-write",
            "text",
            "utf-8",
            "gbk",
            Some("branch"),
            false,
        );
        f.grant = original_grant;
        f.root = original_root;
        f.invoke("working.result.prepare",json!({"operationId":"result-prepare:publish","publicationId":"publish","builderId":"result-prepare:publish","expectedRoot":branch.head_root}));
        f.mutation("later", "text", "utf-8", "gbk", Some("branch"), false);
        f.mutation(
            "unrelated",
            "text",
            "gbk",
            "utf-8",
            Some("unrelated"),
            false,
        );
        assert_eq!(
            f.storage
                .operation_release(&json!({"workspaceId":"workspace","operationId":"first"}))
                .unwrap()["released"],
            true
        );
        f.reopen();
        let publish = json!({"operationId":"publish","workspaceId":"workspace","branchId":"branch","candidateOperationId":"result-prepare:publish"});
        let published = f.invoke("working.result.publish", publish.clone());
        let get = json!({"workspaceId":"workspace","recordId":published["recordId"]});
        let result = f.invoke("working.result.get", get.clone());
        assert_eq!(
            result["record"]["textFormats"]["a.txt"]["base"]["encoding"],
            "gbk"
        );
        assert_eq!(
            result["record"]["textFormats"]["a.txt"]["child"]["encoding"],
            "utf-8"
        );
        assert_eq!(f.invoke("working.result.publish", publish), published);
        f.reopen();
        assert_eq!(f.invoke("working.result.get", get), result);
        f.invoke("branch.delete",json!({"operationId":"delete-unrelated","workspaceId":"workspace","branchId":"unrelated"}));
        f.invoke(
            "branch.delete",
            json!({"operationId":"delete-branch","workspaceId":"workspace","branchId":"branch"}),
        );
        let facts: i64 = f
            .storage
            .conn
            .query_row(
                "SELECT count(*) FROM metadata WHERE key GLOB 'file-text-format-v1:*'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            facts, 0,
            "branch cleanup releases its current text-format facts without retaining old operations or bodies"
        );
        f.reopen();
        let query = json!({"workspaceId":"workspace","rootId":f.root});
        assert!(
            f.invoke("file.text.conversions", query)["conversions"]
                .as_array()
                .unwrap()
                .is_empty(),
            "historical operations must not recreate a cleaned current-fact projection"
        );
    }
}
