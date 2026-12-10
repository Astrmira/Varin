//! Harness configuration and receipts for operations on an original harness session.
use super::*;
use serde::Deserialize;

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum HarnessConfigurationCommand {
    Settings,
    /// Host-observed metadata, separate from user configuration and its revision.
    InspectCapabilities {
        configuration_id: String,
        configuration: Value,
    },
    ClaimCapabilities {
        configuration_id: String,
        configuration: Value,
    },
    CacheCapabilities {
        configuration_id: String,
        configuration: Value,
        generation: u64,
        /// A detection invalidation compares this original generation, then fences old writers.
        invalidate: Option<bool>,
        agent_version: Option<String>,
        capabilities: Option<Value>,
    },
    Configure {
        key: String,
        expected_revision: u64,
        value: Value,
    },

    BeginNativeOperation { key: String, intent: Value },
    FinishNativeOperation { key: String, intent: Value, receipt: Value },
}

pub(super) fn initialize(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch("CREATE TABLE harness_settings(id TEXT PRIMARY KEY,body TEXT NOT NULL)")?;
    tx.execute("INSERT INTO harness_settings VALUES('settings',?1)",
        [encode(&json!({"revision":0,"defaultAgent":null,"agents":[]}))?])?;
    Ok(())
}

pub(super) fn check_format(db: &Connection) -> Result<()> {
    db.prepare("SELECT id,body FROM harness_settings")?;
    Ok(())
}

impl Catalog {
    pub fn harness_configuration(&mut self, command: HarnessConfigurationCommand) -> Result<Value> {
        use HarnessConfigurationCommand::*;
        let key = match &command { Configure { key, .. } => Some(format!("harness-configure:{key}")), _ => None };
        let intent = encode(&command)?;
        let tx = self.db.transaction()?;
        if let Some(key) = &key {
            let previous: Option<(String,String)> = tx.query_row("SELECT intent,receipt FROM commands WHERE id=?1",
                [key], |row| Ok((row.get(0)?,row.get(1)?))).optional()?;
            if let Some((saved,receipt)) = previous {
                if saved != intent { return Err(RuntimeError::Conflict("Harness configuration command changed".into())); }
                return Ok(serde_json::from_str(&receipt)?);
            }
        }
        let result = match command {
            Settings => settings(&tx)?,
            BeginNativeOperation { key, intent } => begin_operation(&tx, &key, &intent)?,
            FinishNativeOperation { key, intent, receipt } => finish_operation(&tx, &key, &intent, &receipt)?,
            HarnessConfigurationCommand::InspectCapabilities { configuration_id, configuration } => {
                let cache = capability_cache(&tx)?;
                let entry = &cache[&configuration_id];
                if entry["configuration"] == configuration && entry["generation"].as_u64().is_some() {
                    json!({"generation":entry["generation"],"agentVersion":entry["agentVersion"]})
                } else { Value::Null }
            },
            HarnessConfigurationCommand::ClaimCapabilities { configuration_id, configuration } => {
                let settings: Value = record(&tx, "harness_settings", "settings")?;
                let current = settings["agents"].as_array().and_then(|agents|
                    agents.iter().find(|agent| agent["id"] == configuration_id));
                if current.is_some_and(|agent| capability_configuration(agent) == configuration) {
                    let generation = next_capability_generation(&tx)?;
                    let mut cache = capability_cache(&tx)?;
                    if cache[&configuration_id]["configuration"] != configuration {
                        cache[&configuration_id] = json!({"configuration":configuration});
                    }
                    cache[&configuration_id]["generation"] = json!(generation);
                    save_capability_metadata(&tx, "capabilities", &cache)?;
                    json!(generation)
                } else { Value::Null }
            },
            HarnessConfigurationCommand::CacheCapabilities { configuration_id, configuration, generation, invalidate, agent_version, capabilities } => {
                let settings: Value = record(&tx, "harness_settings", "settings")?;
                // A late reply from an old process must not replace a newer launch's metadata.
                let current = settings["agents"].as_array().and_then(|agents|
                    agents.iter().find(|agent| agent["id"] == configuration_id));
                if current.is_some_and(|agent| capability_configuration(agent) == configuration) {
                    let mut cache = capability_cache(&tx)?;
                    let entry = &cache[&configuration_id];
                    // The original Catalog assigns this claim before probing/connecting. Wall
                    // clocks, slow handshakes and late old-version callbacks cannot defeat it.
                    let stale = entry["generation"].as_u64() != Some(generation);
                    if stale { return Ok(Value::Null); }
                    if invalidate == Some(true) {
                        let generation = next_capability_generation(&tx)?;
                        cache[&configuration_id] = json!({"configuration":configuration,"generation":generation});
                    } else if let Some(capabilities) = capabilities {
                        let version = agent_version.as_deref().filter(|version| !version.trim().is_empty())
                            .ok_or_else(|| RuntimeError::Invalid("capability cache requires an actual program version".into()))?;
                        if !capabilities.is_object() || !capabilities["models"].is_array() {
                            return Err(RuntimeError::Invalid("invalid external capabilities".into()));
                        }
                        cache[&configuration_id] = json!({"configuration":configuration,
                            "agentVersion":version,"generation":generation,"capabilities":capabilities,"cachedAt":threads::now_ms()?});
                    } else if cache[&configuration_id]["capabilities"].is_object() {
                        // Keep the last successful catalogue until the replacement supplies its own.
                        cache[&configuration_id]["generation"] = json!(generation);
                    } else {
                        cache[&configuration_id] = json!({"configuration":configuration,
                            "agentVersion":agent_version,"generation":generation});
                    }
                    save_capability_metadata(&tx, "capabilities", &cache)?;
                }
                Value::Null
            },
            HarnessConfigurationCommand::Configure {
                expected_revision,
                mut value,
                ..
            } => {
                let old: Value = record(&tx, "harness_settings", "settings")?;
                if old["revision"].as_u64() != Some(expected_revision) {
                    return Err(RuntimeError::Conflict(
                        "external Agent settings changed".into(),
                    ));
                }
                if !value.is_object() || !value["agents"].is_array() {
                    return Err(RuntimeError::Invalid(
                        "invalid external Agent settings".into(),
                    ));
                }
                for agent in value["agents"].as_array_mut().unwrap() {
                    // Old clients still submit enabled; current clients submit the explicit intent.
                    let availability = agent.get("availability").and_then(Value::as_str).map(str::to_owned)
                        .unwrap_or_else(|| if agent["enabled"] == true { "enabled".into() } else { "disabled".into() });
                    if !["auto", "enabled", "disabled"].contains(&availability.as_str()) {
                        return Err(RuntimeError::Invalid("Invalid external executor availability".into()));
                    }
                    agent["enabled"] = json!(availability != "disabled");
                    agent["availability"] = json!(availability);
                }
                // Keep the last catalogue for the same product while its executable changes.
                value.as_object_mut().unwrap().remove("capabilityCache");
                if value.get("idleMinutes").is_none() {
                    if let Some(minutes) = old.get("idleMinutes") {
                        value["idleMinutes"] = minutes.clone();
                    }
                }
                let mut cache = capability_cache(&tx)?;
                cache.as_object_mut().unwrap().retain(|id, entry| {
                    let Some(agent) = value["agents"].as_array().unwrap().iter().find(|agent| agent["id"] == *id) else { return false; };
                    let next = capability_configuration(agent);
                    if next["harness"] != entry["configuration"]["harness"] || next["profileId"] != entry["configuration"]["profileId"] {
                        return false;
                    }
                    if next != entry["configuration"] {
                        entry["configuration"] = next;
                        entry.as_object_mut().unwrap().remove("generation");
                    }
                    true
                });
                save_capability_metadata(&tx, "capabilities", &cache)?;
                value["revision"] = json!(expected_revision + 1);
                put(&tx, "harness_settings", "settings", &value)?;
                event(
                    &tx,
                    "external-settings",
                    expected_revision + 1,
                    "external.settings",
                    Value::Null,
                )?;
                settings(&tx)?
            }
        };
        if let Some(key) = &key {
            tx.execute("INSERT INTO commands(id,intent,receipt) VALUES(?1,?2,?3)",params![key,intent,encode(&result)?])?;
        }
        tx.commit()?;
        Ok(result)
    }
}

fn capability_configuration(agent: &Value) -> Value {
    let mut value = json!({"harness":agent["harness"],"command":agent["command"],"args":agent["args"]});
    if let Some(profile) = agent["profileId"].as_str() { value["profileId"] = json!(profile); }
    value
}
fn capability_cache(db: &Connection) -> Result<Value> {
    let body: Option<String> = db.query_row("SELECT body FROM harness_settings WHERE id='capabilities'", [], |row| row.get(0)).optional()?;
    let value: Value = body.map(|body| serde_json::from_str(&body)).transpose()?.unwrap_or_else(|| json!({}));
    if !value.is_object() { return Err(RuntimeError::Invalid("invalid external capability cache".into())); }
    Ok(value)
}
/// These additive metadata rows may not exist in an already-opened Catalog. The
/// general `put` helper only updates existing records and must not be used here.
fn save_capability_metadata<T: Serialize>(tx: &Transaction<'_>, key: &str, value: &T) -> Result<()> {
    tx.execute(
        "INSERT INTO harness_settings(id,body) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
        params![key, encode(value)?],
    )?;
    Ok(())
}
fn next_capability_generation(tx: &Transaction<'_>) -> Result<u64> {
    let previous: Option<String> = tx.query_row("SELECT body FROM harness_settings WHERE id='capability_sequence'", [], |row| row.get(0)).optional()?;
    let previous: u64 = previous.map(|body| serde_json::from_str(&body)).transpose()?.unwrap_or(0);
    let generation = previous.checked_add(1).ok_or_else(|| RuntimeError::Invalid("external capability sequence exhausted".into()))?;
    save_capability_metadata(tx, "capability_sequence", &generation)?;
    Ok(generation)
}
fn settings(db: &Connection) -> Result<Value> {
    let mut settings: Value = record(db, "harness_settings", "settings")?;
    let cache = capability_cache(db)?;
    let mut visible = serde_json::Map::new();
    for agent in settings["agents"].as_array().into_iter().flatten() {
        let Some(id) = agent["id"].as_str() else { continue };
        let entry = &cache[id];
        if entry["configuration"] == capability_configuration(agent) && entry["capabilities"].is_object()
            && entry["agentVersion"].as_str().is_some_and(|version| !version.is_empty()) {
            let mut entry = entry.clone();
            entry.as_object_mut().unwrap().remove("configuration");
            entry.as_object_mut().unwrap().remove("generation");
            visible.insert(id.to_owned(), entry);
        }
    }
    settings["capabilityCache"] = Value::Object(visible);
    Ok(settings)
}

pub(super) fn begin_operation(tx: &Transaction<'_>, key: &str, intent: &Value) -> Result<Value> {
    if key.trim().is_empty() { return Err(RuntimeError::Invalid("Harness operation key is empty".into())); }
    let key = format!("native-operation:{key}");
    let intent = encode(intent)?;
    let existing: Option<(String, String)> = tx.query_row(
        "SELECT intent,receipt FROM commands WHERE id=?1", [&key],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional()?;
    if let Some((saved, receipt)) = existing {
        if saved != intent {
            return Err(RuntimeError::Conflict("native operation key was reused with different input".into()));
        }
        return Ok(serde_json::from_str(&receipt)?);
    }
    tx.execute("INSERT INTO commands VALUES(?1,?2,?3)",
        params![key, intent, encode(&json!({"state":"dispatched"}))?])?;
    Ok(json!({"state":"begin"}))
}

pub(super) fn finish_operation(tx: &Transaction<'_>, key: &str, intent: &Value, receipt: &Value) -> Result<Value> {
    let key = format!("native-operation:{key}");
    let body: String = tx.query_row(
        "SELECT receipt FROM commands WHERE id=?1 AND intent=?2",
        params![key, encode(intent)?], |r| r.get(0),
    )?;
    let saved: Value = serde_json::from_str(&body)?;
    if &saved == receipt {
        return Ok(saved);
    }
    if saved["state"] != "dispatched" || !matches!(receipt["state"].as_str(), Some("confirmed" | "rejected")) {
        return Err(RuntimeError::Conflict("native operation receipt is already settled".into()));
    }
    tx.execute("UPDATE commands SET receipt=?2 WHERE id=?1", params![key, encode(receipt)?])?;
    Ok(receipt.clone())
}


pub(super) fn migrate(tx: &Transaction<'_>) -> Result<()> {
    initialize(tx)?;
    tx.execute_batch("
        INSERT INTO harness_settings SELECT id,body FROM external_settings WHERE true
        ON CONFLICT(id) DO UPDATE SET body=excluded.body;
        INSERT INTO commands(id,intent,receipt)
        SELECT CASE WHEN id GLOB 'configure:*' THEN 'harness-' || id ELSE id END,intent,receipt
        FROM external_commands WHERE id GLOB 'native-operation:*' OR id GLOB 'configure:*';
    ")?;
    Ok(())
}
