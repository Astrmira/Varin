//! The database record for file effects. Original method arguments retain their
//! spelling and hash. Only the Storage owner can attach execution provenance.
use super::*;
use super::text_commit::{EncodingChange, TextProvenance};
use super::text_formats::{Evidence, RestoredText, TextAdmission};
use crate::text::Format;
use serde::{Deserialize, Serialize};
use serde::de::DeserializeOwned;
use serde_json::Map;
use std::borrow::Cow;

const VERSION: u64 = 1;
pub(super) const SCHEMA_IDENTITY: &[u8] = b"file-operation-provenance-v1";

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Provenance {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    text_write: Option<TextProvenance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    text_restore: Option<RestoredText>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    text_legacy: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    recovery: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    evidence: Option<Evidence>,
}

const TEXT: &[(&str, &str)] = &[
    ("requestHash", "__nativeRequestHash"), ("grant", "__nativeGrantId"),
    ("epoch", "__nativeEpoch"), ("format", "__textFormat"),
    ("originalFormat", "__textSourceFormat"), ("conversion", "__textConversion"),
    ("explicitEncoding", "textChoice"), ("branch", "__textBranchId"),
    ("branchPath", "__textBranchPath"), ("admission", "__textAdmission"),
    ("policyRoot", "__textPolicyRoot"), ("sourceMode", "__textSourceMode"),
];
const RECOVERY: &[(&str, &str)] = &[
    ("turn", "__recoveryTurn"), ("tool", "__recoveryTool"),
    ("beforeOwner", "__recoveryBeforeOwner"), ("artifactGrant", "__artifactGrantId"),
];

pub(super) fn remove_provenance(value: &mut Value) {
    if let Some(body) = value.as_object_mut() {
        for (_, field) in TEXT.iter().chain(RECOVERY) {
            body.remove(*field);
        }
        for field in ["textMutation", "restoredText", "__textReceipt"] {
            body.remove(field);
        }
    }
}

fn take_fields(body: &mut Map<String, Value>, names: &[(&str, &str)]) -> Map<String, Value> {
    names.iter().filter_map(|(name, old)| body.remove(*old).map(|value| ((*name).into(), value))).collect()
}

fn put_fields(body: &mut Map<String, Value>, mut fields: Map<String, Value>, names: &[(&str, &str)]) {
    for (name, old) in names {
        if let Some(value) = fields.remove(*name) {
            body.insert((*old).into(), value);
        }
    }
}

fn take<T: DeserializeOwned + Clone>(body: &mut Map<String, Value>, name: &str, typed: Option<&T>) -> Result<Option<T>, KernelError> {
    let legacy = body.remove(name);
    match typed {
        Some(fact) => Ok(Some(fact.clone())),
        None => Ok(legacy.map(serde_json::from_value).transpose()?),
    }
}

fn put<T: Serialize>(body: &mut Map<String, Value>, name: &str, fact: Option<T>) -> Result<(), KernelError> {
    if let Some(fact) = fact {
        body.insert(name.into(), serde_json::to_value(fact)?);
    }
    Ok(())
}

fn encode_envelope(mut value: Value, provenance: Provenance) -> Result<Value, KernelError> {
    if provenance.text_write.is_none() && provenance.text_restore.is_none()
        && provenance.text_legacy.is_empty() && provenance.recovery.is_empty()
        && provenance.evidence.is_none()
    {
        return Ok(value);
    }
    value["fileRecordVersion"] = json!(VERSION);
    value["provenance"] = serde_json::to_value(provenance)?;
    Ok(value)
}

/// SQLite remains the source of the operation's original arguments and result.
/// Only the historical RPC and exact replay digest need their old layout.
#[derive(Clone, PartialEq)]
pub(super) struct FileRecord {
    envelope: Value,
    started: bool,
    provenance: Option<Provenance>,
}

impl FileRecord {
    pub(super) fn receipt(body: Value) -> Self {
        Self { envelope: body, started: false, provenance: None }
    }

    pub(super) fn start(
        mut intent: Value,
        text: Option<&TextProvenance>,
        restored: Option<&RestoredText>,
    ) -> Result<Self, KernelError> {
        let body = intent.as_object_mut().ok_or_else(|| KernelError::Storage("File operation has no body".into()))?;
        let provenance = Provenance {
            text_write: take(body, "textMutation", text)?,
            text_restore: take(body, "restoredText", restored)?,
            text_legacy: take_fields(body, TEXT),
            recovery: take_fields(body, RECOVERY),
            evidence: None,
        };
        Ok(Self { envelope: json!({ "intent": intent }), started: true, provenance: Some(provenance) })
    }

    pub(super) fn persist_started(mut self, admission: Option<TextAdmission>) -> Result<Value, KernelError> {
        let mut provenance = self.provenance.take().expect("new file intent");
        if let Some(admission) = admission {
            if let Some(text) = &mut provenance.text_write {
                text.admission = Some(admission);
            } else if let Some(text) = &mut provenance.text_restore {
                text.admission = Some(admission);
            } else {
                provenance.text_legacy.insert("admission".into(), serde_json::to_value(admission)?);
            }
        }
        encode_envelope(self.envelope, provenance)
    }

    pub(super) fn read(raw: &str, started: bool) -> Result<Self, KernelError> {
        let mut envelope: Value = serde_json::from_str(raw)?;
        let provenance = match envelope.as_object_mut().and_then(|root| root.remove("fileRecordVersion")) {
            None => None,
            Some(version) => {
                if version.as_u64() != Some(VERSION) {
                    return Err(KernelError::Storage("Unknown file operation record version".into()));
                }
                let facts = envelope.as_object_mut().unwrap().remove("provenance")
                    .ok_or_else(|| KernelError::Storage("File operation provenance is missing".into()))?;
                if started && !envelope["intent"].is_object() {
                    return Err(KernelError::Storage("File operation intent is missing".into()));
                }
                Some(serde_json::from_value(facts)?)
            }
        };
        Ok(Self { envelope, started, provenance })
    }

    pub(super) fn body(&self) -> &Value {
        if self.started { &self.envelope["intent"] } else { &self.envelope }
    }

    pub(super) fn rename_source_state(&self) -> Result<Option<super::file_resources::FileState>, KernelError> {
        self.envelope.get("renameSourceState").map(Deserialize::deserialize).transpose().map_err(Into::into)
    }

    pub(super) fn journal(&self) -> Journal<'_> {
        Journal { body: self.body(), stored: self.provenance.as_ref() }
    }

    pub(super) fn into_body(mut self) -> Value {
        if self.started {
            self.envelope.as_object_mut().and_then(|root| root.remove("intent")).unwrap_or_default()
        } else {
            self.envelope
        }
    }

    pub(super) fn into_wire(mut self) -> Result<Value, KernelError> {
        let Some(provenance) = self.provenance else { return Ok(self.envelope) };
        let body = if self.started { &mut self.envelope["intent"] } else { &mut self.envelope };
        let body = body.as_object_mut().ok_or_else(|| KernelError::Storage("File operation has no body".into()))?;
        put(body, "textMutation", provenance.text_write)?;
        put(body, "restoredText", provenance.text_restore)?;
        put_fields(body, provenance.text_legacy, TEXT);
        put_fields(body, provenance.recovery, RECOVERY);
        put(body, "__textReceipt", provenance.evidence)?;
        Ok(self.envelope)
    }

    /// Keep the original recovery owner and formatting provenance in the
    /// receipt. The admission snapshot only describes the started intent.
    pub(super) fn committed(&self, result: Value, evidence: Option<&Evidence>) -> Result<Value, KernelError> {
        let mut facts = if let Some(original) = &self.provenance {
            let mut text_write = original.text_write.clone();
            if let Some(text) = &mut text_write {
                text.admission = None;
            }
            Provenance {
                text_write,
                text_legacy: original.text_legacy.clone(),
                recovery: original.recovery.clone(),
                ..Default::default()
            }
        } else {
            let mut body = self.body().as_object().cloned().unwrap_or_default();
            let mut text = body.remove("textMutation");
            if let Some(fields) = text.as_mut().and_then(Value::as_object_mut) {
                fields.remove("admission");
            }
            Provenance {
                text_write: text.map(serde_json::from_value).transpose()?,
                text_legacy: take_fields(&mut body, TEXT),
                recovery: take_fields(&mut body, RECOVERY),
                ..Default::default()
            }
        };
        facts.text_legacy.retain(|key, value| match key.as_str() {
            "requestHash" | "grant" | "epoch" => value.is_string(),
            "format" | "originalFormat" | "conversion" => true,
            _ => false,
        });
        let has_turn = facts.recovery.get("turn").is_some_and(Value::is_object);
        facts.recovery.retain(|key, value| match key.as_str() {
            "artifactGrant" => value.is_string(),
            "turn" | "tool" => has_turn,
            _ => false,
        });
        if has_turn {
            facts.recovery.entry("tool").or_insert(Value::Null);
        }
        facts.evidence = evidence.cloned();
        encode_envelope(result, facts)
    }
}

pub(super) fn decode(raw: &str, started: bool) -> Result<Value, KernelError> {
    FileRecord::read(raw, started)?.into_wire()
}

/// A normalized view over a v25 record or the original legacy spelling.
/// Temporal fields from this view are evidence, never a live authorization.
pub(super) struct Journal<'a> {
    body: &'a Value,
    stored: Option<&'a Provenance>,
}

impl<'a> Journal<'a> {
    pub(super) fn original(body: &'a Value) -> Self { Self { body, stored: None } }

    fn write(&self) -> Option<&'a TextProvenance> {
        self.stored.and_then(|stored| stored.text_write.as_ref())
    }
    fn restore(&self) -> Option<&'a RestoredText> {
        self.stored.and_then(|stored| stored.text_restore.as_ref())
    }
    fn text(&self, key: &str, legacy: &str) -> &'a Value {
        if let Some(stored) = self.stored { return stored.text_legacy.get(key).unwrap_or(&Value::Null) }
        self.body.get("textMutation").or_else(|| self.body.get("restoredText"))
            .map_or(&self.body[legacy], |text| &text[key])
    }
    fn recovery(&self, key: &str, legacy: &str) -> &'a Value {
        if let Some(stored) = self.stored { return stored.recovery.get(key).unwrap_or(&Value::Null) }
        self.body.get("textMutation").map_or(&self.body[legacy], |text| &text["recovery"][key])
    }
    fn parse<T: DeserializeOwned + Clone>(fact: &'a Value) -> Result<Option<Cow<'a, T>>, KernelError> {
        if fact.is_null() { return Ok(None) }
        Ok(Some(Cow::Owned(T::deserialize(fact)?)))
    }
    pub(super) fn is_text_write(&self) -> bool {
        self.write().is_some() || self.body.get("textMutation").is_some()
            || self.text("explicitEncoding", "textChoice").is_boolean()
    }
    pub(super) fn grant(&self) -> Option<&'a str> {
        self.write().map(|v| v.grant.as_str()).or_else(|| self.restore().map(|v| v.grant.as_str()))
            .or_else(|| self.text("grant", "__nativeGrantId").as_str())
    }
    pub(super) fn epoch(&self) -> Option<&'a str> {
        self.write().map(|v| v.epoch.as_str()).or_else(|| self.restore().map(|v| v.epoch.as_str()))
            .or_else(|| self.text("epoch", "__nativeEpoch").as_str())
    }
    pub(super) fn hash(&self) -> Option<&'a str> {
        if self.restore().is_some() { return None }
        self.write().map(|v| v.request_hash.as_str()).or_else(|| self.text("requestHash", "__nativeRequestHash").as_str())
    }
    pub(super) fn format(&self) -> Result<Option<Cow<'a, Format>>, KernelError> {
        if let Some(v) = self.write() { return Ok(Some(Cow::Borrowed(&v.format))) }
        if let Some(v) = self.restore() { return Ok(Some(Cow::Borrowed(&v.format))) }
        Self::parse(self.text("format", "__textFormat"))
    }
    pub(super) fn has_format(&self) -> bool {
        self.write().is_some() || self.restore().is_some() || !self.text("format", "__textFormat").is_null()
    }
    pub(super) fn original_format(&self) -> Result<Option<Cow<'a, Format>>, KernelError> {
        if let Some(v) = self.write() { return Ok(v.original_format.as_ref().map(Cow::Borrowed)) }
        if let Some(v) = self.restore() { return Ok(v.original_format.as_ref().map(Cow::Borrowed)) }
        Self::parse(self.text("originalFormat", "__textSourceFormat"))
    }
    pub(super) fn conversion(&self) -> Result<Option<Cow<'a, EncodingChange>>, KernelError> {
        if let Some(v) = self.write() { return Ok(v.conversion.as_ref().map(Cow::Borrowed)) }
        if let Some(v) = self.restore() { return Ok(v.conversion.as_ref().map(Cow::Borrowed)) }
        let v = self.text("conversion", "__textConversion");
        if v.is_object() { return Self::parse(v) }
        Ok(None)
    }
    pub(super) fn explicit_encoding(&self) -> Option<bool> {
        self.write().map(|v| v.explicit_encoding).or_else(|| self.restore().map(|v| v.explicit_encoding))
            .or_else(|| self.text("explicitEncoding", "textChoice").as_bool())
    }
    pub(super) fn branch(&self) -> Option<&'a str> {
        if let Some(v) = self.write() { return v.branch.as_deref() }
        if let Some(v) = self.restore() { return v.branch.as_deref() }
        self.text("branch", "__textBranchId").as_str()
    }
    pub(super) fn branch_path(&self) -> Option<&'a str> {
        self.text("branchPath", "__textBranchPath").as_str()
    }
    pub(super) fn policy_root(&self) -> Option<&'a str> {
        if let Some(v) = self.write() { return v.policy_root.as_deref() }
        if let Some(v) = self.restore() { return v.policy_root.as_deref() }
        self.text("policyRoot", "__textPolicyRoot").as_str()
    }
    pub(super) fn source_mode(&self) -> Option<&'a str> {
        use varin_runtime::SourceMode;
        let mode = self.write().map(|v| v.source_mode).or_else(|| self.restore().map(|v| v.source_mode));
        match mode {
            Some(SourceMode::FixedBranch) => Some("fixed_branch"),
            Some(SourceMode::Materialized) => Some("materialized"),
            Some(SourceMode::LiveRoot) => Some("live_root"),
            Some(SourceMode::NativeWorkspace) => Some("native_workspace"),
            None => self.text("sourceMode", "__textSourceMode").as_str(),
        }
    }
    pub(super) fn turn(&self) -> Option<&'a Value> {
        if let Some(write) = self.write() { return write.recovery.as_ref().map(|v| &v.turn) }
        let v = self.recovery("turn", "__recoveryTurn");
        (!v.is_null()).then_some(v)
    }
    pub(super) fn tool(&self) -> Option<&'a str> {
        if let Some(write) = self.write() { return write.recovery.as_ref().map(|v| v.tool.as_str()) }
        self.recovery("tool", "__recoveryTool").as_str()
    }
    pub(super) fn before_owner(&self) -> Option<&'a str> {
        if let Some(write) = self.write() { return write.recovery.as_ref().and_then(|v| v.before_owner.as_deref()) }
        self.recovery("beforeOwner", "__recoveryBeforeOwner").as_str()
    }
    pub(super) fn artifact_grant(&self) -> Option<&'a str> {
        self.stored.map_or(&self.body["__artifactGrantId"], |stored| stored.recovery.get("artifactGrant").unwrap_or(&Value::Null)).as_str()
    }
    pub(super) fn admission(&self) -> Result<Option<Cow<'a, TextAdmission>>, KernelError> {
        if let Some(v) = self.write() { return Ok(v.admission.as_ref().map(Cow::Borrowed)) }
        if let Some(v) = self.restore() { return Ok(v.admission.as_ref().map(Cow::Borrowed)) }
        Self::parse(self.text("admission", "__textAdmission"))
    }
}
