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
