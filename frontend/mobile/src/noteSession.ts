import { reactive, ref } from 'vue'
import { rebaseImportedImages } from './mobileMarkdown'
import { contentHash, matchMutation } from './mutationReceipt'
import { mobileRequest } from './native'
import type { Draft, DraftView, ImageIntent, NativeRequest, NoteDocument, SaveIntent } from './types'

export function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : 'MOBILE_OPERATION_FAILED'
}

export function requireLinkTarget(doc: NoteDocument | null, path: string): asserts doc is NoteDocument {
  if (!doc || doc.path !== path || typeof doc.file_id !== 'string' || !doc.file_id.trim()
    || doc.deleted !== false || doc.is_folder !== false || typeof doc.content !== 'string'
    || typeof doc.hash !== 'string' || !/^[a-f0-9]{64}$/.test(doc.hash)
    || !Number.isSafeInteger(doc.revision) || doc.revision < 0) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
}

// Only this local flush guard belongs to the image review. A host error
// with the same code still belongs to the operation that received it.
class ImageStatusPending extends Error {}

interface Capture { epoch: number; id: string; session: string; path: string; generation: number; content: string }
const knownRejection = new Set(['REVISION_CONFLICT', 'INVALID_OPERATION', 'UNSAFE_PATH', 'FILE_IDENTITY_CHANGED', 'SAVE_REQUIRES_REVIEW', 'DRAFT_SESSION_CHANGED', 'DRAFT_GENERATION_CONFLICT', 'PENDING_SAVE_REQUIRES_REVIEW', 'CANVAS_INVALID', 'CANVAS_TOO_LARGE', 'CANVAS_TOO_COMPLEX'])

interface SaveRefreshFailure {
  outcome: 'committed' | 'rejected' | 'cancelled' | 'unconfirmed'
  reason: string
  code: string
}

type SavePayload = Pick<SaveIntent, 'draft_id' | 'file_id' | 'path' | 'expected' | 'generation' | 'content'>

function matchesSave(result: SaveIntent, frozen: SavePayload) {
  return result.draft_id === frozen.draft_id && result.file_id === frozen.file_id
    && result.path === frozen.path && result.expected === frozen.expected
    && result.generation === frozen.generation && result.content === frozen.content
}

function requireSaveState(result: SaveIntent, states: SaveIntent['state'][]) {
  if (!result || typeof result.operation_id !== 'string' || !result.operation_id.trim()
    || !states.includes(result.state)
    || (result.error !== null && (result.state === 'committed' || typeof result.error !== 'string'))) {
    throw new Error('MOBILE_SAVE_NOT_CONFIRMED')
  }
}

function requireSaveReceipt(result: SaveIntent, frozen: SavePayload, states: SaveIntent['state'][], id?: string) {
  requireSaveState(result, states)
  if ((id !== undefined && result.operation_id !== id) || !matchesSave(result, frozen)) {
    throw Error('MOBILE_SAVE_NOT_CONFIRMED')
  }
}

// Native cancellation keeps the prepared row's previous storage error.
// Only rejections issued before journaling can resolve a missing save.
function unwrittenSaveReason(receipt: SaveIntent, priorError: string | null) {
  if (receipt.state === 'cancelled') {
    if (receipt.error !== null && (receipt.error !== priorError
      || !['QUOTA_EXCEEDED', 'FILESYSTEM_ERROR'].includes(receipt.error))) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
    return null
  }
  const identityChanged = receipt.file_id !== null && receipt.error === 'FILE_IDENTITY_CHANGED'
  if (receipt.state !== 'rejected' || !receipt.error
    || (!identityChanged && !['REVISION_CONFLICT', 'INVALID_OPERATION', 'UNSAFE_PATH'].includes(receipt.error))) {
    throw Error('MOBILE_SAVE_NOT_CONFIRMED')
  }
  return receipt.error
}

// The pending list has no text, generation or file identity. Bind the checkout to
// the observed receipt before installing its draft or enabling recovery controls.
export async function reviewListedSave(result: SaveIntent, priorError: string | null = null) {
  const invalid = 'MOBILE_SAVE_NOT_CONFIRMED'
  if (!result || !Number.isSafeInteger(result.generation) || result.generation < 1
    || typeof result.content !== 'string' || typeof result.expected !== 'string'
    || (result.file_id === null ? result.expected !== ''
      : typeof result.file_id !== 'string' || !result.file_id.trim() || !/^[a-f0-9]{64}$/.test(result.expected))) {
    throw Error(invalid)
  }
  requireSaveState(result, ['prepared', 'committed', 'cancelled', 'rejected'])
  const original = { ...result }
  // The current file and the draft can both advance independently after saving.
  const savedBase = original.state === 'committed' ? await contentHash(original.content) : null
  const unwritten = original.state === 'rejected' || original.state === 'cancelled'
  const reason = unwritten ? unwrittenSaveReason(original, priorError) : null
  return (view: DraftView) => {
    const draft = view.draft
    if (savedBase !== null && draft.saved_generation === original.generation && draft.base_hash !== savedBase) throw Error(invalid)
    if (view.pending_image !== null || view.pending_mutation !== null
      || (original.file_id !== null && draft.file_id !== original.file_id)
      || (draft.generation === original.generation && draft.content !== original.content)) throw Error(invalid)
    if (unwritten) {
      // A rejection or cancellation cannot advance the saved click or rebase
      // later input on the current disk revision.
      if (draft.file_id !== original.file_id || draft.base_hash !== original.expected
        || draft.saved_generation >= original.generation || view.pending_save !== null) throw Error(invalid)
      if (draft.file_id === null && (draft.saved_generation !== 0
        || view.current !== null || view.current_error !== null)) throw Error(invalid)
    } else if (original.state === 'committed') {
      if (view.pending_save !== null || !draft.file_id || draft.saved_generation < original.generation
        || !/^[a-f0-9]{64}$/.test(draft.base_hash)) throw Error(invalid)
    } else {
      if (!view.pending_save || draft.file_id !== original.file_id || draft.base_hash !== original.expected
        || draft.saved_generation >= original.generation || view.pending_save.error !== original.error) throw Error(invalid)
      requireSaveReceipt(view.pending_save, original, ['prepared'], original.operation_id)
    }
    return { saveRejection: reason, unwrittenId: unwritten ? original.operation_id : null, firstCommit: original.file_id === null && original.state === 'committed' }
  }
}

interface ListedSave { saveRejection: string | null; firstCommit: boolean; unwrittenId: string | null }
interface DraftReview { active: (reopeningFile: boolean) => boolean; validate?: (view: DraftView) => void | ListedSave }
type Checkout = { kind: 'open_note'; file_id: string } | { kind: 'open_draft'; draft_id: string } | { kind: 'create_draft'; path: string; content?: string }

function belongsToDraft(draft: Draft, pending: SaveIntent) {
  return pending && pending.state === 'prepared' && typeof pending.operation_id === 'string' && !!pending.operation_id.trim()
    && (pending.error === null || typeof pending.error === 'string')
    && pending.draft_id === draft.id && pending.file_id === draft.file_id && pending.path === draft.path
    && pending.expected === draft.base_hash && Number.isSafeInteger(pending.generation)
    && pending.generation > draft.saved_generation && pending.generation <= draft.generation
    && typeof pending.content === 'string'
    && (pending.generation !== draft.generation || pending.content === draft.content)
}

// Mirrors mobile_drafts::EMPTY_CANVAS when CreateDraft omits content.
const emptyCanvas = '{\n  "nodes": [],\n  "edges": []\n}\n'

function requireFreshDraft(view: DraftView, previous: Capture | null, path: string, content: string) {
  const draft = view?.draft
  if (!draft || typeof draft.id !== 'string' || !draft.id.trim() || draft.id === previous?.id
    || typeof draft.edit_session !== 'string' || !draft.edit_session.trim() || draft.edit_session === previous?.session
    || draft.path !== path || draft.content !== content || draft.file_id !== null || draft.base_hash !== ''
    || draft.generation !== 1 || draft.saved_generation !== 0 || view.current !== null || view.current_error !== null
    || view.pending_save !== null || view.pending_mutation !== null || view.pending_image != null) {
    throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
  }
}

function requireCheckout(target: Checkout, view: DraftView, previous: Capture | null) {
  if (target.kind === 'create_draft') {
    return requireFreshDraft(view, previous, target.path, target.content ?? (/\.canvas$/i.test(target.path) ? emptyCanvas : ''))
  }
  const { draft, pending_save } = view
  // A recovered dirty draft can have an older path and base hash than the file on disk.
  if (!draft || typeof draft.id !== 'string' || !draft.id.trim()
    || (draft.file_id !== null && (typeof draft.file_id !== 'string' || !draft.file_id.trim()))
    || (target.kind === 'open_note' && draft.file_id !== target.file_id)
    || (target.kind === 'open_draft' && draft.id !== target.draft_id)
    || typeof draft.edit_session !== 'string' || !draft.edit_session.trim()
    || typeof draft.path !== 'string' || !draft.path.trim() || typeof draft.base_hash !== 'string'
    || typeof draft.content !== 'string' || !Number.isSafeInteger(draft.generation)
    || !Number.isSafeInteger(draft.saved_generation) || draft.saved_generation < 0
    || draft.saved_generation > draft.generation) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
  // Native checkout explicitly reports null for absent operations. As with
  // draft_status, only offer save decisions when no other review is pending.
  if (pending_save !== null && (!belongsToDraft(draft, pending_save)
    || view.pending_image !== null || view.pending_mutation !== null)) {
    throw Error('MOBILE_SAVE_NOT_CONFIRMED')
  }
  if (view.pending_image != null && view.pending_mutation !== null) throw Error('MOBILE_IMAGE_NOT_CONFIRMED')
}

export function createNoteSession(rpc: NativeRequest = mobileRequest) {
  const state = reactive({
    view: null as DraftView | null, content: '', generation: 0, persistedGeneration: 0, savedGeneration: 0,
    loading: false, saving: false, checkingSave: false, persisting: false, composing: false, error: '',
    errorFromDraft: false, saveStoppedBeforeWrite: false,
    savedVersionChanged: false, lastSaveConfirmed: false,
    pendingSave: null as SaveIntent | null, firstSaveConflict: false, saveReviewNeedsCheck: false, unknownSave: false, saveRefreshError: null as SaveRefreshFailure | null,
  })
  // A new checkout owns a fresh editor even if the host reuses its draft keys.
  const epoch = ref(0)
  // Only a new checkout can restore save decisions after the host replaces a session.
  let retiredSaveEpoch: number | null = null
  // Only path metadata survives closing a copy dialog. A new checkout starts a new review.
  const copyPaths = new Map<string, 'occupied' | 'unknown'>()
  let lastCopyPath = ''
  function resetCopyPaths() {
    copyPaths.clear()
    lastCopyPath = ''
  }
  let navigation = 0, disposed = false
  let feedback = 0
  // Keep the clicked version until a lost prepare response is reconciled, even after later edits.
  let unconfirmedPrepare: SavePayload | null = null
  // A commit receipt confirms the click. Keep it across failed status reads
  // until the editor can verify the saved base and install the updated view.
  let confirmedSave: SavePayload | null = null
  // Keep a settled cancellation or rejection across status reads and renewed
  // leases on the same draft. A stale prepared row cannot reopen the action.
  let unwrittenSaveId: string | null = null
  let firstFileId: string | null = null
  // A draft write can see the saved base before the original save response
  // arrives. Do not settle that operation or accept its old base again.
  let pendingBaseAdvanced = false
  function resetSaveReceipt() { confirmedSave = null; firstFileId = null; pendingBaseAdvanced = false }
  function confirmSave(frozen: SavePayload) {
    state.firstSaveConflict = false
    confirmedSave = frozen
    state.savedGeneration = frozen.generation
  }
  async function requireFirstFile(draft: Draft) {
    // A lost prepare alone cannot establish a file or its saved revision.
    const frozen = confirmedSave ?? state.pendingSave
    if (!frozen || frozen.file_id !== null || frozen.expected !== '' || frozen.generation < 1
      || frozen.draft_id !== draft.id || frozen.path !== draft.path
      || (frozen.generation === draft.generation && frozen.content !== draft.content)
      || frozen.generation !== draft.saved_generation
      || frozen.generation > draft.generation || typeof draft.file_id !== 'string' || !draft.file_id.trim()
      || (firstFileId !== null && firstFileId !== draft.file_id)
      || draft.base_hash !== await contentHash(frozen.content)) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
    return frozen.content
  }
  async function firstSaveStatus(result: DraftView) {
    const invalid = 'MOBILE_EDITOR_CONTENT_CHANGED'
    const draft = { ...result.draft }
    if ((draft.saved_generation > 0 || state.pendingSave || unconfirmedPrepare || unwrittenSaveId !== null)
      && (result.pending_image !== null || result.pending_mutation !== null)) throw Error(invalid)
    if (draft.saved_generation === 0) {
      if (firstFileId !== null || draft.file_id !== null || draft.base_hash !== ''
        || result.current !== null || result.current_error !== null) throw Error(invalid)
      // A later edit can still belong to a newly prepared action. Keep the
      // validated draft and its operation independent of the RPC response.
      return { ...result, draft, pending_save: result.pending_save && { ...result.pending_save } }
    }
    // The saved base belongs to the click. The file on disk can already
    // have a newer revision, and live input may have advanced again.
    const snapshot = { ...result, draft, current: result.current && { ...result.current } }
    if (snapshot.pending_save !== null || (snapshot.current && snapshot.current.path !== draft.path)) throw Error(invalid)
    const text = await requireFirstFile(draft)
    await requireExistingFile(snapshot, text)
    return snapshot
  }
  // The last acknowledged draft can differ from both the open view and live input.
  let persistedContent = ''
  type PendingImageStatus = { operationId: string; generation: number; reason: string; rescuePaths: Set<string> }
  let imageAwaitingStatus: PendingImageStatus | null = null
  function rememberDraft(generation: number, content: string) {
    state.persistedGeneration = generation
    persistedContent = content
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let tail: Promise<unknown> = Promise.resolve()
  function enqueue<T>(action: () => Promise<T>): Promise<T> {
    const result = tail.then(action)
    tail = result.catch(() => undefined)
    return result
  }
  function capture(): Capture | null {
    const draft = state.view?.draft
    return draft ? { epoch: epoch.value, id: draft.id, session: draft.edit_session, path: draft.path, generation: state.generation, content: state.content } : null
  }
  function current(c: Capture): boolean {
    const view = state.view
    return !disposed && Boolean(view && c.epoch === epoch.value && c.id === view.draft.id && c.session === view.draft.edit_session)
  }
  // A draft receipt confirms the captured edit only. Navigation can outlive that edit.
  function requireUnchanged(c: Capture | null) {
    if (state.composing) throw new Error('INPUT_COMPOSITION_ACTIVE')
    if (!c && !state.view) return
    if (!c || !current(c) || state.generation !== c.generation || state.content !== c.content) {
      throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
  }
  function clearError() { reportError('') }
  function reportError(code: string) { state.errorFromDraft = false; state.error = code; feedback++ }
  function recordSaveConflict(code: string) {
    // A successful draft write cannot resolve a collision at the file path.
    if (code === 'REVISION_CONFLICT' && state.view?.draft.file_id === null && state.savedGeneration === 0) {
      state.firstSaveConflict = true
    }
  }
  function fail(c: Capture, error: unknown) { if (current(c)) reportError(errorCode(error)) }
  function stopTimer() { if (timer) { clearTimeout(timer); timer = undefined } }
  function applyView(response: DraftView) {
    const view = { ...response, draft: { ...response.draft }, pending_save: response.pending_save && { ...response.pending_save } }
    resetCopyPaths()
    epoch.value++
    state.saveStoppedBeforeWrite = false
    state.firstSaveConflict = false
    resetSaveReceipt()
    unconfirmedPrepare = null
    state.savedVersionChanged = false
    state.lastSaveConfirmed = false
    if (view.draft.id !== state.view?.draft.id || view.pending_save) unwrittenSaveId = null
    state.view = view; state.content = view.draft.content; state.generation = view.draft.generation
    imageAwaitingStatus = null
    rememberDraft(view.draft.generation, view.draft.content)
    state.savedGeneration = view.draft.saved_generation
    state.pendingSave = view.pending_save; state.unknownSave = Boolean(view.pending_save)
    state.saveReviewNeedsCheck = false
    state.saveRefreshError = null
    clearError(); state.composing = false
  }
  function checkSaveOwnership(c: Capture, error: unknown) {
    if (current(c) && state.pendingSave && ['DRAFT_SESSION_CHANGED', 'DRAFT_NOT_FOUND', 'MOBILE_EDITOR_CONTENT_CHANGED'].includes(errorCode(error))) {
      state.saveReviewNeedsCheck = true
    }
  }
  async function checkPersistedBase(c: Capture, draft: Draft, result: Draft) {
    const invalid = 'MOBILE_EDITOR_CONTENT_CHANGED'
    if (!confirmedSave && !pendingBaseAdvanced && result.saved_generation === state.savedGeneration) {
      if (result.base_hash !== draft.base_hash) throw Error(invalid)
      return
    }
    const original = confirmedSave ?? state.pendingSave
    if (!original || original.file_id !== draft.file_id || original.draft_id !== c.id || original.path !== c.path
      || original.expected !== draft.base_hash || original.generation !== result.saved_generation
      || original.generation > c.generation || (original.generation === c.generation && original.content !== c.content)
      || result.base_hash !== await contentHash(original.content)) throw Error(invalid)
    if (current(c) && !confirmedSave) {
      pendingBaseAdvanced = true
      state.saveReviewNeedsCheck = true
    }
  }
  async function persist(c: Capture, owner: number) {
    if (!current(c)) throw new Error('DRAFT_SESSION_CHANGED')
    // Applying an image already wrote this generation. A background flush must
    // never replace the independent status check with a second draft write.
    if (imageAwaitingStatus && c.generation === imageAwaitingStatus.generation) throw new ImageStatusPending(imageAwaitingStatus.reason)
    const draft = state.view!.draft, fileId = draft.file_id
    state.persisting = true
    try {
      // A status read ahead of this flush may have retired the session. Keep
      // unsaved input in the editor until an explicit rescue copy succeeds.
      if (retiredSaveEpoch === c.epoch) throw Error('DRAFT_SESSION_CHANGED')
      const result = { ...await rpc<Draft>({
        kind: 'persist_draft', draft_id: c.id, edit_session: c.session, generation: c.generation, content: c.content,
      }) }
      if (result.id !== c.id || result.edit_session !== c.session || result.path !== c.path
        || (fileId !== null && result.file_id !== fileId)
        || result.generation !== c.generation || result.content !== c.content) {
        throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
      }
      if (fileId === null) {
        if (result.file_id !== null) {
          await requireFirstFile(result)
          if (current(c)) {
            firstFileId = result.file_id
            // A draft receipt binds the new file but cannot settle a lost apply.
            if (state.pendingSave) state.saveReviewNeedsCheck = true
          }
        } else if (firstFileId !== null || confirmedSave || result.saved_generation !== 0 || result.base_hash !== '') {
          throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
        }
      } else await checkPersistedBase(c, draft, result)
      if (current(c)) {
        if (c.generation >= state.persistedGeneration) rememberDraft(c.generation, c.content)
        // A later draft receipt can clear a draft error, but cannot finish a stopped Save.
        if (state.error && (feedback === owner || state.errorFromDraft)) clearError()
      }
    } catch (error) {
      checkSaveOwnership(c, error)
      if (current(c) && (feedback === owner || state.errorFromDraft || !state.error)) {
        reportError(errorCode(error))
        state.errorFromDraft = true
      }
      throw error
    } finally { if (current(c)) state.persisting = false }
  }
  function schedule() {
    stopTimer()
    if (state.composing) return
    timer = setTimeout(() => { timer = undefined; void flush().catch(() => undefined) }, 300)
  }
  function edit(content: string) {
    if (!state.view || disposed || content === state.content) return
    state.content = content; state.generation++; clearError(); schedule()
  }
  let pendingFlush: { capture: Capture; result: Promise<void>; tail: Promise<unknown> } | undefined
  function matchingFlush(c: Capture) {
    const pending = pendingFlush
    if (pending && pending.tail === tail && current(pending.capture)
      && pending.capture.path === c.path && pending.capture.generation === c.generation
      && pending.capture.content === c.content) return pending
  }
  async function trackFlush(capture: Capture, result: Promise<void>, completion = result) {
    const pending = { capture, result, tail }
    pendingFlush = pending
    try { await completion }
    finally { if (pendingFlush === pending) pendingFlush = undefined }
  }
  async function flush() {
    stopTimer()
    if (state.composing) throw new Error('INPUT_COMPOSITION_ACTIVE')
    const c = capture()
    if (!c) return
    const pending = matchingFlush(c)
    if (pending) {
      // Stay behind any Save already queued, but report only the draft receipt.
      await pending.tail
      if (!current(c)) throw Error('DRAFT_SESSION_CHANGED')
      return pending.result
    }
    const owner = feedback
    const result = enqueue(async () => {
      if (current(c) && c.generation <= state.persistedGeneration) return
      await persist(c, owner)
    })
    return trackFlush(c, result)
  }
  async function verifyCheckoutFile(response: DraftView, listed?: ListedSave) {
    const draft = { ...response.draft }, doc = response.current && { ...response.current }
    const view = { ...response, draft, current: doc, pending_save: response.pending_save && { ...response.pending_save } }
    const invalid = 'MOBILE_SAVE_NOT_CONFIRMED'
    // A later clean save has its own base. Never hash newer unsaved input as the saved revision.
    if (draft.saved_generation === draft.generation && draft.base_hash !== await contentHash(draft.content)) {
      throw Error(invalid)
    }
    if (listed?.firstCommit && doc && doc.path === draft.path && view.current_error === null
      && typeof doc.file_id === 'string' && doc.file_id.trim() && doc.file_id !== draft.file_id) {
      // The first receipt had no file ID. Keep the bound draft for rescue,
      // but never install the replacement's text as the original's preview.
      view.current = null
      view.current_error = 'FILE_IDENTITY_CHANGED'
    } else {
      try { await requireExistingFile(view) }
      catch {
        if (listed) throw Error(invalid)
        // A draft or new edit session cannot verify the file. Keep the edits and
        // prepared save, but do not offer either decision on a disputed file.
        if (doc && typeof doc.file_id === 'string' && doc.file_id.trim() && doc.file_id !== draft.file_id) {
          view.current_error = 'FILE_IDENTITY_CHANGED'
        }
        view.current = null
        return { view, saveRejection: null, needsCheck: true }
      }
    }
    return { view, saveRejection: listed?.saveRejection ?? null }
  }
  async function verifyReopenedFirstSave(previous: Capture, response: DraftView, active: () => boolean) {
    const invalid = 'MOBILE_EDITOR_CONTENT_CHANGED'
    const receipt = confirmedSave, pending = state.pendingSave
    const original = receipt ?? pending ?? unconfirmedPrepare
    const next = { ...response.draft }
    const view = { ...response, draft: next, current: response.current && { ...response.current },
      pending_save: response.pending_save && { ...response.pending_save } }
    // A new file has no prior ID to check. Require the original draft, the
    // clicked base and the full text acknowledged by flush, even on open_note.
    if (original && (original.file_id !== null || original.expected !== '' || original.draft_id !== previous.id
      || original.path !== previous.path || (next.generation === original.generation && next.content !== original.content))) {
      throw Error(invalid)
    }
    if (next.id !== previous.id || next.path !== previous.path
      || next.edit_session === previous.session || next.generation !== previous.generation
      || next.content !== previous.content
      || view.pending_image !== null || view.pending_mutation !== null) throw Error(invalid)
    if (next.file_id === null) {
      if (receipt || firstFileId !== null || next.saved_generation !== 0 || next.base_hash !== ''
        || view.current !== null || view.current_error !== null) throw Error(invalid)
      if (view.pending_save !== null) {
        if (!matchesPending(next, view.pending_save)) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
        return { view, saveRejection: null }
      }
      // A lost prepare never sent apply. With no operation to recover the
      // exact unfiled draft is still dirty. Never infer a commit from absence.
      if (!pending) {
        const reason = state.firstSaveConflict ? 'REVISION_CONFLICT' : state.saveRefreshError?.reason
        return { view, saveRejection: reason || null }
      }
      if (!active()) return
      requireUnchanged(previous)
      const frozen = { ...pending }
      const observed = await rpc<SaveIntent>({ kind: 'observe_save', operation_id: frozen.operation_id })
      requireSaveReceipt(observed, frozen, ['rejected', 'cancelled'], frozen.operation_id)
      if (pending !== state.pendingSave || confirmedSave || firstFileId !== null) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
      return { view, saveRejection: unwrittenSaveReason(observed, frozen.error), unwrittenId: frozen.operation_id }
    }
    if ((!receipt && !pending) || view.pending_save !== null) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
    const text = await requireFirstFile(next)
    await requireExistingFile(view, text)
    if (pending) {
      if (!active()) return
      requireUnchanged(previous)
      if (pending !== state.pendingSave) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
      const observed = await rpc<SaveIntent>({ kind: 'observe_save', operation_id: pending.operation_id })
      requireSaveReceipt(observed, pending, ['committed'], pending.operation_id)
    }
    if (receipt !== confirmedSave || pending !== state.pendingSave) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
    if (firstFileId !== null && next.file_id !== firstFileId) throw Error(invalid)
    return { view, saveRejection: null }
  }
  async function verifyReopenedSave(previous: Capture, response: DraftView, target: Checkout, active: () => boolean) {
    const invalid = 'MOBILE_EDITOR_CONTENT_CHANGED'
    const receipt = confirmedSave, pending = state.pendingSave
    const original = receipt ?? pending
    const next = { ...response.draft }, doc = response.current && { ...response.current }
    const view = { ...response, draft: next, current: doc }
    if (!original || original.file_id === null || original.draft_id !== previous.id || original.path !== previous.path
      || original.expected !== state.view?.draft.base_hash || next.id !== previous.id || next.file_id !== original.file_id
      || next.edit_session === previous.session || next.saved_generation !== original.generation
      || next.generation < previous.generation || view.pending_save !== null || view.pending_image !== null || view.pending_mutation !== null) throw Error(invalid)

    // open_note can reload the disk version after a clean save, including a move.
    // open_draft only rotates the lease. Neither may replace a later draft edit.
    const reload = target.kind === 'open_note' && previous.generation === original.generation
      && next.generation === original.generation && (next.content !== original.content || next.path !== original.path)
    if (reload) {
      if (!doc || doc.path !== next.path || doc.content !== next.content || doc.hash !== next.base_hash) throw Error(invalid)
      await requireExistingFile(view)
      // A newer file alone cannot confirm that the original save succeeded.
      if (!receipt && pending) {
        if (!active()) return
        requireUnchanged(previous)
        const observed = await rpc<SaveIntent>({ kind: 'observe_save', operation_id: pending.operation_id })
        requireSaveReceipt(observed, pending, ['committed'], pending.operation_id)
      }
    } else {
      if (next.path !== previous.path || (next.generation === previous.generation && next.content !== previous.content)
        || next.base_hash !== await contentHash(original.content)) throw Error(invalid)
      await requireExistingFile(view, original.content)
    }
    if (receipt !== confirmedSave || pending !== state.pendingSave) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
    return { view, saveRejection: null }
  }
  async function verifyReopenedUnwritten(previous: Capture, response: DraftView) {
    // Native checkout rotates the lease without reloading a dirty file.
    // The draft must still match the edit flushed before navigation.
    const next = { ...response.draft }
    const view = { ...response, draft: next, current: response.current && { ...response.current },
      pending_save: response.pending_save && { ...response.pending_save } }
    if (!matchesPending(next, view.pending_save)) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
    if (next.edit_session === previous.session || next.generation !== previous.generation
      || next.content !== previous.content || next.saved_generation !== state.savedGeneration
      || next.base_hash !== state.view?.draft.base_hash || view.pending_image !== null || view.pending_mutation !== null) {
      throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
    const saveRejection = state.saveRefreshError?.reason || null
    await requireExistingFile(view)
    return { view, saveRejection }
  }
  function requireReopenedDraft(previous: Capture | null, view: DraftView, target: Checkout, currentRequest: () => boolean) {
    const active = state.view?.draft, next = view.draft
    if (!previous || !active) return
    // Save IDs are unique across drafts. A different file can have its own
    // pending save, but cannot take over this draft's operation.
    const incoming = view.pending_save
    if (next.id !== previous.id && incoming && (incoming.operation_id === state.pendingSave?.operation_id
      || incoming.operation_id === unwrittenSaveId)) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
    if (active.file_id === null) {
      if (!confirmedSave && !state.pendingSave && !unconfirmedPrepare && unwrittenSaveId === null
        && !state.firstSaveConflict && !state.saveRefreshError) return
      if (next.id !== previous.id && next.path !== previous.path
        && (firstFileId === null || next.file_id !== firstFileId)) return
      if (state.pendingSave) state.saveReviewNeedsCheck = true
      return verifyReopenedFirstSave(previous, view, currentRequest)
    }
    if (next.id !== previous.id && next.file_id !== active.file_id) return
    if (confirmedSave || pendingBaseAdvanced || (state.pendingSave && next.saved_generation === state.pendingSave.generation)) {
      return verifyReopenedSave(previous, view, target, currentRequest)
    }
    // A clean note can legitimately reload newer disk content at the same generation.
    // A dirty checkout must retain the draft that flush just acknowledged.
    if (previous.generation === state.savedGeneration && !state.pendingSave && !state.unknownSave) return
    if (next.id !== previous.id || next.file_id !== active.file_id || next.path !== previous.path
      || next.generation < previous.generation || next.saved_generation < state.savedGeneration
      || (next.saved_generation !== state.savedGeneration && next.saved_generation !== state.pendingSave?.generation)
      || (next.generation === previous.generation && next.content !== previous.content)
      || (next.saved_generation === active.saved_generation && next.base_hash !== active.base_hash)) {
      throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
    if (unwrittenSaveId !== null) return verifyReopenedUnwritten(previous, view)
    if (state.pendingSave || state.unknownSave) {
      // A matching intent alone cannot re-enable retry or cancellation after checkout.
      if (next.edit_session === previous.session) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
      if (!matchesPending(next, view.pending_save)) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
      if (view.pending_save) return verifyCheckoutFile(view)
    }
  }
  async function open(target: Checkout, review?: DraftReview, rescueCopy = false) {
    if (target.kind === 'create_draft') {
      if (disposed || state.loading) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
      const reason = copyPaths.get(target.path)
      if (reason) throw Error(reason === 'occupied' ? 'DRAFT_PATH_IN_USE' : 'MOBILE_HOST_INTERRUPTED')
    }
    let copySent = false
    const request = ++navigation, previous = capture(), owner = feedback
    const imageStatus = imageAwaitingStatus
    let imageRescue: PendingImageStatus | null = null
    function rememberCopy(reason: 'occupied' | 'unknown') {
      if (!copySent || target.kind !== 'create_draft' || !previous || !current(previous)) return
      copyPaths.set(target.path, reason)
      if (reason === 'unknown' && imageRescue && imageRescue === imageAwaitingStatus) {
        imageRescue.rescuePaths.add(target.path)
      }
      lastCopyPath = target.path
    }
    let reopeningFile = false
    const currentRequest = () => !disposed && request === navigation && (!review || review.active(reopeningFile))
    state.loading = true
    try {
      try { await flush() } catch (error) {
        // Only an explicit rescue copy may preserve RAM input after losing the original lease.
        if (!rescueCopy || target.kind !== 'create_draft' || target.content === undefined
          || !['DRAFT_SESSION_CHANGED', 'DRAFT_NOT_FOUND'].includes(errorCode(error))) throw error
        if (error instanceof ImageStatusPending) {
          if (!imageStatus || imageStatus.generation !== previous?.generation) throw new ImageStatusPending('MOBILE_IMAGE_NOT_CONFIRMED')
          imageRescue = imageStatus
        }
      }
      const view = await enqueue(async () => {
        if (!currentRequest()) return
        requireUnchanged(previous)
        // Native checkout rotates the edit session before the returned view is validated.
        // A rejected or interrupted reopen must not leave the old save controls armed.
        const fileId = state.view?.draft.file_id ?? firstFileId
        if (state.pendingSave && ((target.kind === 'open_note' && (fileId === null || target.file_id === fileId))
          || (target.kind === 'open_draft' && target.draft_id === previous?.id))) {
          state.saveReviewNeedsCheck = true
        }
        if (imageRescue && imageRescue !== imageAwaitingStatus) throw new ImageStatusPending('MOBILE_IMAGE_NOT_CONFIRMED')
        copySent = rescueCopy
        reopeningFile = target.kind === 'open_note' && !!fileId && target.file_id === fileId
        return rpc<DraftView>({ ...target })
      })
      // A first save can assign the file before the editor receives its ID.
      // Continue validation only for the original draft, never for a path match alone.
      if (view && target.kind === 'open_note' && typeof target.file_id === 'string' && target.file_id.trim()
        && previous && current(previous)
        && state.view?.draft.file_id === null && firstFileId === null && (confirmedSave || state.pendingSave)
        && view.draft?.id === previous.id && view.draft.path === previous.path
        && view.draft.file_id === target.file_id) {
        reopeningFile = true
      }
      if (currentRequest()) {
        if (!view) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
        requireUnchanged(previous)
        const listed = review?.validate?.(view)
        requireCheckout(target, view, previous)
        let rejection = listed ? listed.saveRejection : null
        const reopened = previous && target.kind !== 'create_draft' && requireReopenedDraft(previous, view, target, currentRequest)
        // File-tree checkout can return a prepared save even without a prior session
        // for this file. Verify it before allowing either retry or cancellation.
        const treeSave = target.kind === 'open_note' && view.pending_save
        const recoveredSave = target.kind === 'open_draft' && review?.validate && view.pending_save
        const verification = reopened || (view.draft.file_id !== null && (treeSave || (!previous && (listed || recoveredSave)))
          ? verifyCheckoutFile(view, listed || undefined)
          : undefined)
        if (verification) {
          const verified: { view: DraftView; saveRejection: string | null; unwrittenId?: string; needsCheck?: boolean } | undefined = await verification
          if (!verified || !currentRequest()) return
          requireUnchanged(previous)
          applyView(verified.view)
          if (verified.needsCheck) state.saveReviewNeedsCheck = true
          if (verified.unwrittenId) unwrittenSaveId = verified.unwrittenId
          rejection = verified.saveRejection
          const { current, draft } = verified.view
          state.savedVersionChanged = current !== null && current.hash !== draft.base_hash
        } else applyView(view)
        if (listed) unwrittenSaveId = listed.unwrittenId
        if (rejection) {
          recordSaveConflict(rejection)
          reportError(rejection)
        }
      } else rememberCopy('unknown')
    } catch (error) {
      // Keep the dialog rejection, without duplicating it in editor feedback.
      if (error instanceof ImageStatusPending) throw error
      // A native draft may exist even if its receipt was lost or failed validation.
      const code = errorCode(error)
      if (code === 'DRAFT_PATH_IN_USE') rememberCopy('occupied')
      else if (!['FILE_ALREADY_EXISTS', 'MOBILE_NOTE_PATH_INVALID', 'MOBILE_DRAFT_INVALID',
        'UNSAFE_PATH', 'DISK_FULL'].includes(code)) rememberCopy('unknown')
      if (currentRequest() && (feedback === owner || !state.error)) reportError(errorCode(error))
      throw error
    } finally { if (!disposed && request === navigation) state.loading = false }
  }
  function matchesPending(draft: Draft, pending: SaveIntent | null) {
    const original = state.pendingSave
    if (pending === null) {
      // A definite rejection may remove the intent without advancing the saved version.
      return !original || !state.unknownSave || draft.saved_generation === original.generation
    }
    if (!belongsToDraft(draft, pending) || pending.operation_id === unwrittenSaveId) return false
    // A lost prepare response can leave the editor without an operation ID.
    if (!original) return state.unknownSave && !!unconfirmedPrepare && matchesSave(pending, unconfirmedPrepare)
    return pending.operation_id === original.operation_id && matchesSave(pending, original)
  }
  async function requireExistingFile(view: DraftView, savedText?: string) {
    const invalid = 'MOBILE_EDITOR_CONTENT_CHANGED'
    const { draft, current: doc } = view
    if (!/^[a-f0-9]{64}$/.test(draft.base_hash)) throw Error(invalid)
    if (doc === null) {
      if (view.current_error !== 'FILE_NOT_FOUND') throw Error(invalid)
      return
    }
    // A moved original is still readable, but the editor blocks saving to its old path.
    if (typeof doc?.path !== 'string' || !doc.path.trim() || view.current_error !== null) throw Error(invalid)
    requireLinkTarget(doc, doc.path)
    if (doc.file_id !== draft.file_id) throw Error(invalid)
    if (savedText !== undefined && doc.hash === draft.base_hash) {
      if (doc.content !== savedText) throw Error(invalid)
    } else if (doc.hash !== await contentHash(doc.content)) throw Error(invalid)
  }
  async function checkMissingSave(c: Capture, view: DraftView) {
    const invalid = 'MOBILE_EDITOR_CONTENT_CHANGED'
    const pending = state.pendingSave, { draft, current: doc } = view
    if (!state.checkingSave || !state.unknownSave || !pending || !belongsToDraft(draft, pending)
      || view.pending_save !== null || view.pending_image !== null || view.pending_mutation !== null
      || draft.saved_generation !== state.savedGeneration || draft.file_id !== state.view?.draft.file_id
      || draft.base_hash !== state.view?.draft.base_hash || firstFileId !== null || confirmedSave) throw Error(invalid)
    // The prepared row can disappear without a commit. Validate the original
    // file separately from the operation, even if its path has been reused.
    state.saveReviewNeedsCheck = true
    const frozen = { ...pending }, owner = feedback
    if (draft.file_id === null) {
      if (draft.saved_generation !== 0 || draft.base_hash !== '' || doc !== null || view.current_error !== null) {
        throw Error(invalid)
      }
    } else {
      await requireExistingFile(view)
      if (!current(c)) return
      if (pending !== state.pendingSave) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
    }
    const receipt = await rpc<SaveIntent>({ kind: 'observe_save', operation_id: frozen.operation_id })
    if (!current(c)) return
    requireSaveReceipt(receipt, frozen, ['rejected', 'cancelled'], frozen.operation_id)
    if (pending !== state.pendingSave) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
    const reason = unwrittenSaveReason(receipt, frozen.error)
    unwrittenSaveId = frozen.operation_id
    if (reason) {
      recordSaveConflict(reason)
      if (feedback === owner || !state.error) reportError(reason)
    }
  }
  async function refresh(c: Capture, source: 'status' | 'image' | 'cancel-image' = 'status', imageActive?: () => boolean) {
    // An image review can change even if the draft and edit session stay the same.
    if (imageActive && (!current(c) || !imageActive())) return
    const reviewingSave = source === 'status' && (state.pendingSave !== null || state.unknownSave)
    if (reviewingSave && retiredSaveEpoch === c.epoch) throw Error('DRAFT_SESSION_CHANGED')
    function retireSaveReview() {
      retiredSaveEpoch = c.epoch
      state.saveReviewNeedsCheck = true
    }
    let result: DraftView
    try {
      result = await rpc<DraftView>({ kind: 'draft_status', draft_id: c.id })
    } catch (error) {
      if (reviewingSave && current(c) && errorCode(error) === 'DRAFT_SESSION_CHANGED') retireSaveReview()
      throw error
    }
    if (!current(c) || (imageActive && !imageActive())) return
    const draft = result?.draft, fileId = state.view?.draft.file_id
    // A malformed or unrelated reply cannot establish loss of our edit session.
    if (source === 'image' && (!draft || draft.id !== c.id || draft.path !== c.path || draft.file_id !== fileId
      || typeof draft.edit_session !== 'string' || !draft.edit_session.trim())) throw new Error('MOBILE_IMAGE_NOT_CONFIRMED')
    if (!draft || draft.edit_session !== c.session) {
      if (reviewingSave && draft?.id === c.id && draft.path === c.path && draft.file_id === fileId
        && typeof draft.edit_session === 'string' && draft.edit_session.trim()) retireSaveReview()
      throw new Error('DRAFT_SESSION_CHANGED')
    }
    // A status read may confirm the captured text, never typing that happened during the read.
    const matchesText = draft.generation === state.persistedGeneration
      ? draft.content === persistedContent
      : draft.generation > state.persistedGeneration && draft.generation === c.generation && draft.content === c.content
    if (draft.id !== c.id || draft.path !== c.path || (fileId !== null && draft.file_id !== fileId)
      || !matchesText || (source === 'image' && draft.generation !== c.generation)
      || !Number.isSafeInteger(draft.saved_generation)
      || (pendingBaseAdvanced && draft.saved_generation !== state.pendingSave?.generation)
      || (draft.saved_generation !== state.savedGeneration && draft.saved_generation !== state.pendingSave?.generation)
      || draft.saved_generation < state.savedGeneration || draft.saved_generation > draft.generation) {
      throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
    const pending = state.pendingSave, receipt = confirmedSave
    const original = receipt ?? pending
    if (source === 'status' && fileId !== null && original && (receipt || draft.saved_generation === original.generation)) {
      // The draft and the file may have changed independently of the saved click.
      if (pending) state.saveReviewNeedsCheck = true
      result = { ...result, draft: { ...draft }, current: result.current && { ...result.current } }
      const frozen = { ...original }
      if (result.pending_save !== null || result.pending_image !== null || result.pending_mutation !== null
        || frozen.draft_id !== c.id || frozen.path !== c.path || frozen.file_id !== fileId
        || frozen.expected !== state.view?.draft.base_hash || draft.saved_generation !== frozen.generation
        || (receipt ? frozen.generation !== state.savedGeneration : frozen.generation <= state.savedGeneration)
        || (draft.generation === frozen.generation && draft.content !== frozen.content)
        || draft.base_hash !== await contentHash(frozen.content)) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
      if (!current(c)) return
      await requireExistingFile(result, frozen.content)
      if (!current(c)) return
      if (pending !== state.pendingSave || receipt !== confirmedSave) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
    } else if (!matchesPending(draft, result.pending_save)) {
      if (source !== 'status') throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
      result = { ...result, draft: { ...draft }, current: result.current && { ...result.current } }
      await checkMissingSave(c, result)
      if (!current(c)) return
    } else if (source === 'status' && fileId !== null) {
      // Without a commit the draft must keep its original base. Even after
      // cancellation or rejection, check the file independently on each read
      // so another file at the old path cannot become the next save target.
      if (pending) state.saveReviewNeedsCheck = true
      if (draft.base_hash !== state.view?.draft.base_hash || draft.saved_generation !== state.savedGeneration
        || result.pending_image !== null || result.pending_mutation !== null) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
      result = { ...result, draft: { ...draft }, pending_save: result.pending_save && { ...result.pending_save },
        current: result.current && { ...result.current } }
      await requireExistingFile(result)
      if (!current(c)) return
      if (pending !== state.pendingSave || !matchesPending(result.draft, result.pending_save)) {
        throw Error('MOBILE_SAVE_NOT_CONFIRMED')
      }
    }
    // Image completion never saves the file or changes its identity. A cancellation
    // cannot acknowledge edits that have not received a draft write receipt.
    if (source !== 'status' && (draft.file_id !== fileId || draft.base_hash !== state.view?.draft.base_hash
      || draft.saved_generation !== state.savedGeneration || result.pending_image !== null
      || result.pending_mutation !== null || result.pending_save !== null
      || (source === 'cancel-image' && draft.generation !== state.persistedGeneration))) {
      throw new Error('MOBILE_IMAGE_NOT_CONFIRMED')
    }
    if (source !== 'status') {
      // An image receipt settles only the import. Check the file separately
      // before replacing the comparison shown alongside the editable draft.
      result = { ...result, draft: { ...draft }, current: result.current && { ...result.current } }
      if (fileId === null) {
        if (result.current !== null || result.current_error !== null) throw Error('MOBILE_IMAGE_NOT_CONFIRMED')
      } else {
        await requireExistingFile(result)
        if (!current(c) || (imageActive && !imageActive())) return
      }
    } else if (fileId === null) {
      result = await firstSaveStatus(result)
      if (!current(c)) return
    }
    if (source === 'status') {
      // The file can differ even after a rejection or cancellation. Only the
      // validated saved generation of this click can confirm its operation.
      state.lastSaveConfirmed = !!original && result.pending_save === null
        && result.draft.saved_generation === original.generation
      resetSaveReceipt()
      if (result.pending_save) unwrittenSaveId = null
    }
    state.savedVersionChanged = result.current !== null && result.current.hash !== result.draft.base_hash
    state.view = result
    rememberDraft(result.draft.generation, result.draft.content)
    if (source === 'image') imageAwaitingStatus = null
    if (source !== 'status') return
    unconfirmedPrepare = null
    state.savedGeneration = result.draft.saved_generation
    if (result.draft.file_id !== null || result.pending_save) state.firstSaveConflict = false
    state.pendingSave = result.pending_save; state.unknownSave = Boolean(result.pending_save)
    state.saveReviewNeedsCheck = false
    state.saveRefreshError = null
  }
  // The operation and the subsequent status read have independent outcomes.
  // An RPC error alone cannot tell us whether the host retained a prepared intent.
  async function refreshAfterSave(c: Capture, outcome: SaveRefreshFailure['outcome'], reason = '') {
    try {
      await refresh(c)
    } catch (error) {
      if (current(c)) state.saveRefreshError = { outcome, reason, code: errorCode(error) }
      if (outcome === 'rejected' || outcome === 'cancelled') throw error
    }
  }
  function unavailableSaveTarget() {
    const view = state.view
    if (!view?.draft.file_id) return false
    if (view.current_error === 'FILE_NOT_FOUND' || view.current_error === 'FILE_IDENTITY_CHANGED'
      || state.error === 'FILE_IDENTITY_CHANGED') return true
    const target = view.current
    return target !== null && (target.file_id !== view.draft.file_id || target.path !== view.draft.path)
  }
  function saveBusy() { return state.loading || state.saving || state.checkingSave }
  function saveUnsettled() {
    return saveBusy() || state.unknownSave || Boolean(state.pendingSave || state.saveRefreshError)
  }
  async function save() {
    if (state.composing) throw new Error('INPUT_COMPOSITION_ACTIVE')
    const c = capture()
    if (!c || saveBusy() || state.saveRefreshError) return
    if (state.pendingSave || state.unknownSave) throw new Error('PENDING_SAVE_REQUIRES_REVIEW')
    if (state.view?.pending_mutation) throw Error('OPERATION_RECOVERY_REQUIRED')
    if (unavailableSaveTarget() || (state.generation === state.savedGeneration && state.view?.draft.file_id)) return
    stopTimer(); state.saving = true; clearError()
    state.saveStoppedBeforeWrite = false
    state.lastSaveConfirmed = false
    const owner = feedback
    // Reserve both queue positions before yielding. Share an in-flight write
    // for the clicked edit, never a no-op flush of an already kept draft.
    const pending = c.generation > state.persistedGeneration ? matchingFlush(c) : undefined
    const writing = pending?.result ?? enqueue(() => persist(c, owner))
    const saving = enqueue(async () => {
      let phase: 'persist' | 'prepare' | 'apply' = 'persist'
      try {
        await writing
        const draft = state.view?.draft
        if (!draft || !current(c)) throw new Error('DRAFT_SESSION_CHANGED')
        const frozen = { draft_id: c.id, file_id: draft.file_id, path: c.path, expected: draft.base_hash,
          generation: c.generation, content: c.content }
        phase = 'prepare'
        unconfirmedPrepare = frozen
        const intent = await rpc<SaveIntent>({ kind: 'prepare_save', draft_id: c.id, edit_session: c.session, generation: c.generation })
        requireSaveReceipt(intent, frozen, ['prepared', 'committed'])
        if (!current(c)) return
        if (intent.operation_id === unwrittenSaveId) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
        unwrittenSaveId = null
        state.firstSaveConflict = false
        unconfirmedPrepare = null
        if (intent.state === 'prepared') {
          const id = intent.operation_id
          state.pendingSave = { ...intent }
          if (intent.error !== null) throw new Error('PENDING_SAVE_REQUIRES_REVIEW')
          phase = 'apply'
          const result = await rpc<SaveIntent>({ kind: 'apply_save', operation_id: id })
          requireSaveReceipt(result, frozen, ['committed'], id)
          if (!current(c)) return
        }
        confirmSave(frozen); state.pendingSave = null; state.unknownSave = false
        await refreshAfterSave(c, 'committed')
      } catch (error) {
        if (current(c) && phase === 'persist') state.saveStoppedBeforeWrite = true
        else if (current(c)) {
          const code = errorCode(error)
          if (feedback === owner || !state.error) reportError(code)
          state.unknownSave = !knownRejection.has(code)
          if (!state.unknownSave) unconfirmedPrepare = null
        }
        if (current(c) && phase === 'apply' && knownRejection.has(errorCode(error))) {
          recordSaveConflict(errorCode(error))
          await refreshAfterSave(c, 'unconfirmed', errorCode(error))
        }
        throw error
      } finally { if (current(c)) state.saving = false }
    })
    return trackFlush(c, writing, saving)
  }
  async function checkResult() {
    const c = capture(); if (!c || saveBusy()) return
    // Block overlapping decisions before enqueueing the read, without blocking typing or draft writes.
    state.checkingSave = true
    const owner = feedback
    return enqueue(async () => {
      const recoveringSavedView = state.saveRefreshError
      try {
        if (!current(c)) return
        await refresh(c)
        if (!current(c)) return
        if (recoveringSavedView) {
          if (recoveringSavedView.reason && !state.error && !state.pendingSave) reportError(recoveringSavedView.reason)
        } else if (feedback === owner) clearError()
      } catch (error) {
        checkSaveOwnership(c, error)
        if (current(c) && recoveringSavedView) state.saveRefreshError = { ...recoveringSavedView, code: errorCode(error) }
        else if (feedback === owner || !state.error) fail(c, error)
        throw error
      } finally { state.checkingSave = false }
    })
  }
  function reviewAfterMissingImage(result: DraftView) {
    const view = state.view, { draft, pending_save: save, pending_mutation: mutation } = result
    const invalid = 'MOBILE_IMAGE_NOT_CONFIRMED'
    if (!view || result.pending_image !== null || saveUnsettled() || imageAwaitingStatus
      || draft.id !== view.draft.id || draft.edit_session !== view.draft.edit_session
      || draft.path !== view.draft.path || draft.file_id !== view.draft.file_id || draft.base_hash !== view.draft.base_hash
      || draft.saved_generation !== state.savedGeneration || draft.generation !== state.persistedGeneration
      || draft.content !== persistedContent) throw Error(invalid)
    // Only transfer the pending operation. The status read cannot replace
    // the editor, its undo history or the current file comparison.
    if (save !== null) {
      if (mutation !== null || view.pending_mutation !== null || !belongsToDraft(draft, save)
        || save.operation_id === unwrittenSaveId || retiredSaveEpoch === epoch.value) throw Error(invalid)
      state.saveStoppedBeforeWrite = false
      state.lastSaveConfirmed = false
      state.saveReviewNeedsCheck = true
      state.unknownSave = true
      state.pendingSave = { ...save }
      state.view = { ...view, pending_image: null, pending_save: state.pendingSave }
    } else if (mutation !== null) {
      if (!mutation || !draft.file_id || (view.pending_mutation && view.pending_mutation.operation_id !== mutation.operation_id)) {
        throw Error(invalid)
      }
      const receipt = matchMutation(mutation, {
        ...mutation, file_id: draft.file_id, path: draft.path, expected: draft.base_hash,
      }, ['prepared'])
      state.view = { ...view, pending_image: null, pending_mutation: receipt }
    }
  }
  function beginImageCheck(intent: ImageIntent) {
    const previous = imageAwaitingStatus, c = capture()
    if (!previous || !c || intent.state !== 'committed') return
    // Invalidate even queued creates before observing the import. Only a new
    // draft_status can establish that the original edit session is lost.
    const pending: PendingImageStatus = { ...previous, reason: 'MOBILE_IMAGE_NOT_CONFIRMED', rescuePaths: new Set() }
    imageAwaitingStatus = pending
    if (intent.operation_id !== previous.operationId || intent.draft_id !== c.id || intent.path !== c.path
      || previous.generation !== c.generation || intent.generation + 1 !== c.generation || intent.content_after !== c.content) return
    return () => {
      if (imageAwaitingStatus === pending && current(c) && state.generation === c.generation && state.content === c.content) {
        pending.rescuePaths = previous.rescuePaths
      }
    }
  }
  async function acceptImage(intent: ImageIntent, updateEditor: () => boolean, active?: () => boolean) {
    const c = capture()
    if (!c || c.id !== intent.draft_id || c.path !== intent.path) throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    if (intent.state === 'cancelled') return enqueue(() => refresh(c, 'cancel-image', active))
    if (intent.state !== 'committed') throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    if (state.content !== intent.content_after || state.generation !== intent.generation + 1) {
      if (state.content !== intent.content_before || state.generation !== intent.generation || !updateEditor()) throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
    const inserted = capture()
    if (!inserted || !current(c) || inserted.generation !== intent.generation + 1 || inserted.content !== intent.content_after) {
      throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
    stopTimer()
    const previous = imageAwaitingStatus
    const pending: PendingImageStatus = {
      operationId: intent.operation_id, generation: inserted.generation,
      reason: 'MOBILE_IMAGE_NOT_CONFIRMED', rescuePaths: new Set(),
    }
    imageAwaitingStatus = pending
    await enqueue(async () => {
      try { await refresh(inserted, 'image', active) }
      catch (error) {
        // Only an explicit copy can recover this input after losing the lease.
        // Keep blocking writes to the original, including background flushes.
        const code = errorCode(error)
        if (imageAwaitingStatus === pending && current(inserted) && (!active || active())) {
          const lost = code === 'DRAFT_SESSION_CHANGED' || code === 'DRAFT_NOT_FOUND'
          if (lost) pending.reason = code
          // A transport interruption can preserve a sent copy for fresh comparison,
          // but cannot authorize another create. Discard it on conflicting evidence.
          if ((lost || code === 'MOBILE_HOST_INTERRUPTED') && previous?.operationId === pending.operationId
            && previous.generation === pending.generation) pending.rescuePaths = previous.rescuePaths
        }
        throw error
      }
    })
  }
  async function original(action: 'apply_save' | 'cancel_save') {
    const c = capture(), pending = state.pendingSave
    if (!c || !pending || saveBusy() || state.saveRefreshError || state.saveReviewNeedsCheck
      || (action === 'apply_save' && unavailableSaveTarget())) return
    const frozen = { ...pending }, id = frozen.operation_id
    state.saving = true; clearError()
    const owner = feedback
    return enqueue(async () => {
      let receivedResult = false
      try {
        if (!current(c) || state.saveReviewNeedsCheck || state.pendingSave?.operation_id !== id) return
        const draft = state.view!.draft
        if (frozen.draft_id !== c.id || frozen.path !== c.path || frozen.file_id !== draft.file_id
          || frozen.expected !== draft.base_hash || typeof id !== 'string' || !id.trim()
          || frozen.state !== 'prepared') throw new Error('MOBILE_SAVE_NOT_CONFIRMED')
        let result = await rpc<SaveIntent>({ kind: 'observe_save', operation_id: id })
        requireSaveReceipt(result, frozen, ['prepared', 'committed', 'cancelled', 'rejected'], id)
        if (!current(c)) return
        const persisted = { ...draft, generation: state.persistedGeneration, content: persistedContent }
        if (!matchesPending(persisted, frozen)) throw new Error('MOBILE_SAVE_NOT_CONFIRMED')
        if (result.state === 'prepared') {
          // Review a changed failure before retrying or cancelling the original write.
          if (result.error !== frozen.error) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
          result = await rpc<SaveIntent>({ kind: action, operation_id: id })
          requireSaveReceipt(result, frozen, action === 'apply_save' ? ['committed'] : ['cancelled', 'committed', 'rejected'], id)
          if (!current(c)) return
        }
        if (result.state === 'cancelled' && result.error !== frozen.error) throw Error('MOBILE_SAVE_NOT_CONFIRMED')
        const reason = result.state === 'committed' ? null : unwrittenSaveReason(result, frozen.error)
        receivedResult = true
        state.pendingSave = null
        state.unknownSave = false
        if (result.state === 'committed') confirmSave(frozen)
        else unwrittenSaveId = id
        if (reason) {
          recordSaveConflict(reason)
          await refreshAfterSave(c, 'rejected', reason)
          if (current(c) && (feedback === owner || !state.error)) reportError(reason)
        } else {
          await refreshAfterSave(c, result.state === 'committed' ? 'committed' : 'cancelled')
        }
      } catch (error) {
        if (!receivedResult) {
          if (feedback === owner || !state.error) fail(c, error)
          const code = errorCode(error)
          const rejected = knownRejection.has(code)
          if (current(c)) {
            state.unknownSave = !rejected
            if (code === 'MOBILE_SAVE_NOT_CONFIRMED') state.saveReviewNeedsCheck = true
          }
          if (current(c) && rejected) {
            recordSaveConflict(code)
            await refreshAfterSave(c, 'unconfirmed', code)
          }
        }
        throw error
      }
      finally { if (current(c)) state.saving = false }
    })
  }
  async function close() {
    const previous = capture()
    await flush()
    requireUnchanged(previous)
    clearView()
  }
  function clearView() {
    stopTimer()
    resetCopyPaths()
    resetSaveReceipt()
    unwrittenSaveId = null
    unconfirmedPrepare = null
    state.firstSaveConflict = false
    state.saveStoppedBeforeWrite = false
    state.lastSaveConfirmed = false
    navigation++; epoch.value++; state.loading = false; state.view = null; state.content = ''; persistedContent = ''; clearError()
  }
  function reviewDiscard() {
    const c = capture(), draft = state.view?.draft
    if (!c || !draft) return
    const revision = navigation, saved = state.savedGeneration, base = draft.base_hash, file = draft.file_id
    let consumed = false
    return async (active: () => boolean) => {
      if (consumed) throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
      consumed = true
      function checkReview() {
        requireUnchanged(c)
        if (!active() || navigation !== revision || saveBusy() || state.saveRefreshError
          || state.savedGeneration !== saved || state.view?.draft.base_hash !== base || state.view?.draft.file_id !== file) {
          throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
        }
        if (state.pendingSave || state.unknownSave) throw new Error('PENDING_SAVE_REQUIRES_REVIEW')
      }
      // Serialize with writes already in flight. Do not flush text just to discard it.
      await enqueue(async () => {
        checkReview()
        const status = await rpc<DraftView>({ kind: 'draft_status', draft_id: c.id })
        checkReview()
        const stored = status?.draft
        if (!stored || stored.id !== c.id || stored.edit_session !== c.session || stored.path !== c.path
          || stored.file_id !== file || stored.base_hash !== base || stored.saved_generation !== saved
          || stored.generation !== state.persistedGeneration || stored.content !== persistedContent) {
          throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
        }
        if (status.pending_save !== null) throw new Error('PENDING_SAVE_REQUIRES_REVIEW')
        if (status.pending_image !== null) throw new Error('PENDING_IMAGE_REQUIRES_REVIEW')
        if (status.pending_mutation !== null) throw new Error('OPERATION_RECOVERY_REQUIRED')
        const generation = stored.generation
        const receipt = await rpc<{ discarded: boolean; draft_id: string; edit_session: string; generation: number }>({
          kind: 'discard_draft', draft_id: c.id, edit_session: c.session, generation,
          saved_generation: saved, path: c.path, file_id: file, base_hash: base,
        })
        checkReview()
        if (receipt?.discarded !== true || receipt.draft_id !== c.id || receipt.edit_session !== c.session
          || receipt.generation !== generation) throw new Error('MOBILE_DISCARD_NOT_CONFIRMED')
        clearView()
      })
    }
  }
  function copyContent(c: Capture, path: string) {
    return /\.canvas$/i.test(c.path) ? c.content : rebaseImportedImages(c.content, c.path, path) ?? c.content
  }
  function reviewCopy(path: string) {
    const reason = copyPaths.get(path), c = capture()
    if (!reason || !c || disposed) return
    return { path, reason, content: copyContent(c, path) }
  }
  function canResumeCopy(path: string) {
    return copyPaths.get(path) === 'unknown' && state.view?.draft.path !== path
      && imageAwaitingStatus?.generation === state.generation
      && (imageAwaitingStatus.rescuePaths.has(path)
        || ['DRAFT_SESSION_CHANGED', 'DRAFT_NOT_FOUND'].includes(imageAwaitingStatus.reason))
      && !state.unknownSave && !state.pendingSave && !state.saveRefreshError && !state.view?.pending_mutation
  }
  async function openCheckedCopy(path: string, match: { id: string; sessionHash: string; expected: string }, active: () => boolean) {
    const previous = capture(), pending = imageAwaitingStatus
    if (!previous || disposed || saveBusy() || !canResumeCopy(path) || !active()) return
    const { id, sessionHash, expected } = match
    const content = copyContent(previous, path)
    const request = ++navigation
    const valid = () => !disposed && request === navigation && pending === imageAwaitingStatus && canResumeCopy(path) && active()
    // The inserted image is frozen in RAM. Do not flush to the lost lease or
    // use open_draft, which can reconcile a different revision before checkout.
    state.loading = true
    try {
      await enqueue(async () => {
        if (!valid()) return
        requireUnchanged(previous)
        const view = await rpc<DraftView>({
          kind: 'open_checked_copy', source_draft_id: previous.id, path, expected, copy_id: id, session_hash: sessionHash,
        })
        if (!valid()) return
        requireUnchanged(previous)
        requireFreshDraft(view, previous, path, content)
        if (view.draft.id !== id || view.pending_image !== null || await contentHash(view.draft.edit_session) === sessionHash) {
          throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
        }
        if (!valid()) return
        requireUnchanged(previous)
        applyView(view)
      })
    } finally { if (!disposed && request === navigation) state.loading = false }
  }
  async function copy(path: string, active?: () => boolean) {
    if (disposed || state.loading) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
    const c = capture(); if (!c) return
    if (state.composing) throw new Error('INPUT_COMPOSITION_ACTIVE')
    await open({ kind: 'create_draft', path, content: copyContent(c, path) }, active && { active }, true)
  }
  function dispose() { disposed = true; navigation++; epoch.value++; stopTimer(); resetCopyPaths() }
  return {
    get viewEpoch() { return epoch.value },
    get lastCopyPath() { return lastCopyPath },
    reviewCopy, canResumeCopy, openCheckedCopy,
    state, edit, flush, save, saveBusy, saveUnsettled, unavailableSaveTarget, checkResult, reviewAfterMissingImage, beginImageCheck, acceptImage, close, reviewDiscard, copy, dispose, clearError, reportError,
    openNote: (file_id: string, review?: DraftReview) => open({ kind: 'open_note', file_id }, review),
    openDraft: (draft_id: string, review?: DraftReview) => open({ kind: 'open_draft', draft_id }, review),
    create: (path: string, content?: string, active?: () => boolean) => open({ kind: 'create_draft', path, ...(content === undefined ? {} : { content }) }, active && { active }),
    retryOriginal: () => original('apply_save'), cancelOriginal: () => original('cancel_save'),
    compositionStart: () => { state.composing = true; stopTimer() },
    compositionEnd: () => { state.composing = false; schedule() },
  }
}
