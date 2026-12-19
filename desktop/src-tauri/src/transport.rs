//! Transport policy shared by every desktop manager request.
//!
//! These functions are pure so the HTTP mapping, page bounds, and health
//! classification can be tested without a running manager.

use crate::contract::{DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT, TASK_VIEWS};
use serde::{Deserialize, Serialize};

const ERROR_DETAIL_MAX_CHARS: usize = 512;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ManagerHealth {
    Running,
    Unhealthy,
    NotRunning,
}

#[derive(Deserialize)]
struct ErrorBody {
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    code: Option<String>,
}

/// Stable machine-readable code from a manager error body, when present.
#[allow(dead_code)]
pub fn error_code(_status: u16, body: &str) -> Option<String> {
    serde_json::from_str::<ErrorBody>(body)
        .ok()
        .and_then(|parsed| parsed.code)
        .filter(|code| !code.is_empty())
}

/// Validate a requested task view against the generated catalogue list.
pub fn validate_task_view(view: &str) -> Result<&str, String> {
    if TASK_VIEWS.contains(&view) {
        Ok(view)
    } else {
        Err(format!("view must be one of {}", TASK_VIEWS.join(", ")))
    }
}

/// Missing offsets start at zero; negative offsets fail like the manager.
pub fn page_offset(offset: Option<i64>) -> Result<u64, String> {
    match offset {
        None => Ok(0),
        Some(value) if value < 0 => Err("offset must be a non-negative safe integer".to_string()),
        Some(value) => Ok(value as u64),
    }
}

/// Missing limits use the generated default; out-of-range limits fail like the
/// manager instead of being silently clamped.
pub fn page_limit(limit: Option<i64>) -> Result<u64, String> {
    match limit {
        None => Ok(DEFAULT_PAGE_LIMIT),
        Some(value) if value < 1 || value as u64 > MAX_PAGE_LIMIT => Err(format!(
            "limit must be a safe integer between 1 and {MAX_PAGE_LIMIT}"
        )),
        Some(value) => Ok(value as u64),
    }
}

fn clip_detail(value: &str) -> String {
    let text = value.trim();
    let count = text.chars().count();
    if count <= ERROR_DETAIL_MAX_CHARS {
        return text.to_string();
    }
    let mut clipped: String = text.chars().take(ERROR_DETAIL_MAX_CHARS - 1).collect();
    clipped.push('…');
    clipped
}

/// Stable user-facing error for a non-2xx manager response. A JSON `{error}`
/// body keeps its server reason; plain text and empty bodies stay readable.
pub fn error_message(status: u16, body: &str) -> String {
    let detail = serde_json::from_str::<ErrorBody>(body)
        .ok()
        .and_then(|parsed| parsed.error)
        .map(|error| clip_detail(&error))
        .filter(|error| !error.is_empty());
    match detail {
        Some(error) => format!("Manager error (HTTP {status}): {error}"),
        None if body.trim().is_empty() => {
            format!("Manager error (HTTP {status}): empty response")
        }
        None => format!("Manager error (HTTP {status}): {}", clip_detail(body)),
    }
}

/// Classify one health probe. A request that reached the manager is either
/// healthy or unhealthy; only a send failure means the manager is not running.
pub fn health_from_result(result: Result<(u16, String), ()>) -> ManagerHealth {
    match result {
        Err(()) => ManagerHealth::NotRunning,
        Ok((status, body)) if (200..300).contains(&status) => {
            if serde_json::from_str::<serde_json::Value>(&body).is_ok() {
                ManagerHealth::Running
            } else {
                ManagerHealth::Unhealthy
            }
        }
        Ok(_) => ManagerHealth::Unhealthy,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn error_body_keeps_the_server_reason() {
        assert_eq!(
            error_message(400, r#"{"error":"task is still running"}"#),
            "Manager error (HTTP 400): task is still running"
        );
    }

    #[test]
    fn error_body_exposes_the_stable_code() {
        assert_eq!(
            error_code(404, r#"{"error":"Unknown task","code":"NOT_FOUND"}"#),
            Some("NOT_FOUND".to_string())
        );
        assert_eq!(error_code(400, r#"{"error":"old body"}"#), None);
        assert_eq!(error_code(400, "not json"), None);
    }

    #[test]
    fn plain_text_and_empty_bodies_stay_readable() {
        assert_eq!(
            error_message(502, "bad gateway\n"),
            "Manager error (HTTP 502): bad gateway"
        );
        assert_eq!(
            error_message(503, "   "),
            "Manager error (HTTP 503): empty response"
        );
        assert_eq!(
            error_message(500, r#"{"error":""}"#),
            r#"Manager error (HTTP 500): {"error":""}"#
        );
    }

    #[test]
    fn long_error_details_are_clipped() {
        let body = format!(r#"{{"error":"{}"}}"#, "x".repeat(2000));
        let message = error_message(500, &body);
        assert!(message.ends_with('…'));
        assert!(message.chars().count() < 600);
    }

    #[test]
    fn page_offset_accepts_zero_and_rejects_negative_values() {
        assert_eq!(page_offset(None), Ok(0));
        assert_eq!(page_offset(Some(0)), Ok(0));
        assert_eq!(page_offset(Some(4000)), Ok(4000));
        assert_eq!(
            page_offset(Some(-1)),
            Err("offset must be a non-negative safe integer".to_string())
        );
    }

    #[test]
    fn page_limits_use_the_generated_bounds_and_reject_out_of_range_values() {
        assert_eq!(page_limit(None), Ok(DEFAULT_PAGE_LIMIT));
        assert_eq!(page_limit(Some(1)), Ok(1));
        assert_eq!(page_limit(Some(MAX_PAGE_LIMIT as i64)), Ok(MAX_PAGE_LIMIT));
        assert_eq!(
            page_limit(Some(0)),
            Err(format!("limit must be a safe integer between 1 and {MAX_PAGE_LIMIT}"))
        );
        assert_eq!(
            page_limit(Some(-1)),
            Err(format!("limit must be a safe integer between 1 and {MAX_PAGE_LIMIT}"))
        );
        assert_eq!(
            page_limit(Some(MAX_PAGE_LIMIT as i64 + 1)),
            Err(format!("limit must be a safe integer between 1 and {MAX_PAGE_LIMIT}"))
        );
    }

    #[test]
    fn views_are_validated_against_the_generated_catalogue() {
        for view in TASK_VIEWS {
            assert_eq!(validate_task_view(view), Ok(*view));
        }
        assert!(validate_task_view("history-typo").is_err());
        assert!(TASK_VIEWS.contains(&"summary"));
        assert!(!TASK_VIEWS.contains(&"report-typo"));
    }

    #[test]
    fn health_is_a_tri_state() {
        assert_eq!(
            health_from_result(Ok((200, r#"{"waxwing":true}"#.to_string()))),
            ManagerHealth::Running
        );
        assert_eq!(
            health_from_result(Ok((401, r#"{"error":"unauthorized"}"#.to_string()))),
            ManagerHealth::Unhealthy
        );
        assert_eq!(
            health_from_result(Ok((500, "boom".to_string()))),
            ManagerHealth::Unhealthy
        );
        assert_eq!(
            health_from_result(Ok((200, "not json".to_string()))),
            ManagerHealth::Unhealthy
        );
        assert_eq!(health_from_result(Err(())), ManagerHealth::NotRunning);
    }

    #[test]
    fn health_serializes_with_camel_case_names() {
        assert_eq!(
            serde_json::to_string(&ManagerHealth::NotRunning).unwrap(),
            r#""notRunning""#
        );
        assert_eq!(
            serde_json::to_string(&ManagerHealth::Unhealthy).unwrap(),
            r#""unhealthy""#
        );
    }
}
