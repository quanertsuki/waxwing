use crate::contract::{Task, TaskDetail};
use crate::manager;
use crate::paths;
use crate::transport::{page_limit, page_offset, validate_task_view, ManagerHealth};
use std::ffi::OsStr;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::process::Stdio;

fn manager_entry_argument(manager_script: &Path) -> Result<&OsStr, String> {
    manager_script
        .file_name()
        .ok_or_else(|| "Manager script has no file name".to_string())
}

#[tauri::command]
pub async fn get_tasks() -> Result<Vec<Task>, String> {
    let result = manager::request("list", serde_json::json!({})).await?;
    let tasks: Vec<Task> =
        serde_json::from_value(result).map_err(|e| format!("Failed to parse task list: {}", e))?;
    Ok(tasks)
}

#[tauri::command]
pub async fn get_task_detail(id: String) -> Result<TaskDetail, String> {
    let result = manager::request("status", serde_json::json!({"id": id})).await?;
    serde_json::from_value(result).map_err(|e| format!("Failed to parse task detail: {}", e))
}

#[tauri::command]
pub async fn get_task_view(
    id: String,
    view: String,
    offset: Option<i64>,
    limit: Option<i64>,
) -> Result<serde_json::Value, String> {
    let view = validate_task_view(&view)?;
    let offset = page_offset(offset)?;
    let limit = page_limit(limit)?;
    manager::request(
        "status",
        serde_json::json!({
            "id": id,
            "view": view,
            "offset": offset,
            "limit": limit
        }),
    )
    .await
}

#[tauri::command]
pub async fn create_task(args: serde_json::Value) -> Result<serde_json::Value, String> {
    manager::request("create", args).await
}

#[tauri::command]
pub async fn rework_task(args: serde_json::Value) -> Result<serde_json::Value, String> {
    manager::request("rework", args).await
}

#[tauri::command]
pub async fn cleanup_worktree(id: String) -> Result<serde_json::Value, String> {
    manager::request("cleanup_worktree", serde_json::json!({"id": id})).await
}

#[tauri::command]
pub async fn cancel_task(id: String) -> Result<serde_json::Value, String> {
    manager::request("cancel", serde_json::json!({"id": id})).await
}

#[tauri::command]
pub async fn close_task(id: String) -> Result<serde_json::Value, String> {
    manager::request("close", serde_json::json!({"id": id})).await
}

#[tauri::command]
pub async fn accept_task(id: String, evidence: String) -> Result<serde_json::Value, String> {
    manager::request(
        "accept",
        serde_json::json!({"id": id, "evidence": evidence}),
    )
    .await
}

#[tauri::command]
pub async fn is_manager_running() -> Result<ManagerHealth, String> {
    manager::health().await
}

#[tauri::command]
pub async fn start_manager() -> Result<bool, String> {
    if is_manager_running().await == Ok(ManagerHealth::Running) {
        return Ok(true);
    }

    let location = paths::manager_paths()?;
    let port = location.port;
    let address = format!("127.0.0.1:{port}");
    let port_busy = std::net::TcpStream::connect_timeout(
        &address
            .parse()
            .map_err(|_| format!("Invalid manager address: {address}"))?,
        std::time::Duration::from_millis(500),
    )
    .is_ok();

    if port_busy {
        return Err(format!(
            "Port {port} is already in use, but it is not a healthy Waxwing manager. Stop that process or set WAXWING_PORT to another port."
        ));
    }

    let manager_script = PathBuf::from(&location.manager_script);
    let manager_dir = manager_script
        .parent()
        .ok_or_else(|| "Manager script has no containing directory".to_string())?;
    let manager_entry = manager_entry_argument(&manager_script)?;
    let runtime_dir = PathBuf::from(&location.runtime_dir);
    std::fs::create_dir_all(&runtime_dir)
        .map_err(|e| format!("Cannot create runtime directory: {e}"))?;
    let log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(runtime_dir.join("manager.log"))
        .map_err(|e| format!("Cannot open manager log: {e}"))?;
    let error_log = log
        .try_clone()
        .map_err(|e| format!("Cannot duplicate manager log handle: {e}"))?;

    let spawned_manager = std::process::Command::new(paths::node_command()?)
        // Node on Windows can misread Rust's canonical `\\?\` path as a drive
        // root. Run the entry point relative to the script directory instead.
        .arg(manager_entry)
        .current_dir(manager_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(error_log))
        .spawn();

    match spawned_manager {
        Ok(_) => {
            for _ in 0..20 {
                tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
                if is_manager_running().await == Ok(ManagerHealth::Running) {
                    return Ok(true);
                }
            }
            Err(format!(
                "Manager did not become healthy at {}. Inspect {}.",
                location.manager_url,
                runtime_dir.join("manager.log").display()
            ))
        }
        Err(e) => Err(format!("Failed to start manager: {}", e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // The checked-in fixture is generated by scripts/generate-task-contract.mjs
    // from the real JavaScript view functions. Parsing it here fails whenever
    // the JS contract grows a field the Rust models cannot read.
    const CONTRACT_FIXTURE: &str =
        include_str!("../../../prototype/tests/fixtures/task-view-contract.json");

    #[test]
    fn manager_entry_is_a_relative_file_name() {
        let script = std::fs::canonicalize(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../..")
                .join("src")
                .join("server.mjs"),
        )
        .expect("manager script should exist in the checkout");

        assert_eq!(
            manager_entry_argument(&script),
            Ok(OsStr::new("server.mjs"))
        );
    }

    #[test]
    fn task_contract_accepts_the_shared_view_labels_and_compatibility_fields() {
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "task-0123456789ab",
            "status": "awaiting_review",
            "statusLabel": "待验收",
            "roundCount": 2,
            "workspace": "C:/work/task",
            "workspaceMode": "worktree",
            "workspaceLabel": "独立 Worktree",
            "runtimeHealth": "healthy",
            "cleanupAuthorized": true,
            "summary": "bounded",
            "live": true,
            "accepted": false
        }))
        .expect("shared task view must deserialize");

        assert_eq!(task.status_label.as_deref(), Some("待验收"));
        assert_eq!(task.workspace_label.as_deref(), Some("独立 Worktree"));
        assert_eq!(task.cleanup_authorized, Some(true));
        assert_eq!(task.round_count, 2);
    }

    #[test]
    fn task_detail_accepts_the_bounded_shared_contract() {
        let detail: TaskDetail = serde_json::from_value(serde_json::json!({
            "id": "task-0123456789ab",
            "status": "awaiting_review",
            "statusLabel": "待验收",
            "roundCount": 1,
            "roundId": "round-1",
            "workspace": "C:/work/task",
            "workspaceMode": "worktree",
            "workspaceLabel": "独立 Worktree",
            "worktreeStatus": "active",
            "live": true,
            "accepted": false,
            "canRework": true,
            "manualActionRequired": true,
            "runtimeHealth": "unhealthy",
            "runtime": {"pid": 4242, "manualActionRequired": true},
            "lastRound": {
                "number": 1,
                "roundId": "round-1",
                "maxTokens": 4096
            },
            "usage": {
                "available": true,
                "requests": 2,
                "inputTokens": 10,
                "outputTokens": 20,
                "estimatedCostCny": 0.25,
                "costComplete": true
            },
            "usageRounds": [{"number": 1, "requests": 2}]
        }))
        .expect("bounded task detail must deserialize");

        assert_eq!(detail.status_label.as_deref(), Some("待验收"));
        assert_eq!(detail.workspace_label.as_deref(), Some("独立 Worktree"));
        assert_eq!(
            detail.runtime.as_ref().and_then(|runtime| runtime.pid),
            Some(4242)
        );
        assert_eq!(
            detail.last_round.as_ref().map(|round| round.number),
            Some(1)
        );
        assert_eq!(
            detail.usage.as_ref().and_then(|usage| usage.requests),
            Some(2)
        );
        assert_eq!(detail.usage_rounds.len(), 1);
    }

    #[test]
    fn rust_models_parse_the_committed_task_view_contract() {
        let fixture: serde_json::Value =
            serde_json::from_str(CONTRACT_FIXTURE).expect("contract fixture must be valid JSON");
        let list: Task = serde_json::from_value(fixture["list"].clone())
            .expect("list fixture must deserialize into Task");
        let detail: TaskDetail = serde_json::from_value(fixture["detail"].clone())
            .expect("detail fixture must deserialize into TaskDetail");

        assert_eq!(list.id, "task-0123456789ab");
        assert_eq!(list.summary, "bounded preview");
        assert_eq!(list.summary_truncated, None);
        assert_eq!(list.last_round, Some(1));
        assert_eq!(list.effort.as_deref(), Some("high"));
        assert_eq!(list.usage.as_ref().map(|usage| usage.requests), Some(2));

        assert_eq!(detail.status_label.as_deref(), Some("待验收"));
        assert_eq!(detail.runtime_phase.as_deref(), Some("running"));
        assert_eq!(detail.session_id.as_deref(), Some("session-1"));
        assert_eq!(detail.event_count, Some(7));
        assert_eq!(detail.result_preview_chars, Some(14));
        assert_eq!(detail.result_total_chars, Some(100));
        assert_eq!(detail.result_preview_complete, Some(false));
        assert_eq!(detail.result_preview_truncated, Some(true));
        assert_eq!(
            detail
                .last_round
                .as_ref()
                .and_then(|round| round.started_at.as_deref()),
            Some("2026-10-28T01:00:00.000Z")
        );
    }

    #[test]
    fn task_detail_accepts_an_old_minimal_response() {
        let detail: TaskDetail = serde_json::from_value(serde_json::json!({
            "id": "task-0123456789ab",
            "status": "closed",
            "workspace": "C:/work/task"
        }))
        .expect("old minimal status response must remain readable");

        assert_eq!(detail.id, "task-0123456789ab");
        assert_eq!(detail.round_count, 0);
        assert_eq!(detail.live, false);
        assert!(detail.runtime.is_none());
        assert!(detail.usage.is_none());
        assert!(detail.usage_rounds.is_empty());
    }

    #[test]
    fn generated_task_models_accept_optional_contract_fields() {
        let task: Task = serde_json::from_value(serde_json::json!({
            "id": "task-0123456789ab",
            "status": "running",
            "workspace": "C:/work/task",
            "summary": "bounded",
            "live": true,
            "accepted": false,
            "kind": "research",
            "batchId": "batch-1",
            "shardId": "shard-1",
            "summaryTruncated": true,
            "errorTruncated": true
        }))
        .expect("task with research fields must deserialize");
        assert_eq!(task.kind.as_deref(), Some("research"));
        assert_eq!(task.batch_id.as_deref(), Some("batch-1"));
        assert_eq!(task.shard_id.as_deref(), Some("shard-1"));
        assert_eq!(task.summary_truncated, Some(true));
        assert_eq!(task.error_truncated, Some(true));

        let detail: TaskDetail = serde_json::from_value(serde_json::json!({
            "id": "task-0123456789ab",
            "status": "running",
            "workspace": "C:/work/task",
            "kind": "research",
            "batchId": "batch-1",
            "shardId": "shard-1",
            "summaryTruncated": true,
            "errorTruncated": true
        }))
        .expect("detail with research fields must deserialize");
        assert_eq!(detail.kind.as_deref(), Some("research"));
        assert_eq!(detail.batch_id.as_deref(), Some("batch-1"));
        assert_eq!(detail.shard_id.as_deref(), Some("shard-1"));
        assert_eq!(detail.summary_truncated, Some(true));
        assert_eq!(detail.error_truncated, Some(true));
    }

    #[test]
    fn generated_task_models_reject_fields_outside_the_contract() {
        let result = serde_json::from_value::<Task>(serde_json::json!({
            "id": "task-0123456789ab",
            "status": "running",
            "workspace": "C:/work/task",
            "summary": "bounded",
            "live": true,
            "accepted": false,
            "unexpectedField": true
        }));
        assert!(result.is_err());
    }
}
