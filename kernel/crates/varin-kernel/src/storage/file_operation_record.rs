//! The database record for file effects. Original method arguments retain their
//! spelling and hash. Only the Storage owner can attach execution provenance.
use super::*;
use super::text_commit::TextProvenance;
use super::text_formats::{Evidence, RestoredText};
use serde::{Deserialize, Serialize};
use serde::de::DeserializeOwned;
use serde_json::Map;

const VERSION: u64 = 1;
pub(super) const SCHEMA_IDENTITY: &[u8] = b"file-operation-provenance-v1";

#[derive(Default, Serialize, Deserialize)]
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

fn take<T: DeserializeOwned>(body: &mut Map<String, Value>, name: &str) -> Result<Option<T>, KernelError> {
    Ok(body.remove(name).map(serde_json::from_value).transpose()?)
}

fn put<T: Serialize>(body: &mut Map<String, Value>, name: &str, fact: Option<T>) -> Result<(), KernelError> {
    if let Some(fact) = fact {
        body.insert(name.into(), serde_json::to_value(fact)?);
    }
    Ok(())
}

/// Keep both SQL access fields and the historical request digest independent
/// of the representation of privileged provenance.
pub(super) fn encode(mut value: Value, started: bool, evidence: Option<&Evidence>) -> Result<Value, KernelError> {
    let body = match if started { value.get_mut("intent") } else { Some(&mut value) }
        .and_then(Value::as_object_mut) {
        Some(body) => body,
        None => return Err(KernelError::Storage("File operation has no body".into())),
    };
    let provenance = Provenance {
        text_write: take(body, "textMutation")?,
        text_restore: take(body, "restoredText")?,
        text_legacy: take_fields(body, TEXT),
        recovery: take_fields(body, RECOVERY),
        evidence: evidence.cloned(),
    };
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

/// The existing internal and wire projections share the same historical field
/// names. A row read is the only place that expands the stored record into that
/// projection. No provenance enters through a public method's arguments.
pub(super) fn decode(raw: &str, started: bool) -> Result<Value, KernelError> {
    let mut value: Value = serde_json::from_str(raw)?;
    let Some(root) = value.as_object_mut() else { return Ok(value) };
    let Some(version) = root.remove("fileRecordVersion") else { return Ok(value) };
    if version.as_u64() != Some(VERSION) {
        return Err(KernelError::Storage("Unknown file operation record version".into()));
    }
    let provenance: Provenance = serde_json::from_value(root.remove("provenance")
        .ok_or_else(|| KernelError::Storage("File operation provenance is missing".into()))?)?;
    let body = if started { root.get_mut("intent").and_then(Value::as_object_mut)
        .ok_or_else(|| KernelError::Storage("File operation intent is missing".into()))? } else { root };
    put(body, "textMutation", provenance.text_write)?;
    put(body, "restoredText", provenance.text_restore)?;
    put_fields(body, provenance.text_legacy, TEXT);
    put_fields(body, provenance.recovery, RECOVERY);
    put(body, "__textReceipt", provenance.evidence)?;
    Ok(value)
}
