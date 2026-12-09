//! Identity matching is independent from the OS query so ambiguity is tested
//! without a fake desktop pretending to establish Windows behavior.
use crate::protocol::{Failure, Rect, Result};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementRecord {
    #[serde(default)]
    pub index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_element_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_index: Option<usize>,
    #[serde(default)]
    pub depth: usize,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub platform_role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expanded: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focused: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_children: Option<bool>,
    #[serde(default)]
    pub has_more_children: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ancestor_names: Vec<String>,
    #[serde(default)]
    pub runtime_id: Vec<i32>,
    #[serde(default)]
    pub automation_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub control_type: String,
    #[serde(default)]
    pub localized_control_type: String,
    #[serde(default)]
    pub class_name: String,
    #[serde(default)]
    pub value: String,
    #[serde(skip)]
    pub value_available: bool,
    #[serde(default)]
    pub native_window_handle: isize,
    pub frame: Option<Rect>,
    #[serde(default)]
    pub actions: Vec<String>,
}

pub fn relocate(observed: &ElementRecord, live: &[ElementRecord]) -> Result<Option<usize>> {
    if !observed.runtime_id.is_empty() {
        if let Some(index) = live
            .iter()
            .position(|item| item.runtime_id == observed.runtime_id)
        {
            return Ok(Some(index));
        }
    }
    let ids: Vec<usize> = live
        .iter()
        .enumerate()
        .filter(|(_, item)| {
            !observed.automation_id.trim().is_empty()
                && item.automation_id == observed.automation_id
                && item.control_type == observed.control_type
        })
        .map(|(index, _)| index)
        .collect();
    let mut candidates = if ids.is_empty() {
        live.iter()
            .enumerate()
            .filter(|(_, item)| {
                !observed.name.trim().is_empty()
                    && item.name == observed.name
                    && item.control_type == observed.control_type
            })
            .map(|(index, _)| index)
            .collect()
    } else {
        ids
    };
    if candidates.len() > 1
        && !observed.automation_id.trim().is_empty()
        && !observed.name.trim().is_empty()
    {
        let named: Vec<usize> = candidates
            .iter()
            .copied()
            .filter(|index| live[*index].name == observed.name)
            .collect();
        if !named.is_empty() {
            candidates = named;
        }
    }
    match candidates.as_slice() {
        [] => Ok(None),
        [index] => Ok(Some(*index)),
        _ => Err(Failure::new(
            "target-changed",
            "Observed element has multiple matching controls; observe again and choose a distinguishable element",
        )),
    }
}

pub fn check_geometry(
    actual: Rect,
    expected: Option<Rect>,
    dpi: f64,
    expected_dpi: Option<f64>,
) -> Result<()> {
    if !actual.valid() {
        return Err(Failure::new(
            "target-unavailable",
            "The selected window has no usable bounds",
        ));
    }
    if expected.is_some_and(|bounds| bounds != actual) {
        return Err(Failure::new(
            "target-changed",
            "Window geometry changed since the observation; observe again",
        ));
    }
    if expected_dpi.is_some_and(|expected| expected != dpi) {
        return Err(Failure::new(
            "target-changed",
            "Window DPI changed since the observation; observe again",
        ));
    }
    Ok(())
}


/// The bounded traversal uses exactly the same known facts as property reads.
/// `None` means a requested state was unavailable, never a false comparison.
pub fn matches(record: &ElementRecord, query: &serde_json::Value) -> Option<bool> {
    use serde_json::Value;
    if query.is_null() {
        return Some(true);
    }
    let query = query.as_object()?;
    let mut unknown = false;
    for (name, expected) in query {
        let actual = match name.as_str() {
            "nameMatch" | "valueMatch" => continue,
            "name" => Some(Value::String(record.name.clone())),
            "role" => (!record.role.is_empty()).then(|| Value::String(record.role.clone())),
            "value" => record
                .value_available
                .then(|| Value::String(record.value.clone())),
            "enabled" => record.enabled.map(Value::Bool),
            "checked" => record.checked.clone(),
            "selected" => record.selected.map(Value::Bool),
            "expanded" => record.expanded.map(Value::Bool),
            "focused" => record.focused.map(Value::Bool),
            _ => None,
        };
        let Some(actual) = actual else {
            unknown = true;
            continue;
        };
        let contains =
            query.get(&format!("{name}Match")).and_then(Value::as_str) == Some("contains");
        let equal = if contains {
            actual.as_str()?.contains(expected.as_str()?)
        } else if name == "role" {
            actual == *expected || expected.as_str() == Some(record.platform_role.as_str())
        } else {
            actual == *expected
        };
        if !equal {
            return Some(false);
        }
    }
    if unknown { None } else { Some(true) }
}
