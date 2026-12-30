use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};

const BEFORE: &str = "{\r\n\"nodes\":[],\"edges\":[],\"vendor\":{\"original\":\"中文 😀\"}}\r\n";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\noriginal-owned-image-bytes";

#[test]
fn canvas_image_freezes_root_relative_reference_and_recovers_same_node_after_reopen() {
    let temp = tempfile::tempdir().unwrap();
    let engine = MobileWorkspace::open(temp.path()).unwrap();
    let draft = engine
        .drafts
        .create_with_content(&engine.workspace, "画布/自由.canvas", BEFORE)
        .unwrap();
    let intent = engine
        .drafts
        .prepare_canvas_image(
            &engine.workspace,
            &draft.id,
            &draft.edit_session,
            1,
            -80,
            120,
            &STANDARD.encode(PNG),
        )
        .unwrap();
    assert_eq!(intent.reference, intent.asset_path);
    assert!(!intent.reference.starts_with("../"));
    assert_eq!(intent.content_before, BEFORE);
    assert!(!engine.workspace.root.join(&intent.asset_path).exists());
    assert_eq!(
        engine
            .drafts
            .prepare_canvas_image(
                &engine.workspace,
                &draft.id,
                &draft.edit_session,
                1,
                -80,
                120,
                &STANDARD.encode(PNG)
            )
            .unwrap(),
        intent
    );
    assert_eq!(
        engine
            .drafts
            .observe_image(&intent.operation_id)
            .unwrap()
            .state,
        "prepared"
    );
    drop(engine);
    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    engine.drafts.checkout(&draft.id).unwrap();
    let committed = engine
        .drafts
        .apply_image(&mut engine.workspace, &intent.operation_id)
        .unwrap();
    assert_eq!(committed.state, "committed");
    assert_eq!(
        std::fs::read(engine.workspace.root.join(&intent.asset_path)).unwrap(),
        PNG
    );
    let actual = engine.drafts.get(&draft.id).unwrap();
    assert_eq!(actual.generation, 2);
    assert_eq!(actual.content, intent.content_after);
    let document: Value = serde_json::from_str(&actual.content).unwrap();
    assert_eq!(document["vendor"]["original"], "中文 😀");
    assert_eq!(document["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(document["nodes"][0]["x"], -80);
    assert_eq!(document["nodes"][0]["file"], intent.asset_path);
    assert_eq!(
        engine
            .drafts
            .apply_image(&mut engine.workspace, &intent.operation_id)
            .unwrap(),
        committed
    );
    assert_eq!(engine.workspace.pending_count().unwrap(), 1);
    assert!(!engine.workspace.root.join("画布/自由.canvas").exists());
}

#[test]
fn reopening_an_undone_canvas_image_keeps_the_newer_draft_and_rejects_late_writes() {
    let temp = tempfile::tempdir().unwrap();
    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    let draft = engine
        .drafts
        .create_with_content(&engine.workspace, "undo.canvas", BEFORE)
        .unwrap();
    let intent = engine
        .drafts
        .prepare_canvas_image(
            &engine.workspace,
            &draft.id,
            &draft.edit_session,
            draft.generation,
            10,
            20,
            &STANDARD.encode(PNG),
        )
        .unwrap();
    let committed = engine
        .dispatch(MobileRequest::ApplyImage {
            operation_id: intent.operation_id.clone(),
        })
        .unwrap();
    assert_eq!(committed["state"], "committed");
    let inserted = engine.drafts.get(&draft.id).unwrap();
    assert_eq!(inserted.content, intent.content_after);
    assert_ne!(inserted.content, BEFORE);

    // Undo restores the original bytes, but is a newer edit than the image receipt.
    let mut undone = engine
        .drafts
        .persist(
            &draft.id,
            &draft.edit_session,
            inserted.generation + 1,
            BEFORE,
        )
        .unwrap();
    assert_eq!(undone.content, BEFORE);
    assert_eq!(undone.generation, 3);
    assert_eq!(undone.saved_generation, 0);
    drop(engine);

    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    let reopened = engine
        .dispatch(MobileRequest::OpenDraft {
            draft_id: draft.id.clone(),
        })
        .unwrap();
    let session = reopened["draft"]["edit_session"].as_str().unwrap();
    assert!(!session.is_empty());
    assert_ne!(session, draft.edit_session.as_str());
    undone.edit_session = session.to_owned();
    assert_eq!(reopened["draft"], json!(undone));
    assert_eq!(reopened.get("pending_image"), Some(&Value::Null));

    let observed = engine
        .dispatch(MobileRequest::ObserveImage {
            operation_id: intent.operation_id,
        })
        .unwrap();
    assert_eq!(observed, committed);
    let late = engine
        .dispatch(MobileRequest::PersistDraft {
            draft_id: draft.id.clone(),
            edit_session: draft.edit_session,
            generation: undone.generation + 1,
            content: inserted.content,
        })
        .unwrap_err();
    assert_eq!(late.code, "DRAFT_SESSION_CHANGED");
    let status = engine
        .dispatch(MobileRequest::DraftStatus { draft_id: draft.id })
        .unwrap();
    assert_eq!(status, reopened);
    assert_eq!(engine.workspace.pending_count().unwrap(), 1);
    assert_eq!(
        std::fs::read(engine.workspace.root.join(intent.asset_path)).unwrap(),
        PNG
    );
    assert!(!engine.workspace.root.join("undo.canvas").exists());
}

#[test]
fn canvas_image_undo_survives_a_concurrent_revision_and_rejected_save() {
    const PATH: &str = "shared.canvas";
    const DISK: &str = r#"{"nodes":[],"edges":[],"vendor":{"independent":true}}"#;
    let temp = tempfile::tempdir().unwrap();
    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    let base = engine
        .workspace
        .write(PATH, "", EMPTY_CANVAS.as_bytes(), "local")
        .unwrap();
    let draft = engine
        .drafts
        .open_note(&mut engine.workspace, &base.file_id)
        .unwrap();

    // Undo must recover the unsaved local edit, distinct from both disk revisions.
    let id = &draft.id;
    let session = &draft.edit_session;
    engine.drafts.persist(id, session, 1, BEFORE).unwrap();
    let image = engine
        .drafts
        .prepare_canvas_image(
            &engine.workspace,
            id,
            session,
            1,
            10,
            20,
            &STANDARD.encode(PNG),
        )
        .unwrap();
    engine
        .drafts
        .apply_image(&mut engine.workspace, &image.operation_id)
        .unwrap();
    let inserted = engine.drafts.get(id).unwrap();
    assert_eq!(inserted.generation, 2);
    assert_eq!(inserted.content, image.content_after);
    let mut undone = engine.drafts.persist(id, session, 3, BEFORE).unwrap();
    let changed = engine
        .workspace
        .write(PATH, &base.hash, DISK.as_bytes(), "local")
        .unwrap();
    assert_eq!(changed.file_id, base.file_id);
    let pending = engine.workspace.pending_count().unwrap();
    drop(engine);

    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    let reopened = engine
        .dispatch(MobileRequest::OpenNote {
            file_id: base.file_id,
        })
        .unwrap();
    let current: Draft = serde_json::from_value(reopened["draft"].clone()).unwrap();
    assert_ne!(current.edit_session, *session);
    undone.edit_session.clone_from(&current.edit_session);
    assert_eq!(current, undone);
    assert_eq!(current.content, BEFORE);
    assert_eq!(current.base_hash, base.hash);
    assert_eq!(reopened["current"]["content"], DISK);
    assert_eq!(reopened["current"]["hash"], changed.hash);
    assert_eq!(reopened.get("pending_image"), Some(&Value::Null));

    let prepare = |lease: &str| MobileRequest::PrepareSave {
        draft_id: id.clone(),
        edit_session: lease.to_owned(),
        generation: current.generation,
    };
    let stale = engine.dispatch(prepare(session)).unwrap_err();
    assert_eq!(stale.code, "DRAFT_SESSION_CHANGED");
    assert!(engine.drafts.pending(id).unwrap().is_none());
    let save = engine.dispatch(prepare(&current.edit_session)).unwrap();
    assert_eq!(save["expected"], base.hash);
    assert_eq!(save["content"], BEFORE);
    let operation_id = save["operation_id"].as_str().unwrap().to_owned();
    let conflict = engine
        .dispatch(MobileRequest::ApplySave {
            operation_id: operation_id.clone(),
        })
        .unwrap_err();
    assert_eq!(conflict.code, "REVISION_CONFLICT");
    drop(engine);

    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    assert!(engine.workspace.operation(&operation_id).unwrap().is_none());
    let receipt = engine
        .dispatch(MobileRequest::ObserveSave { operation_id })
        .unwrap();
    assert_eq!(receipt["operation_id"], save["operation_id"]);
    assert_eq!(receipt["content"], BEFORE);
    assert_eq!(receipt["state"], "rejected");
    assert_eq!(receipt["error"], "REVISION_CONFLICT");
    let status = engine
        .dispatch(MobileRequest::DraftStatus {
            draft_id: id.clone(),
        })
        .unwrap();
    assert_eq!(status["draft"], reopened["draft"]);
    assert_eq!(status["current"]["content"], DISK);
    assert_eq!(status.get("pending_save"), Some(&Value::Null));
    assert_eq!(engine.workspace.pending_count().unwrap(), pending);
    assert_eq!(
        std::fs::read(engine.workspace.root.join(PATH)).unwrap(),
        DISK.as_bytes()
    );
}

#[test]
fn opening_a_clean_canvas_with_a_prepared_image_preserves_the_reviewed_revision() {
    for cancel in [true, false] {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let base = engine
            .workspace
            .write("board.canvas", "", BEFORE.as_bytes(), "local")
            .unwrap();
        let draft = engine
            .drafts
            .open_note(&mut engine.workspace, &base.file_id)
            .unwrap();
        assert_eq!(draft.generation, draft.saved_generation);
        let image = engine
            .drafts
            .prepare_canvas_image(
                &engine.workspace,
                &draft.id,
                &draft.edit_session,
                draft.generation,
                10,
                20,
                &STANDARD.encode(PNG),
            )
            .unwrap();
        let changed = engine
            .workspace
            .write(&base.path, &base.hash, EMPTY_CANVAS.as_bytes(), "local")
            .unwrap();
        let pending = engine.workspace.pending_count().unwrap();
        drop(engine);

        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let open_file = || MobileRequest::OpenNote {
            file_id: base.file_id.clone(),
        };
        let file = engine.dispatch(open_file()).unwrap();
        let recovery = engine
            .dispatch(MobileRequest::OpenDraft {
                draft_id: draft.id.clone(),
            })
            .unwrap();
        for view in [&file, &recovery] {
            assert_eq!(view["draft"]["id"], draft.id);
            assert_eq!(view["draft"]["base_hash"], base.hash);
            assert_eq!(view["draft"]["content"], BEFORE);
            assert_eq!(view["draft"]["generation"], image.generation);
            assert_eq!(view["pending_image"], json!(image));
            assert_eq!(view["current"]["hash"], changed.hash);
            assert_eq!(view["current"]["content"], EMPTY_CANVAS);
        }
        assert_ne!(file["draft"]["edit_session"], draft.edit_session);
        assert_ne!(
            file["draft"]["edit_session"],
            recovery["draft"]["edit_session"]
        );
        assert_eq!(engine.workspace.pending_count().unwrap(), pending);
        let asset = engine.workspace.root.join(&image.asset_path);
        assert!(!asset.exists());

        let operation_id = image.operation_id;
        if cancel {
            let receipt = engine
                .dispatch(MobileRequest::CancelImage { operation_id })
                .unwrap();
            assert_eq!(receipt["state"], "cancelled");
            let refreshed = engine.dispatch(open_file()).unwrap();
            assert_eq!(refreshed["draft"]["content"], EMPTY_CANVAS);
            assert_eq!(refreshed["draft"]["base_hash"], changed.hash);
            assert_eq!(refreshed.get("pending_image"), Some(&Value::Null));
            assert!(!asset.exists());
            assert_eq!(engine.workspace.pending_count().unwrap(), pending);
        } else {
            let receipt = engine
                .dispatch(MobileRequest::ApplyImage { operation_id })
                .unwrap();
            assert_eq!(receipt["state"], "committed");
            let edited = engine.dispatch(open_file()).unwrap();
            assert_eq!(edited["draft"]["content"], image.content_after);
            assert_eq!(edited["draft"]["base_hash"], base.hash);
            assert_eq!(edited["current"]["content"], EMPTY_CANVAS);
            assert_eq!(edited.get("pending_image"), Some(&Value::Null));
            assert_eq!(std::fs::read(asset).unwrap(), PNG);
            assert_eq!(engine.workspace.pending_count().unwrap(), pending + 1);
        }
        assert_eq!(
            std::fs::read(engine.workspace.root.join(&base.path)).unwrap(),
            EMPTY_CANVAS.as_bytes()
        );
    }
}

#[test]
fn cancelling_a_canvas_image_keeps_a_deleted_original_recoverable_until_discard() {
    let temp = tempfile::tempdir().unwrap();
    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    let base = engine
        .workspace
        .write("missing.canvas", "", BEFORE.as_bytes(), "local")
        .unwrap();
    let draft = engine
        .drafts
        .open_note(&mut engine.workspace, &base.file_id)
        .unwrap();
    let image = engine
        .drafts
        .prepare_canvas_image(
            &engine.workspace,
            &draft.id,
            &draft.edit_session,
            draft.generation,
            10,
            20,
            &STANDARD.encode(PNG),
        )
        .unwrap();
    engine.workspace.delete(&base.path, &base.hash).unwrap();
    let pending = engine.workspace.pending_count().unwrap();
    let cancel = || MobileRequest::CancelImage {
        operation_id: image.operation_id.clone(),
    };
    let receipt = engine.dispatch(cancel()).unwrap();
    assert_eq!(receipt["state"], "cancelled");
    drop(engine);

    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    let page = engine
        .dispatch(MobileRequest::ListDrafts {
            offset: 0,
            limit: 10,
        })
        .unwrap();
    assert_eq!(page["total"], 1);
    assert_eq!(page["items"][0]["id"], draft.id);
    assert!(page["items"][0].get("content").is_none());
    let view = engine
        .dispatch(MobileRequest::OpenDraft {
            draft_id: draft.id.clone(),
        })
        .unwrap();
    assert_eq!(view["current_error"], "FILE_NOT_FOUND");
    assert_eq!(view.get("current"), Some(&Value::Null));
    assert_eq!(view.get("pending_image"), Some(&Value::Null));
    let reviewed: Draft = serde_json::from_value(view["draft"].clone()).unwrap();
    assert_ne!(reviewed.edit_session, draft.edit_session);
    assert_eq!(reviewed.content, BEFORE);
    assert_eq!(reviewed.file_id, draft.file_id);
    assert_eq!(reviewed.base_hash, base.hash);
    assert_eq!(reviewed.generation, draft.generation);
    assert_eq!(reviewed.saved_generation, draft.saved_generation);
    assert_eq!(engine.dispatch(cancel()).unwrap(), receipt);
    assert_eq!(engine.drafts.list(0, 10).unwrap().total, 1);
    engine.drafts.discard(&reviewed).unwrap();
    assert_eq!(engine.dispatch(cancel()).unwrap(), receipt);
    assert_eq!(engine.drafts.list(0, 10).unwrap().total, 0);
    assert!(!engine.workspace.root.join(&base.path).exists());
    assert!(!engine.workspace.root.join(&image.asset_path).exists());
    assert_eq!(engine.workspace.pending_count().unwrap(), pending);
}

#[test]
fn replacement_canvas_waits_for_review_and_keeps_the_recovery_copy_independent() {
    let temp = tempfile::tempdir().unwrap();
    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    let base = engine
        .workspace
        .write("board.canvas", "", BEFORE.as_bytes(), "local")
        .unwrap();
    let original = engine
        .drafts
        .open_note(&mut engine.workspace, &base.file_id)
        .unwrap();
    engine.workspace.delete(&base.path, &base.hash).unwrap();
    let replacement = engine
        .workspace
        .write_with_identity(
            &base.path,
            "",
            EMPTY_CANVAS.as_bytes(),
            "local",
            &uuid::Uuid::new_v4().to_string(),
            Some(&uuid::Uuid::new_v4().to_string()),
        )
        .unwrap();
    assert_ne!(replacement.file_id, base.file_id);
    let pending = engine.workspace.pending_count().unwrap();
    let open_file = || MobileRequest::OpenNote {
        file_id: replacement.file_id.clone(),
    };
    assert_eq!(
        engine.dispatch(open_file()).unwrap_err().code,
        "DRAFT_PATH_IN_USE"
    );
    assert_eq!(engine.drafts.get(&original.id).unwrap(), original);
    drop(engine);

    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    let page = engine.drafts.list(0, 10).unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.items[0].id, original.id);
    let open_draft = |id: &str| MobileRequest::OpenDraft {
        draft_id: id.to_owned(),
    };
    let view = engine.dispatch(open_draft(&original.id)).unwrap();
    assert_eq!(view["current_error"], "FILE_NOT_FOUND");
    assert_eq!(view["draft"]["content"], BEFORE);
    let copy = engine
        .dispatch(MobileRequest::CreateDraft {
            path: "rescue.canvas".into(),
            content: Some(view["draft"]["content"].as_str().unwrap().to_owned()),
        })
        .unwrap();
    let copy: Draft = serde_json::from_value(copy["draft"].clone()).unwrap();
    assert_ne!(copy.id, original.id);
    assert_eq!(copy.file_id, None);
    drop(engine);

    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    assert_eq!(engine.drafts.list(0, 10).unwrap().total, 2);
    let recovered = engine.dispatch(open_draft(&copy.id)).unwrap();
    assert_eq!(recovered["draft"]["content"], BEFORE);
    let view = engine.dispatch(open_draft(&original.id)).unwrap();
    let reviewed: Draft = serde_json::from_value(view["draft"].clone()).unwrap();
    assert_eq!(reviewed.file_id, original.file_id);
    assert_eq!(reviewed.content, BEFORE);
    assert_eq!(
        engine.dispatch(open_file()).unwrap_err().code,
        "DRAFT_PATH_IN_USE"
    );
    assert_eq!(engine.drafts.get(&reviewed.id).unwrap(), reviewed);
    engine.drafts.discard(&reviewed).unwrap();
    let opened = engine.dispatch(open_file()).unwrap();
    assert_eq!(opened["draft"]["file_id"], replacement.file_id);
    assert_eq!(opened["draft"]["content"], EMPTY_CANVAS);
    let page = engine.drafts.list(0, 10).unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.items[0].id, copy.id);
    let rescue: Draft = serde_json::from_value(recovered["draft"].clone()).unwrap();
    engine.drafts.discard(&rescue).unwrap();
    assert_eq!(engine.drafts.list(0, 10).unwrap().total, 0);
    assert!(!engine.workspace.root.join(&copy.path).exists());
    assert_eq!(
        std::fs::read(engine.workspace.root.join(&base.path)).unwrap(),
        EMPTY_CANVAS.as_bytes()
    );
    assert_eq!(engine.workspace.pending_count().unwrap(), pending);
}

#[test]
fn a_canvas_image_cannot_replace_later_node_edits_or_create_an_asset_after_rejection() {
    let temp = tempfile::tempdir().unwrap();
    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    let draft = engine
        .drafts
        .create_with_content(&engine.workspace, "a.canvas", BEFORE)
        .unwrap();
    let intent = engine
        .drafts
        .prepare_canvas_image(
            &engine.workspace,
            &draft.id,
            &draft.edit_session,
            1,
            0,
            0,
            &STANDARD.encode(PNG),
        )
        .unwrap();
    let later = "{\"nodes\":[],\"edges\":[],\"later\":true}";
    engine
        .drafts
        .persist(&draft.id, &draft.edit_session, 2, later)
        .unwrap();
    assert_eq!(
        engine
            .drafts
            .apply_image(&mut engine.workspace, &intent.operation_id)
            .unwrap_err()
            .code,
        "DRAFT_GENERATION_CONFLICT"
    );
    assert_eq!(engine.drafts.get(&draft.id).unwrap().content, later);
    assert_eq!(
        engine
            .drafts
            .observe_image(&intent.operation_id)
            .unwrap()
            .state,
        "prepared"
    );
    assert!(!engine.workspace.root.join(&intent.asset_path).exists());
    assert_eq!(engine.workspace.pending_count().unwrap(), 0);
}

#[test]
fn canvas_image_api_denies_arbitrary_roots_wrong_document_types_and_out_of_range_nodes() {
    let temp = tempfile::tempdir().unwrap();
    let mut engine = MobileWorkspace::open(temp.path()).unwrap();
    let draft = engine
        .drafts
        .create_with_content(&engine.workspace, "a.canvas", BEFORE)
        .unwrap();
    let body = serde_json::json!({"kind":"prepare_canvas_image","draft_id":draft.id,"edit_session":draft.edit_session,"generation":1,"x":0,"y":0,"content_base64":STANDARD.encode(PNG)});
    let mut denied = body.clone();
    denied["root"] = serde_json::json!("/arbitrary");
    assert!(serde_json::from_value::<MobileRequest>(denied).is_err());
    let mut denied = body.clone();
    denied["x"] = serde_json::json!(1_000_001);
    assert_eq!(
        engine
            .dispatch(serde_json::from_value(denied).unwrap())
            .unwrap_err()
            .code,
        "CANVAS_INVALID"
    );
    assert!(engine.drafts.pending_image(&draft.id).unwrap().is_none());
    let md = engine.drafts.create(&engine.workspace, "note.md").unwrap();
    assert_eq!(
        engine
            .drafts
            .prepare_canvas_image(
                &engine.workspace,
                &md.id,
                &md.edit_session,
                1,
                0,
                0,
                &STANDARD.encode(PNG)
            )
            .unwrap_err()
            .code,
        "MOBILE_IMAGE_TARGET_UNSUPPORTED"
    );
    assert_eq!(engine.workspace.pending_count().unwrap(), 0);
    assert_eq!(engine.drafts.get(&draft.id).unwrap().content, BEFORE);
}
