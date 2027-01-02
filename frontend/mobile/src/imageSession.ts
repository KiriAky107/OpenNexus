import { reactive } from 'vue'
import { validateCanvasContent } from '../../src/services/workspaceDocuments'
import { mobileRequest } from './native'
import { errorCode, type createNoteSession } from './noteSession'
import type { Draft, DraftView, ImageIntent, NativeRequest } from './types'

export type ImageSelection = { from: number; to: number } | { x: number; y: number } | { template: string; marker: string }
export interface ImageEditor {
  canInsertImage?: () => boolean
  acceptImage: (before: string, after: string) => boolean
}
const rejected = new Set(['MOBILE_IMAGE_TOO_LARGE', 'WORKSPACE_IMAGE_UNSUPPORTED', 'MOBILE_SELECTION_INVALID', 'DRAFT_SESSION_CHANGED', 'DRAFT_GENERATION_CONFLICT', 'MOBILE_DRAFT_INVALID', 'PENDING_SAVE_REQUIRES_REVIEW', 'PENDING_MUTATION_REQUIRES_REVIEW', 'MOBILE_IMAGE_TARGET_UNSUPPORTED', 'CANVAS_INVALID', 'CANVAS_TOO_LARGE', 'CANVAS_TOO_COMPLEX'])

const invalidReceipt = 'MOBILE_IMAGE_NOT_CONFIRMED'

type SelectedImage = { selection: ImageSelection; hash: string; size: number }

// The native JSON writer can reorder object keys, but must preserve every existing value.
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key)
    && sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
}

function matchesAsset(intent: ImageIntent) {
  const { hash, asset_path, path } = intent
  if (!/^[a-f0-9]{64}$/.test(hash)) return false
  const stem = `attachments/${hash.slice(0, 2)}/${hash}.`
  if (!['png', 'jpg', 'gif', 'webp'].some(ext => asset_path === stem + ext)) return false
  // Keep a recovered Canvas operation available for cancellation. Verify its node before use.
  if (/\.canvas$/i.test(path)) return intent.reference === asset_path
  const reference = '../'.repeat(path.split('/').length - 1) + asset_path
  return intent.reference === reference && intent.content_after.includes(reference)
}

function matchesCanvasInsertion(intent: ImageIntent, point?: { x: number; y: number }) {
  try {
    const expected = JSON.parse(intent.content_before)
    const after = JSON.parse(intent.content_after)
    if (!Object.hasOwn(expected, 'nodes')) expected.nodes = []
    if (!Array.isArray(expected.nodes) || !Array.isArray(after.nodes)) return false
    // Multiple nodes can reference the same attachment. Each needs a unique ID.
    const id = `image-${intent.operation_id}`
    if (expected.nodes.some((node: { id?: unknown }) => node.id === id)) return false
    const { x, y } = point ?? after.nodes.at(-1)
    if (![x, y].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 1_000_000)) return false
    expected.nodes.push({
      id, type: 'file', file: intent.asset_path,
      x, y, width: 320, height: 240,
    })
    return sameJson(expected, after)
  } catch { return false }
}

function requireInsertion(intent: ImageIntent) {
  if (!/\.canvas$/i.test(intent.path)) return
  // Check the editor's document limits before applying an otherwise exact
  // insertion. A prepared operation must still be available for cancellation.
  try { validateCanvasContent(intent.content_after) }
  catch { throw Error(invalidReceipt) }
  if (!matchesCanvasInsertion(intent)) throw Error(invalidReceipt)
}

function matchesSelection(intent: ImageIntent, selected: SelectedImage) {
  const { selection, hash, size } = selected
  if (intent.size !== size || intent.hash !== hash) return false
  if ('x' in selection) return matchesCanvasInsertion(intent, selection)
  const link = `![](${intent.reference})`
  if ('template' in selection) {
    const token = `![](opennexus-rich-image-${selection.marker})`
    return selection.template.includes(token) && selection.template.replace(token, link) === intent.content_after
  }
  return intent.content_after === intent.content_before.slice(0, selection.from) + link + intent.content_before.slice(selection.to)
}

function requireImagePayload(intent: ImageIntent) {
  if (!intent || intent.error !== null || typeof intent.operation_id !== 'string' || !intent.operation_id.trim()
    || typeof intent.path !== 'string' || !Number.isSafeInteger(intent.generation) || intent.generation < 0
    || !Number.isSafeInteger(intent.size) || intent.size < 1 || intent.size > 5 * 1024 * 1024
    || typeof intent.content_before !== 'string' || typeof intent.content_after !== 'string' || !intent.content_after
    || ![intent.asset_path, intent.reference, intent.hash].every(value => typeof value === 'string' && value.trim())
    || !matchesAsset(intent)) throw Error(invalidReceipt)
}

function requirePrepared(intent: ImageIntent, draft: Draft, selected?: SelectedImage) {
  // A reopened draft may have later edits. The older operation can still be reviewed and cancelled.
  requireImagePayload(intent)
  if (intent.state !== 'prepared' || intent.draft_id !== draft.id || intent.path !== draft.path
    || intent.generation > draft.generation
    || (intent.generation === draft.generation && intent.content_before !== draft.content)
    || (selected && (intent.generation !== draft.generation || !matchesSelection(intent, selected)))) {
    throw Error(invalidReceipt)
  }
}

function requireReceipt(reply: ImageIntent, original: ImageIntent, states: ImageIntent['state'][]) {
  if (!reply || !states.includes(reply.state) || reply.error !== null
    || (original.state !== 'prepared' && reply.state !== original.state)
    || reply.operation_id !== original.operation_id || reply.draft_id !== original.draft_id
    || reply.path !== original.path || reply.generation !== original.generation
    || reply.content_before !== original.content_before || reply.content_after !== original.content_after
    || reply.asset_path !== original.asset_path || reply.reference !== original.reference
    || reply.hash !== original.hash || reply.size !== original.size) throw Error(invalidReceipt)
}

export function reviewListedImage(result: ImageIntent, destination: string) {
  requireImagePayload(result)
  if (result.asset_path !== destination || !['prepared', 'committed', 'cancelled'].includes(result.state)) throw Error(invalidReceipt)
  const original = { ...result }
  return (view: DraftView) => {
    if (view.pending_save !== null) throw Error(invalidReceipt)
    if (original.state === 'prepared') {
      requirePrepared(original, view.draft)
      if (!view.pending_image) throw Error(invalidReceipt)
      requireReceipt(view.pending_image, original, ['prepared'])
      return
    }
    if (view.pending_image !== null) throw Error(invalidReceipt)
    // Cancelling clears the intent without editing the draft. Later edits can
    // legitimately remove the image or change the surrounding handwriting.
    if (original.state === 'cancelled' && view.draft.generation === original.generation
      && view.draft.content !== original.content_before) throw Error(invalidReceipt)
    if (original.state === 'committed') {
      requireInsertion(original)
      if (view.draft.generation <= original.generation || (view.draft.generation === original.generation + 1
        && view.draft.content !== original.content_after)) throw Error(invalidReceipt)
    }
  }
}

function requireStatus(view: DraftView, expected: Draft) {
  const draft = view?.draft
  if (!draft || draft.id !== expected.id || draft.edit_session !== expected.edit_session
    || draft.path !== expected.path || draft.file_id !== expected.file_id || draft.base_hash !== expected.base_hash
    || draft.generation !== expected.generation || draft.saved_generation !== expected.saved_generation
    || draft.content !== expected.content || view.pending_image === undefined) throw Error(invalidReceipt)
}

export function createImageSession(notes: ReturnType<typeof createNoteSession>, editor: () => ImageEditor | undefined, rpc: NativeRequest = mobileRequest) {
  const state = reactive({ busy: false, pending: null as ImageIntent | null, unknown: false, error: '' })
  const key = () => { const d = notes.state.view?.draft; return d ? `${d.id}:${d.edit_session}` : '' }
  let epoch = 0, boundView = notes.viewEpoch, reviewRevision = 0
  let pendingLookup: { draft: Draft; selected?: SelectedImage } | null = null
  function bind() {
    epoch++; boundView = notes.viewEpoch; pendingLookup = null
    state.pending = null; state.unknown = false; state.error = ''; state.busy = false
    const view = notes.state.view
    if (!view || view.pending_image == null) return
    try {
      requirePrepared(view.pending_image, view.draft)
      state.pending = { ...view.pending_image }
    } catch {
      state.unknown = true; state.error = invalidReceipt
    }
  }
  function requireReadyEditor() {
    if (notes.saveUnsettled()) throw Error('PENDING_SAVE_REQUIRES_REVIEW')
    if (notes.state.view?.pending_mutation) throw Error('OPERATION_RECOVERY_REQUIRED')
    if (notes.state.composing) throw Error('INPUT_COMPOSITION_ACTIVE')
    if (/\.canvas$/i.test(notes.state.view?.draft.path ?? '') && !editor()?.canInsertImage?.()) {
      throw Error('CANVAS_EDITOR_CONTENT_CHANGED')
    }
  }
  function requireCurrentInput(intent: ImageIntent) {
    const draft = notes.state.view?.draft
    requireReadyEditor()
    if (draft?.id !== intent.draft_id || draft.path !== intent.path
      || notes.state.generation !== intent.generation || notes.state.content !== intent.content_before) {
      throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
  }
  async function accept(intent: ImageIntent, active: () => boolean) {
    state.pending = { ...intent }
    if (intent.state === 'prepared') return
    if (intent.state === 'committed') {
      requireReadyEditor()
      requireInsertion(intent)
    }
    await notes.acceptImage(intent, () => editor()?.acceptImage(intent.content_before, intent.content_after) ?? false, active)
    if (!active()) return
    if (notes.state.view?.pending_image !== null) throw Error(invalidReceipt)
    state.pending = null; state.unknown = false; state.error = ''
  }
  async function apply(original: ImageIntent, active: () => boolean) {
    requireCurrentInput(original)
    requireInsertion(original)
    const result = await rpc<ImageIntent>({ kind: 'apply_image', operation_id: original.operation_id })
    if (!active()) return
    requireReceipt(result, original, ['committed'])
    await accept(result, active)
  }
  async function perform(action: (active: () => boolean) => Promise<void>) {
    if (state.busy || boundView !== notes.viewEpoch) return
    const owner = epoch, document = key()
    const active = () => owner === epoch && boundView === notes.viewEpoch && document === key()
    state.busy = true; state.error = ''
    try { await action(active) }
    catch (error) {
      if (!active()) return
      state.error = errorCode(error)
      if (rejected.has(state.error) && !state.unknown) pendingLookup = null
      state.unknown = state.unknown || Boolean(pendingLookup) || (Boolean(state.pending) && !rejected.has(state.error))
    }
    finally { if (active()) state.busy = false }
  }
  async function importFile(file: File, placement: ImageSelection, selectedKey: string, generation: number) {
    if (selectedKey !== key() || generation !== notes.state.generation) { state.error = 'MOBILE_EDITOR_CONTENT_CHANGED'; return }
    if (state.pending || state.unknown) { state.error = 'PENDING_IMAGE_REQUIRES_REVIEW'; return }
    if (state.busy) return
    // A busy image session locks the editor and cancels any active IME preview.
    // Reject stale picker results before acquiring that lock.
    try {
      if (!file.size || file.size > 5 * 1024 * 1024) throw Error('MOBILE_IMAGE_TOO_LARGE')
      requireReadyEditor()
    } catch (error) { state.error = errorCode(error); return }
    return perform(async active => {
      const revision = reviewRevision
      const stillSelected = () => {
        if (!active() || generation !== notes.state.generation) return false
        if (revision !== reviewRevision) {
          state.error = 'MOBILE_IMAGE_SELECTION_PAUSED'
          return false
        }
        requireReadyEditor()
        return true
      }
      const selection = { ...placement }
      await notes.flush()
      if (!stillSelected()) return
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (!stillSelected()) return
      if (bytes.length !== file.size || !crypto.subtle) throw Error(invalidReceipt)
      const digest = await crypto.subtle.digest('SHA-256', bytes)
      if (!stillSelected()) return
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
      const selected = { selection, size: bytes.length, hash }
      let binary = ''
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
      const draft = { ...notes.state.view!.draft, generation, content: notes.state.content }
      const common = { draft_id: draft.id, edit_session: draft.edit_session, generation, content_base64: btoa(binary) }
      pendingLookup = { draft, selected }
      let intent: ImageIntent
      try {
        intent = await rpc<ImageIntent>('x' in selection
          ? { kind: 'prepare_canvas_image', ...common, ...selection }
          : 'template' in selection
            ? { kind: 'prepare_rich_image', ...common, ...selection }
            : { kind: 'prepare_image', ...common, ...selection })
      } catch (error) {
        // Only this prepare rejection identifies a different, earlier operation.
        // Retain the flushed draft for discovery, but never compare it to the rejected selection.
        if (active() && errorCode(error) === 'PENDING_IMAGE_REQUIRES_REVIEW') pendingLookup = { draft }
        throw error
      }
      if (!active()) return
      requirePrepared(intent, draft, selected)
      pendingLookup = null
      const original = { ...intent }
      state.pending = original
      // A prepared import must keep its original ID even if the app was hidden.
      if (revision !== reviewRevision) {
        state.error = 'MOBILE_IMAGE_PREPARED_PAUSED'
        return
      }
      await apply(original, active)
    })
  }
  async function resolve(action: 'check' | 'retry' | 'cancel') {
    return perform(async active => {
      const revision = reviewRevision
      const reviewed = state.pending !== null
      let original = state.pending ? { ...state.pending } : null
      if (!original) {
        const expected = pendingLookup?.draft ?? notes.state.view?.draft
        if (!expected) return
        const result = await rpc<DraftView>({ kind: 'draft_status', draft_id: expected.id })
        if (!active()) return
        requireStatus(result, expected)
        if (result.pending_image === null) {
          if (result.pending_save !== null || result.pending_mutation !== null) notes.reviewAfterMissingImage(result)
          pendingLookup = null; state.unknown = false; return
        }
        // A lost prepare can only be recovered from an unambiguous draft.
        // Do not adopt or observe the ID while a competing review is possible.
        if (!result.pending_image || result.pending_save !== null || result.pending_mutation !== null) {
          throw Error(invalidReceipt)
        }
        requirePrepared(result.pending_image, expected, pendingLookup?.selected)
        original = { ...result.pending_image }
        state.pending = original
        pendingLookup = null
      }
      const retainSentCopies = notes.beginImageCheck(original)
      let observed: ImageIntent
      try {
        observed = await rpc<ImageIntent>({ kind: 'observe_image', operation_id: original.operation_id })
      } catch (error) {
        if (active() && errorCode(error) === 'MOBILE_HOST_INTERRUPTED') retainSentCopies?.()
        throw error
      }
      if (!active()) return
      requireReceipt(observed, original, ['prepared', 'committed', 'cancelled'])
      retainSentCopies?.()
      state.unknown = false
      // Discovery is read-only. Only act on an operation shown before this request.
      if (observed.state !== 'prepared' || !reviewed || action === 'check') return accept(observed, active)
      // Backgrounding revokes only unsent actions. Keep reconciling a write already sent.
      if (revision !== reviewRevision) {
        state.error = 'MOBILE_IMAGE_REVIEW_PAUSED'
        return
      }
      if (notes.state.loading) throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
      if (action === 'retry') return apply(original, active)
      const cancelled = await rpc<ImageIntent>({ kind: 'cancel_image', operation_id: original.operation_id })
      if (!active()) return
      requireReceipt(cancelled, original, ['cancelled', 'committed'])
      await accept(cancelled, active)
    })
  }
  return {
    state, bind, importFile, pauseReview: () => { reviewRevision++ },
    check: () => resolve('check'), retry: () => resolve('retry'), cancel: () => resolve('cancel'),
    dispose: () => { epoch++ },
  }
}
