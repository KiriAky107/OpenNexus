//! Narrow mobile API over the native-owned Vault. No desktop RPC or caller-supplied root.
use crate::mobile_drafts::{
    document_limit, Draft, DraftStore, ImageIntent, MutationIntent, SaveIntent, EMPTY_CANVAS,
};
use crate::workspace::{Document, HostError, Result, Workspace};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub type MobileResponse = Value;

#[cfg(test)]
#[path = "mobile_canvas_image_tests.rs"]
mod canvas_image_tests;
#[cfg(test)]
#[path = "mobile_canvas_tests.rs"]
mod canvas_tests;
#[cfg(test)]
#[path = "mobile_rich_image_tests.rs"]
mod rich_image_tests;

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum MobileRequest {
    ListNotes {
        offset: usize,
        limit: usize,
        query: String,
        directory: String,
    },
    ListDrafts {
        offset: usize,
        limit: usize,
    },
    ListPending {
        offset: usize,
        limit: usize,
    },
    OpenNote {
        file_id: String,
    },
    OpenDraft {
        draft_id: String,
    },
    DraftStatus {
        draft_id: String,
    },
    CheckDraftCopy {
        source_draft_id: String,
        path: String,
        expected: String,
    },
    OpenCheckedCopy {
        source_draft_id: String,
        path: String,
        expected: String,
        copy_id: String,
        session_hash: String,
    },
    ReadNote {
        file_id: String,
    },
    ReadPath {
        path: String,
    },
    CreateDraft {
        path: String,
        content: Option<String>,
    },
    PersistDraft {
        draft_id: String,
        edit_session: String,
        generation: i64,
        content: String,
    },
    PrepareSave {
        draft_id: String,
        edit_session: String,
        generation: i64,
    },
    ObserveSave {
        operation_id: String,
    },
    ApplySave {
        operation_id: String,
    },
    CancelSave {
        operation_id: String,
    },
    CopyDraft {
        draft_id: String,
        edit_session: String,
        path: String,
    },
    DiscardDraft {
        draft_id: String,
        edit_session: String,
        generation: i64,
        saved_generation: i64,
        file_id: Option<String>,
        path: String,
        base_hash: String,
    },
    PrepareMutation {
        action: String,
        file_id: String,
        expected: String,
        destination: String,
        replacement: Option<String>,
    },
    ObserveMutation {
        operation_id: String,
    },
    ApplyMutation {
        operation_id: String,
    },
    CancelMutation {
        operation_id: String,
    },
    PrepareImage {
        draft_id: String,
        edit_session: String,
        generation: i64,
        from: usize,
        to: usize,
        content_base64: String,
    },
    PrepareCanvasImage {
        draft_id: String,
        edit_session: String,
        generation: i64,
        x: i64,
        y: i64,
        content_base64: String,
    },
    PrepareRichImage {
        draft_id: String,
        edit_session: String,
        generation: i64,
        template: String,
        marker: String,
        content_base64: String,
    },
    ObserveImage {
        operation_id: String,
    },
    ApplyImage {
        operation_id: String,
    },
    CancelImage {
        operation_id: String,
    },
    ReadImage {
        path: String,
    },
    PrepareExport {},
    ListExports {
        offset: usize,
        limit: usize,
    },
    ExportStatus {
        ticket: String,
    },
}

#[derive(Serialize)]
pub struct DraftView {
    pub draft: Draft,
    pub current: Option<Document>,
    pub current_error: Option<String>,
    pub pending_save: Option<SaveIntent>,
    pub pending_mutation: Option<MutationIntent>,
    pub pending_image: Option<ImageIntent>,
}

pub struct MobileWorkspace {
    pub workspace: Workspace,
    pub drafts: DraftStore,
    private_root: PathBuf,
}

fn value<T: Serialize>(value: T) -> Result<Value> {
    serde_json::to_value(value).map_err(|_| HostError::new("HOST_SERIALIZE_FAILED"))
}

impl MobileWorkspace {
    pub fn open(private_root: &Path) -> Result<Self> {
        let vault = private_root.join("vault");
        std::fs::create_dir_all(&vault)?;
        let workspace = Workspace::open(&vault)?;
        let drafts = DraftStore::open(private_root)?;
        Ok(Self {
            workspace,
            drafts,
            private_root: private_root.to_path_buf(),
        })
    }

    pub fn snapshot(&mut self) -> Result<Value> {
        let note_count = self
            .workspace
            .tree()?
            .iter()
            .filter(|entry| {
                !entry.deleted && !entry.is_folder && document_limit(&entry.path).is_some()
            })
            .count();
        Ok(json!({"vault_id":self.workspace.vault_id,"note_count":note_count}))
    }

    fn read(&mut self, file_id: &str) -> Result<Document> {
        self.workspace.tree()?;
        let path = self.workspace.path_for_id(file_id)?;
        let limit =
            document_limit(&path).ok_or_else(|| HostError::new("CORE_NOTE_TYPE_UNSUPPORTED"))?;
        if std::fs::metadata(self.workspace.resolve(&path)?)?.len() > limit as u64 {
            return Err(HostError::new("CORE_NOTE_TOO_LARGE"));
        }
        self.workspace.read(&path)
    }

    fn draft_view(&mut self, draft_id: &str, checkout: bool) -> Result<DraftView> {
        if let Some(intent) = self.drafts.pending(draft_id)? {
            self.drafts
                .observe_save(&self.workspace, &intent.operation_id)?;
        }
        let draft = if checkout {
            self.drafts.checkout(draft_id)?
        } else {
            self.drafts.get(draft_id)?
        };
        let mut pending_mutation = None;
        if let Some(file_id) = &draft.file_id {
            if let Some(intent) = self.drafts.pending_mutation(file_id)? {
                let observed = self
                    .drafts
                    .observe_mutation(&self.workspace, &intent.operation_id)?;
                if observed.state == "prepared" {
                    pending_mutation = Some(observed);
                }
            }
        }
        // Mutation acknowledgements may have updated a path, but never the dirty text.
        let draft = self.drafts.get(draft_id)?;
        let (current, current_error) = match &draft.file_id {
            Some(file_id) => match self.read(file_id) {
                Ok(document) => (Some(document), None),
                Err(error) => (None, Some(error.code)),
            },
            None => (None, None),
        };
        let pending_save = self.drafts.pending(draft_id)?;
        let pending_image = self.drafts.pending_image(draft_id)?;
        Ok(DraftView {
            draft,
            current,
            current_error,
            pending_save,
            pending_mutation,
            pending_image,
        })
    }

    fn list_notes(
        &mut self,
        offset: usize,
        limit: usize,
        query: &str,
        directory: &str,
    ) -> Result<Value> {
        if !(1..=100).contains(&limit) || query.len() > 256 || directory.len() > 1024 {
            return Err(HostError::new("MOBILE_PAGE_INVALID"));
        }
        if !directory.is_empty() {
            self.workspace.resolve(directory)?;
        }
        let prefix = if directory.is_empty() {
            String::new()
        } else {
            format!("{}/", directory.trim_end_matches('/'))
        };
        let query = query.to_lowercase();
        let mut entries = self.workspace.tree()?;
        entries.retain(|e| {
            !e.deleted
                && !e.is_folder
                && document_limit(&e.path).is_some()
                && e.path.starts_with(&prefix)
        });
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        let mut directories = std::collections::BTreeSet::new();
        let mut matching = Vec::new();
        let mut unsearched_large_notes = 0;
        for entry in entries {
            let relative = &entry.path[prefix.len()..];
            if let Some((child, _)) = relative.split_once('/') {
                directories.insert(format!("{prefix}{child}"));
            }
            if query.is_empty() {
                if !relative.contains('/') {
                    matching.push(entry);
                }
            } else if entry.path.to_lowercase().contains(&query) {
                matching.push(entry);
            } else {
                let path = self.workspace.resolve(&entry.path)?;
                if std::fs::metadata(path)?.len() > document_limit(&entry.path).unwrap() as u64 {
                    unsearched_large_notes += 1;
                    continue;
                }
                let document = self.workspace.read(&entry.path)?;
                if document.content.to_lowercase().contains(&query) {
                    matching.push(document.entry);
                }
            }
        }
        let total = matching.len();
        Ok(
            json!({"items":matching.into_iter().skip(offset).take(limit).collect::<Vec<_>>(),"total":total,"directories":directories,"unsearched_large_notes":unsearched_large_notes}),
        )
    }

    pub fn dispatch(&mut self, request: MobileRequest) -> Result<Value> {
        use MobileRequest::*;
        match request {
            PrepareExport {} => value(crate::mobile_export::prepare_export(
                &mut self.workspace,
                &self.private_root,
            )?),
            ListExports { offset, limit } => {
                crate::mobile_export::list_exports(&self.private_root, offset, limit)
            }
            ExportStatus { ticket } => value(crate::mobile_export::verify_export(
                &self.private_root,
                &ticket,
            )?),
            ListNotes {
                offset,
                limit,
                query,
                directory,
            } => self.list_notes(offset, limit, &query, &directory),
            ListDrafts { offset, limit } => value(self.drafts.list(offset, limit)?),
            ListPending { offset, limit } => self.drafts.pending_operations(offset, limit),
            ReadNote { file_id } => value(self.read(&file_id)?),
            ReadPath { path } => {
                self.workspace.resolve(&path)?;
                let entry = self
                    .workspace
                    .tree()?
                    .into_iter()
                    .find(|entry| !entry.deleted && !entry.is_folder && entry.path == path)
                    .ok_or_else(|| HostError::new("FILE_NOT_FOUND"))?;
                value(self.read(&entry.file_id)?)
            }
            OpenNote { file_id } => {
                let draft = self.drafts.open_note(&mut self.workspace, &file_id)?;
                value(self.draft_view(&draft.id, false)?)
            }
            OpenDraft { draft_id } => value(self.draft_view(&draft_id, true)?),
            DraftStatus { draft_id } => value(self.draft_view(&draft_id, false)?),
            CheckDraftCopy {
                source_draft_id,
                path,
                expected,
            } => {
                let matched = self.drafts.matching_copy(
                    &self.workspace,
                    &source_draft_id,
                    &path,
                    &expected,
                )?;
                let mut result = json!({
                    "source_draft_id": source_draft_id,
                    "path": path,
                    "matching_hash": matched.as_ref().map(|_| &expected)
                });
                if let Some(copy) = matched {
                    // Preserve the content comparison, but do not offer checkout
                    // when a file already occupies the draft's destination.
                    if self.workspace.resolve(&path)?.try_exists()? {
                        result["file_exists"] = json!(true);
                    } else {
                        result["copy_id"] = json!(copy.id);
                        let lease = crate::workspace::hash(copy.edit_session.as_bytes());
                        result["session_hash"] = json!(lease);
                    }
                }
                Ok(result)
            }
            OpenCheckedCopy {
                source_draft_id,
                path,
                expected,
                copy_id,
                session_hash,
            } => value(DraftView {
                draft: self.drafts.checkout_copy(
                    &self.workspace,
                    &source_draft_id,
                    &path,
                    &expected,
                    &copy_id,
                    &session_hash,
                )?,
                current: None,
                current_error: None,
                pending_save: None,
                pending_mutation: None,
                pending_image: None,
            }),
            CreateDraft { path, content } => {
                let draft = self.drafts.create_with_content(
                    &self.workspace,
                    &path,
                    content
                        .as_deref()
                        .unwrap_or(if crate::canvas_contract::is_canvas(&path) {
                            EMPTY_CANVAS
                        } else {
                            ""
                        }),
                )?;
                value(self.draft_view(&draft.id, false)?)
            }
            PersistDraft {
                draft_id,
                edit_session,
                generation,
                content,
            } => value(
                self.drafts
                    .persist(&draft_id, &edit_session, generation, &content)?,
            ),
            PrepareSave {
                draft_id,
                edit_session,
                generation,
            } => value(self.drafts.prepare_save(
                &self.workspace,
                &draft_id,
                &edit_session,
                generation,
            )?),
            ObserveSave { operation_id } => {
                value(self.drafts.observe_save(&self.workspace, &operation_id)?)
            }
            ApplySave { operation_id } => {
                value(self.drafts.apply_save(&mut self.workspace, &operation_id)?)
            }
            CancelSave { operation_id } => {
                value(self.drafts.cancel_save(&self.workspace, &operation_id)?)
            }
            CopyDraft {
                draft_id,
                edit_session,
                path,
            } => {
                let draft =
                    self.drafts
                        .copy_as(&self.workspace, &draft_id, &edit_session, &path)?;
                value(self.draft_view(&draft.id, false)?)
            }
            DiscardDraft {
                draft_id,
                edit_session,
                generation,
                saved_generation,
                file_id,
                path,
                base_hash,
            } => {
                let draft = self.drafts.get(&draft_id)?;
                if draft.edit_session != edit_session {
                    return Err(HostError::new("DRAFT_SESSION_CHANGED"));
                }
                if draft.generation != generation
                    || draft.saved_generation != saved_generation
                    || draft.file_id != file_id
                    || draft.path != path
                    || draft.base_hash != base_hash
                {
                    return Err(HostError::new("MOBILE_EDITOR_CONTENT_CHANGED"));
                }
                self.drafts.discard(&draft)?;
                Ok(json!({
                    "discarded": true, "draft_id": draft_id,
                    "edit_session": edit_session, "generation": generation
                }))
            }
            PrepareMutation {
                action,
                file_id,
                expected,
                destination,
                replacement,
            } => value(if let Some(replacement) = replacement.as_deref() {
                self.drafts.prepare_mutation_with_text(
                    &mut self.workspace,
                    &action,
                    &file_id,
                    &expected,
                    &destination,
                    Some(replacement),
                )?
            } else {
                self.drafts.prepare_mutation(
                    &mut self.workspace,
                    &action,
                    &file_id,
                    &expected,
                    &destination,
                )?
            }),
            ObserveMutation { operation_id } => value(
                self.drafts
                    .observe_mutation(&self.workspace, &operation_id)?,
            ),
            ApplyMutation { operation_id } => value(
                self.drafts
                    .apply_mutation(&mut self.workspace, &operation_id)?,
            ),
            CancelMutation { operation_id } => value(
                self.drafts
                    .cancel_mutation(&self.workspace, &operation_id)?,
            ),
            PrepareRichImage {
                draft_id,
                edit_session,
                generation,
                template,
                marker,
                content_base64,
            } => value(self.drafts.prepare_rich_image(
                &self.workspace,
                &draft_id,
                &edit_session,
                generation,
                &template,
                &marker,
                &content_base64,
            )?),
            PrepareCanvasImage {
                draft_id,
                edit_session,
                generation,
                x,
                y,
                content_base64,
            } => value(self.drafts.prepare_canvas_image(
                &self.workspace,
                &draft_id,
                &edit_session,
                generation,
                x,
                y,
                &content_base64,
            )?),
            PrepareImage {
                draft_id,
                edit_session,
                generation,
                from,
                to,
                content_base64,
            } => value(self.drafts.prepare_image(
                &self.workspace,
                &draft_id,
                &edit_session,
                generation,
                from,
                to,
                &content_base64,
            )?),
            ObserveImage { operation_id } => value(self.drafts.observe_image(&operation_id)?),
            ApplyImage { operation_id } => value(
                self.drafts
                    .apply_image(&mut self.workspace, &operation_id)?,
            ),
            CancelImage { operation_id } => {
                value(self.drafts.cancel_image(&self.workspace, &operation_id)?)
            }
            ReadImage { path } => {
                let request = json!({"rpc":"workspace.assets.read","params":{"vault_id":self.workspace.vault_id,"path":path}});
                crate::workspace_broker::dispatch(&mut self.workspace, &request)
                    .map_err(|code| HostError::new(&code))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mobile_export_and_relative_reads_stay_bound_to_native_private_vault() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        engine
            .workspace
            .write("中文/a.md", "", b"# saved\r\n", "local")
            .unwrap();
        engine
            .drafts
            .create_with_content(&engine.workspace, "private-draft.md", "not exported")
            .unwrap();
        let original = engine
            .dispatch(MobileRequest::ReadPath {
                path: "中文/a.md".into(),
            })
            .unwrap();
        assert_eq!(original["content"], "# saved\r\n");
        assert!(engine
            .dispatch(MobileRequest::ReadPath {
                path: "../mobile-drafts.sqlite3".into()
            })
            .is_err());
        assert!(serde_json::from_value::<MobileRequest>(
            json!({"kind":"prepare_export","root":"elsewhere"})
        )
        .is_err());
        let receipt = engine.dispatch(MobileRequest::PrepareExport {}).unwrap();
        assert_eq!(receipt["file_count"], 1);
        let ticket = receipt["ticket"].as_str().unwrap().to_owned();
        assert_eq!(
            engine
                .dispatch(MobileRequest::ExportStatus { ticket })
                .unwrap(),
            receipt
        );
        let list = engine
            .dispatch(MobileRequest::ListExports {
                offset: 0,
                limit: 20,
            })
            .unwrap();
        assert_eq!(list["total"], 1);
        assert!(!list.to_string().contains("not exported"));
        assert!(engine
            .dispatch(MobileRequest::ExportStatus {
                ticket: "../../elsewhere".into()
            })
            .is_err());
    }

    #[test]
    fn typed_mobile_image_import_and_read_keep_original_bytes_and_deny_paths() {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let draft = engine
            .drafts
            .create_with_content(&engine.workspace, "notes/a.md", "before")
            .unwrap();
        let bytes = b"\x89PNG\r\n\x1a\noriginal-image-bytes";
        let request = json!({"kind":"prepare_image","draft_id":draft.id,"edit_session":draft.edit_session,"generation":1,"from":6,"to":6,"content_base64":STANDARD.encode(bytes)});
        let mut denied = request.clone();
        denied["root"] = json!("/other");
        assert!(serde_json::from_value::<MobileRequest>(denied).is_err());
        let prepared = engine
            .dispatch(serde_json::from_value(request).unwrap())
            .unwrap();
        let id = prepared["operation_id"].as_str().unwrap().to_owned();
        assert!(engine
            .dispatch(MobileRequest::DraftStatus {
                draft_id: draft.id.clone()
            })
            .unwrap()["pending_image"]
            .is_object());
        engine
            .dispatch(MobileRequest::ApplyImage {
                operation_id: id.clone(),
            })
            .unwrap();
        let path = prepared["asset_path"].as_str().unwrap().to_owned();
        let actual = engine.dispatch(MobileRequest::ReadImage { path }).unwrap();
        assert_eq!(actual["content_base64"], STANDARD.encode(bytes));
        assert_eq!(
            engine
                .dispatch(MobileRequest::ReadImage {
                    path: "../.ainote/host.sqlite3".into()
                })
                .unwrap_err()
                .code,
            "WORKSPACE_REQUEST_INVALID"
        );
        assert_eq!(
            engine
                .dispatch(MobileRequest::ObserveImage { operation_id: id })
                .unwrap()["state"],
            "committed"
        );
        assert_eq!(
            engine.drafts.get(&draft.id).unwrap().content,
            format!("before![]({})", prepared["reference"].as_str().unwrap())
        );
        assert!(!engine.workspace.resolve("notes/a.md").unwrap().exists());
    }

    #[test]
    fn pending_recovery_pages_expose_original_ids_without_bodies_or_execution() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let draft = engine
            .drafts
            .create_with_content(&engine.workspace, "a.md", "private recovery body")
            .unwrap();
        let saved = engine
            .drafts
            .prepare_save(&engine.workspace, &draft.id, &draft.edit_session, 1)
            .unwrap();
        let entry = engine
            .workspace
            .write("b.md", "", b"saved", "local")
            .unwrap();
        let mutation = engine
            .drafts
            .prepare_mutation(
                &mut engine.workspace,
                "delete",
                &entry.file_id,
                &entry.hash,
                "",
            )
            .unwrap();
        let page = engine
            .dispatch(MobileRequest::ListPending {
                offset: 0,
                limit: 1,
            })
            .unwrap();
        assert_eq!(page["total"], 2);
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        assert!(!page.to_string().contains("private recovery body"));
        assert!(engine
            .workspace
            .operation(&saved.operation_id)
            .unwrap()
            .is_none());
        assert!(engine
            .workspace
            .operation(&mutation.operation_id)
            .unwrap()
            .is_none());
        assert!(!engine.workspace.root.join("a.md").exists());
        assert!(engine.workspace.root.join("b.md").exists());
    }

    #[test]
    fn serialized_mobile_save_requires_explicit_apply_and_reopens_exact_markdown() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let opened = engine
            .dispatch(MobileRequest::CreateDraft {
                path: "目录/笔记.md".into(),
                content: None,
            })
            .unwrap();
        let draft: Draft = serde_json::from_value(opened["draft"].clone()).unwrap();
        let content = "# 相同标题\r\n\r\n## 相同标题\r\n中文 😀\n";
        engine
            .dispatch(MobileRequest::PersistDraft {
                draft_id: draft.id.clone(),
                edit_session: draft.edit_session.clone(),
                generation: 2,
                content: content.into(),
            })
            .unwrap();
        let prepared = engine
            .dispatch(MobileRequest::PrepareSave {
                draft_id: draft.id.clone(),
                edit_session: draft.edit_session,
                generation: 2,
            })
            .unwrap();
        let operation_id = prepared["operation_id"].as_str().unwrap().to_owned();
        assert_eq!(
            engine
                .dispatch(MobileRequest::ObserveSave {
                    operation_id: operation_id.clone()
                })
                .unwrap()["state"],
            "prepared"
        );
        assert!(!engine.workspace.root.join("目录/笔记.md").exists());
        assert_eq!(
            engine
                .dispatch(MobileRequest::ApplySave { operation_id })
                .unwrap()["state"],
            "committed"
        );
        let saved = engine.drafts.get(&draft.id).unwrap();
        let file_id = saved.file_id.unwrap();
        drop(engine);
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let reopened = engine
            .dispatch(MobileRequest::OpenNote { file_id })
            .unwrap();
        assert_eq!(reopened["draft"]["content"], content);
        assert_eq!(reopened["current"]["content"], content);
        assert_eq!(engine.drafts.list(0, 20).unwrap().total, 0);
        assert_eq!(
            std::fs::read(engine.workspace.root.join("目录/笔记.md")).unwrap(),
            content.as_bytes()
        );
    }

    #[test]
    fn stale_mobile_save_rejects_moved_or_replaced_file_and_keeps_later_draft() {
        for moved in [true, false] {
            let temp = tempfile::tempdir().unwrap();
            let mut engine = MobileWorkspace::open(temp.path()).unwrap();
            let original = engine
                .workspace
                .write("a.md", "", b"saved original\r\n", "local")
                .unwrap();
            let opened = engine
                .dispatch(MobileRequest::OpenNote {
                    file_id: original.file_id.clone(),
                })
                .unwrap();
            let draft: Draft = serde_json::from_value(opened["draft"].clone()).unwrap();
            let persist = |generation, content: &str| MobileRequest::PersistDraft {
                draft_id: draft.id.clone(),
                edit_session: draft.edit_session.clone(),
                generation,
                content: content.into(),
            };
            engine
                .dispatch(persist(draft.generation + 1, "frozen pending content"))
                .unwrap();
            let prepared = engine
                .dispatch(MobileRequest::PrepareSave {
                    draft_id: draft.id.clone(),
                    edit_session: draft.edit_session.clone(),
                    generation: draft.generation + 1,
                })
                .unwrap();
            let operation_id = prepared["operation_id"].as_str().unwrap().to_owned();
            engine
                .dispatch(persist(draft.generation + 2, "later local draft"))
                .unwrap();

            let protected_path = if moved {
                engine
                    .workspace
                    .rename("a.md", "moved.md", &original.hash)
                    .unwrap();
                "moved.md"
            } else {
                engine.workspace.delete("a.md", &original.hash).unwrap();
                let replacement = engine
                    .workspace
                    .write_with_identity(
                        "a.md",
                        "",
                        b"saved original\r\n",
                        "local",
                        &uuid::Uuid::new_v4().to_string(),
                        Some(&uuid::Uuid::new_v4().to_string()),
                    )
                    .unwrap();
                assert_ne!(replacement.file_id, original.file_id);
                "a.md"
            };
            let before = engine.workspace.read(protected_path).unwrap();
            let outbox_before: i64 = engine
                .workspace
                .db
                .query_row("SELECT COUNT(*) FROM outbox", [], |row| row.get(0))
                .unwrap();

            let reopened = engine
                .dispatch(MobileRequest::OpenDraft {
                    draft_id: draft.id.clone(),
                })
                .unwrap();
            assert_eq!(reopened["pending_save"], prepared);
            assert_eq!(reopened["draft"]["content"], "later local draft");
            assert_eq!(
                engine
                    .dispatch(MobileRequest::ApplySave {
                        operation_id: operation_id.clone()
                    })
                    .unwrap_err()
                    .code,
                "FILE_IDENTITY_CHANGED"
            );
            let rejected = engine
                .dispatch(MobileRequest::ObserveSave {
                    operation_id: operation_id.clone(),
                })
                .unwrap();
            assert_eq!(rejected["operation_id"], operation_id);
            assert_eq!(rejected["state"], "rejected");
            assert_eq!(rejected["error"], "FILE_IDENTITY_CHANGED");
            assert_eq!(rejected["content"], "frozen pending content");
            assert_eq!(
                engine
                    .dispatch(MobileRequest::CancelSave {
                        operation_id: operation_id.clone()
                    })
                    .unwrap(),
                rejected
            );

            let retained = engine
                .dispatch(MobileRequest::DraftStatus { draft_id: draft.id })
                .unwrap();
            assert!(retained["pending_save"].is_null());
            assert_eq!(retained["draft"]["content"], "later local draft");
            assert_eq!(
                retained["draft"]["saved_generation"],
                draft.saved_generation
            );
            assert_eq!(retained["draft"]["base_hash"], original.hash);
            assert!(engine.workspace.operation(&operation_id).unwrap().is_none());
            let after = engine.workspace.read(protected_path).unwrap();
            assert_eq!(after.entry.file_id, before.entry.file_id);
            assert_eq!(after.content, before.content);
            let outbox_after: i64 = engine
                .workspace
                .db
                .query_row("SELECT COUNT(*) FROM outbox", [], |row| row.get(0))
                .unwrap();
            assert_eq!(outbox_after, outbox_before);
            assert_eq!(engine.workspace.root.join("a.md").exists(), !moved);
        }
    }

    #[test]
    fn typed_mobile_requests_deny_extra_roots_unknown_methods_and_private_paths() {
        assert!(serde_json::from_value::<MobileRequest>(
            json!({"kind":"create_draft","path":"a.md","root":"C:/user"})
        )
        .is_err());
        assert!(serde_json::from_value::<MobileRequest>(
            json!({"kind":"workspace.experiments.run"})
        )
        .is_err());
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        for path in ["../outside.md", "/absolute.md", ".ainote/internal.md"] {
            assert!(engine
                .dispatch(MobileRequest::CreateDraft {
                    path: path.into(),
                    content: None
                })
                .is_err());
        }
    }

    #[test]
    fn native_search_and_directories_preserve_original_content_without_an_outbox_write() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        engine
            .workspace
            .write("根笔记.md", "", "中文 😀\r\n".as_bytes(), "local")
            .unwrap();
        engine
            .workspace
            .write("目录/another.md", "", "unique正文\n".as_bytes(), "local")
            .unwrap();
        let root = engine.list_notes(0, 20, "", "").unwrap();
        assert_eq!(root["total"], 1);
        assert_eq!(root["directories"][0], "目录");
        let found = engine.list_notes(0, 20, "正文", "").unwrap();
        assert_eq!(found["total"], 1);
        assert_eq!(found["items"][0]["path"], "目录/another.md");
        assert_eq!(
            engine.workspace.read("根笔记.md").unwrap().content,
            "中文 😀\r\n"
        );
        let count: i64 = engine
            .workspace
            .db
            .query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn check_copy_reads_exact_unsaved_content_without_checkout_or_replay() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let path = "ideas/副本.canvas";
        let body = "{\"nodes\":[],\"edges\":[]}\r\n";
        let digest = crate::workspace::hash(body.as_bytes());
        let request = |source: &str, target: &str, expected: &str| {
            serde_json::from_value::<MobileRequest>(json!({
                "kind": "check_draft_copy", "source_draft_id": source,
                "path": target, "expected": expected
            }))
            .unwrap()
        };
        let check = || request("source", path, &digest);
        assert!(engine.dispatch(check()).unwrap()["matching_hash"].is_null());
        let copy = engine
            .drafts
            .create_with_content(&engine.workspace, path, body)
            .unwrap();
        let original = json!({
            "source_draft_id":"source","path":path,"matching_hash":digest,
            "copy_id":copy.id,"session_hash":crate::workspace::hash(copy.edit_session.as_bytes())
        });
        assert_eq!(engine.dispatch(check()).unwrap(), original);
        let different = crate::workspace::hash(body.trim_end().as_bytes());
        for query in [
            request(&copy.id, path, &digest),
            request("source", "other.canvas", &digest),
            request("source", path, &different),
        ] {
            assert!(engine.dispatch(query).unwrap()["matching_hash"].is_null());
        }
        assert!(engine
            .dispatch(request("source", "../bad.md", &digest))
            .is_err());
        assert!(engine.dispatch(request("", path, &digest)).is_err());
        assert!(engine.dispatch(request("source", path, "bad")).is_err());
        assert_eq!(engine.drafts.get(&copy.id).unwrap(), copy);
        let intent = engine
            .drafts
            .prepare_save(&engine.workspace, &copy.id, &copy.edit_session, 1)
            .unwrap();
        assert!(engine.dispatch(check()).unwrap()["matching_hash"].is_null());
        assert_eq!(engine.drafts.pending(&copy.id).unwrap(), Some(intent));
        assert_eq!(engine.drafts.get(&copy.id).unwrap(), copy);
        assert!(!engine.workspace.resolve(path).unwrap().exists());

        let edited = engine.drafts.create(&engine.workspace, "copy.md").unwrap();
        engine
            .drafts
            .persist(&edited.id, &edited.edit_session, 2, body)
            .unwrap();
        let reply = engine
            .dispatch(request("source", "copy.md", &digest))
            .unwrap();
        assert!(reply["matching_hash"].is_null());
    }

    #[test]
    fn checked_copy_rotates_only_the_reviewed_lease_without_replaying_save() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let path = "copy.canvas";
        let body = EMPTY_CANVAS;
        let copy = engine
            .drafts
            .create_with_content(&engine.workspace, path, body)
            .unwrap();
        let digest = crate::workspace::hash(body.as_bytes());
        let open = |d: &Draft, source: &str, id: &str, expected: &str| {
            serde_json::from_value::<MobileRequest>(json!({
                "kind":"open_checked_copy","source_draft_id":source,"path":path,
                "expected":expected,"copy_id":id,
                "session_hash":crate::workspace::hash(d.edit_session.as_bytes())
            }))
            .unwrap()
        };
        let reviewed = || open(&copy, "source", &copy.id, &digest);
        let different = crate::workspace::hash(b"other");
        for invalid in [
            open(&copy, &copy.id, &copy.id, &digest),
            open(&copy, "source", "replaced", &digest),
            open(&copy, "source", &copy.id, &different),
        ] {
            assert!(engine.dispatch(invalid).is_err());
            assert_eq!(engine.drafts.get(&copy.id).unwrap(), copy);
        }
        let file = engine.workspace.resolve(path).unwrap();
        let check = || MobileRequest::CheckDraftCopy {
            source_draft_id: "source".into(),
            path: path.into(),
            expected: digest.clone(),
        };
        assert_eq!(engine.dispatch(check()).unwrap()["copy_id"], copy.id);
        std::fs::write(&file, b"external").unwrap();
        let blocked = engine.dispatch(check()).unwrap();
        assert_eq!(blocked["matching_hash"], digest);
        assert_eq!(blocked["file_exists"], true);
        assert!(blocked.get("copy_id").is_none());
        assert!(blocked.get("session_hash").is_none());
        let error = engine.dispatch(reviewed()).unwrap_err();
        assert_eq!(error.code, "FILE_ALREADY_EXISTS");
        assert_eq!(engine.drafts.get(&copy.id).unwrap(), copy);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "external");
        std::fs::remove_file(file).unwrap();
        assert_eq!(engine.dispatch(check()).unwrap()["copy_id"], copy.id);
        let view = engine.dispatch(reviewed()).unwrap();
        let fresh = engine.drafts.get(&copy.id).unwrap();
        assert_ne!(fresh.edit_session, copy.edit_session);
        assert_eq!(view["draft"], json!(fresh));
        assert_eq!(fresh.content, body);
        assert_eq!(fresh.generation, 1);
        assert!(engine.dispatch(reviewed()).is_err());
        assert_eq!(engine.drafts.get(&copy.id).unwrap(), fresh);
        let intent = engine
            .drafts
            .prepare_save(&engine.workspace, &fresh.id, &fresh.edit_session, 1)
            .unwrap();
        assert!(engine
            .dispatch(open(&fresh, "source", &fresh.id, &digest))
            .is_err());
        assert_eq!(engine.drafts.get(&copy.id).unwrap(), fresh);
        assert_eq!(engine.drafts.pending(&copy.id).unwrap(), Some(intent));
        assert!(!engine.workspace.resolve(path).unwrap().exists());
    }

    #[test]
    fn first_copy_collision_keeps_later_draft_and_original_rejection() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let path = "recovered.canvas";
        let copy = engine.drafts.create(&engine.workspace, path).unwrap();
        let intent = engine
            .drafts
            .prepare_save(&engine.workspace, &copy.id, &copy.edit_session, 1)
            .unwrap();
        // Even identical bytes at the destination do not prove this save ran.
        let other = engine
            .workspace
            .write(path, "", copy.content.as_bytes(), "local")
            .unwrap();
        let error = engine
            .dispatch(MobileRequest::ApplySave {
                operation_id: intent.operation_id.clone(),
            })
            .unwrap_err();
        assert_eq!(error.code, "REVISION_CONFLICT");
        let later = engine
            .drafts
            .persist(&copy.id, &copy.edit_session, 2, "unfinished input")
            .unwrap();
        let status = engine
            .dispatch(MobileRequest::DraftStatus {
                draft_id: copy.id.clone(),
            })
            .unwrap();
        assert_eq!(status["draft"], json!(later));
        assert_eq!(later.saved_generation, 0);
        assert!(later.file_id.is_none());
        assert!(status["pending_save"].is_null());
        assert!(status["current"].is_null());
        let receipt = engine
            .dispatch(MobileRequest::ObserveSave {
                operation_id: intent.operation_id.clone(),
            })
            .unwrap();
        assert_eq!(receipt["operation_id"], intent.operation_id);
        assert_eq!(receipt["content"], copy.content);
        assert_eq!(receipt["state"], "rejected");
        assert_eq!(receipt["error"], "REVISION_CONFLICT");
        assert_eq!(engine.drafts.get(&copy.id).unwrap(), later);
        let disk = engine.workspace.read(path).unwrap();
        assert_eq!(disk.entry.file_id, other.file_id);
        assert_eq!(disk.entry.revision, other.revision);
        assert_eq!(disk.content, copy.content);
        assert!(engine
            .workspace
            .operation(&intent.operation_id)
            .unwrap()
            .is_none());
    }

    #[test]
    fn discard_requires_the_reviewed_canvas_revision_and_session() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let draft = engine.drafts.create(&engine.workspace, "a.canvas").unwrap();
        let request = |d: &Draft| {
            serde_json::from_value::<MobileRequest>(json!({
                "kind": "discard_draft", "draft_id": d.id, "edit_session": d.edit_session,
                "generation": d.generation, "saved_generation": d.saved_generation,
                "path": d.path, "file_id": d.file_id, "base_hash": d.base_hash
            }))
            .unwrap()
        };
        let newer = engine
            .drafts
            .persist(&draft.id, &draft.edit_session, 2, "newer invalid canvas")
            .unwrap();
        assert!(engine.drafts.discard(&draft).is_err());
        assert!(engine.dispatch(request(&draft)).is_err());
        assert_eq!(engine.drafts.get(&draft.id).unwrap(), newer);
        let reopened = engine.drafts.checkout(&draft.id).unwrap();
        assert!(engine.dispatch(request(&newer)).is_err());
        assert_eq!(engine.drafts.get(&draft.id).unwrap(), reopened);
        let receipt = engine.dispatch(request(&reopened)).unwrap();
        assert_eq!(
            receipt,
            json!({
                "discarded": true, "draft_id": reopened.id,
                "edit_session": reopened.edit_session, "generation": 2
            })
        );
        assert!(engine.dispatch(request(&reopened)).is_err());
        assert_eq!(
            engine.drafts.get(&draft.id).unwrap_err().code,
            "DRAFT_NOT_FOUND"
        );
    }

    #[test]
    fn discarded_pending_draft_cannot_be_saved_by_a_late_apply_and_copy_keeps_both_texts() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = MobileWorkspace::open(temp.path()).unwrap();
        let draft = engine.drafts.create(&engine.workspace, "a.md").unwrap();
        engine
            .drafts
            .persist(&draft.id, &draft.edit_session, 2, "keep me")
            .unwrap();
        let intent = engine
            .drafts
            .prepare_save(&engine.workspace, &draft.id, &draft.edit_session, 2)
            .unwrap();
        let copy = engine
            .drafts
            .copy_as(&engine.workspace, &draft.id, &draft.edit_session, "副本.md")
            .unwrap();
        assert_eq!(copy.content, "keep me");
        assert_eq!(engine.drafts.get(&draft.id).unwrap().content, "keep me");
        let reviewed = engine.drafts.get(&draft.id).unwrap();
        assert!(engine.drafts.discard(&reviewed).is_err());
        assert_eq!(
            engine.drafts.pending(&draft.id).unwrap(),
            Some(intent.clone())
        );
        engine
            .drafts
            .cancel_save(&engine.workspace, &intent.operation_id)
            .unwrap();
        engine.drafts.discard(&reviewed).unwrap();
        assert_eq!(
            engine
                .drafts
                .apply_save(&mut engine.workspace, &intent.operation_id)
                .unwrap_err()
                .code,
            "SAVE_REQUIRES_REVIEW"
        );
        assert!(!engine.workspace.root.join("a.md").exists());
        assert_eq!(engine.drafts.get(&copy.id).unwrap().content, "keep me");
    }
}
