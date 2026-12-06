//! Formatting and resolution of model-visible wall-clock timestamps and follow-up instants.
//! Uses time zones via `jiff` with the same `YYYY-MM-DDTHH:MM:SS±HH:MM [Zone]` representation
//! as `@varin/protocol`'s `formatMessageTime`.
use crate::catalog::observations::MAX_DEADLINE_MS;
use crate::RuntimeError;
use jiff::{
    civil::DateTime,
    tz::{Offset, TimeZone},
    Span, Timestamp, ZonedDateTime,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MessageTimeConfig {
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
}

impl Default for MessageTimeConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            time_zone: None,
        }
    }
}

/// The Host owns the settings file. The Catalog holds a resolved projection for delivery.
#[derive(Clone)]
pub struct MessageTime {
    enabled: bool,
    zone: TimeZone,
    zone_name: String,
}

impl MessageTime {
    pub fn new(config: MessageTimeConfig) -> Result<Self, RuntimeError> {
        let (zone, zone_name) = resolve_time_zone(config.time_zone.as_deref())?;
        Ok(Self { enabled: config.enabled, zone, zone_name })
    }

    pub(crate) fn zone_name(&self) -> &str {
        &self.zone_name
    }

    pub(crate) fn delivery_timestamp(&self) -> Result<Option<String>, RuntimeError> {
        if !self.enabled {
            return Ok(None);
        }
        let millis = crate::catalog::observations::wall_time_ms()?;
        self.format(millis).map(Some)
    }

    pub(crate) fn format(&self, at_ms: u64) -> Result<String, RuntimeError> {
        format_timestamp(at_ms, &self.zone, &self.zone_name)
    }
}

impl Default for MessageTime {
    fn default() -> Self {
        Self::new(MessageTimeConfig::default()).expect("the default time zone resolves to the system zone or UTC")
    }
}

pub fn resolve_time_zone(requested: Option<&str>) -> Result<(TimeZone, String), RuntimeError> {
    if let Some(raw) = requested.map(str::trim).filter(|value| !value.is_empty()) {
        let tz = if raw.starts_with(['+', '-']) {
            jiff::fmt::temporal::DateTimeParser::new().parse_time_zone(raw)
        } else {
            TimeZone::get(raw)
        }
        .map_err(|_| RuntimeError::Invalid(format!("invalid time zone: {raw}")))?;
        let name = tz.iana_name().unwrap_or(raw).to_owned();
        return Ok((tz, name));
    }
    let system = TimeZone::system();
    if let Some(name) = system.iana_name() {
        return Ok((system.clone(), name.to_owned()));
    }
    Ok((TimeZone::UTC, "UTC".to_owned()))
}

fn format_offset(offset: Offset) -> String {
    let total = offset.seconds();
    if total == 0 {
        return "+00:00".to_owned();
    }
    let sign = if total < 0 { '-' } else { '+' };
    let abs = total.unsigned_abs();
    let hours = abs / 3600;
    let minutes = (abs % 3600) / 60;
    let seconds = abs % 60;
    if seconds == 0 {
        format!("{sign}{hours:02}:{minutes:02}")
    } else {
        format!("{sign}{hours:02}:{minutes:02}:{seconds:02}")
    }
}

pub fn format_zoned_message_time(zoned: &ZonedDateTime, fallback_label: &str) -> String {
    let dt = zoned.datetime();
    let offset = format_offset(zoned.offset());
    let label = zoned.time_zone().iana_name().unwrap_or(fallback_label);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{offset} [{label}]",
        dt.year(),
        dt.month(),
        dt.day(),
        dt.hour(),
        dt.minute(),
        dt.second(),
    )
}

pub fn format_timestamp_ms(at_ms: u64, time_zone: Option<&str>) -> Result<String, RuntimeError> {
    let (zone, name) = resolve_time_zone(time_zone)?;
    format_timestamp(at_ms, &zone, &name)
}

fn format_timestamp(at_ms: u64, zone: &TimeZone, name: &str) -> Result<String, RuntimeError> {
    let millis = i64::try_from(at_ms).map_err(|_| {
        RuntimeError::Invalid("timestamp exceeds signed millisecond range".into())
    })?;
    let ts = Timestamp::from_millisecond(millis).map_err(|e| {
        RuntimeError::Invalid(format!("timestamp out of range: {e}"))
    })?;
    let zoned = ts.to_zoned_datetime(zone.clone());
    Ok(format_zoned_message_time(&zoned, name))
}

fn checked_deadline_ms(ts: Timestamp) -> Result<u64, RuntimeError> {
    let millis = ts.as_millisecond();
    if millis < 0 {
        return Err(RuntimeError::Invalid(
            "follow-up instant must not precede the Unix epoch".into(),
        ));
    }
    let ms = millis as u64;
    if ms > MAX_DEADLINE_MS {
        return Err(RuntimeError::Invalid(
            "follow-up instant exceeds the native wall-clock timer representation".into(),
        ));
    }
    Ok(ms)
}

/// Resolve an `at` trigger specified via `at` (ISO 8601 with offset or IANA zone, or local ISO
/// datetime paired with `timeZone`), `after` (ISO 8601 or compact relative duration such as
/// `PT30M`, `30m`, `2h`, `1d`), or `atMs` (Unix milliseconds) into canonical `(at_ms, zone_name)`.
pub fn resolve_followup_instant(
    at: Option<&str>,
    after: Option<&str>,
    at_ms: Option<u64>,
    time_zone: Option<&str>,
    fallback_zone: Option<&str>,
    now_ms: u64,
) -> Result<(u64, Option<String>), RuntimeError> {
    let supplied = usize::from(at.is_some())
        + usize::from(after.is_some())
        + usize::from(at_ms.is_some());
    if supplied != 1 {
        return Err(RuntimeError::Invalid(
            "at trigger requires exactly one of at, after, or atMs".into(),
        ));
    }
    let explicit_zone = time_zone
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|raw| {
            let tz = TimeZone::get(raw).map_err(|_| {
                RuntimeError::Invalid(format!("invalid IANA time zone: {raw}"))
            })?;
            let name = tz.iana_name().unwrap_or(raw).to_owned();
            Ok::<_, RuntimeError>((tz, name))
        })
        .transpose()?;

    if let Some(ms) = at_ms {
        if ms > MAX_DEADLINE_MS {
            return Err(RuntimeError::Invalid(
                "follow-up instant exceeds the native wall-clock timer representation".into(),
            ));
        }
        let zone_name = explicit_zone
            .map(|(_, name)| name)
            .or_else(|| fallback_zone.map(str::to_owned));
        return Ok((ms, zone_name));
    }

    if let Some(raw_after) = after {
        let trimmed = raw_after.trim();
        if trimmed.is_empty() {
            return Err(RuntimeError::Invalid(
                "relative duration `after` cannot be empty".into(),
            ));
        }
        let span: Span = trimmed.parse().map_err(|e| {
            RuntimeError::Invalid(format!(
                "invalid relative duration `{trimmed}` (expected e.g. `15m`, `2h`, `1d`, or `PT30M`): {e}"
            ))
        })?;
        if span.is_negative() || span.is_zero() {
            return Err(RuntimeError::Invalid(
                "relative duration `after` must be positive".into(),
            ));
        }
        let now_ts = Timestamp::from_millisecond(i64::try_from(now_ms).map_err(|_| {
            RuntimeError::Invalid("current wall clock is out of range".into())
        })?)
        .map_err(|e| RuntimeError::Invalid(e.to_string()))?;
        let (tz, zone_label) = match explicit_zone {
            Some(pair) => pair,
            None => resolve_time_zone(fallback_zone)?,
        };
        let target = now_ts
            .to_zoned_datetime(tz)
            .checked_add(span)
            .map_err(|e| RuntimeError::Invalid(format!("duration overflowed wall clock: {e}")))?;
        return Ok((checked_deadline_ms(target.timestamp())?, Some(zone_label)));
    }

    let raw_at = at.expect("checked supplied == 1").trim();
    if raw_at.is_empty() {
        return Err(RuntimeError::Invalid("`at` timestamp cannot be empty".into()));
    }
    // 1. RFC 9557 zoned instant, e.g. `2026-01-02T09:30:00+08:00[Asia/Shanghai]` or `2026-01-02T09:30:00[Asia/Shanghai]`.
    if raw_at.contains('[') {
        let zoned: ZonedDateTime = raw_at.parse().map_err(|e| {
            RuntimeError::Invalid(format!("invalid zoned ISO 8601 timestamp `{raw_at}`: {e}"))
        })?;
        let label = explicit_zone
            .map(|(_, name)| name)
            .or_else(|| zoned.time_zone().iana_name().map(str::to_owned));
        return Ok((checked_deadline_ms(zoned.timestamp())?, label));
    }
    // 2. ISO 8601 / RFC 3339 instant with explicit numeric offset or `Z`.
    let has_explicit_offset = raw_at.ends_with(['Z', 'z']) || {
        if let Some((_, time_part)) = raw_at.split_once(['T', 't', ' ']) {
            time_part.contains('+') || time_part.contains('-')
        } else {
            false
        }
    };
    if has_explicit_offset {
        let ts: Timestamp = raw_at.parse().map_err(|e| {
            RuntimeError::Invalid(format!("invalid ISO 8601 timestamp `{raw_at}`: {e}"))
        })?;
        let label = explicit_zone
            .map(|(_, name)| name)
            .or_else(|| fallback_zone.map(str::to_owned));
        return Ok((checked_deadline_ms(ts)?, label));
    }
    // 3. Civil ISO 8601 date-time paired with an explicit `timeZone`.
    let Some((tz, zone_label)) = explicit_zone else {
        return Err(RuntimeError::Invalid(
            "ISO 8601 `at` without a UTC offset requires an explicit `timeZone` (e.g. `Asia/Shanghai`) or offset (e.g. `+08:00`)"
                .into(),
        ));
    };
    let civil: DateTime = raw_at.parse().map_err(|e| {
        RuntimeError::Invalid(format!("invalid local ISO 8601 date-time `{raw_at}`: {e}"))
    })?;
    let zoned = civil.to_zoned_datetime(tz).map_err(|e| {
        RuntimeError::Invalid(format!("cannot resolve `{raw_at}` in `{zone_label}`: {e}"))
    })?;
    Ok((checked_deadline_ms(zoned.timestamp())?, Some(zone_label)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_named_zones_and_fixed_offsets_like_protocol() {
        // 2026-01-01T16:05:06Z == 1767283506000
        assert_eq!(
            format_timestamp_ms(1_767_283_506_000, Some("Asia/Shanghai")).unwrap(),
            "2026-01-02T00:05:06+08:00 [Asia/Shanghai]"
        );
        // 2026-07-01T12:05:06Z == 1782907506000
        assert_eq!(
            format_timestamp_ms(1_782_907_506_000, Some("America/New_York")).unwrap(),
            "2026-07-01T08:05:06-04:00 [America/New_York]"
        );
        assert_eq!(
            format_timestamp_ms(1_767_283_506_000, Some("+05:30")).unwrap(),
            "2026-01-01T21:35:06+05:30 [+05:30]"
        );
    }

    #[test]
    fn resolves_iso_offset_zoned_civil_and_relative_durations() {
        let now = 1_767_283_506_000_u64; // 2026-01-01T16:05:06Z
        let (ms, _) = resolve_followup_instant(
            Some("2026-01-02T00:05:06+08:00"),
            None,
            None,
            None,
            Some("Asia/Shanghai"),
            now,
        )
        .unwrap();
        assert_eq!(ms, now);

        let (ms_civil, zone) = resolve_followup_instant(
            Some("2026-01-02T01:05:06"),
            None,
            None,
            Some("Asia/Shanghai"),
            None,
            now,
        )
        .unwrap();
        assert_eq!(ms_civil, now + 3_600_000);
        assert_eq!(zone.as_deref(), Some("Asia/Shanghai"));

        // Offset-less `at` without `timeZone` must be rejected rather than guessed.
        assert!(resolve_followup_instant(
            Some("2026-01-02T01:05:06"),
            None,
            None,
            None,
            Some("Asia/Shanghai"),
            now,
        )
        .is_err());

        let (ms_rel, _) = resolve_followup_instant(
            None,
            Some("30m"),
            None,
            None,
            Some("UTC"),
            now,
        )
        .unwrap();
        assert_eq!(ms_rel, now + 30 * 60_000);

        let (ms_iso_dur, _) = resolve_followup_instant(
            None,
            Some("PT2H15M"),
            None,
            None,
            Some("UTC"),
            now,
        )
        .unwrap();
        assert_eq!(ms_iso_dur, now + (2 * 60 + 15) * 60_000);
    }
}
