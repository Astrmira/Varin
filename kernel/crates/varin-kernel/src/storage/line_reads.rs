//! Line selection over the original byte stream, shared by live and fixed sources.
use super::*;

pub(crate) struct LineRead;
impl LineRead {
    pub(crate) fn from_params(params: &Value) -> Result<Option<Self>, KernelError> {
        Self::validate(
            params.get("startLine").map(|value| value.as_u64().unwrap_or(0)),
            params.get("endLine").map(|value| value.as_u64().unwrap_or(0)),
            params["offset"].as_u64().unwrap_or(0),
            params.get("length").map(|value| value.as_u64().unwrap_or(0)),
        ).map(|range| range.map(|_| Self))
    }

    pub(crate) fn validate(first: Option<u64>, last: Option<u64>, offset: u64, length: Option<u64>) -> Result<Option<(u64, u64)>, KernelError> {
        if first.is_none() && last.is_none() { return Ok(None); }
        let invalid = || KernelError::Operation("Use positive, inclusive startLine/endLine without a byte offset or length".into());
        let first = first.filter(|value| *value > 0).ok_or_else(invalid)?;
        let last = last.unwrap_or(u64::MAX);
        if last < first || offset != 0 || length.is_some() { return Err(invalid()); }
        Ok(Some((first, last)))
    }
}
