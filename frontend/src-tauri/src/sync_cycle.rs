//! The same bounded incoming-window-before-outgoing order for native hosts.
//!
//! The caller supplies its authenticated client and identity/foreground-scoped
//! workspace. This coordinator never owns credentials, restarts an operation or
//! replaces an outbox ID. An unfinished frozen window is resumed on a later run.
use crate::{
    sync_client::{SyncClient, SyncError, WorkspaceAccess},
    sync_progress::{Event, Phase},
    sync_state::Binding,
};
use std::sync::Arc;

pub async fn run(
    client: SyncClient,
    workspace: &impl WorkspaceAccess,
    binding: &Binding,
    report: Arc<dyn Fn(Event) + Send + Sync>,
) -> Result<(), SyncError> {
    let client = client.with_progress(report.clone());
    client.handshake().await?;
    report(Event::Phase(Phase::Discover));
    workspace.discover(&binding.id).await?;
    report(Event::Phase(Phase::Pull));
    for _ in 0..10 {
        if client.pull_page(workspace, binding).await? == 0 {
            break;
        }
    }
    // Never freeze a new remote base while an original incoming window remains.
    if workspace
        .access(|ws| ws.sync_boundary(&binding.id))?
        .is_some()
    {
        return Ok(());
    }
    report(Event::Phase(Phase::Push));
    for _ in 0..20 {
        if !client.push_one(workspace, binding).await? {
            break;
        }
    }
    report(Event::Phase(Phase::Pull));
    client.pull_page(workspace, binding).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::Workspace;
    use serde_json::{json, Value};
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::Mutex,
        time::{Duration, Instant},
    };
    use zeroize::Zeroizing;

    fn origin(responses: Vec<(u16, Value)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        origin_bytes(
            responses
                .into_iter()
                .map(|(status, body)| (status, serde_json::to_vec(&body).unwrap()))
                .collect(),
        )
    }

    fn origin_bytes(
        responses: Vec<(u16, Vec<u8>)>,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let thread = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, data) in responses {
                let deadline = Instant::now() + Duration::from_secs(8);
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            assert!(
                                Instant::now() < deadline,
                                "Original owned request not observed"
                            );
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => panic!("Owned loopback origin failed: {error}"),
                    }
                };
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    assert!(request.len() < 65536);
                    let mut byte = [0];
                    assert_eq!(stream.read(&mut byte).unwrap(), 1);
                    request.push(byte[0]);
                }
                let request = String::from_utf8(request).unwrap();
                let body_length = request
                    .lines()
                    .skip(1)
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.eq_ignore_ascii_case("Content-Length"))
                    .map_or(0, |(_, value)| value.trim().parse::<usize>().unwrap());
                assert!(body_length <= 65536);
                // Consume the request body before closing so a TCP reset cannot discard the reply.
                stream.read_exact(&mut vec![0; body_length]).unwrap();
                requests.push(request);
                write!(stream,"HTTP/1.1 {status} Test response\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",data.len()).unwrap();
                stream.write_all(&data).unwrap();
            }
            requests
        });
        (endpoint, thread)
    }
    fn handshake() -> Value {
        serde_json::from_str::<Value>(include_str!("../tests/fixtures/sync-v1-contract.json"))
            .unwrap()["handshake"]
            .clone()
    }

    #[tokio::test]
    async fn incomplete_original_window_never_pushes_or_replaces_the_pending_local_operation() {
        let mut responses = vec![(200, handshake())];
        for sequence in 1..=10 {
            responses.push((200, json!({"boundary":11,"items":[{
                "vault_id":"remote","sequence":sequence,"file_id":format!("remote-file-{sequence:06}"),
                "base_revision":0,"path":format!("remote-{sequence}.md"),"operation":"delete",
                "hash":null,"size":0,"operation_id":uuid::Uuid::new_v4().to_string()
            }]})));
        }
        let (endpoint, server) = origin(responses);
        let root = tempfile::tempdir().unwrap();
        let mut ws = Workspace::open(root.path()).unwrap();
        ws.write("original.md", "", b"local original\r\n", "local")
            .unwrap();
        let binding = ws.sync_bind_empty(&endpoint, "remote", "account").unwrap();
        let original = ws.sync_next(&binding.id).unwrap().unwrap();
        let workspace = Arc::new(Mutex::new(ws));
        let phases = Arc::new(Mutex::new(Vec::new()));
        let observed = phases.clone();
        run(
            SyncClient::new(&endpoint, Zeroizing::new("owned-test-only".into()), true).unwrap(),
            &workspace,
            &binding,
            Arc::new(move |event| {
                if let Event::Phase(phase) = event {
                    observed.lock().unwrap().push(phase);
                }
            }),
        )
        .await
        .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 11);
        assert!(requests.iter().all(|request| request.starts_with("GET ")));
        assert!(requests
            .last()
            .unwrap()
            .starts_with("GET /sync/v1/vaults/remote/changes?cursor=9&limit=100&boundary=11 "));
        assert!(!phases.lock().unwrap().contains(&Phase::Push));
        workspace
            .access(|ws| {
                assert_eq!(ws.sync_binding()?.unwrap().cursor, 10);
                assert_eq!(ws.sync_boundary(&binding.id)?, Some(11));
                let pending = ws.sync_next(&binding.id)?.unwrap();
                assert_eq!(pending.operation_id, original.operation_id);
                assert_eq!(pending.base_revision, original.base_revision);
                assert!(ws.sync_attempts(&binding.id)?.is_empty());
                assert_eq!(
                    ws.read("original.md")?.content.as_bytes(),
                    b"local original\r\n"
                );
                Ok(())
            })
            .unwrap();
    }

    #[tokio::test]
    async fn failed_attachment_download_preserves_the_frozen_window_and_original_job() {
        let attachment = b"original attachment\r\n\x00\xff";
        let digest = crate::workspace::hash(attachment);
        let path = format!("attachments/{}/{}.bin", &digest[..2], digest);
        let revision = json!({
            "vault_id":"remote","sequence":1,"file_id":"remote-attachment-01",
            "base_revision":0,"path":path,"operation":"put","hash":digest,
            "size":attachment.len(),"operation_id":uuid::Uuid::new_v4().to_string()
        });
        let page = serde_json::to_vec(&json!({"boundary":1,"items":[revision]})).unwrap();
        let object_request = format!("GET /sync/v1/vaults/remote/objects/{digest} ");
        let (endpoint, server) = origin_bytes(vec![
            (200, serde_json::to_vec(&handshake()).unwrap()),
            (200, page.clone()),
            (503, b"unavailable".to_vec()),
            (200, page),
            (200, attachment.to_vec()),
        ]);
        let root = tempfile::tempdir().unwrap();
        let mut ws = Workspace::open(root.path()).unwrap();
        ws.write("original.md", "", b"local original\r\n", "local")
            .unwrap();
        let binding = ws.sync_bind_empty(&endpoint, "remote", "account").unwrap();
        let pending = serde_json::to_value(ws.sync_next(&binding.id).unwrap().unwrap()).unwrap();
        let workspace = Arc::new(Mutex::new(ws));
        let client =
            || SyncClient::new(&endpoint, Zeroizing::new("owned-test-only".into()), true).unwrap();
        let assert_pending = |ws: &Workspace| -> crate::workspace::Result<()> {
            assert_eq!(
                serde_json::to_value(ws.sync_next(&binding.id)?.unwrap()).unwrap(),
                pending
            );
            assert!(ws.sync_attempts(&binding.id)?.is_empty());
            assert_eq!(
                std::fs::read(ws.root.join("original.md"))?,
                b"local original\r\n"
            );
            Ok(())
        };

        let error = run(client(), &workspace, &binding, Arc::new(|_| {}))
            .await
            .unwrap_err();
        assert_eq!(error.code, "SYNC_DOWNLOAD_FAILED");
        assert_eq!(error.status, 503);
        workspace
            .access(|ws| {
                assert_eq!(ws.sync_binding()?.unwrap().cursor, 0);
                assert_eq!(ws.sync_boundary(&binding.id)?, Some(1));
                assert!(!ws.root.join(&path).exists());
                assert!(!ws.sync_spool(&digest)?.exists());
                let observed: i64 = ws.db.query_row(
                    "SELECT (SELECT COUNT(*) FROM sync_inbox WHERE binding=?1) +
                            (SELECT COUNT(*) FROM sync_heads WHERE binding=?1)",
                    [&binding.id],
                    |row| row.get(0),
                )?;
                assert_eq!(observed, 0);
                assert_pending(ws)
            })
            .unwrap();

        assert_eq!(client().pull_page(&workspace, &binding).await.unwrap(), 1);
        workspace
            .access(|ws| {
                assert_eq!(ws.sync_binding()?.unwrap().cursor, 1);
                assert_eq!(ws.sync_boundary(&binding.id)?, None);
                assert_eq!(std::fs::read(ws.root.join(&path))?, attachment);
                assert_eq!(std::fs::read(ws.sync_spool(&digest)?)?, attachment);
                assert_eq!(ws.path_for_id(revision["file_id"].as_str().unwrap())?, path);
                let (encoded, state): (String, String) = ws.db.query_row(
                    "SELECT revision,state FROM sync_inbox WHERE binding=?1 AND sequence=1",
                    [&binding.id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                assert_eq!(serde_json::from_str::<Value>(&encoded).unwrap(), revision);
                assert_eq!(state, "applied");
                assert_pending(ws)
            })
            .unwrap();

        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 5);
        assert!(requests.iter().all(|request| request.starts_with("GET ")));
        assert!(requests[1].starts_with("GET /sync/v1/vaults/remote/changes?cursor=0&limit=100 "));
        assert!(requests[2].starts_with(&object_request));
        assert!(requests[3]
            .starts_with("GET /sync/v1/vaults/remote/changes?cursor=0&limit=100&boundary=1 "));
        assert!(requests[4].starts_with(&object_request));
    }

    #[tokio::test]
    async fn invalid_new_upload_id_does_not_change_the_original_job() {
        let (endpoint, server) = origin(vec![(200, json!({"complete":false,"upload_id":""}))]);
        let root = tempfile::tempdir().unwrap();
        let mut ws = Workspace::open(root.path()).unwrap();
        ws.write("original.md", "", b"retained", "local").unwrap();
        let binding = ws.sync_bind_empty(&endpoint, "remote", "account").unwrap();
        let original = ws.sync_next(&binding.id).unwrap().unwrap();
        let workspace = Arc::new(Mutex::new(ws));
        let client =
            SyncClient::new(&endpoint, Zeroizing::new("owned-test-only".into()), true).unwrap();

        let error = client.push_one(&workspace, &binding).await.unwrap_err();
        assert_eq!(error.code, "SYNC_IDENTIFIER_INVALID");
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with("POST /sync/v1/vaults/remote/uploads "));
        workspace
            .access(|ws| {
                let pending = ws.sync_next(&binding.id)?.unwrap();
                assert_eq!(pending.operation_id, original.operation_id);
                assert_eq!(pending.state, original.state);
                assert_eq!(pending.upload_id, original.upload_id);
                assert_eq!(pending.base_revision, original.base_revision);
                assert_eq!(ws.sync_binding()?.unwrap().cursor, 0);
                assert_eq!(ws.pending_count()?, 1);
                assert_eq!(ws.read("original.md")?.content, "retained");
                Ok(())
            })
            .unwrap();
    }

    #[tokio::test]
    async fn upload_status_must_match_the_error_code_before_replacement() {
        let (endpoint, server) = origin(vec![(503, json!({"error":{"code":"UPLOAD_EXPIRED"}}))]);
        let root = tempfile::tempdir().unwrap();
        let mut ws = Workspace::open(root.path()).unwrap();
        ws.write("original.md", "", b"retained", "local").unwrap();
        let binding = ws.sync_bind_empty(&endpoint, "remote", "account").unwrap();
        let original = ws.sync_next(&binding.id).unwrap().unwrap();
        ws.sync_upload(&original, Some("original-upload")).unwrap();
        let workspace = Arc::new(Mutex::new(ws));
        let client =
            SyncClient::new(&endpoint, Zeroizing::new("owned-test-only".into()), true).unwrap();

        let error = client.push_one(&workspace, &binding).await.unwrap_err();
        assert_eq!(error.status, 503);
        assert_eq!(error.code, "UPLOAD_EXPIRED");
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 1);
        assert!(requests[0].starts_with("GET /sync/v1/vaults/remote/uploads/original-upload "));
        workspace
            .access(|ws| {
                let pending = ws.sync_next(&binding.id)?.unwrap();
                assert_eq!(pending.operation_id, original.operation_id);
                assert_eq!(pending.upload_id.as_deref(), Some("original-upload"));
                assert_eq!(pending.base_revision, original.base_revision);
                assert_eq!(ws.sync_binding()?.unwrap().cursor, 0);
                assert_eq!(ws.pending_count()?, 1);
                assert_eq!(ws.read("original.md")?.content, "retained");
                Ok(())
            })
            .unwrap();
    }

    #[tokio::test]
    async fn cached_upload_rejects_a_conflicting_digest_before_freezing_the_job() {
        for digest in [json!("0".repeat(64)), Value::Null, json!(123)] {
            let (endpoint, server) =
                origin(vec![(200, json!({"complete":true,"content_hash":digest}))]);
            let root = tempfile::tempdir().unwrap();
            let mut ws = Workspace::open(root.path()).unwrap();
            ws.write("original.md", "", b"retained", "local").unwrap();
            let binding = ws.sync_bind_empty(&endpoint, "remote", "account").unwrap();
            let original = ws.sync_next(&binding.id).unwrap().unwrap();
            let workspace = Arc::new(Mutex::new(ws));
            let client =
                SyncClient::new(&endpoint, Zeroizing::new("owned-test-only".into()), true).unwrap();

            let error = client.push_one(&workspace, &binding).await.unwrap_err();
            assert_eq!(error.code, "SYNC_RESPONSE_INVALID");
            let requests = server.join().unwrap();
            assert_eq!(requests.len(), 1);
            assert!(requests[0].starts_with("POST /sync/v1/vaults/remote/uploads "));
            workspace
                .access(|ws| {
                    let pending = ws.sync_next(&binding.id)?.unwrap();
                    assert_eq!(pending.operation_id, original.operation_id);
                    assert_eq!(pending.base_revision, original.base_revision);
                    assert_eq!(pending.upload_id, original.upload_id);
                    assert_eq!(ws.sync_binding()?.unwrap().cursor, 0);
                    assert_eq!(ws.pending_count()?, 1);
                    Ok(())
                })
                .unwrap();
        }
    }

    #[tokio::test]
    async fn incompatible_service_refuses_before_discovery_or_any_local_attempt() {
        let mut incompatible = handshake();
        incompatible["encryption"] = json!("e2ee");
        let (endpoint, server) = origin(vec![(200, incompatible)]);
        let root = tempfile::tempdir().unwrap();
        let mut ws = Workspace::open(root.path()).unwrap();
        let binding = ws.sync_bind_empty(&endpoint, "remote", "account").unwrap();
        ws.write("original.md", "", b"unchanged", "local").unwrap();
        let workspace = Arc::new(Mutex::new(ws));
        let error = run(
            SyncClient::new(&endpoint, Zeroizing::new("owned-test-only".into()), true).unwrap(),
            &workspace,
            &binding,
            Arc::new(|_| panic!("Incompatible handshake must not start discovery")),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, "SYNC_ENCRYPTION_INCOMPATIBLE");
        assert_eq!(server.join().unwrap().len(), 1);
        workspace
            .access(|ws| {
                assert!(ws.sync_attempts(&binding.id)?.is_empty());
                assert_eq!(ws.sync_binding()?.unwrap().cursor, 0);
                assert_eq!(ws.read("original.md")?.content, "unchanged");
                Ok(())
            })
            .unwrap();
    }
}
