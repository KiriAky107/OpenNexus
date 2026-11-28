//! 在Workspace写入之前保留收到的修订；光标前进跟随应用程序。
use crate::{
    sync_state::{Binding, Job},
    workspace::{hash, HostError, Result, Workspace},
};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Write;
use uuid::Uuid;
#[cfg(test)]
#[path = "sync_inbox_checked_tests.rs"]
mod checked_tests;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RemoteRevision {
    pub vault_id: String,
    pub sequence: i64,
    pub file_id: String,
    pub base_revision: i64,
    pub path: String,
    pub operation: String,
    pub hash: Option<String>,
    pub size: i64,
    pub operation_id: String,
}

impl RemoteRevision {
    pub fn validate(&self, binding: &Binding) -> Result<()> {
        if self.vault_id != binding.remote_vault
            || self.sequence <= 0
            || self.base_revision < 0
            || self.base_revision >= self.sequence
            || !(0..=104857600).contains(&self.size)
            || self.file_id.len() < 16
            || self.file_id.len() > 80
            || !self
                .file_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || !matches!(self.operation.as_str(), "put" | "delete")
            || (self.operation == "delete" && (self.hash.is_some() || self.size != 0))
            || (self.operation == "put"
                && self.hash.as_ref().is_none_or(|h| {
                    h.len() != 64
                        || !h
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                }))
        {
            return Err(HostError::new("SYNC_RESPONSE_INVALID"));
        }
        if !crate::sync_discovery::allowed(&self.path) {
            return Err(HostError::new("SYNC_CLASS_UNSUPPORTED"));
        }
        Ok(())
    }
}

impl Workspace {
    pub fn sync_bind_download(
        &mut self,
        endpoint: &str,
        remote_vault: &str,
        account: &str,
    ) -> Result<Binding> {
        if self.sync_binding()?.is_some() {
            return Err(HostError::new("SYNC_ALREADY_BOUND"));
        }
        if !self.sync_paths()?.is_empty() {
            return Err(HostError::new("SYNC_RECONCILIATION_REQUIRED"));
        }
        let id = Uuid::new_v4().to_string();
        let tx = self.db.transaction()?;
        tx.execute(
            "UPDATE outbox SET state='archived' WHERE state IN ('pending','queued')",
            [],
        )?;
        tx.execute(
            "INSERT INTO sync_bindings VALUES (?1,?2,?3,?4,'active',0)",
            params![id, endpoint, remote_vault, account],
        )?;
        tx.commit()?;
        self.sync_binding()?
            .ok_or_else(|| HostError::new("DATABASE_ERROR"))
    }
    pub fn sync_boundary(&self, binding: &str) -> Result<Option<i64>> {
        self.check_binding(binding)?;
        Ok(self
            .db
            .query_row(
                "SELECT boundary FROM sync_windows WHERE binding=?1",
                [binding],
                |r| r.get(0),
            )
            .optional()?)
    }
    pub fn sync_set_boundary(&self, binding: &str, boundary: i64) -> Result<()> {
        self.check_binding(binding)?;
        let cursor = self
            .sync_binding()?
            .ok_or_else(|| HostError::new("SYNC_BINDING_CHANGED"))?
            .cursor;
        if boundary < cursor
            || self
                .sync_boundary(binding)?
                .is_some_and(|old| old != boundary)
        {
            return Err(HostError::new("SYNC_RESPONSE_INVALID"));
        }
        self.db.execute(
            "INSERT OR IGNORE INTO sync_windows VALUES (?1,?2)",
            params![binding, boundary],
        )?;
        Ok(())
    }
    pub fn sync_store_bytes(&self, bytes: &[u8]) -> Result<String> {
        let digest = hash(bytes);
        let path = self.sync_spool(&digest)?;
        if path.exists() {
            crate::payloads::verify(&path, &digest, bytes.len() as u64)?;
        } else {
            let mut temp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
            temp.write_all(bytes)?;
            temp.as_file().sync_all()?;
            temp.persist_noclobber(path)
                .map_err(|_| HostError::new("SYNC_SPOOL_FAILED"))?;
        }
        Ok(digest)
    }
    pub fn sync_stage(&self, binding: &str, revision: &RemoteRevision) -> Result<()> {
        self.sync_stage_checked(binding, revision, &crate::workspace_commit::UnscopedCommit)
    }
    pub(crate) fn sync_stage_checked(
        &self,
        binding: &str,
        revision: &RemoteRevision,
        guard: &impl crate::workspace_commit::CommitGuard,
    ) -> Result<()> {
        guard.check()?;
        self.check_binding(binding)?;
        let active = self
            .sync_binding()?
            .ok_or_else(|| HostError::new("SYNC_BINDING_CHANGED"))?;
        revision.validate(&active)?;
        self.resolve(&revision.path)?;
        let encoded =
            serde_json::to_string(revision).map_err(|_| HostError::new("SYNC_RESPONSE_INVALID"))?;
        if let Some(initial) = self.initial_revision(binding, revision.sequence)? {
            if initial != encoded {
                return Err(HostError::new("SYNC_REVISION_CHANGED"));
            }
        } else if revision.sequence != active.cursor + 1
            || self
                .sync_boundary(binding)?
                .is_none_or(|end| revision.sequence > end)
        {
            return Err(HostError::new("SYNC_CURSOR_INVALID"));
        }
        if self.sync_path_enabled(&revision.path)? {
            if let Some(digest) = &revision.hash {
                crate::payloads::verify_checked(
                    &self.sync_spool(digest)?,
                    digest,
                    revision.size as u64,
                    &|| guard.check(),
                )?;
            }
        }
        let encoded =
            serde_json::to_string(revision).map_err(|_| HostError::new("SYNC_RESPONSE_INVALID"))?;
        let existing: Option<String> = self
            .db
            .query_row(
                "SELECT revision FROM sync_inbox WHERE binding=?1 AND sequence=?2",
                params![binding, revision.sequence],
                |r| r.get(0),
            )
            .optional()?;
        if existing.is_some_and(|value| value != encoded) {
            return Err(HostError::new("SYNC_REVISION_CHANGED"));
        }
        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO sync_inbox VALUES (?1,?2,?3,?4,?5,'pending')",
            params![
                binding,
                revision.sequence,
                encoded,
                Uuid::new_v4().to_string(),
                Uuid::new_v4().to_string()
            ],
        )?;
        guard.commit(tx)
    }
    fn sync_finish_checked(
        &mut self,
        binding: &str,
        revision: &RemoteRevision,
        state: &str,
        guard: &impl crate::workspace_commit::CommitGuard,
    ) -> Result<()> {
        guard.check()?;
        self.check_binding(binding)?;
        let tx = self.db.transaction()?;
        let initial: Option<i64> = tx
            .query_row(
                "SELECT boundary FROM sync_initial WHERE binding=?1",
                [binding],
                |r| r.get(0),
            )
            .optional()?;
        if initial.is_none() {
            let changed = tx.execute(
                "UPDATE sync_bindings SET cursor=?2 WHERE id=?1 AND state='active' AND cursor=?3",
                params![binding, revision.sequence, revision.sequence - 1],
            )?;
            if changed != 1 {
                return Err(HostError::new("SYNC_CURSOR_INVALID"));
            }
        }
        tx.execute("INSERT INTO sync_heads VALUES (?1,?2,?3,?4,?5) ON CONFLICT(binding,file_id) DO UPDATE SET revision=excluded.revision,path=excluded.path,hash=excluded.hash WHERE sync_heads.revision<excluded.revision", params![binding,revision.file_id,revision.sequence,revision.path,revision.hash.as_deref().unwrap_or("")])?;
        tx.execute(
            "UPDATE sync_inbox SET state=?3 WHERE binding=?1 AND sequence=?2",
            params![binding, revision.sequence, state],
        )?;
        if let Some(boundary) = initial {
            let pending:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM sync_initial_items i WHERE i.binding=?1 AND NOT EXISTS(SELECT 1 FROM sync_inbox n WHERE n.binding=i.binding AND n.sequence=i.sequence AND n.state!='pending'))",[binding],|r|r.get(0))?;
            if !pending {
                tx.execute(
                    "UPDATE sync_bindings SET cursor=?2 WHERE id=?1",
                    params![binding, boundary],
                )?;
                tx.execute("DELETE FROM sync_initial WHERE binding=?1", [binding])?;
                tx.execute("DELETE FROM sync_initial_items WHERE binding=?1", [binding])?;
            }
        }
        tx.execute(
            "DELETE FROM sync_windows WHERE binding=?1 AND boundary=?2",
            params![binding, revision.sequence],
        )?;
        guard.commit(tx)
    }
    fn sync_preserve_conflict_checked(
        &mut self,
        binding: &str,
        revision: &RemoteRevision,
        local_path: &str,
        guard: &impl crate::workspace_commit::CommitGuard,
    ) -> Result<()> {
        guard.check()?;
        let path = self.resolve(local_path)?;
        let digest = if path.is_file() {
            let digest = crate::payloads::hash_file_checked(&path, &|| guard.check())?;
            self.snapshot_file_checked(&path, &digest, &|| guard.check())?;
            digest
        } else {
            String::new()
        };
        let remote =
            serde_json::to_string(revision).map_err(|_| HostError::new("SYNC_RESPONSE_INVALID"))?;
        let tx = self.db.transaction()?;
        tx.execute("UPDATE sync_conflicts SET state='superseded' WHERE binding=?1 AND file_id=?2 AND state='open' AND sequence<?3", params![binding,revision.file_id,revision.sequence])?;
        tx.execute(
            "INSERT OR IGNORE INTO sync_conflicts VALUES (?1,?2,?3,?4,?5,?6,'open')",
            params![
                binding,
                revision.sequence,
                revision.file_id,
                local_path,
                digest,
                remote
            ],
        )?;
        tx.execute("UPDATE sync_jobs SET state='conflict' WHERE binding=?1 AND (file_id=?2 OR path=?3) AND state NOT IN ('acked','archived')", params![binding,revision.file_id,local_path])?;
        guard.commit(tx)?;
        self.sync_finish_checked(binding, revision, "conflict", guard)
    }
    pub fn sync_apply_pending(&mut self, binding: &str) -> Result<bool> {
        self.sync_apply_pending_checked(binding, &crate::workspace_commit::UnscopedCommit)
    }
    pub(crate) fn sync_apply_pending_checked(
        &mut self,
        binding: &str,
        guard: &impl crate::workspace_commit::CommitGuard,
    ) -> Result<bool> {
        guard.check()?;
        self.check_binding(binding)?;
        let pending: Option<(String,String,String)> = self.db.query_row("SELECT revision,operation_id,rename_id FROM sync_inbox WHERE binding=?1 AND state='pending' ORDER BY sequence LIMIT 1", [binding], |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        let Some((encoded, operation_id, rename_id)) = pending else {
            return Ok(false);
        };
        let revision: RemoteRevision =
            serde_json::from_str(&encoded).map_err(|_| HostError::new("SYNC_RESPONSE_INVALID"))?;
        if !self.sync_path_enabled(&revision.path)? {
            self.sync_finish_checked(binding, &revision, "excluded", guard)?;
            return Ok(true);
        }
        let existing_conflict: Option<(String, String, String)> = self
            .db
            .query_row(
                "SELECT file_id,remote,state FROM sync_conflicts WHERE binding=?1 AND sequence=?2",
                params![binding, revision.sequence],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        if let Some((file_id, remote, state)) = existing_conflict {
            if file_id != revision.file_id || remote != encoded || state != "open" {
                return Err(HostError::new("SYNC_CONFLICT_CHANGED"));
            }
            // The conflict commit can survive a stop before the cursor commit.
            self.sync_finish_checked(binding, &revision, "conflict", guard)?;
            return Ok(true);
        }
        let own: Option<Job> = self.db.query_row("SELECT binding,operation_id,file_id,path,hash,size,operation,state,base_revision,upload_id FROM sync_jobs WHERE binding=?1 AND operation_id=?2", params![binding,revision.operation_id], |r| {
            Ok(Job { binding:r.get(0)?,operation_id:r.get(1)?,file_id:r.get(2)?,path:r.get(3)?,hash:r.get(4)?,size:r.get(5)?,operation:r.get(6)?,state:r.get(7)?,base_revision:r.get(8)?,upload_id:r.get(9)? })
        }).optional()?;
        if let Some(job) = own.filter(|job| !matches!(job.state.as_str(), "archived" | "conflict"))
        {
            // An incoming revision cannot freeze the original outgoing base.
            if job.base_revision.is_none() {
                return Err(HostError::new("SYNC_RESPONSE_INVALID"));
            }
            self.sync_ack_checked(
                &job,
                &serde_json::to_value(&revision)
                    .map_err(|_| HostError::new("SYNC_RESPONSE_INVALID"))?,
                guard,
            )?;
            self.sync_finish_checked(binding, &revision, "applied", guard)?;
            return Ok(true);
        }
        if self
            .operation(&operation_id)?
            .is_some_and(|value| value["state"] == "committed")
        {
            self.sync_finish_checked(binding, &revision, "applied", guard)?;
            return Ok(true);
        }
        let known: Option<i64> = self
            .db
            .query_row(
                "SELECT revision FROM sync_heads WHERE binding=?1 AND file_id=?2",
                params![binding, revision.file_id],
                |r| r.get(0),
            )
            .optional()?;
        if known.is_some_and(|head| head >= revision.sequence) {
            self.sync_finish_checked(binding, &revision, "applied", guard)?;
            return Ok(true);
        }
        let local_path = self.path_for_id(&revision.file_id).ok();
        let conflict_path = self.sync_conflict_local_path(&revision)?;
        let path = conflict_path.as_str();
        let local = self.resolve(path)?;
        let current = if local.is_file() {
            crate::payloads::hash_file_checked(&local, &|| guard.check())?
        } else {
            String::new()
        };
        let queued: bool = self.db.query_row("SELECT EXISTS(SELECT 1 FROM outbox WHERE file_id=?1 AND state IN ('pending','queued'))", [&revision.file_id], |r| r.get(0))?;
        let head: Option<String> = self
            .db
            .query_row(
                "SELECT hash FROM sync_heads WHERE binding=?1 AND file_id=?2",
                params![binding, revision.file_id],
                |r| r.get(0),
            )
            .optional()?;
        let target_collision = local_path
            .as_deref()
            .is_some_and(|previous| previous != revision.path)
            && self.resolve(&revision.path)?.exists()
            && !self.paths_alias(local_path.as_deref().unwrap(), &revision.path)?;
        let conflict = queued
            || (local_path.is_none() && local.exists())
            || (local_path.is_some() && head.as_deref() != Some(current.as_str()))
            || target_collision;
        if conflict {
            self.sync_preserve_conflict_checked(binding, &revision, path, guard)?;
            return Ok(true);
        }
        if revision.operation == "delete" {
            if local_path.is_some() && local.exists() {
                self.prepare_mutation_checked(
                    "delete",
                    path,
                    "",
                    &current,
                    (&operation_id, "remote"),
                    &|| guard.check(),
                )?
                .accept_guarded(guard)?
                .complete()?;
            }
        } else {
            if let Some(previous) = local_path
                .as_deref()
                .filter(|previous| *previous != revision.path)
            {
                self.prepare_mutation_checked(
                    "rename",
                    previous,
                    &revision.path,
                    &current,
                    (&rename_id, "remote"),
                    &|| guard.check(),
                )?
                .accept_guarded(guard)?
                .complete()?;
            }
            let digest = revision
                .hash
                .as_deref()
                .ok_or_else(|| HostError::new("SYNC_RESPONSE_INVALID"))?;
            self.prepare_write_checked(
                &revision.path,
                &current,
                crate::payloads::WritePayload::Stored {
                    digest,
                    size: revision.size as u64,
                },
                "remote",
                &operation_id,
                (Some(&revision.file_id), &|| guard.check()),
            )?
            .accept_guarded(guard)?
            .complete()?;
        }
        self.sync_finish_checked(binding, &revision, "applied", guard)?;
        Ok(true)
    }
    pub fn sync_conflicts(&self, binding: &str) -> Result<Vec<Value>> {
        self.check_binding(binding)?;
        let mut statement = self.db.prepare("SELECT sequence,file_id,local_path,local_hash,remote FROM sync_conflicts WHERE binding=?1 AND state='open' ORDER BY sequence")?;
        let rows = statement
            .query_map([binding], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        rows.into_iter().map(|(sequence,file_id,local_path,local_hash,remote)| {
            let revision: RemoteRevision = serde_json::from_str(&remote).map_err(|_| HostError::new("SYNC_RESPONSE_INVALID"))?;
            let source=self.resolve(&local_path)?;
            let current_hash=if source.is_file() {crate::payloads::hash_file(&source)?} else {String::new()};
            Ok(serde_json::json!({"sequence":sequence,"file_id":file_id,"local_path":local_path,"local_hash":local_hash,"current_path":local_path,"current_hash":current_hash,"remote":revision}))
        }).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn inbox_reopen_before_and_after_file_commit_never_advances_cursor_early() {
        for committed in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let mut ws = Workspace::open(root.path()).unwrap();
            let binding = ws
                .sync_bind_download("https://sync.example", "remote-vault", "account")
                .unwrap();
            let file_id = Uuid::new_v4().to_string();
            let digest = ws.sync_store_bytes(b"remote-content").unwrap();
            let revision = RemoteRevision {
                vault_id: "remote-vault".into(),
                sequence: 1,
                file_id: file_id.clone(),
                base_revision: 0,
                path: "nested/a.md".into(),
                operation: "put".into(),
                hash: Some(digest),
                size: 14,
                operation_id: Uuid::new_v4().to_string(),
            };
            ws.sync_set_boundary(&binding.id, 1).unwrap();
            ws.sync_stage(&binding.id, &revision).unwrap();
            if committed {
                let operation: String = ws
                    .db
                    .query_row("SELECT operation_id FROM sync_inbox", [], |r| r.get(0))
                    .unwrap();
                ws.write_with_identity(
                    "nested/a.md",
                    "",
                    b"remote-content",
                    "remote",
                    &operation,
                    Some(&file_id),
                )
                .unwrap();
            }
            assert_eq!(ws.sync_binding().unwrap().unwrap().cursor, 0);
            drop(ws);
            let mut ws = Workspace::open(root.path()).unwrap();
            assert_eq!(ws.sync_binding().unwrap().unwrap().cursor, 0);
            assert!(ws.sync_apply_pending(&binding.id).unwrap());
            assert_eq!(ws.sync_binding().unwrap().unwrap().cursor, 1);
            let document = ws.read("nested/a.md").unwrap();
            assert_eq!(document.content, "remote-content");
            assert_eq!(document.entry.file_id, file_id);
            assert_eq!(document.entry.revision, 1);
            assert_eq!(ws.pending_count().unwrap(), 0);
            assert!(!ws.sync_apply_pending(&binding.id).unwrap());
        }
    }

    fn s02_revision(file_id: &str) -> RemoteRevision {
        RemoteRevision {
            vault_id: "remote-vault".into(),
            sequence: 1,
            file_id: file_id.into(),
            base_revision: 0,
            path: "nested/a.md".into(),
            operation: "put".into(),
            hash: Some(hash(b"remote-content")),
            size: 14,
            operation_id: Uuid::new_v4().to_string(),
        }
    }

    #[test]
    #[ignore = "helper process killed by the S-02 parent at a durable pull boundary"]
    fn s02_pull_boundary_worker() {
        let root = std::path::PathBuf::from(
            std::env::var("OPENNEXUS_S02_ROOT").expect("controlled S-02 root"),
        );
        let boundary = std::env::var("OPENNEXUS_S02_BOUNDARY").expect("S-02 boundary");
        let revision: RemoteRevision = serde_json::from_slice(
            &fs::read(root.join(".s02-revision.json")).expect("S-02 revision fixture"),
        )
        .unwrap();
        let mut ws = Workspace::open(&root).unwrap();
        let binding = ws.sync_binding().unwrap().unwrap();
        ws.sync_store_bytes(b"remote-content").unwrap();
        if boundary != "spool" {
            ws.sync_set_boundary(&binding.id, 1).unwrap();
            ws.sync_stage(&binding.id, &revision).unwrap();
        }
        if boundary == "file" {
            let operation: String = ws
                .db
                .query_row("SELECT operation_id FROM sync_inbox", [], |row| row.get(0))
                .unwrap();
            ws.write_with_identity(
                "nested/a.md",
                "",
                b"remote-content",
                "remote",
                &operation,
                Some(&revision.file_id),
            )
            .unwrap();
        } else if boundary == "cursor" {
            assert!(ws.sync_apply_pending(&binding.id).unwrap());
        }
        fs::write(root.join(".s02-boundary-ready"), boundary).unwrap();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(60));
        }
    }

    #[test]
    #[ignore = "80 real process kills; run through the S-02 production acceptance driver"]
    fn s02_pull_each_persistence_boundary_survives_twenty_process_kills() {
        use std::process::{Command, Stdio};
        for boundary in ["spool", "stage", "file", "cursor"] {
            for round in 0..20 {
                let root = tempfile::tempdir().unwrap();
                let mut ws = Workspace::open(root.path()).unwrap();
                let binding = ws
                    .sync_bind_download("https://sync.example", "remote-vault", "account")
                    .unwrap();
                let file_id = Uuid::new_v4().to_string();
                let revision = s02_revision(&file_id);
                fs::write(
                    root.path().join(".s02-revision.json"),
                    serde_json::to_vec(&revision).unwrap(),
                )
                .unwrap();
                drop(ws);
                let mut worker = Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--ignored",
                        "--exact",
                        "sync_inbox::tests::s02_pull_boundary_worker",
                    ])
                    .env("OPENNEXUS_S02_ROOT", root.path())
                    .env("OPENNEXUS_S02_BOUNDARY", boundary)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap();
                let marker = root.path().join(".s02-boundary-ready");
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
                while !marker.exists() {
                    assert!(
                        worker.try_wait().unwrap().is_none(),
                        "S-02 {boundary} worker exited in round {round}"
                    );
                    assert!(
                        std::time::Instant::now() < deadline,
                        "S-02 {boundary} timeout in round {round}"
                    );
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                worker.kill().unwrap();
                worker.wait().unwrap();
                let mut ws = Workspace::open(root.path()).unwrap();
                let expected_cursor = i64::from(boundary == "cursor");
                assert_eq!(
                    ws.sync_binding().unwrap().unwrap().cursor,
                    expected_cursor,
                    "cursor advanced early at {boundary} round {round}"
                );
                if expected_cursor == 0 {
                    ws.sync_store_bytes(b"remote-content").unwrap();
                    ws.sync_set_boundary(&binding.id, 1).unwrap();
                    ws.sync_stage(&binding.id, &revision).unwrap();
                    while ws.sync_apply_pending(&binding.id).unwrap() {}
                } else {
                    assert!(!ws.sync_apply_pending(&binding.id).unwrap());
                }
                assert_eq!(ws.sync_binding().unwrap().unwrap().cursor, 1);
                let document = ws.read("nested/a.md").unwrap();
                assert_eq!(document.content, "remote-content");
                assert_eq!(document.entry.file_id, file_id);
                assert_eq!(document.entry.hash, hash(b"remote-content"));
                assert_eq!(ws.pending_count().unwrap(), 0);
            }
        }
    }
}
