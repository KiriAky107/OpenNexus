<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowReactive, shallowRef, watch } from 'vue'
import { Brush, CircleCheck, Document, FolderOpened, Search } from '@element-plus/icons-vue'
import WorkspaceFrame from '../../src/components/common/WorkspaceFrame.vue'
import TitleBarFrame from '../../src/components/common/TitleBarFrame.vue'
import PrimaryNavigation from '../../src/components/common/PrimaryNavigation.vue'
import ControlIcon from '../../src/components/common/ControlIcon.vue'
import AppDialog from '../../src/components/common/AppDialog.vue'
import FileTreeNode from '../../src/features/workspace/FileTreeNode.vue'
import WorkspaceLanding from '../../src/features/workspace/WorkspaceLanding.vue'
import { appLocale, t } from '../../src/i18n'
import type { FileNode } from '../../src/contracts'
import ThemeChoices from './ThemeChoices.vue'
import EditorToolbar from '../../src/features/editor/EditorToolbar.vue'
import MobileEditor from './MobileEditor.vue'
import type MobileRichEditor from './MobileRichEditor.vue'
const RichEditor = defineAsyncComponent(() => import('./MobileRichEditor.vue'))
const NativeSyncConnection = defineAsyncComponent(() => import('./MobileSyncConnection.vue'))
import MobileCanvas from './MobileCanvas.vue'
import MobilePreview from './MobilePreview.vue'
import ExportPanel from './ExportPanel.vue'
import { mobileBackground, mobileCapabilities, mobileOnBack, mobileOpenExternal, mobileRequest, mobileVault, type MobileBackListener } from './native'
import { mobileVaultPath } from './mobileMarkdown'
import { contentHash, matchMutation, matchesPreview, recoverMutation, replacementHash } from './mutationReceipt'
import { createNoteSession, errorCode, reviewListedSave, requireLinkTarget } from './noteSession'
import { createImageSession, reviewListedImage, type ImageSelection } from './imageSession'
import { errorText, languageKey, savedLanguage, text, type Language } from './locale'
import { canvasText } from './canvasLocale'
import { useMobileTheme } from './theme'
import { resolveCanvasFile } from '../../src/services/workspaceDocuments'
import { rebaseImportedImages } from './mobileMarkdown'
import type { DraftSummary, DraftView, Entry, ImageIntent, MutationIntent, NoteDocument, NotePage, Page, PendingOperation, SaveIntent } from './types'

const language = ref<Language>(savedLanguage()), copy = computed(() => text(language.value))
const appearanceEnabled = ref(false)
const { choice: themeChoice, resolved: resolvedTheme, nativeError: themeError, retryNative: retryTheme } = useMobileTheme(appearanceEnabled)
const compact = ref(window.innerWidth <= 1024), primaryOpen = ref(false), secondaryOpen = ref(false)
const primaryExpanded = ref(false)
const preferencesOpen = ref(false)
const preferencesTab = ref<'appearance' | 'sync'>('appearance'), credentialsEnabled = ref(false), syncEnabled = ref(false)
const authPanel = ref<{ handleBack(): boolean }>()
function resizeWorkspace() { compact.value = window.innerWidth <= 1024 }
function closePanels() { primaryOpen.value = false; secondaryOpen.value = false }
function togglePrimaryExpansion() { if (compact.value) primaryOpen.value = false; else primaryExpanded.value = !primaryExpanded.value }
const session = createNoteSession(), editor = ref<InstanceType<typeof MobileEditor> | InstanceType<typeof MobileRichEditor>>()
const canvas = ref<InstanceType<typeof MobileCanvas>>()
const canvasFieldsPending = ref(false)
const isCanvas = computed(() => /\.canvas$/i.test(session.state.view?.draft.path ?? ''))
const canvasCopy = computed(() => canvasText(language.value))
const images = createImageSession(session, () => isCanvas.value ? canvas.value : editor.value), imageInput = ref<HTMLInputElement>()
const editorMode=ref<'source'|'wysiwyg'>('source')
const preview = ref(false), fileActions = ref<HTMLDetailsElement>()
const imageReview = ref<HTMLElement>()
const imageReviewBusy = computed(() => session.state.loading || images.state.busy)
const imageInEditor = computed(() => {
  const intent = images.state.pending
  return intent?.state === 'committed' && session.state.generation === intent.generation + 1
    && session.state.content === intent.content_after
})
const imageBlocked = computed(() => images.state.busy || Boolean(images.state.pending) || images.state.unknown)
const canvasNavigationBlocked = computed(() => isCanvas.value && (canvasFieldsPending.value || session.state.composing || session.state.loading || images.state.busy))
interface ImagePicker {
  id: symbol
  key: string
  generation: number
  selection: ImageSelection
  input?: HTMLInputElement
  file?: File
}
const imagePicker = shallowRef<ImagePicker>()
const ready = ref(false), booting = ref(false), bootError = ref(''), version = ref('')
const exportOpen = ref(false), exportAllowed = ref(false), externalAllowed = ref(false)
const exportPanel = ref<InstanceType<typeof ExportPanel>>()
const navigationBusy = ref(false)
let backListener: MobileBackListener | undefined, backRegistration: Promise<void> | undefined
type LibraryTab = 'notes' | 'drafts' | 'pending'
const tab = ref<LibraryTab>('notes'), query = ref(''), directory = ref('')
const pageOffsets = reactive({ notes: 0, drafts: 0, pending: 0 })
const offset = computed(() => pageOffsets[tab.value])
const notePage = ref<NotePage>({ items: [], total: 0, directories: [], unsearched_large_notes: 0 })
const draftPage = ref<Page<DraftSummary>>({ items: [], total: 0 }), pendingPage = ref<Page<PendingOperation>>({ items: [], total: 0 })
const loading = ref(false), listError = ref(''), notice = ref(''), actionBusy = ref(false)
let disposed = false, bootRevision = 0, listRevision = 0, inspectionRevision = 0
const size = 20
const dirty = computed(() => Boolean(session.state.view && (session.state.generation !== session.state.savedGeneration || (!session.state.view.draft.file_id && session.state.savedGeneration === 0))))
const unavailableSaveTarget = computed(session.unavailableSaveTarget)
// A clean generation can still refer to an older or missing file, for example
// when cancelling a prepared image without reloading the draft from disk.
const fileWarning = computed(() => {
  if (dirty.value) return ''
  if (unavailableSaveTarget.value) return t('原文件不可用', 'Original unavailable')
  const view = session.state.view
  if (!session.state.saveRefreshError && view?.draft.file_id && view.current_error === null
    && view.current?.file_id === view.draft.file_id && view.current.path === view.draft.path
    && view.current.hash !== view.draft.base_hash) return t('文件版本不同', 'File version differs')
  return ''
})
const status = computed(() => session.state.composing ? copy.value.input : session.state.saving ? copy.value.saving
  : canvasFieldsPending.value ? copy.value.unkept : session.state.unknownSave ? copy.value.needsCheck
  : !dirty.value ? fileWarning.value || copy.value.saved
  : session.state.persistedGeneration >= session.state.generation ? copy.value.draftKept : copy.value.unkept)
const total = computed(() => tab.value === 'notes' ? notePage.value.total : tab.value === 'drafts' ? draftPage.value.total : pendingPage.value.total)
const current = computed(() => session.state.view?.current ?? null)
const documentKey = () => session.state.view ? session.viewEpoch : 0
const draftKey = () => session.state.view ? `${session.state.view.draft.id}:${session.state.view.draft.edit_session}` : ''
watch(documentKey, () => { images.bind(); imagePicker.value = undefined; preview.value = false; canvasFieldsPending.value = false })
// Reopening a draft can return the same ID, session and generation.
const saveUnsettled = computed(session.saveUnsettled)
const showChangedVersion = computed(() => session.state.savedVersionChanged && !unavailableSaveTarget.value && !saveUnsettled.value)
const basename = (path: string) => path.split('/').at(-1) || path
const parent = (path: string) => path.split('/').slice(0, -1).join('/')
const showNoteResults = computed(() => !loading.value && !listError.value)
const draftPathConflict = computed(() => showNoteResults.value && !session.state.loading
  && session.state.error === 'DRAFT_PATH_IN_USE')
const fileNodes = computed<FileNode[]>(() => showNoteResults.value ? [
  ...notePage.value.directories.map(path => ({ id: `folder:${path}`, name: basename(path), path, type: 'folder' as const })),
  ...notePage.value.items.map(entry => ({ id: entry.file_id, name: entry.path, path: entry.path, type: 'file' as const })),
] : [])
const navigationGroups = computed(() => [
  { key: 'knowledge', label: t('知识与学习', 'Knowledge'), items: [
    { name: 'workspace', icon: FolderOpened, label: t('工作区', 'Workspace') },
    { name: 'search', icon: Search, label: t('搜索', 'Search') },
    { name: 'drafts', icon: Document, label: copy.value.drafts },
    { name: 'pending', icon: CircleCheck, label: copy.value.pending },
  ] },
  { key: 'extensions', label: t('外观', 'Appearance'), items: [{ name: 'themes', icon: Brush, label: t('主题', 'Themes') }] },
])
async function navigateSection(name: string) {
  if (session.state.composing || session.state.saving || imageBlocked.value || canvasFieldsPending.value) return
  closePanels()
  if (name === 'themes' || name === 'settings') { preferencesOpen.value = true; return }
  if (name === 'workspace' || name === 'search') {
    if (name === 'search') secondaryOpen.value = true
    else if (session.state.view) { secondaryOpen.value = true; return }
    selectTab('notes')
  } else if (name === 'drafts' || name === 'pending') {
    await leave(name)
  }
}
async function openTreeNode(node: FileNode) {
  // A late Canvas edit can invalidate the pending close. Don't queue another checkout behind it.
  if ((isCanvas.value && navigationBusy.value) || !fileNodes.value.includes(node)) return
  if (node.type === 'folder') { enterDirectory(node.path); return }
  if (canvasNavigationBlocked.value) {
    if (canvasFieldsPending.value) closePanels()
    return
  }
  const entry = notePage.value.items.find(entry => entry.file_id === node.id)
  if (entry) {
    const opening = openNote(entry), revision = inspectionRevision, page = listRevision
    if (!opening) return
    await opening
    if (page === listRevision && revision === inspectionRevision && !session.state.error && session.state.view?.draft.file_id === entry.file_id) closePanels()
  }
}
const saveReview = ref<HTMLElement>(), saveRefresh = ref<HTMLElement>()
const saveBusy = computed(session.saveBusy)
const saveNeedsReview = computed(() => Boolean(session.state.pendingSave || session.state.unknownSave))
const refreshMessage = computed(() => {
  switch (session.state.saveRefreshError?.outcome) {
    case 'committed': return copy.value.savedRefreshFailed
    case 'cancelled': return copy.value.cancelledRefreshFailed
    case 'rejected': return copy.value.rejectedRefreshFailed
    default: return copy.value.reviewRefreshFailed
  }
})
const pendingSaveError = computed(() => session.state.pendingSave?.error)
const displayError = (code: string) => errorText(code, language.value)
const number = (value: number) => new Intl.NumberFormat(language.value).format(value)

interface CopyReview {
  match?: { id: string; sessionHash: string; expected: string }
  reason: 'occupied' | 'unknown'
  path: string
  content: string
  state: 'idle' | 'checking' | 'match' | 'different' | 'error' | 'stale' | 'recheck' | 'file-exists'
}
interface PathDialog { unconfirmedCopy?: CopyReview; content?: string; kind: 'path'; owner: number; generation: number; action: 'create' | 'copy' | 'rename'; path: string; format: 'markdown' | 'canvas'; doc: NoteDocument | null; busy: boolean; error: string }
interface MutationDialog { kind: 'mutation'; snapshotOnly?: boolean; owner: number; generation: number; intent: MutationIntent; doc: NoteDocument | null; busy: boolean; error: string }
interface DiscardDialog { kind: 'discard'; confirm: (active: () => boolean) => Promise<void>; busy: boolean; error: string }
interface LinkDialog { kind: 'link'; owner: number; generation: number; href: string; path: string | null; busy: boolean; error: string }
const dialog = ref<PathDialog | MutationDialog | DiscardDialog | LinkDialog | null>(null), pathInput = ref<HTMLInputElement>()
const dialogRevision = ref(0)
const imageReviewDisabled = computed(() => imageReviewBusy.value || Boolean(dialog.value))
const pathComposing = ref(false)
function setPathComposition(event: Event, composing: boolean) {
  if (event.currentTarget !== pathInput.value) return
  pathComposing.value = composing
  // A cancelled composition can leave v-model unchanged and skip the path watcher.
  if (composing) { interruptCopy(); invalidateCopyCheck() }
}
const pausedMutation = shallowRef<MutationDialog>()
// Pending-list reviews can outlive their row. Retain receipts, never their document previews.
const pausedFiles = shallowReactive(new Map<string, MutationIntent>())
const unlistedReceipts = computed(() => Array.from(pausedFiles.values()).filter(intent =>
  listError.value || !pendingPage.value.items.some(row => row.operation_id === intent.operation_id && row.kind === intent.kind
    && row.path === intent.path && row.destination === intent.destination && row.state === 'prepared' && row.draft_id === null)))
type FileRequest = Omit<MutationIntent, 'operation_id' | 'state' | 'error'>
const interruptedPrepare = shallowRef<{ request: FileRequest; generation: number; error: string }>()
const operationsButton = ref<HTMLButtonElement>()
const prepareButton = ref<HTMLButtonElement>()
const hasPausedFile = computed(() => {
  const view = session.state.view
  return Boolean(view?.pending_mutation || (view?.draft.file_id
    && Array.from(pausedFiles.values()).some(intent => intent.file_id === view.draft.file_id)))
})
// After a restart the pending row may disappear before the user opens the list.
watch(() => session.state.view, view => {
  const pending = view?.pending_mutation, draft = view?.draft
  if (!pending || !draft?.file_id || pausedFiles.has(pending.operation_id)) return
  try {
    const receipt = matchMutation(pending, {
      ...pending, file_id: draft.file_id, path: draft.path, expected: draft.base_hash,
    }, ['prepared'])
    pausedFiles.set(receipt.operation_id, receipt)
  } catch {
    // Keep new actions blocked. Only the native list can identify an inconsistent receipt.
  }
}, { flush: 'sync' })
// A new checkout can arrive before the original prepare returns its ID.
const preparingFiles = shallowReactive(new Set<string>())
const needsFileCheck = computed(() => {
  const file = session.state.view?.draft.file_id
  return Boolean(pausedMutation.value || interruptedPrepare.value || hasPausedFile.value || (file && preparingFiles.has(file)))
})
const writeReviewPending = computed(() => saveUnsettled.value || needsFileCheck.value || actionBusy.value
  || dialog.value?.kind === 'mutation' || (dialog.value?.kind === 'path' && dialog.value.action === 'rename'))
watch(() => writeReviewPending.value || navigationBusy.value, busy => {
  if (busy) imagePicker.value = undefined
}, { flush: 'sync' })
const resumeButton = ref<HTMLButtonElement>()
watch(dialog, () => { dialogRevision.value++; pathComposing.value = false }, { flush: 'sync' })
watch(documentKey, () => {
  // An identical file reopened under a new checkout needs a new review.
  const receipt = pausedMutation.value?.intent
  if (receipt) pausedFiles.set(receipt.operation_id, { ...receipt })
  pausedMutation.value = undefined
  interruptedPrepare.value = undefined
  const active = dialog.value
  if (active?.kind === 'path' || active?.kind === 'link') dialog.value = null
}, { flush: 'sync' })

function guardDialogEvent(event: Event) {
  if (disposed || (event.currentTarget as HTMLElement).dataset.review !== String(dialogRevision.value)) {
    event.preventDefault()
    event.stopImmediatePropagation()
  }
}

watch(language, value => { appLocale.value = value; document.documentElement.lang = value; try { localStorage.setItem(languageKey, value) } catch { /* Session preference still works. */ } }, { immediate: true })

async function load() {
  const revision = ++listRevision, pages = { ...pageOffsets }, q = query.value, folder = directory.value
  loading.value = true; listError.value = ''
  if (!session.state.view) session.clearError()
  try {
    const [notes, drafts, pending] = await Promise.all([
      mobileRequest<NotePage>({ kind: 'list_notes', offset: pages.notes, limit: size, query: q, directory: folder }),
      mobileRequest<Page<DraftSummary>>({ kind: 'list_drafts', offset: pages.drafts, limit: size }),
      mobileRequest<Page<PendingOperation>>({ kind: 'list_pending', offset: pages.pending, limit: size }),
    ])
    if (disposed || revision !== listRevision) return
    let needsFirstPage = false
    for (const [list, total] of [['notes', notes.total], ['drafts', drafts.total], ['pending', pending.total]] as const) {
      if (pages[list] > 0 && pages[list] >= total) {
        pageOffsets[list] = 0
        needsFirstPage ||= total > 0
      }
    }
    if (needsFirstPage) {
      await load()
      return
    }
    notePage.value = notes; draftPage.value = drafts; pendingPage.value = pending
  } catch (error) { if (!disposed && revision === listRevision) listError.value = errorCode(error) || 'MOBILE_OPERATION_FAILED' }
  finally { if (!disposed && revision === listRevision) loading.value = false }
}
async function boot() {
  const revision = ++bootRevision; booting.value = true; bootError.value = ''
  try {
    const capabilities = await mobileCapabilities()
    if (!capabilities.notes) throw new Error('MOBILE_NOTES_UNAVAILABLE')
    await mobileVault()
    if (disposed || revision !== bootRevision) return
    if (capabilities.navigation === true) await registerBack()
    appearanceEnabled.value = capabilities.appearance === true
    credentialsEnabled.value = capabilities.credentials === true
    syncEnabled.value = capabilities.sync === true
    if (disposed || revision !== bootRevision) return
    version.value = capabilities.version; exportAllowed.value = capabilities.exports === true; externalAllowed.value = capabilities.external_links === true; ready.value = true; await load()
  } catch (error) { if (!disposed && revision === bootRevision) bootError.value = errorCode(error) }
  finally { if (!disposed && revision === bootRevision) booting.value = false }
}
function selectTab(value: LibraryTab) { inspectionRevision++; tab.value = value; pageOffsets[value] = 0; void load() }
function enterDirectory(path: string) { inspectionRevision++; directory.value = path; query.value = ''; pageOffsets.notes = 0; void load() }
function search() { inspectionRevision++; pageOffsets.notes = 0; void load() }
function turnPage(delta: number, list = tab.value) { inspectionRevision++; pageOffsets[list] = Math.max(0, pageOffsets[list] + delta * size); void load() }
async function runEditor(action: () => Promise<unknown>) { try { await action() } catch { /* The session owns and scopes its feedback. */ } }
async function closeEditor(destination?: 'drafts' | 'pending') {
  // A queued close could clear the original Canvas on failure or report its stale session on the new file.
  if (canvasNavigationBlocked.value) return
  await session.close()
  if (disposed) return
  // Select before loading so only the latest tab owns the response.
  if (destination) selectTab(destination)
  else await load()
}
async function leave(destination?: 'drafts' | 'pending') {
  if (navigationBusy.value || session.state.composing || canvasFieldsPending.value || imageBlocked.value) return
  navigationBusy.value = true
  try { await runEditor(() => closeEditor(destination)) } finally { navigationBusy.value = false }
}
async function registerBack() {
  backRegistration ??= mobileOnBack(() => { void navigateBack() }).then(listener => {
    if (disposed) void Promise.resolve(listener.unregister()).catch(() => undefined)
    else backListener = listener
  }).catch(() => { backRegistration = undefined; throw Error('MOBILE_NAVIGATION_UNAVAILABLE') })
  await backRegistration
}
async function navigateBack() {
  if (disposed || !ready.value || navigationBusy.value || session.state.composing || session.state.saving || actionBusy.value || imageBlocked.value) return
  if (dialog.value) { await cancelDialog(); return }
  navigationBusy.value = true
  try {
    if (exportOpen.value) { exportPanel.value?.handleBack(); return }
    if (preferencesOpen.value) {
      if (preferencesTab.value === 'sync' && authPanel.value?.handleBack()) return
      preferencesOpen.value = false; return
    }
    if (primaryOpen.value || secondaryOpen.value) { closePanels(); return }
    if (canvasFieldsPending.value) { canvas.value?.handleBack(); return }
    if (fileActions.value?.open) { fileActions.value.open = false; return }
    if (preview.value) { preview.value = false; return }
    if (isCanvas.value && canvas.value?.handleBack()) return
    if (!isCanvas.value && editorMode.value === 'wysiwyg' && (editor.value as InstanceType<typeof MobileRichEditor> | undefined)?.handleBack?.()) return
    if (session.state.view) { await closeEditor(); return }
    if (tab.value !== 'notes') { selectTab('notes'); return }
    if (query.value) { query.value = ''; search(); return }
    if (directory.value) { enterDirectory(parent(directory.value)); return }
    await mobileBackground()
  } catch (error) {
    if (!disposed) { if (session.state.view) session.reportError(errorCode(error)); else listError.value = errorCode(error) }
  } finally { navigationBusy.value = false }
}
let modeRevision = 0
async function changeEditorMode(mode: string) {
  const owner=documentKey(), revision=++modeRevision
  if (!['source','wysiwyg'].includes(mode) || session.state.composing || session.state.saving || imageBlocked.value || session.state.pendingSave || session.state.unknownSave || dialog.value || exportOpen.value || navigationBusy.value) return
  await runEditor(session.flush)
  if (disposed || owner!==documentKey() || revision!==modeRevision || session.state.error || session.state.composing || dialog.value || exportOpen.value) return
  preview.value=false;editorMode.value=mode as 'source'|'wysiwyg'
}
async function save() {
  if (writeReviewPending.value || unavailableSaveTarget.value || imageBlocked.value || navigationBusy.value) return
  await runEditor(async () => { await session.save(); await load() })
}
function undo() { if (isCanvas.value) canvas.value?.undo(); else editor.value?.undo() }
function redo() { if (isCanvas.value) canvas.value?.redo(); else editor.value?.redo() }
async function selectImage() {
  if (disposed || document.visibilityState === 'hidden' || writeReviewPending.value || navigationBusy.value
    || imageBlocked.value || session.state.composing) return
  const selection = isCanvas.value ? canvas.value?.imagePosition() : editor.value?.selection()
  if (!selection) return
  // Each request gets a separate file input. A late change must not consume a newer selection.
  const picker: ImagePicker = { id: Symbol(), key: draftKey(), generation: session.state.generation, selection }
  imagePicker.value = picker
  if (fileActions.value) fileActions.value.open = false
  editor.value?.blur()
  await nextTick()
  if (disposed || imagePicker.value !== picker || !imageInput.value) return
  picker.input = imageInput.value
  picker.input.click()
}
function togglePreview() { if (fileActions.value) fileActions.value.open = false; preview.value = !preview.value; editor.value?.blur() }
async function openExport() {
  if (canvasNavigationBlocked.value) return
  await runEditor(async () => {
    await session.flush()
    if (canvasNavigationBlocked.value) return
    editor.value?.blur()
    if (fileActions.value) fileActions.value.open = false
    exportOpen.value = true
  })
}
function reviewedPath(href: string) { const source = session.state.view?.draft.path; return !source ? null : isCanvas.value ? resolveCanvasFile(href)?.slice(1) ?? null : mobileVaultPath(source, href) }
function canOpenLink(review: LinkDialog) {
  return /^https?:\/\//i.test(review.href) ? externalAllowed.value : Boolean(review.path)
}
function reviewLink(href: string) {
  if (disposed || !session.state.view) return
  dialog.value = { kind: 'link', owner: documentKey(), generation: session.state.generation,
    href, path: reviewedPath(href), busy: false, error: '' }
}
async function openReviewedLink() {
  const review = dialog.value
  if (!review || review.kind !== 'link' || review.busy || disposed) return
  const active = () => !disposed && dialog.value === review && review.owner === documentKey()
  const { path, href, generation } = review
  const checkSource = () => {
    if (!active() || generation !== session.state.generation || session.state.composing
      || canvasFieldsPending.value || path !== reviewedPath(href)) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
  }
  review.busy = true
  review.error = ''
  try {
    checkSource()
    if (!canOpenLink(review)) throw Error('MOBILE_LINK_UNSUPPORTED')
    if (/^https?:\/\//i.test(href)) await mobileOpenExternal(href)
    else if (path) {
      const target = await mobileRequest<NoteDocument>({ kind: 'read_path', path })
      if (!active()) return
      checkSource()
      requireLinkTarget(target, path)
      const { file_id, revision, hash, content } = target
      // Checking out our own file would replace the edit session and undo history.
      if (file_id !== session.state.view?.draft.file_id) {
        await session.openNote(file_id, {
          active,
          validate({ draft, current, current_error }) {
            checkSource()
            requireLinkTarget(current, path)
            // A recovered dirty draft may predate the disk version or a rename.
            if (current_error !== null || current.file_id !== file_id || current.revision !== revision
              || current.hash !== hash || current.content !== content || !draft
              || (draft.generation === draft.saved_generation
                && (draft.path !== path || draft.base_hash !== hash || draft.content !== content))) {
              throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
            }
          },
        })
      }
    }
    if (active()) dialog.value = null
  } catch (error) { if (active()) review.error = errorCode(error) }
  finally { if (active()) review.busy = false }
}
// Only the controls that displayed this receipt can act on it.
function currentReview(event: Event, panel?: HTMLElement) {
  return !disposed && event.currentTarget instanceof Node && panel?.contains(event.currentTarget)
}
function reviewSave(event: Event, action: 'checkResult' | 'retryOriginal' | 'cancelOriginal') {
  if (saveBusy.value || !currentReview(event, saveReview.value)
    || (action === 'retryOriginal' && unavailableSaveTarget.value)) return
  return runEditor(session[action])
}
function reviewImage(event: Event, action: 'check' | 'retry' | 'cancel') {
  if (document.visibilityState === 'hidden' || imageReviewDisabled.value || !currentReview(event, imageReview.value)) return
  return images[action]()
}
function imageSelected(event: Event) {
  const picker = imagePicker.value
  if (disposed || !picker?.input || picker.input !== event.currentTarget) return
  const file = event.type === 'cancel' ? undefined : picker.input.files?.[0]
  picker.input.value = ''
  picker.input = undefined
  if (!file || writeReviewPending.value) { imagePicker.value = undefined; return }
  // Android may deliver the file before the picker returns to the foreground.
  picker.file = file
  return importSelectedImage()
}
function importSelectedImage() {
  const picker = imagePicker.value
  if (disposed || !picker?.file || document.visibilityState !== 'visible') return
  imagePicker.value = undefined
  if (writeReviewPending.value || navigationBusy.value || imageBlocked.value) return
  return images.importFile(picker.file, picker.selection, picker.key, picker.generation)
}
function beginSelection() {
  const revision = ++inspectionRevision, page = listRevision
  notice.value = ''
  return () => !disposed && revision === inspectionRevision && page === listRevision
}
function openNote(entry: Entry) {
  if (disposed || session.state.loading || !showNoteResults.value || !notePage.value.items.includes(entry)) return
  // Reopening the draft rotates its session. A stale checkout could bring back
  // a prepared image after we already saw its commit or cancellation.
  const image = images.state.pending
  if (images.state.busy || (image && image.state !== 'prepared'
    && (entry.file_id === session.state.view?.draft.file_id || entry.path === image.path))) return
  const selected = beginSelection()
  const owner = isCanvas.value ? session.state.view : null
  // A refresh may hide the row while checkout rotates the current Canvas's
  // edit session. Other files still follow the latest list selection.
  const active = (reopeningFile: boolean) => selected()
    || (reopeningFile && owner !== null && !disposed && session.state.view === owner)
  return runEditor(() => session.openNote(entry.file_id, { active }))
}
function recoverPathConflict(event: Event) {
  if (disposed || !(event.currentTarget as HTMLElement).isConnected || !draftPathConflict.value || actionBusy.value || navigationBusy.value || saveUnsettled.value) return
  // With an editor, use the normal leave checks and flush. Otherwise fetch the
  // newly listed drafts once, without opening a draft by its reused path.
  if (session.state.view) return navigateSection('drafts')
  closePanels()
  selectTab('drafts')
}
function openDraft(row: DraftSummary) {
  if (disposed || tab.value !== 'drafts' || session.state.view || session.state.loading
    || !showNoteResults.value || !draftPage.value.items.includes(row)) return
  const { id, file_id, path, generation, saved_generation, bytes } = row
  // Checkout rotates the edit session, so reject malformed list rows before requesting it.
  if (typeof id !== 'string' || !id.trim() || typeof path !== 'string' || !path.trim()
    || (file_id !== null && (typeof file_id !== 'string' || !file_id.trim()))
    || !Number.isSafeInteger(generation) || !Number.isSafeInteger(saved_generation)
    || saved_generation < 0 || saved_generation > generation || !Number.isSafeInteger(bytes) || bytes < 0
    || (file_id === null && (generation < 1 || saved_generation !== 0))) {
    listError.value = 'MOBILE_DRAFT_LIST_CHANGED'
    return
  }
  const active = beginSelection()
  // Checkout may reconcile a first save and bind the draft to a file. Retire
  // the old rows until a successful refresh; never reopen by path or retry.
  function rejectRow(): never {
    listError.value = 'MOBILE_DRAFT_LIST_CHANGED'
    throw Error(listError.value)
  }
  void runEditor(() => session.openDraft(id, {
    active,
    validate({ draft, current, current_error, pending_mutation }) {
      if (!draft || draft.id !== id || draft.file_id !== file_id || draft.path !== path
        || draft.generation < generation || draft.saved_generation < saved_generation) rejectRow()
      // A replaced file still permits draft recovery. unavailableSaveTarget blocks overwriting it.
      if (pending_mutation !== null && pending_mutation?.file_id !== file_id) rejectRow()
      // The native list counts UTF-8 bytes. A later edit may legitimately change the size.
      if (draft.generation === generation && (typeof draft.content !== 'string'
        || new TextEncoder().encode(draft.content).length !== bytes)) rejectRow()
      // An unfiled draft cannot own a file revision or its pending mutation.
      if (file_id === null && (draft.saved_generation !== 0 || draft.base_hash !== ''
        || current !== null || current_error !== null || pending_mutation !== null)) rejectRow()
    },
  }))
}
function openPath(action: 'create' | 'copy', format: 'markdown' | 'canvas' = isCanvas.value ? 'canvas' : 'markdown', content?: string) {
  if (disposed || dialog.value || navigationBusy.value || actionBusy.value || session.state.loading
    || session.state.composing || canvasFieldsPending.value || (action === 'copy' && (!session.state.view || images.state.busy))) return
  inspectionRevision++
  dialog.value = { kind: 'path', owner: documentKey(), generation: session.state.generation,
    action, path: action === 'copy' ? session.lastCopyPath : '', format, content, doc: null, busy: false, error: '' }
  void nextTick(() => pathInput.value?.focus())
}
function notePath(value: string, format: 'markdown' | 'canvas') {
  const path = value.trim(), suffix = format === 'canvas' ? '.canvas' : '.md'
  const withExtension = path.toLowerCase().endsWith(suffix) ? path : `${path}${suffix}`
  // Match native path components for interior separators and dots. Keep root or parent markers for native validation.
  const [first, ...parts] = withExtension.split('/')
  return [first, ...parts.filter(part => part !== '' && part !== '.')].join('/')
}
const fileReviewBlocked = computed(() => dirty.value || saveUnsettled.value || unavailableSaveTarget.value
  || session.state.composing || imageBlocked.value || canvasFieldsPending.value || navigationBusy.value)
function requireCurrentFile(doc: NoteDocument) {
  const draft = session.state.view?.draft
  if (fileReviewBlocked.value || !draft?.file_id || doc.file_id !== draft.file_id || doc.path !== draft.path
    || doc.hash !== draft.base_hash || doc.content !== session.state.content || doc.deleted || doc.is_folder) {
    throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
  }
}
async function prepareFile(request: FileRequest, replacement?: string) {
  const owner = documentKey(), generation = session.state.generation
  preparingFiles.add(request.file_id)
  try {
    const result = await mobileRequest<MutationIntent>({
      kind: 'prepare_mutation', action: request.kind, file_id: request.file_id, expected: request.expected,
      destination: request.destination, ...(replacement === undefined ? {} : { replacement }),
    })
    const receipt = matchMutation(result, request, ['prepared'])
    if (!disposed && (owner !== documentKey() || generation !== session.state.generation || fileReviewBlocked.value)) {
      pausedFiles.set(receipt.operation_id, receipt)
    }
    return receipt
  } catch (error) {
    // An interrupted prepare may already have allocated a native ID. Do not send it again.
    if (!disposed && session.state.view?.draft.file_id === request.file_id) {
      interruptedPrepare.value = { request, generation, error: errorCode(error) }
    }
    throw error
  } finally { preparingFiles.delete(request.file_id) }
}

function openFileOperations(event: Event) {
  if (disposed || event.currentTarget !== operationsButton.value || !needsFileCheck.value
    || dialog.value || navigationBusy.value || actionBusy.value || session.state.loading) return
  return navigateSection('pending')
}

async function checkPreparation(event: Event) {
  const review = interruptedPrepare.value, draft = session.state.view?.draft
  if (!review || !draft || disposed || dialog.value || event.currentTarget !== prepareButton.value
    || actionBusy.value || fileReviewBlocked.value || review.generation !== session.state.generation) return
  const { id, edit_session } = draft, { request, generation } = review
  const active = () => !disposed && interruptedPrepare.value === review && !dialog.value
    && !fileReviewBlocked.value && generation === session.state.generation
  actionBusy.value = true
  try {
    const status = await mobileRequest<DraftView>({ kind: 'draft_status', draft_id: id })
    if (!active()) return
    const stored = status?.draft
    if (!stored || stored.id !== id || stored.edit_session !== edit_session || stored.file_id !== request.file_id
      || stored.path !== request.path || stored.base_hash !== request.expected || stored.generation !== generation
      || stored.saved_generation !== generation || stored.content !== session.state.content
      || status.pending_save !== null || status.pending_image !== null || status.current_error !== null
      || !status.current || status.current.file_id !== request.file_id || status.current.path !== request.path
      || status.current.hash !== request.expected || status.current.content !== stored.content
      || status.current.deleted || status.current.is_folder) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
    const intent = status.pending_mutation === null ? null : matchMutation(status.pending_mutation, request, ['prepared'])
    interruptedPrepare.value = undefined
    if (intent) showMutation(intent, status.current)
  } catch (error) {
    if (active()) interruptedPrepare.value = { ...review, error: errorCode(error) }
  }
  finally { if (!disposed) actionBusy.value = false }
}

async function reviewFile(action: 'rename' | 'delete') {
  const key = documentKey(), generation = session.state.generation, file = session.state.view?.draft.file_id
  if (!key || !file || needsFileCheck.value || fileReviewBlocked.value || actionBusy.value || dialog.value) return
  const active = () => !disposed && key === documentKey() && generation === session.state.generation && !dialog.value
  actionBusy.value = true
  try {
    await session.flush()
    if (!active() || fileReviewBlocked.value) return
    const doc = await mobileRequest<NoteDocument>({ kind: 'read_note', file_id: file })
    if (!active()) return
    requireCurrentFile(doc)
    if (action === 'rename') {
      dialog.value = { kind: 'path', owner: key, generation, action, path: doc.path, format: /\.canvas$/i.test(doc.path) ? 'canvas' : 'markdown', doc, busy: false, error: '' }
      await nextTick(); pathInput.value?.focus()
    } else {
      const frozen = { kind: action, file_id: doc.file_id, path: doc.path, expected: doc.hash, destination: '' } as const
      const result = await prepareFile(frozen)
      if (active() && !fileReviewBlocked.value) showMutation(result, doc)
    }
  } catch (error) { if (!disposed && key === documentKey() && !interruptedPrepare.value) session.reportError(errorCode(error)) }
  finally { if (!disposed) actionBusy.value = false }
}
// A path or visibility change revokes this submission even if the user
// returns to the same path before the host replies.
function interruptCopy() {
  const active = dialog.value
  if (active?.kind === 'path' && active.action === 'copy' && active.busy) active.error = 'MOBILE_COPY_INTERRUPTED'
}
// Editing the destination must not make a stale review look ready to submit.
const copyInputChanged = computed(() => {
  const active = dialog.value
  return active?.kind === 'path' && active.action === 'copy' && active.generation !== session.state.generation
})
function bindCopyReview(active: PathDialog) {
  const path = active.path.trim() ? notePath(active.path, active.format) : ''
  const review = session.reviewCopy(path)
  const stale = active.generation !== session.state.generation || canvasFieldsPending.value || session.state.composing
  active.unconfirmedCopy = review && { ...review, state: stale ? 'stale' : 'idle' }
}
// Rebuild the comparison from this editor's current input. Never reuse an earlier
// comparison, even if the user types a different path and then changes it back.
watch(() => {
  const active = dialog.value
  return active?.kind === 'path' && active.action === 'copy' ? active.path : undefined
}, path => {
  const active = dialog.value
  if (path === undefined || active?.kind !== 'path') return
  if (active.busy) { interruptCopy(); return }
  active.error = ''
  bindCopyReview(active)
}, { flush: 'sync' })

// The editor may not be able to flush or leave. Check the frozen copy directly:
// opening a draft rotates its lease, and draft_status can reconcile pending operations.
watch([() => session.state.generation, () => session.state.composing, canvasFieldsPending], () => {
  const active = dialog.value
  if (active?.kind === 'path' && active.unconfirmedCopy) active.unconfirmedCopy.state = 'stale'
}, { flush: 'sync' })

// A comparison is a snapshot. Detach in-flight replies even if the same path
// is checked again immediately after resuming or refreshing the original.
function invalidateCopyCheck() {
  const active = dialog.value
  if (active?.kind !== 'path' || !active.unconfirmedCopy) return
  const review = active.unconfirmedCopy
  if (review.state === 'idle' || review.state === 'stale' || review.state === 'recheck') return
  active.unconfirmedCopy = { ...review, state: 'recheck' }
}
watch([saveBusy, () => session.state.view], invalidateCopyCheck, { flush: 'sync' })

async function checkLocalCopy() {
  const active = dialog.value, draft = session.state.view?.draft
  if (!draft || active?.kind !== 'path' || active.action !== 'copy' || active.busy
    || document.visibilityState === 'hidden' || saveBusy.value
    || disposed || pathComposing.value || pathInput.value?.value !== active.path) return
  const review = active.unconfirmedCopy
  if (!review || review.state === 'checking' || review.state === 'stale') return
  const source = draft.id, path = review.path
  const valid = () => !disposed && dialog.value === active && active.unconfirmedCopy === review
    && document.visibilityState !== 'hidden' && !saveBusy.value
    && !pathComposing.value && pathInput.value?.value === active.path
    && active.owner === documentKey() && draft === session.state.view?.draft
    && active.generation === session.state.generation && !canvasFieldsPending.value && !session.state.composing
    && review.state === 'checking'
  review.state = 'checking'
  delete review.match
  try {
    const expected = await contentHash(review.content)
    if (!valid()) return
    const reply = await mobileRequest<{
      source_draft_id: string; path: string; matching_hash: string | null; copy_id?: string; session_hash?: string; file_exists?: boolean
    }>({
      kind: 'check_draft_copy', source_draft_id: source, path, expected,
    })
    if (!valid()) return
    if (reply?.source_draft_id !== source || reply.path !== path
      || (reply.file_exists !== undefined && typeof reply.file_exists !== 'boolean')
      || (reply.matching_hash !== null && reply.matching_hash !== expected)) {
      review.state = 'error'
    } else if (reply.matching_hash === null) review.state = 'different'
    else if (reply.file_exists) review.state = 'file-exists'
    else {
      review.state = 'match'
      if (typeof reply.copy_id === 'string' && reply.copy_id.trim() && reply.copy_id !== source
        && typeof reply.session_hash === 'string' && /^[0-9a-f]{64}$/.test(reply.session_hash)) {
        review.match = { id: reply.copy_id, sessionHash: reply.session_hash, expected }
      }
    }
  } catch {
    if (valid()) review.state = 'error'
  } finally {
    if (review.state === 'checking') review.state = 'stale'
  }
}

function canOpenCopy(review: CopyReview) {
  return review.state === 'match' && review.match && session.canResumeCopy(review.path)
    && images.state.pending?.state === 'committed' && !images.state.busy && !saveBusy.value
}
async function openCheckedCopy() {
  const active = dialog.value
  if (active?.kind !== 'path' || active.action !== 'copy' || active.busy || actionBusy.value || navigationBusy.value) return
  const review = active.unconfirmedCopy, input = pathInput.value, path = active.path
  if (!review?.match || !canOpenCopy(review) || !input || notePath(path, active.format) !== review.path) return
  const original = session.state.view, image = images.state.pending
  // Consume the comparison before the native call. A lost reply may have
  // rotated the copy's lease, so another attempt always requires a new check.
  active.busy = true
  active.error = ''
  review.state = 'recheck'
  const current = () => !disposed && dialog.value === active && active.unconfirmedCopy === review
    && review.state === 'recheck' && !active.error && active.owner === documentKey() && session.state.view === original
    && active.generation === session.state.generation && !canvasFieldsPending.value && !session.state.composing
    && images.state.pending === image && !images.state.busy && document.visibilityState !== 'hidden'
    && !pathComposing.value && active.path === path && pathInput.value === input && input.value === path
  try {
    await session.openCheckedCopy(review.path, review.match, current)
  } catch (error) {
    // A file may appear between the comparison and the transactional checkout.
    if (current()) {
      active.error = errorCode(error)
      if (active.error === 'FILE_ALREADY_EXISTS') review.state = 'file-exists'
    }
  } finally {
    if (dialog.value === active) {
      active.busy = false
      if (path !== active.path) bindCopyReview(active)
    }
  }
}

async function submitPath() {
  const active = dialog.value
  if (disposed || !active || active.kind !== 'path' || !active.path.trim() || active.busy || active.unconfirmedCopy
    || navigationBusy.value || actionBusy.value || session.state.loading) return
  // During IME composition the displayed path can already differ from the last committed v-model value.
  if (pathComposing.value || pathInput.value?.value !== active.path) return
  if (active.action === 'rename' && needsFileCheck.value) return
  if (active.action === 'copy' && document.visibilityState === 'hidden') return
  const path = notePath(active.path, active.format); active.busy = true; active.error = ''
  try {
    if (active.owner !== documentKey() || active.generation !== session.state.generation
      || canvasFieldsPending.value) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
    if (active.action !== 'rename') {
      const input = pathInput.value, reviewed = active.path
      const current = () => {
        if (disposed || dialog.value !== active) return false
        if (active.action === 'copy' && document.visibilityState === 'hidden') interruptCopy()
        // A render may restore the input value before submitPath resumes.
        if (canvasFieldsPending.value || pathComposing.value || active.path !== reviewed
          || pathInput.value !== input || input?.value !== reviewed) active.error = 'MOBILE_EDITOR_CONTENT_CHANGED'
        return !active.error
      }
      if (active.action === 'create') await session.create(path, active.content, current)
      else {
        try { await session.copy(path, current) }
        finally { if (!disposed && dialog.value === active) bindCopyReview(active) }
      }
      if (active.error || active.unconfirmedCopy) return
    } else {
      const doc = active.doc
      if (!doc) throw new Error('FILE_NOT_FOUND')
      requireCurrentFile(doc)
      const replacement = active.format === 'markdown' ? rebaseImportedImages(doc.content, doc.path, path) : undefined
      const frozen = { kind: 'rename' as const, file_id: doc.file_id, path: doc.path, expected: doc.hash,
        destination: path, replacement_hash: await replacementHash(replacement, doc.hash) }
      if (disposed || dialog.value !== active) return
      requireCurrentFile(doc)
      const result = await prepareFile(frozen, replacement)
      if (disposed || dialog.value !== active) return
      requireCurrentFile(doc)
      showMutation(result, doc)
      return
    }
    if (dialog.value === active) dialog.value = null
  } catch (error) { if (dialog.value === active) active.error = errorCode(error) }
  finally { if (dialog.value === active) active.busy = false }
}
function showMutation(intent: MutationIntent, doc: NoteDocument | null) {
  dialog.value = { kind: 'mutation', owner: documentKey(), generation: session.state.generation,
    intent, doc, busy: false, error: '' }
}

function currentMutation(active: MutationDialog) {
  if (disposed || dialog.value !== active) return false
  if (active.owner !== documentKey() || (active.owner && (active.generation !== session.state.generation || fileReviewBlocked.value))) {
    // Retain only the original ID and payload for a fresh check in the operations list.
    if (active.intent.state === 'prepared') pausedFiles.set(active.intent.operation_id, { ...active.intent })
    dialog.value = null
    if (active.owner === documentKey()) session.reportError('MOBILE_EDITOR_CONTENT_CHANGED')
    return false
  }
  return true
}

async function finishMutation(active: MutationDialog) {
  if (!currentMutation(active)) return
  if (active.owner) await session.close()
  if (disposed || dialog.value !== active) return
  dialog.value = null
  if (active.intent.kind === 'rename') directory.value = parent(active.intent.destination)
  notice.value = copy.value.completed; await load()
}

async function resolveMutation(action: 'check' | 'apply_mutation' | 'cancel_mutation') {
  const active = dialog.value
  if (!active || active.kind !== 'mutation' || active.busy || active.snapshotOnly || !currentMutation(active)) return
  if (active.error && action !== 'check' && active.intent.state === 'prepared') return
  const frozen = active.intent
  active.busy = true; active.error = ''
  try {
    if (frozen.state !== 'prepared') {
      if (frozen.state === 'committed') await finishMutation(active)
      else dialog.value = null
      return
    }
    const operation_id = frozen.operation_id
    const observed = await mobileRequest<MutationIntent>({ kind: 'observe_mutation', operation_id })
    if (!currentMutation(active)) return
    let result = matchMutation(observed, frozen, ['prepared', 'committed', 'cancelled', 'rejected'])
    if (result.state === 'prepared' && action !== 'check') {
      const reply = await mobileRequest<MutationIntent>({ kind: action, operation_id })
      if (!currentMutation(active)) return
      result = matchMutation(reply, frozen, action === 'apply_mutation' ? ['committed'] : ['cancelled', 'committed'])
    }
    active.intent = result
    if (action === 'apply_mutation' && result.state === 'committed') await finishMutation(active)
    if (action === 'cancel_mutation' && result.state === 'cancelled') dialog.value = null
  } catch (error) { if (!disposed && dialog.value === active) active.error = errorCode(error) || 'MOBILE_MUTATION_NOT_CONFIRMED' }
  finally { if (dialog.value === active) active.busy = false }
}
async function cancelDialog() {
  const active = dialog.value
  if (!active || active.busy) return
  if (active.kind !== 'mutation') { dialog.value = null; return }
  // Closing after a lost reply must never send another mutation.
  if (active.snapshotOnly || (active.error && active.intent.state === 'prepared')) {
    if (active.intent.state === 'prepared' && active.owner === documentKey()) {
      if (active.owner) pausedMutation.value = active
      else pausedFiles.set(active.intent.operation_id, { ...active.intent })
    }
    dialog.value = null
    return
  }
  await resolveMutation('cancel_mutation')
}

async function resumeMutation(event: Event) {
  const review = pausedMutation.value
  if (!review || review.owner !== documentKey() || dialog.value || disposed || actionBusy.value
    || event.currentTarget !== resumeButton.value || saveUnsettled.value || navigationBusy.value
    || session.state.composing || canvasFieldsPending.value || imageBlocked.value) return
  const frozen = review.intent
  actionBusy.value = true
  try {
    const observed = await mobileRequest<MutationIntent>({ kind: 'observe_mutation', operation_id: frozen.operation_id })
    if (disposed || pausedMutation.value !== review || dialog.value) return
    const result = matchMutation(observed, frozen, ['prepared', 'committed', 'cancelled', 'rejected'])
    if (session.state.composing || canvasFieldsPending.value || imageBlocked.value) return
    pausedMutation.value = undefined
    if (review.owner && (review.generation !== session.state.generation || fileReviewBlocked.value)) {
      // Report the old result without authorizing a write or closing the edited draft.
      dialog.value = { ...review, intent: result, snapshotOnly: true, error: 'MOBILE_EDITOR_CONTENT_CHANGED' }
    } else showMutation(result, review.doc)
  } catch (error) {
    if (!disposed && pausedMutation.value === review) review.error = errorCode(error)
  } finally { if (!disposed) actionBusy.value = false }
}
async function inspectDraft(row: PendingOperation, current: () => boolean) {
  const { operation_id, draft_id, path, destination } = row
  const save = row.kind === 'save'
  const invalid = save ? 'MOBILE_SAVE_NOT_CONFIRMED' : 'MOBILE_IMAGE_NOT_CONFIRMED'
  if (row.state !== 'prepared' || typeof draft_id !== 'string' || !draft_id.trim()
    || typeof operation_id !== 'string' || !operation_id.trim() || typeof path !== 'string' || !path.trim()
    || (save ? destination !== '' : typeof destination !== 'string' || !destination.trim())) throw Error(invalid)
  const result = await mobileRequest<SaveIntent | ImageIntent>({ kind: save ? 'observe_save' : 'observe_image', operation_id })
  if (!current() || session.state.loading || session.state.view) return
  if (!result || result.operation_id !== operation_id || result.draft_id !== draft_id || result.path !== path
    || (save ? 'asset_path' in result : !('asset_path' in result) || 'content' in result)) throw Error(invalid)
  const { generation, state } = result
  const validate = 'asset_path' in result ? reviewListedImage(result, destination) : await reviewListedSave(result, row.error)
  if (!current() || session.state.loading || session.state.view) return
  await session.openDraft(draft_id, {
    active: current,
    validate(view) {
      const draft = view.draft
      if (!draft || draft.id !== draft_id || draft.path !== path || typeof draft.edit_session !== 'string'
        || !draft.edit_session.trim() || typeof draft.content !== 'string' || !Number.isSafeInteger(draft.generation)
        || draft.generation < generation || !Number.isSafeInteger(draft.saved_generation)
        || draft.saved_generation < 0 || draft.saved_generation > draft.generation) throw Error(invalid)
      // Both save and image recovery must belong to this checkout. A replaced
      // file may still be rescued through its draft, even when current differs.
      if (view.pending_mutation !== null && view.pending_mutation?.file_id !== draft.file_id) throw Error(invalid)
      if (draft.file_id === null && (draft.saved_generation !== 0 || draft.base_hash !== ''
        || view.current !== null || view.current_error !== null || view.pending_mutation !== null)) throw Error(invalid)
      return validate(view)
    },
  })
  if (!current()) return
  if (state === 'committed') notice.value = copy.value.completed
  await load()
}

// A refresh replaces row objects while the original checks can still be running.
const checkingOperations = shallowReactive(new Set<string>())
async function inspect(event: Event, operation: PendingOperation | MutationIntent) {
  const id = operation.operation_id
  if (checkingOperations.has(id) || (!('file_id' in operation) && !showNoteResults.value)) return
  const available = () => !disposed && tab.value === 'pending' && !session.state.view && !session.state.loading
    && !navigationBusy.value && !loading.value && !actionBusy.value && !dialog.value
  if (!available() || !(event.currentTarget instanceof HTMLElement) || !event.currentTarget.isConnected) return
  const paused = pausedFiles.get(id)
  if ('file_id' in operation ? paused !== operation : !pendingPage.value.items.includes(operation)) return
  const revision = ++inspectionRevision, page = listRevision
  const current = () => !disposed && revision === inspectionRevision && page === listRevision
    && tab.value === 'pending' && !navigationBusy.value && !dialog.value
  const active = () => available() && current()
  if (paused && paused.kind !== operation.kind) { listError.value = 'MOBILE_MUTATION_NOT_CONFIRMED'; return }
  // Checking an independently retained receipt cannot restore a failed list.
  checkingOperations.add(id)
  try {
    if (operation.kind === 'save' || operation.kind === 'image') {
      notice.value = ''
      await inspectDraft({ ...operation }, current)
    } else {
      const row = 'file_id' in operation ? null : { ...operation }
      const observed = await mobileRequest<MutationIntent>({ kind: 'observe_mutation', operation_id: operation.operation_id })
      if (!active()) return
      const result = row ? recoverMutation(observed, row) : observed
      const intent = paused ? matchMutation(result, paused, ['prepared', 'committed', 'cancelled', 'rejected']) : result
      let doc: NoteDocument | null = null
      if (intent.state === 'prepared') {
        try {
          const preview = await mobileRequest<NoteDocument>({ kind: 'read_note', file_id: intent.file_id })
          if (matchesPreview(preview, intent)) doc = preview
        } catch { /* The original operation can still be checked after a move or delete. */ }
      }
      if (active()) {
        pausedFiles.delete(intent.operation_id)
        showMutation(intent, doc)
      }
    }
  } catch (error) {
    if (active()) {
      const code = errorCode(error) || 'MOBILE_OPERATION_FAILED'
      if (operation.kind === 'save' && code === 'MOBILE_SAVE_NOT_CONFIRMED') listError.value = 'MOBILE_PENDING_SAVE_CHANGED'
      else if (operation.kind === 'image' && code === 'MOBILE_IMAGE_NOT_CONFIRMED') listError.value = 'MOBILE_PENDING_IMAGE_CHANGED'
      else listError.value = code
    }
  } finally {
    checkingOperations.delete(id)
  }
}
const discardBlocked = computed(() => saveUnsettled.value || session.state.composing || canvasFieldsPending.value
  || imageBlocked.value || actionBusy.value || navigationBusy.value)
function reviewDiscard() {
  if (dialog.value || discardBlocked.value) return
  const confirm = session.reviewDiscard()
  if (confirm) dialog.value = { kind: 'discard', confirm, busy: false, error: '' }
}
async function discard() {
  const active = dialog.value
  if (!active || active.kind !== 'discard' || active.busy || active.error) return
  active.busy = true
  try {
    await active.confirm(() => !disposed && dialog.value === active && !discardBlocked.value)
    if (disposed || dialog.value !== active) return
    dialog.value = null
    await load()
  } catch (error) { if (dialog.value === active) active.error = errorCode(error) }
  finally { if (dialog.value === active) active.busy = false }
}
function visibilityChanged() {
  if (document.visibilityState === 'visible') { void importSelectedImage(); return }
  interruptCopy()
  invalidateCopyCheck()
  images.pauseReview()
  void session.flush().catch(() => undefined)
}
onMounted(() => { void boot(); window.addEventListener('resize', resizeWorkspace); document.addEventListener('visibilitychange', visibilityChanged) })
onBeforeUnmount(() => { disposed = true; bootRevision++; listRevision++; inspectionRevision++; void Promise.resolve(backListener?.unregister()).catch(() => undefined); backListener = undefined; window.removeEventListener('resize', resizeWorkspace); document.removeEventListener('visibilitychange', visibilityChanged); imagePicker.value = undefined; images.dispose(); session.dispose() })
</script>

<template>
  <WorkspaceFrame class="android-workspace" :compact="compact" :primary-open="primaryOpen" :secondary-open="secondaryOpen" :close-panels-label="copy.close" @close-panels="closePanels">
    <template #titlebar>
      <TitleBarFrame :compact="compact" :document-title="session.state.view ? basename(session.state.view.draft.path) : t('工作区', 'Workspace')" :dirty="dirty" :dark="resolvedTheme === 'dark'">
        <template #leading><button v-if="compact" class="icon-btn" type="button" :aria-label="t('主导航', 'Main navigation')" :aria-expanded="primaryOpen" @click="primaryOpen = !primaryOpen; secondaryOpen = false"><ControlIcon name="outline" /></button><button v-if="compact" class="icon-btn" type="button" :aria-label="t('文件', 'Files')" :aria-expanded="secondaryOpen" @click="secondaryOpen = !secondaryOpen; primaryOpen = false"><ControlIcon name="files" /></button></template>
        <button v-if="session.state.view" class="icon-btn" type="button" :aria-label="copy.back" :disabled="navigationBusy || session.state.saving || session.state.composing || actionBusy || imageBlocked || canvasNavigationBlocked" @click="leave()"><ControlIcon name="panelClose" /></button>
        <button class="icon-btn" type="button" :aria-label="resolvedTheme === 'dark' ? t('切换浅色主题', 'Switch to light theme') : t('切换深色主题', 'Switch to dark theme')" @click="themeChoice = resolvedTheme === 'dark' ? 'light' : 'dark'"><ControlIcon :name="resolvedTheme === 'dark' ? 'sun' : 'moon'" /></button>
        <button class="icon-btn" type="button" :aria-label="t('设置', 'Settings')" @click="preferencesOpen = true"><ControlIcon name="toolbar" /></button>
      </TitleBarFrame>
    </template>
    <template #primary><PrimaryNavigation :groups="navigationGroups" :current-name="tab === 'notes' ? 'workspace' : tab" :expanded="compact || primaryExpanded" :system-open="false" @navigate="navigateSection" @toggle-expanded="togglePrimaryExpansion" @toggle-system="() => undefined" /></template>
    <template #secondary>
      <aside class="secondary-sidebar mobile-files" :inert="isCanvas && navigationBusy">
        <header class="sidebar-header"><strong>{{ t('文件', 'Files') }}</strong><button class="icon-btn" type="button" :disabled="!ready || canvasNavigationBlocked" :aria-label="copy.newNote" @click="openPath('create', 'markdown')">+</button><button class="icon-btn" type="button" :aria-label="copy.close" @click="secondaryOpen = false"><ControlIcon name="panelClose" /></button></header>
        <form v-if="ready" class="file-search" @submit.prevent="search"><input v-model="query" :aria-label="copy.search" :placeholder="copy.search" /><button class="button-secondary">{{ copy.find }}</button></form>
        <div class="sidebar-content">
          <p v-if="!ready">{{ booting ? copy.checking : displayError(bootError) }}</p>
          <template v-else>
            <button v-if="directory" class="button-secondary" @click="enterDirectory(parent(directory))">../ {{ directory }}</button>
            <p v-if="loading" role="status">{{ copy.loading }}</p>
            <p v-else-if="listError" role="alert">{{ displayError(listError) }}</p>
            <template v-else>
              <div v-if="draftPathConflict" class="feedback" role="alert">
                <p>{{ displayError(session.state.error) }}</p>
                <button class="button-secondary" :disabled="navigationBusy || actionBusy || saveUnsettled || session.state.composing || imageBlocked || canvasFieldsPending" :key="language + ':' + documentKey()" @click="recoverPathConflict">{{ copy.drafts }}</button>
              </div>
              <p v-if="notePage.unsearched_large_notes" class="muted">{{ copy.skipped }}</p>
              <FileTreeNode v-for="node in fileNodes" :key="node.id" :node="node" :active-path="session.state.view?.draft.path ?? null" @open="openTreeNode" />
              <p v-if="!fileNodes.length">{{ copy.noNotes }}</p>
              <nav v-if="notePage.total > size" class="pagination"><button :disabled="pageOffsets.notes === 0 || loading" @click="turnPage(-1, 'notes')">{{ copy.previous }}</button><button :disabled="pageOffsets.notes + size >= notePage.total || loading" @click="turnPage(1, 'notes')">{{ copy.next }}</button></nav>
            </template>
          </template>
        </div>
      </aside>
    </template>
    <p v-if="themeError" class="theme-notice" role="status">{{ copy.themeNativeFailed }}<button class="quiet" @click="retryTheme">{{ copy.retry }}</button></p>

    <main v-if="!ready" class="startup-card" :aria-busy="booting">
      <h1>{{ booting ? copy.checking : copy.failed }}</h1>
      <p v-if="bootError" role="alert">{{ displayError(bootError) }} <small>{{ bootError }}</small></p>
      <button :disabled="booting" @click="boot">{{ copy.retry }}</button>
    </main>

    <main v-else-if="session.state.view" class="editor-page" :aria-busy="session.state.loading">
      <EditorToolbar touch :modes="isCanvas ? [] : [{id:'wysiwyg',label:t('写作','Writing')},{id:'source',label:t('源码','Source')}]" :mode="editorMode" @mode="changeEditorMode" :status-text="status" :status-kind="session.state.unknownSave || fileWarning ? 'conflict' : dirty ? 'dirty' : 'saved'" :save-label="session.state.saving ? copy.saving : copy.save" :can-save="!navigationBusy && !unavailableSaveTarget && dirty && !writeReviewPending && !session.state.composing && !imageBlocked && !canvasFieldsPending" @save="save">
        <template #actions>
        <button class="button-secondary" :disabled="preview || session.state.composing || Boolean(dialog) || imageBlocked" @click="undo">{{ copy.undo }}</button>
        <button class="button-secondary" :disabled="preview || session.state.composing || Boolean(dialog) || imageBlocked" @click="redo">{{ copy.redo }}</button>
        <input v-if="imagePicker" :key="imagePicker.id" ref="imageInput" class="sr-only" type="file" accept="image/png,image/jpeg,image/gif,image/webp" :aria-label="copy.addImage" @change="imageSelected" @cancel="imageSelected" />
        <details ref="fileActions" class="file-actions"><summary>{{ copy.more }}</summary><div class="action-menu">
          <button v-if="!isCanvas" class="quiet" :disabled="session.state.composing" @click="togglePreview">{{ preview ? copy.editText : copy.preview }}</button>
          <button v-if="exportAllowed" class="quiet" :disabled="session.state.composing || session.state.saving || imageBlocked || canvasNavigationBlocked" @click="openExport">{{ copy.exportContent }}</button>
          <button v-if="!isCanvas" class="quiet" :disabled="preview || session.state.composing || writeReviewPending || imageBlocked" @click="selectImage">{{ copy.addImage }}</button>
          <button class="quiet" :disabled="session.state.composing || canvasFieldsPending || images.state.busy" @click="openPath('copy')">{{ copy.copy }}</button>
          <button class="quiet" :disabled="fileReviewBlocked || actionBusy || needsFileCheck" @click="reviewFile('rename')">{{ copy.rename }}</button>
          <button class="quiet danger" :disabled="fileReviewBlocked || actionBusy || needsFileCheck" @click="reviewFile('delete')">{{ copy.delete }}</button>
          <button class="quiet" :disabled="discardBlocked" @click="reviewDiscard">{{ copy.discard }}</button>
        </div></details>
        </template>
      </EditorToolbar>
      <section v-if="(hasPausedFile || interruptedPrepare) && !dialog" :key="'prepare-' + documentKey()" class="feedback" role="alert">
        <p v-if="interruptedPrepare">{{ displayError(interruptedPrepare.error === 'MOBILE_HOST_INTERRUPTED' ? 'MOBILE_MUTATION_NOT_CONFIRMED' : interruptedPrepare.error) }} <small>{{ interruptedPrepare.error }}</small></p>
        <p v-else>{{ displayError('OPERATION_RECOVERY_REQUIRED') }}</p>
        <button v-if="interruptedPrepare && interruptedPrepare.generation === session.state.generation" ref="prepareButton" class="quiet"
          :disabled="actionBusy || fileReviewBlocked" @click="checkPreparation">{{ copy.check }}</button>
        <button ref="operationsButton" class="quiet" :disabled="navigationBusy || actionBusy || session.state.loading || canvasFieldsPending || session.state.composing || imageBlocked || session.state.saving" @click="openFileOperations">{{ copy.pending }}</button>
      </section>
      <section v-if="pausedMutation" class="feedback" role="alert">
        <p>{{ displayError(pausedMutation.error) }} <code>{{ pausedMutation.intent.operation_id }}</code></p>
        <button ref="resumeButton" class="quiet" :disabled="actionBusy || saveUnsettled || navigationBusy || session.state.composing || canvasFieldsPending || imageBlocked" @click="resumeMutation">{{ copy.check }}</button>
      </section>
      <section v-if="images.state.busy || images.state.error || images.state.pending || images.state.unknown" :key="'image-review-' + documentKey()" ref="imageReview" class="feedback" :aria-busy="imageReviewBusy">
        <p v-if="images.state.busy" role="status">{{ copy.importingImage }}</p>
        <p v-if="images.state.error" role="alert">{{ displayError(images.state.error) }} <small>{{ images.state.error }}</small></p>
        <template v-if="images.state.pending || images.state.unknown">
          <p v-if="imageInEditor">{{ copy.imageCommitted }}</p>
          <p v-else-if="images.state.pending?.state === 'cancelled'">{{ copy.imageCancelled }}</p>
          <p v-else>{{ copy.imagePending }}</p>
          <details v-if="images.state.pending"><summary>{{ copy.details }}</summary><code>{{ images.state.pending.operation_id }}</code><p>{{ images.state.pending.reference }}</p><code>{{ images.state.pending.hash }}</code><pre>{{ images.state.pending.content_after }}</pre></details>
          <div class="button-row">
            <button class="quiet" :disabled="imageReviewDisabled" @click="reviewImage($event, 'check')">{{ copy.check }}</button>
            <template v-if="images.state.pending?.state === 'prepared'">
              <button :disabled="imageReviewDisabled" @click="reviewImage($event, 'retry')">{{ copy.retryOriginal }}</button>
              <button class="quiet" :disabled="imageReviewDisabled" @click="reviewImage($event, 'cancel')">{{ copy.cancelOriginal }}</button>
            </template>
          </div>
        </template>
      </section>
      <section v-if="unavailableSaveTarget" class="feedback save-target-feedback" role="status">
        <p>{{ copy.missing }}</p>
        <button class="quiet" :disabled="session.state.composing || session.state.saving || imageBlocked || canvasFieldsPending" @click="openPath('copy')">{{ copy.copy }}</button>
      </section>
      <p v-if="session.state.saveStoppedBeforeWrite" class="feedback" role="alert">
        {{ t('上次保存未写入文件。请核对当前草稿后再保存。', 'The last Save stopped before writing the file. Review the current draft before saving again.') }}
      </p>
      <section v-if="session.state.firstSaveConflict && !saveUnsettled && (!session.state.error || session.state.error === 'REVISION_CONFLICT')" class="feedback" role="alert">
        <p>{{ t('保存时此路径已有文件。原文件未被覆盖，请换一个名称保留当前输入。', 'A file already used this path when you saved. It was not overwritten. Choose a different name to keep your edits.') }}</p>
        <small>REVISION_CONFLICT</small>
        <button class="quiet" :disabled="saveBusy || session.state.composing || images.state.busy || canvasFieldsPending" @click="openPath('copy')">{{ copy.copy }}</button>
      </section>
      <section v-else-if="session.state.error && (!unavailableSaveTarget || session.state.error !== 'FILE_IDENTITY_CHANGED')" class="feedback" role="alert">
        <p>{{ displayError(session.state.errorFromDraft && session.state.error === 'MOBILE_HOST_INTERRUPTED'
          ? 'MOBILE_DRAFT_NOT_CONFIRMED' : session.state.error) }}</p><small>{{ session.state.error }}</small>
        <div class="button-row"><button class="quiet" @click="runEditor(session.flush)">{{ copy.retryDraft }}</button><button v-if="!unavailableSaveTarget" class="quiet" @click="openPath('copy')">{{ copy.copy }}</button></div>
      </section>
      <section v-if="session.state.saveRefreshError" :key="'save-refresh-' + documentKey()" ref="saveRefresh" class="feedback" role="alert">
        <p>{{ refreshMessage }} <small>{{ session.state.saveRefreshError.code }}</small></p>
        <p v-if="session.state.saveRefreshError.reason && session.state.saveRefreshError.reason !== session.state.error">
          {{ displayError(session.state.saveRefreshError.reason) }} <small>{{ session.state.saveRefreshError.reason }}</small>
        </p>
        <button class="quiet" :disabled="saveBusy" @click="currentReview($event, saveRefresh) && runEditor(session.checkResult)">{{ copy.refreshSavedNote }}</button>
      </section>
      <section v-if="saveNeedsReview && !session.state.saveRefreshError" :key="'save-review-' + documentKey() + '-' + (session.state.pendingSave?.operation_id ?? '') + '-' + session.state.saveReviewNeedsCheck"
        ref="saveReview" class="feedback" :aria-busy="saveBusy">
        <p>{{ copy.resultPending }}</p>
        <p v-if="pendingSaveError && pendingSaveError !== session.state.error" role="alert">
          {{ displayError(pendingSaveError) }} <small>{{ pendingSaveError }}</small>
        </p>
        <details v-if="session.state.pendingSave"><summary>{{ copy.details }}</summary><code>{{ session.state.pendingSave.operation_id }}</code><pre>{{ session.state.pendingSave.content }}</pre></details>
        <div class="button-row">
          <button class="quiet" :disabled="saveBusy" @click="reviewSave($event, 'checkResult')">{{ copy.check }}</button>
          <button v-if="session.state.pendingSave" :disabled="saveBusy || session.state.saveReviewNeedsCheck || unavailableSaveTarget" @click="reviewSave($event, 'retryOriginal')">{{ copy.retryOriginal }}</button>
          <button v-if="session.state.pendingSave" class="quiet" :disabled="saveBusy || session.state.saveReviewNeedsCheck" @click="reviewSave($event, 'cancelOriginal')">{{ copy.cancelOriginal }}</button>
        </div>
      </section>
      <p v-if="showChangedVersion" class="feedback" role="status">
        {{ session.state.lastSaveConfirmed
          ? t('上次保存已确认，文件随后发生了变化。请核对文件内容，或将编辑内容另存为新文件。', 'Your save was confirmed. The file changed afterward. Review the file or keep your edits in a new file.')
          : t('上次核对时，文件内容与这份草稿所用的原版不同。请核对文件内容，或将编辑内容另存为新文件。', 'At the last check, the file differed from the version this draft was based on. Review the file or keep your edits in a new file.') }}
      </p>
      <details v-if="(session.state.error === 'REVISION_CONFLICT' || showChangedVersion) && current && !session.state.saveRefreshError && !saveBusy" class="feedback">
        <summary>{{ t('上次核对的文件内容', 'File content at the last check') }}</summary>
        <pre>{{ current.content }}</pre>
        <button class="quiet" @click="openPath('copy')">{{ copy.copy }}</button>
      </details>
      <p v-if="session.state.view.current_error && !unavailableSaveTarget" class="feedback">{{ copy.missing }}</p>
      <MobileCanvas v-if="isCanvas" :key="documentKey()" :image-import-blocked="writeReviewPending" ref="canvas" :model-value="session.state.content" :language="language"
        :read-only="session.state.loading || Boolean(dialog) || exportOpen || actionBusy || imageBlocked || navigationBusy" @update:model-value="session.edit" @composition-start="session.compositionStart"
        @composition-end="session.compositionEnd" @error="session.reportError" @image="selectImage" @markdown="text => openPath('create', 'markdown', text)" @validation="pending => canvasFieldsPending = pending" @link="reviewLink" />
      <RichEditor v-else-if="editorMode==='wysiwyg'" v-show="!preview" :key="documentKey()" ref="editor" :model-value="session.state.content" :path="session.state.view.draft.path" :label="copy.body" :language="language" :theme="resolvedTheme" :read-only="Boolean(dialog) || exportOpen || actionBusy || imageBlocked || navigationBusy" @update:model-value="session.edit" @composition-start="session.compositionStart" @composition-end="session.compositionEnd" @error="session.reportError" @image="selectImage" @link="reviewLink" />
      <MobileEditor v-else v-show="!preview" :key="documentKey()" ref="editor" :model-value="session.state.content" :label="copy.body" :language="language"
        :read-only="Boolean(dialog) || exportOpen || actionBusy || imageBlocked || navigationBusy" @update:model-value="session.edit" @composition-start="session.compositionStart"
        @composition-end="session.compositionEnd" @error="session.reportError" />
      <MobilePreview v-if="preview" :content="session.state.content" :path="session.state.view.draft.path" :label="copy.preview"
        :image-unavailable="copy.imageUnavailable" :image-limit="copy.imageLimit" @link="reviewLink" />
    </main>

    <WorkspaceLanding v-else-if="tab === 'notes' && !query && !directory" :notes="fileNodes.filter(node => node.type === 'file')" :error="draftPathConflict ? displayError(session.state.error) : listError || session.state.error" @new-note="openPath('create', 'markdown')" @open-note="path => { const entry = notePage.items.find(item => item.path === path); if (entry) openNote(entry) }">
      <template #actions>
        <button v-if="draftPathConflict" class="button-secondary" :disabled="navigationBusy || actionBusy || saveUnsettled" :key="language + ':' + documentKey()" @click="recoverPathConflict">{{ copy.drafts }}</button>
        <button class="button-primary" @click="openPath('create', 'markdown')">{{ copy.newNote }}</button><button class="button-secondary" @click="openPath('create', 'canvas')">{{ canvasCopy.newCanvas }}</button><button class="button-secondary" @click="secondaryOpen = true">{{ t('文件', 'Files') }}</button><button v-if="exportAllowed" class="button-secondary" :disabled="actionBusy || navigationBusy" @click="openExport">{{ copy.exportContent }}</button></template>
    </WorkspaceLanding>
    <main v-else class="notes-page">
      <template v-if="tab === 'pending'">
        <section v-for="receipt in unlistedReceipts" :key="receipt.operation_id" class="feedback" role="alert">
          <p>{{ displayError('MOBILE_MUTATION_NOT_CONFIRMED') }} {{ receipt.path }} <code>{{ receipt.operation_id }}</code></p>
          <button class="quiet" :disabled="loading || actionBusy || navigationBusy || checkingOperations.has(receipt.operation_id)" @click="inspect($event, receipt)">{{ copy.check }}</button>
        </section>
      </template>
      <p class="vault-status">{{ copy.ready }}</p>
      <div class="library-actions"><button @click="openPath('create', 'markdown')">{{ copy.newNote }}</button><button class="quiet" @click="openPath('create', 'canvas')">{{ canvasCopy.newCanvas }}</button><button class="quiet" :disabled="loading" @click="load">{{ copy.refresh }}</button><button v-if="exportAllowed" class="quiet" @click="openExport">{{ copy.exportContent }}</button></div>
      <nav class="library-tabs" :aria-label="copy.notes">
        <button class="quiet" :aria-pressed="tab === 'notes'" @click="selectTab('notes')">{{ copy.notes }}</button>
        <button class="quiet" :aria-pressed="tab === 'drafts'" @click="selectTab('drafts')">{{ copy.drafts }} <span>{{ number(draftPage.total) }}</span></button>
        <button class="quiet" :aria-pressed="tab === 'pending'" @click="selectTab('pending')">{{ copy.pending }} <span>{{ number(pendingPage.total) }}</span></button>
      </nav>
      <p v-if="notice" role="status">{{ notice }}</p>
      <p v-if="listError || session.state.error" class="feedback" role="alert">{{ displayError(listError || session.state.error) }}</p>
      <template v-if="tab === 'notes'">
        <form class="search-row" @submit.prevent="search"><input v-model="query" :aria-label="copy.search" :placeholder="copy.search" /><button class="quiet" :disabled="loading">{{ copy.find }}</button></form>
        <nav class="directory-row" :aria-label="copy.path"><button class="quiet" @click="enterDirectory('')">{{ copy.root }}</button><button v-if="directory" class="quiet" @click="enterDirectory(parent(directory))">../</button><span>{{ directory }}</span></nav>
        <template v-if="showNoteResults">
          <button v-for="folder in notePage.directories" :key="folder" class="folder-row quiet" @click="enterDirectory(folder)">{{ basename(folder) }}/</button>
          <p v-if="notePage.unsearched_large_notes" class="muted">{{ copy.skipped }}</p>
          <button v-for="entry in notePage.items" :key="listRevision + '-' + entry.file_id" class="note-row" data-note-row @click="openNote(entry)"><strong>{{ basename(entry.path) }}</strong><span>{{ entry.path }}</span></button>
          <p v-if="!notePage.items.length" class="empty-message">{{ copy.noNotes }}</p>
        </template>
      </template>
      <template v-else-if="tab === 'drafts'">
        <template v-if="showNoteResults">
          <button v-for="draft in draftPage.items" :key="listRevision + '-' + draft.id" class="note-row" @click="openDraft(draft)"><strong>{{ draft.path }}</strong><span>{{ copy.draftKept }} · {{ number(draft.bytes) }} B</span></button>
          <p v-if="!draftPage.items.length" class="empty-message">{{ copy.noDrafts }}</p>
        </template>
      </template>
      <template v-else-if="showNoteResults">
        <button v-for="operation in pendingPage.items" :disabled="checkingOperations.has(operation.operation_id)" :key="listRevision + '-' + operation.operation_id" class="note-row" @click="inspect($event, operation)"><strong>{{ operation.path }}</strong><span>{{ copy.check }} · {{ operation.kind }}</span><code>{{ operation.operation_id }}</code></button>
        <p v-if="!loading && !pendingPage.items.length && !pausedFiles.size" class="empty-message">{{ copy.noPending }}</p>
      </template>
      <p v-if="loading" role="status">{{ copy.loading }}</p>
      <nav v-if="showNoteResults && total > size" class="pagination" :aria-label="copy.notes"><button class="quiet" :disabled="offset === 0 || loading" @click="turnPage(-1)">{{ copy.previous }}</button><span>{{ number(offset + 1) }}–{{ number(Math.min(offset + size, total)) }} / {{ number(total) }}</span><button class="quiet" :disabled="offset + size >= total || loading" @click="turnPage(1)">{{ copy.next }}</button></nav>
      <footer><p>{{ copy.storage }}</p><span>OpenNexus {{ version }}</span></footer>
    </main>

    <AppDialog v-if="dialog" :key="dialogRevision" :label="copy.review" :dismissible="!dialog.busy" @close="cancelDialog">
      <section class="mobile-dialog modal-card" aria-labelledby="dialog-title" :data-review="dialogRevision"
        @click.capture="guardDialogEvent" @input.capture="guardDialogEvent" @change.capture="guardDialogEvent"
        @submit.capture="guardDialogEvent">
        <label class="language dialog-language"><span class="sr-only">{{ copy.language }}</span><select v-model="language" :aria-label="copy.language"><option value="zh-CN">中文</option><option value="en">English</option></select></label><details class="theme-choice"><summary>{{ copy.theme }}</summary><ThemeChoices v-model="themeChoice" :resolved="resolvedTheme" :label="copy.theme" /></details>
        <form v-if="dialog.kind === 'path'" @submit.prevent="submitPath">
          <h2 id="dialog-title">{{ dialog.action === 'create' ? (dialog.format === 'canvas' ? canvasCopy.newCanvas : copy.createTitle) : dialog.action === 'copy' ? copy.copyTitle : copy.renameTitle }}</h2>
          <label>{{ copy.path }}<input ref="pathInput" v-model="dialog.path" :disabled="dialog.busy"
            @compositionstart="setPathComposition($event, true)" @compositionend="setPathComposition($event, false)"
            @change="setPathComposition($event, false)" :aria-label="copy.path" autocomplete="off" autocapitalize="off" /></label>
          <p>{{ dialog.format === 'canvas' ? (language === 'zh-CN' ? '使用相对路径，例如 画布/想法.canvas。未填写 .canvas 时会自动添加。' : 'Use a relative path such as Canvas/ideas.canvas. The .canvas extension is added when omitted.') : copy.pathHelp }}</p>
          <p v-if="dialog.action !== 'rename'">{{ dialog.format === 'canvas'
            ? t('创建草稿后，请在编辑页点“保存”，将画布写入 .canvas 文件。', 'After creating the draft, select Save in the editor to write the .canvas file.')
            : copy.draftHelp }}</p>
          <details v-if="dialog.doc"><summary>{{ copy.currentVersion }}</summary><pre>{{ dialog.doc.content }}</pre></details>
          <div v-if="copyInputChanged" role="alert">
            <template v-if="dialog.unconfirmedCopy">
              <code>{{ dialog.unconfirmedCopy.path }}</code>
              <p v-if="dialog.unconfirmedCopy.reason === 'unknown'">{{ t('此路径的副本仍需核对。', 'The copy at this path still needs to be checked.') }}</p>
            </template>
            <p>{{ t('输入已变化，当前输入已保留。请选择“取消”，核对最新内容后再选“保留为新笔记”。', 'The input changed. Current input was kept. Select Cancel, review your edits, then choose Keep as a new note again.') }}</p>
          </div>
          <div v-else-if="dialog.unconfirmedCopy && !pathComposing" role="alert">
            <code>{{ dialog.unconfirmedCopy.path }}</code>
            <p v-if="dialog.unconfirmedCopy.state === 'match'">{{ t('核对时找到内容相同的本地草稿。原文仍在编辑，请单独核对原文的保存结果。', 'Found a matching local draft at the time of the check. The original is still open. Check its save result separately.') }}</p>
            <p v-else-if="dialog.unconfirmedCopy.state === 'file-exists'">
              {{ t('核对时本地草稿内容相同，当前输入已保留。', 'The local draft matched at the time of the check. Your input is still in the editor.') }}
              {{ displayError('FILE_ALREADY_EXISTS') }}
            </p>
            <p v-else-if="dialog.unconfirmedCopy.state === 'recheck'">{{ t('请重新核对本地副本。当前输入仍在编辑器中。', 'Check the local copy again. Your input is still in the editor.') }}</p>
            <p v-else-if="dialog.unconfirmedCopy.state === 'different'">{{ t('未找到完全相同的新草稿。请保留当前输入，在“恢复草稿”中核对。', 'No identical new draft was found. Keep your input and review Recover drafts.') }}</p>
            <p v-else-if="dialog.unconfirmedCopy.state === 'error'">{{ t('暂时无法核对本地草稿。当前输入已保留。', 'Could not check the local draft. Current input was kept.') }}</p>
            <p v-else-if="dialog.unconfirmedCopy.state === 'stale'">{{ t('输入已变化，当前输入已保留。请重新审阅。', 'The input changed. Current input was kept. Review the edits again.') }}</p>
            <p v-else-if="dialog.unconfirmedCopy.reason === 'occupied'">{{ t('此路径已有本地草稿，当前输入已保留。', 'A local draft already uses this path. Current input was kept.') }}</p>
            <p v-else>{{ t('无法确认副本是否已创建。当前输入已保留，可在此核对或查看“恢复草稿”。', 'Could not confirm the copy. Current input was kept. Check here or review Recover drafts.') }}</p>
            <p>{{ t('核对会比较当前输入与该路径的本地草稿。要另存，请换一个路径。', 'Check whether the draft at this path matches your current input. To make another copy, choose a different path.') }}</p>
          </div>
          <p v-else-if="dialog.error" role="alert">{{ displayError(dialog.error) }}</p>
          <div class="button-row">
            <button type="button" class="quiet" :disabled="dialog.busy" @click="cancelDialog">{{ copy.cancel }}</button>
            <button v-if="dialog.unconfirmedCopy && dialog.unconfirmedCopy.state !== 'stale'" type="button" class="quiet"
              :disabled="dialog.busy || saveBusy || pathComposing || dialog.unconfirmedCopy.state === 'checking'" @click="checkLocalCopy">
              {{ dialog.unconfirmedCopy.state === 'checking' ? copy.loading : t('核对本地副本', 'Check local copy') }}
            </button>
            <button v-if="dialog.unconfirmedCopy && canOpenCopy(dialog.unconfirmedCopy)" type="button"
              :disabled="dialog.busy || pathComposing" @click="openCheckedCopy">
              {{ t('打开匹配的草稿', 'Open matching draft') }}
            </button>
            <button :disabled="dialog.busy || copyInputChanged || Boolean(dialog.unconfirmedCopy) || pathComposing || !dialog.path.trim() || (dialog.action === 'rename' && needsFileCheck)">{{ dialog.action === 'rename' ? copy.review : copy.create }}</button>
          </div>
        </form>
        <template v-else-if="dialog.kind === 'mutation'">
          <h2 id="dialog-title">{{ dialog.intent.kind === 'delete' ? copy.deleteTitle : copy.renameTitle }}</h2>
          <p v-if="dialog.intent.kind === 'delete'">{{ copy.deleteHelp }}</p><p>{{ copy.frozen }}</p>
          <p v-if="dialog.intent.replacement_hash">{{ t('移动时会更新此笔记的导入图片链接。', 'Moving this note updates its imported image links.') }}</p>
          <dl><dt>{{ copy.path }}</dt><dd>{{ dialog.intent.path }}</dd><template v-if="dialog.intent.destination"><dt>{{ copy.rename }}</dt><dd>{{ dialog.intent.destination }}</dd></template><dt>{{ copy.original }}</dt><dd><code>{{ dialog.intent.operation_id }}</code></dd><dt>{{ copy.savedVersion }}</dt><dd><code>{{ dialog.intent.expected }}</code></dd></dl>
          <p role="status">{{ dialog.intent.state === 'committed' ? copy.completed : dialog.intent.state === 'cancelled' ? copy.cancelled : dialog.intent.state === 'rejected' ? copy.rejected : copy.prepared }}</p>
          <details v-if="dialog.doc"><summary>{{ copy.currentVersion }}</summary><pre>{{ dialog.doc.content }}</pre></details>
          <p v-if="dialog.error" role="alert">{{ displayError(dialog.error) }} <small>{{ dialog.error }}</small></p>
          <div class="button-row"><button class="quiet" :disabled="dialog.busy" @click="cancelDialog">{{ dialog.intent.state === 'prepared' && !dialog.error ? copy.cancel : copy.close }}</button>
            <template v-if="dialog.intent.state === 'prepared' && !dialog.snapshotOnly">
              <button class="quiet" :disabled="dialog.busy" @click="resolveMutation('check')">{{ copy.check }}</button>
              <button :disabled="dialog.busy || Boolean(dialog.error)" @click="resolveMutation('apply_mutation')">{{ copy.confirm }}</button>
            </template></div>
        </template>
        <template v-else-if="dialog.kind === 'link'">
          <h2 id="dialog-title">{{ copy.linkAddress }}</h2><pre>{{ dialog.href }}</pre>
          <p v-if="dialog.error" role="alert">{{ displayError(dialog.error) }}</p>
          <div class="button-row"><button class="quiet" :disabled="dialog.busy" @click="cancelDialog">{{ copy.close }}</button><button :disabled="dialog.busy || !canOpenLink(dialog)" @click="openReviewedLink">{{ copy.open }}</button></div>
        </template>
        <template v-else>
          <h2 id="dialog-title">{{ copy.discardTitle }}</h2><p>{{ copy.discardHelp }}</p>
          <p v-if="dialog.error" role="alert">{{ displayError(dialog.error) }}</p>
          <div class="button-row"><button class="quiet" :disabled="dialog.busy" @click="cancelDialog">{{ copy.cancel }}</button><button class="danger" :disabled="dialog.busy || Boolean(dialog.error) || discardBlocked" @click="discard">{{ copy.discard }}</button></div>
        </template>
      </section>
    </AppDialog>
    <ExportPanel v-if="exportOpen" ref="exportPanel" :language="language" @language="value => language=value" @close="exportOpen=false" />
    <AppDialog v-if="preferencesOpen" :label="t('设置', 'Settings')" @close="preferencesOpen = false"><section class="mobile-dialog modal-card"><header class="preferences-title"><h2>{{ t('设置', 'Settings') }}</h2><button type="button" class="button-secondary" @click="preferencesOpen = false">{{ copy.close }}</button></header>
      <nav class="preferences-sections" :aria-label="t('设置分类', 'Settings sections')"><button class="button-secondary" :aria-pressed="preferencesTab === 'appearance'" @click="preferencesTab = 'appearance'">{{ t('外观与语言', 'Appearance and language') }}</button><button v-if="credentialsEnabled" class="button-secondary" :aria-pressed="preferencesTab === 'sync'" @click="preferencesTab = 'sync'">{{ t('同步账户', 'Sync account') }}</button></nav>
      <template v-if="preferencesTab === 'appearance' || !credentialsEnabled"><label>{{ copy.language }}<select v-model="language" :aria-label="copy.language"><option value="zh-CN">中文</option><option value="en">English</option></select></label><ThemeChoices v-model="themeChoice" :resolved="resolvedTheme" :label="copy.theme" /></template>
      <NativeSyncConnection v-else ref="authPanel" :sync-enabled="syncEnabled" />
    </section></AppDialog>
  </WorkspaceFrame>
</template>
