use crate::{sync_inbox::RemoteRevision, sync_state::Binding, workspace::Workspace};
use std::fs;

struct Pair {
    source_root: tempfile::TempDir,
    peer_root: tempfile::TempDir,
    source: Workspace,
    peer: Workspace,
    source_binding: Binding,
    peer_binding: Binding,
    sequence: i64,
}

impl Pair {
    fn new(files: &[(&str, &str)]) -> Self {
        let source_root = tempfile::tempdir().unwrap();
        let peer_root = tempfile::tempdir().unwrap();
        for (path, content) in files {
            let path = source_root.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }
        let mut source = Workspace::open(source_root.path()).unwrap();
        let mut peer = Workspace::open(peer_root.path()).unwrap();
        let source_binding = source
            .sync_bind_empty("https://sync.example", "remote", "test")
            .unwrap();
        let peer_binding = peer
            .sync_bind_download("https://sync.example", "remote", "test")
            .unwrap();
        let mut pair = Self {
            source_root,
            peer_root,
            source,
            peer,
            source_binding,
            peer_binding,
            sequence: 0,
        };
        pair.drain(false);
        pair
    }

    fn rename(&self, from: &str, to: &str) {
        fs::rename(
            self.source_root.path().join(from),
            self.source_root.path().join(to),
        )
        .unwrap();
    }

    fn discover(&mut self) -> usize {
        self.source.scan().unwrap();
        let count = self.source.sync_discover(&self.source_binding.id).unwrap();
        self.source.sync_capture(&self.source_binding.id).unwrap();
        count
    }

    fn next(&mut self) -> Option<RemoteRevision> {
        let job = self.source.sync_next(&self.source_binding.id).unwrap()?;
        let payload = self.source.sync_commit_payload(&job).unwrap();
        self.sequence += 1;
        if job.operation == "put" {
            let bytes = fs::read(self.source.sync_spool(&job.hash).unwrap()).unwrap();
            assert_eq!(self.peer.sync_store_bytes(&bytes).unwrap(), job.hash);
        }
        Some(RemoteRevision {
            vault_id: "remote".into(),
            sequence: self.sequence,
            file_id: job.file_id,
            base_revision: payload["base_revision"].as_i64().unwrap(),
            path: job.path,
            operation: job.operation.clone(),
            hash: (job.operation == "put").then_some(job.hash),
            size: job.size,
            operation_id: job.operation_id,
        })
    }

    fn apply(&mut self, revision: &RemoteRevision) {
        self.peer
            .sync_set_boundary(&self.peer_binding.id, revision.sequence)
            .unwrap();
        self.peer
            .sync_stage(&self.peer_binding.id, revision)
            .unwrap();
        assert!(self.peer.sync_apply_pending(&self.peer_binding.id).unwrap());
    }

    fn ack(&mut self, revision: &RemoteRevision) {
        let job = self
            .source
            .sync_next(&self.source_binding.id)
            .unwrap()
            .unwrap();
        self.source
            .sync_ack(&job, &serde_json::to_value(revision).unwrap())
            .unwrap();
    }

    fn reopen(&mut self) {
        // Workspace::open takes an exclusive vault lock. Drop both old handles
        // before reopening, without leaving an unbound placeholder workspace.
        let scratch_source = tempfile::tempdir().unwrap();
        let replacement = Workspace::open(scratch_source.path()).unwrap();
        drop(std::mem::replace(&mut self.source, replacement));
        self.source = Workspace::open(self.source_root.path()).unwrap();
        let scratch_peer = tempfile::tempdir().unwrap();
        let replacement = Workspace::open(scratch_peer.path()).unwrap();
        drop(std::mem::replace(&mut self.peer, replacement));
        self.peer = Workspace::open(self.peer_root.path()).unwrap();
    }

    fn drain(&mut self, reopen: bool) -> Vec<RemoteRevision> {
        let mut revisions = Vec::new();
        while let Some(revision) = self.next() {
            self.apply(&revision);
            assert!(self
                .peer
                .sync_conflicts(&self.peer_binding.id)
                .unwrap()
                .is_empty());
            if reopen {
                self.reopen();
            }
            self.ack(&revision);
            assert_eq!(
                self.source.sync_discover(&self.source_binding.id).unwrap(),
                0
            );
            assert_eq!(self.peer.sync_discover(&self.peer_binding.id).unwrap(), 0);
            revisions.push(revision);
        }
        revisions
    }

    fn assert_file(&mut self, path: &str, content: &str, id: &str) {
        for workspace in [&mut self.source, &mut self.peer] {
            let document = workspace.read(path).unwrap();
            assert_eq!(document.content, content);
            assert_eq!(document.entry.file_id, id);
        }
    }
}

#[test]
fn external_rename_chain_releases_destinations_before_puts() {
    let mut pair = Pair::new(&[("a.md", "alpha"), ("b.md", "beta")]);
    let a = pair.source.read("a.md").unwrap().entry.file_id;
    let b = pair.source.read("b.md").unwrap().entry.file_id;
    pair.rename("b.md", "c.md");
    pair.rename("a.md", "b.md");
    assert_eq!(pair.discover(), 2);
    let revisions = pair.drain(true);
    assert_eq!(
        revisions
            .iter()
            .map(|r| r.path.as_str())
            .collect::<Vec<_>>(),
        ["c.md", "b.md"]
    );
    pair.assert_file("b.md", "alpha", &a);
    pair.assert_file("c.md", "beta", &b);
    assert!(!pair.peer_root.path().join("a.md").exists());
}

#[test]
fn external_rename_cycles_preserve_edited_payloads_across_each_restart() {
    for count in [2, 3] {
        let files = [("a.md", "alpha"), ("b.md", "beta"), ("c.md", "gamma")];
        let mut pair = Pair::new(&files[..count]);
        let ids: Vec<_> = files[..count]
            .iter()
            .map(|(path, _)| pair.source.read(path).unwrap().entry.file_id)
            .collect();
        pair.rename("a.md", "temporary.md");
        for index in 1..count {
            pair.rename(files[index].0, files[index - 1].0);
        }
        pair.rename("temporary.md", files[count - 1].0);
        for index in 0..count {
            fs::write(
                pair.source_root.path().join(files[index].0),
                format!("edited-{}", (index + 1) % count),
            )
            .unwrap();
        }
        assert_eq!(pair.discover(), count);
        assert_eq!(pair.source.pending_count().unwrap(), (count + 1) as i64);
        pair.reopen();
        let revisions = pair.drain(true);
        assert_eq!(revisions.len(), count + 1);
        assert!(revisions[0].path.starts_with("OpenNexus-sync-rename-"));
        assert!(revisions.iter().all(|r| r.operation == "put"));
        assert_eq!(revisions[0].file_id, revisions[count].file_id);
        assert_ne!(revisions[0].operation_id, revisions[count].operation_id);
        assert_eq!(revisions[count].base_revision, revisions[0].sequence);
        for index in 0..count {
            let original = (index + 1) % count;
            pair.assert_file(
                files[index].0,
                &format!("edited-{original}"),
                &ids[original],
            );
        }
        assert_eq!(pair.peer.sync_paths().unwrap().len(), count);
        assert_eq!(pair.source.sync_paths().unwrap().len(), count);
    }
}

#[test]
fn rename_plan_failure_rolls_back_all_outbox_and_observed_changes() {
    let mut pair = Pair::new(&[("a.md", "alpha"), ("b.md", "beta")]);
    pair.rename("a.md", "temporary.md");
    pair.rename("b.md", "a.md");
    pair.rename("temporary.md", "b.md");
    pair.source.scan().unwrap();
    pair.source.db.execute_batch("CREATE TRIGGER reject_plan BEFORE INSERT ON outbox WHEN NEW.path='a.md' BEGIN SELECT RAISE(ABORT,'injected failure'); END;").unwrap();
    assert!(pair.source.sync_discover(&pair.source_binding.id).is_err());
    assert_eq!(pair.source.pending_count().unwrap(), 0);
    pair.reopen();
    pair.source
        .db
        .execute_batch("DROP TRIGGER reject_plan")
        .unwrap();
    assert_eq!(pair.discover(), 2);
    assert_eq!(pair.drain(true).len(), 3);
}

#[test]
fn rename_cycle_does_not_overwrite_an_edited_receiver_occupant() {
    let mut pair = Pair::new(&[("a.md", "alpha"), ("b.md", "beta")]);
    pair.rename("a.md", "temporary.md");
    pair.rename("b.md", "a.md");
    pair.rename("temporary.md", "b.md");
    assert_eq!(pair.discover(), 2);
    let local = pair.peer.read("b.md").unwrap();
    pair.peer
        .write("b.md", &local.entry.hash, b"local edit", "local")
        .unwrap();
    while let Some(revision) = pair.next() {
        pair.apply(&revision);
        pair.ack(&revision);
    }
    assert!(!pair
        .peer
        .sync_conflicts(&pair.peer_binding.id)
        .unwrap()
        .is_empty());
    assert_eq!(pair.peer.read("b.md").unwrap().content, "local edit");
    assert!(pair.peer.sync_paths().unwrap().iter().any(|path| fs::read(
        pair.peer_root.path().join(path)
    )
    .unwrap()
        == b"alpha"));
}

#[test]
fn generated_staging_destination_keeps_receiver_collision_protection() {
    let mut pair = Pair::new(&[("a.md", "alpha"), ("b.md", "beta")]);
    pair.rename("a.md", "temporary.md");
    pair.rename("b.md", "a.md");
    pair.rename("temporary.md", "b.md");
    assert_eq!(pair.discover(), 2);
    let staged = pair.next().unwrap();
    assert!(staged.path.contains("OpenNexus-sync-rename-"));
    fs::write(pair.peer_root.path().join(&staged.path), b"occupied").unwrap();
    pair.apply(&staged);
    assert_eq!(
        fs::read(pair.peer_root.path().join(&staged.path)).unwrap(),
        b"occupied"
    );
    assert_eq!(pair.peer.read("a.md").unwrap().content, "alpha");
    assert_eq!(pair.peer.read("b.md").unwrap().content, "beta");
    assert_eq!(
        pair.peer
            .sync_conflicts(&pair.peer_binding.id)
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn rename_cycle_staging_retains_attachment_classification() {
    let mut pair = Pair::new(&[
        ("attachments/a.png", "alpha"),
        ("attachments/b.png", "beta"),
    ]);
    pair.rename("attachments/a.png", "attachments/temporary.png");
    pair.rename("attachments/b.png", "attachments/a.png");
    pair.rename("attachments/temporary.png", "attachments/b.png");
    assert_eq!(pair.discover(), 2);
    let revisions = pair.drain(true);
    assert_eq!(revisions.len(), 3);
    assert!(revisions[0]
        .path
        .starts_with("attachments/OpenNexus-sync-rename-"));
}

#[test]
fn rename_cycle_resumes_after_staging_rename_or_file_commit_before_cursor() {
    for boundary in ["stage", "rename", "file"] {
        let mut pair = Pair::new(&[("a.md", "alpha"), ("b.md", "beta")]);
        pair.rename("a.md", "temporary.md");
        pair.rename("b.md", "a.md");
        pair.rename("temporary.md", "b.md");
        assert_eq!(pair.discover(), 2);
        let revision = pair.next().unwrap();
        let frozen = pair
            .source
            .sync_commit_payload(
                &pair
                    .source
                    .sync_next(&pair.source_binding.id)
                    .unwrap()
                    .unwrap(),
            )
            .unwrap();
        pair.peer
            .sync_set_boundary(&pair.peer_binding.id, revision.sequence)
            .unwrap();
        pair.peer
            .sync_stage(&pair.peer_binding.id, &revision)
            .unwrap();
        let (operation, rename): (String, String) = pair
            .peer
            .db
            .query_row(
                "SELECT operation_id,rename_id FROM sync_inbox WHERE binding=?1 AND sequence=?2",
                rusqlite::params![pair.peer_binding.id, revision.sequence],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        let old_path = pair.peer.path_for_id(&revision.file_id).unwrap();
        let old_hash = pair.peer.read(&old_path).unwrap().entry.hash;
        if boundary != "stage" {
            pair.peer
                .mutate_with_origin(
                    "rename",
                    &old_path,
                    &revision.path,
                    &old_hash,
                    &rename,
                    "remote",
                )
                .unwrap();
        }
        if boundary == "file" {
            pair.peer
                .write_spooled_with_identity(
                    &revision.path,
                    &old_hash,
                    (revision.hash.as_deref().unwrap(), revision.size as u64),
                    "remote",
                    &operation,
                    Some(&revision.file_id),
                )
                .unwrap();
        }
        assert_eq!(
            pair.peer.sync_binding().unwrap().unwrap().cursor,
            revision.sequence - 1
        );
        pair.reopen();
        let job = pair
            .source
            .sync_next(&pair.source_binding.id)
            .unwrap()
            .unwrap();
        assert_eq!(pair.source.sync_commit_payload(&job).unwrap(), frozen);
        assert!(pair.peer.sync_apply_pending(&pair.peer_binding.id).unwrap());
        assert_eq!(
            pair.peer.sync_binding().unwrap().unwrap().cursor,
            revision.sequence
        );
        assert!(pair
            .peer
            .sync_conflicts(&pair.peer_binding.id)
            .unwrap()
            .is_empty());
        pair.ack(&revision);
        assert_eq!(pair.drain(true).len(), 2);
        assert_eq!(pair.peer.read("a.md").unwrap().content, "beta");
        assert_eq!(pair.peer.read("b.md").unwrap().content, "alpha");
        assert!(!pair.peer_root.path().join(&revision.path).exists());
    }
}

#[test]
fn local_move_with_new_content_resumes_on_peer_after_its_original_rename() {
    let before = "# note\\r\\n![](attachments/ab/image.png)\\r\\n";
    let after = "# note\\r\\n![](../attachments/ab/image.png)\\r\\n";
    let destination = "folder/note.md";
    let mut pair = Pair::new(&[("note.md", before)]);
    let entry = pair.source.read("note.md").unwrap().entry;
    let operation = uuid::Uuid::new_v4().to_string();

    pair.source
        .prepare_mutation_with_payload(
            "rename",
            "note.md",
            destination,
            &entry.hash,
            (&operation, "local", Some(after)),
            &|| Ok(()),
        )
        .unwrap()
        .accept_with(|| Ok(()))
        .unwrap()
        .complete()
        .unwrap();
    pair.source.sync_capture(&pair.source_binding.id).unwrap();

    let revision = pair.next().unwrap();
    let final_hash = crate::workspace::hash(after.as_bytes());
    assert_ne!(entry.hash, final_hash);
    assert_eq!(revision.operation_id, operation);
    assert_eq!(revision.file_id, entry.file_id);
    assert_eq!(revision.path, destination);
    assert_eq!(revision.hash.as_deref(), Some(final_hash.as_str()));
    assert_eq!(revision.base_revision + 1, revision.sequence);
    pair.peer
        .sync_set_boundary(&pair.peer_binding.id, revision.sequence)
        .unwrap();
    pair.peer
        .sync_stage(&pair.peer_binding.id, &revision)
        .unwrap();
    let rename_id: String = pair
        .peer
        .db
        .query_row(
            "SELECT rename_id FROM sync_inbox WHERE binding=?1 AND sequence=?2",
            rusqlite::params![pair.peer_binding.id, revision.sequence],
            |r| r.get(0),
        )
        .unwrap();
    // The peer can reopen after the path move but before applying the new bytes.
    pair.peer
        .mutate_with_origin(
            "rename",
            "note.md",
            destination,
            &entry.hash,
            &rename_id,
            "remote",
        )
        .unwrap();
    assert_eq!(pair.peer.read(destination).unwrap().content, before);
    assert_eq!(
        pair.peer.sync_binding().unwrap().unwrap().cursor,
        revision.base_revision
    );
    pair.reopen();
    assert!(pair.peer.sync_apply_pending(&pair.peer_binding.id).unwrap());
    assert!(!pair.peer.sync_apply_pending(&pair.peer_binding.id).unwrap());
    assert_eq!(
        pair.peer.sync_binding().unwrap().unwrap().cursor,
        revision.sequence
    );
    pair.assert_file(destination, after, &entry.file_id);
    assert!(!pair.peer_root.path().join("note.md").exists());
    assert_eq!(pair.peer.pending_count().unwrap(), 0);
    pair.ack(&revision);
    assert!(pair
        .source
        .sync_next(&pair.source_binding.id)
        .unwrap()
        .is_none());
}

#[cfg(windows)]
#[test]
fn external_rename_chain_orders_case_insensitive_destination_occupants() {
    let mut pair = Pair::new(&[("A.md", "alpha"), ("B.md", "beta")]);
    pair.rename("B.md", "c.md");
    pair.rename("A.md", "b.md");
    assert_eq!(pair.discover(), 2);
    let revisions = pair.drain(true);
    assert_eq!(revisions[0].path, "c.md");
    assert_eq!(revisions[1].path, "b.md");
    assert_eq!(pair.peer.read("b.md").unwrap().content, "alpha");
    assert_eq!(pair.peer.read("c.md").unwrap().content, "beta");
}

#[test]
fn queued_local_edit_and_successive_cycles_keep_their_original_operation_order() {
    let mut pair = Pair::new(&[("a.md", "alpha"), ("b.md", "beta")]);
    let a = pair.source.read("a.md").unwrap();
    let b = pair.source.read("b.md").unwrap().entry.file_id;
    pair.source
        .write("a.md", &a.entry.hash, b"updated alpha", "local")
        .unwrap();
    pair.source.sync_capture(&pair.source_binding.id).unwrap();
    let original = pair
        .source
        .sync_next(&pair.source_binding.id)
        .unwrap()
        .unwrap();
    let original_payload = pair.source.sync_commit_payload(&original).unwrap();
    for _ in 0..2 {
        pair.rename("a.md", "temporary.md");
        pair.rename("b.md", "a.md");
        pair.rename("temporary.md", "b.md");
        assert_eq!(pair.discover(), 2);
    }
    pair.reopen();
    assert_eq!(
        pair.source.sync_commit_payload(&original).unwrap(),
        original_payload
    );
    let revisions = pair.drain(true);
    assert_eq!(revisions.len(), 7);
    assert_eq!(revisions[0].operation_id, original.operation_id);
    assert_eq!(revisions[0].path, "a.md");
    pair.assert_file("a.md", "updated alpha", &a.entry.file_id);
    pair.assert_file("b.md", "beta", &b);
    assert_eq!(pair.peer.sync_paths().unwrap().len(), 2);
}

#[test]
#[ignore = "helper killed at a durable rename-cycle receive boundary"]
fn s02_rename_boundary_worker() {
    let root = std::path::PathBuf::from(std::env::var("OPENNEXUS_S02_RENAME_ROOT").unwrap());
    let boundary = std::env::var("OPENNEXUS_S02_RENAME_BOUNDARY").unwrap();
    let revision: RemoteRevision =
        serde_json::from_slice(&fs::read(root.join(".s02-rename-revision.json")).unwrap()).unwrap();
    let mut peer = Workspace::open(&root).unwrap();
    let binding = peer.sync_binding().unwrap().unwrap();
    peer.sync_set_boundary(&binding.id, revision.sequence)
        .unwrap();
    peer.sync_stage(&binding.id, &revision).unwrap();
    if boundary == "cursor" {
        assert!(peer.sync_apply_pending(&binding.id).unwrap());
    } else if boundary != "stage" {
        let (operation, rename): (String, String) = peer
            .db
            .query_row(
                "SELECT operation_id,rename_id FROM sync_inbox WHERE binding=?1 AND sequence=?2",
                rusqlite::params![binding.id, revision.sequence],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        let source = peer.path_for_id(&revision.file_id).unwrap();
        let digest = peer.read(&source).unwrap().entry.hash;
        peer.mutate_with_origin(
            "rename",
            &source,
            &revision.path,
            &digest,
            &rename,
            "remote",
        )
        .unwrap();
        if boundary == "file" {
            peer.write_spooled_with_identity(
                &revision.path,
                &digest,
                (revision.hash.as_deref().unwrap(), revision.size as u64),
                "remote",
                &operation,
                Some(&revision.file_id),
            )
            .unwrap();
        }
    }
    fs::write(root.join(".s02-rename-ready"), boundary).unwrap();
    loop {
        std::thread::sleep(std::time::Duration::from_secs(60));
    }
}

#[test]
#[ignore = "80 real process kills across rename-cycle receive boundaries"]
fn s02_rename_cycle_survives_twenty_process_kills_per_boundary() {
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};
    struct Worker(Child);
    impl Drop for Worker {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    for boundary in ["stage", "rename", "file", "cursor"] {
        for round in 0..20 {
            let mut pair = Pair::new(&[("a.md", "alpha"), ("b.md", "beta")]);
            pair.rename("a.md", "temporary.md");
            pair.rename("b.md", "a.md");
            pair.rename("temporary.md", "b.md");
            fs::write(pair.source_root.path().join("a.md"), b"edited beta").unwrap();
            assert_eq!(pair.discover(), 2);
            let a_id = pair.source.read("a.md").unwrap().entry.file_id;
            let b_id = pair.source.read("b.md").unwrap().entry.file_id;
            let revision = pair.next().unwrap();
            let job = pair
                .source
                .sync_next(&pair.source_binding.id)
                .unwrap()
                .unwrap();
            let frozen = pair.source.sync_commit_payload(&job).unwrap();
            fs::write(
                pair.peer_root.path().join(".s02-rename-revision.json"),
                serde_json::to_vec(&revision).unwrap(),
            )
            .unwrap();
            let Pair {
                source_root,
                peer_root,
                source,
                peer,
                source_binding,
                peer_binding,
                sequence,
            } = pair;
            drop(source);
            drop(peer);
            let mut worker = Worker(
                Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--ignored",
                        "--exact",
                        "sync_discovery::rename_tests::s02_rename_boundary_worker",
                    ])
                    .env("OPENNEXUS_S02_RENAME_ROOT", peer_root.path())
                    .env("OPENNEXUS_S02_RENAME_BOUNDARY", boundary)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .unwrap(),
            );
            let marker = peer_root.path().join(".s02-rename-ready");
            let deadline = Instant::now() + Duration::from_secs(10);
            while !marker.exists() {
                assert!(
                    worker.0.try_wait().unwrap().is_none(),
                    "{boundary} worker exited in round {round}"
                );
                assert!(
                    Instant::now() < deadline,
                    "{boundary} marker timed out in round {round}"
                );
                std::thread::sleep(Duration::from_millis(10));
            }
            worker.0.kill().unwrap();
            worker.0.wait().unwrap();
            let source = Workspace::open(source_root.path()).unwrap();
            let peer = Workspace::open(peer_root.path()).unwrap();
            let mut pair = Pair {
                source_root,
                peer_root,
                source,
                peer,
                source_binding,
                peer_binding,
                sequence,
            };
            assert_eq!(pair.source.sync_commit_payload(&job).unwrap(), frozen);
            assert_eq!(
                pair.peer.sync_binding().unwrap().unwrap().cursor,
                revision.sequence - i64::from(boundary != "cursor")
            );
            assert_eq!(
                pair.peer.sync_apply_pending(&pair.peer_binding.id).unwrap(),
                boundary != "cursor"
            );
            assert_eq!(
                pair.peer.sync_binding().unwrap().unwrap().cursor,
                revision.sequence
            );
            assert!(pair
                .peer
                .sync_conflicts(&pair.peer_binding.id)
                .unwrap()
                .is_empty());
            pair.ack(&revision);
            assert_eq!(pair.drain(false).len(), 2);
            pair.assert_file("a.md", "edited beta", &a_id);
            pair.assert_file("b.md", "alpha", &b_id);
            assert!(!pair.peer_root.path().join(&revision.path).exists());
        }
    }
}
