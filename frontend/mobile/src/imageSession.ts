import { reactive } from 'vue'
import { mobileRequest } from './native'
import { errorCode, type createNoteSession } from './noteSession'
import type { Draft, DraftView, ImageIntent, NativeRequest } from './types'

export type ImageSelection = { from: number; to: number } | { x: number; y: number } | { template: string; marker: string }
export interface ImageEditor { acceptImage: (before: string, after: string) => boolean }
const rejected = new Set(['MOBILE_IMAGE_TOO_LARGE', 'WORKSPACE_IMAGE_UNSUPPORTED', 'MOBILE_SELECTION_INVALID', 'DRAFT_SESSION_CHANGED', 'DRAFT_GENERATION_CONFLICT', 'MOBILE_DRAFT_INVALID', 'PENDING_SAVE_REQUIRES_REVIEW', 'PENDING_MUTATION_REQUIRES_REVIEW', 'MOBILE_IMAGE_TARGET_UNSUPPORTED', 'CANVAS_INVALID', 'CANVAS_TOO_LARGE', 'CANVAS_TOO_COMPLEX'])

const invalidReceipt = 'MOBILE_IMAGE_NOT_CONFIRMED'

function requirePrepared(intent: ImageIntent, draft: Draft, size?: number) {
  // A reopened draft may have later edits. The older operation can still be reviewed and cancelled.
  if (!intent || intent.state !== 'prepared' || intent.error !== null
    || typeof intent.operation_id !== 'string' || !intent.operation_id.trim()
    || intent.draft_id !== draft.id || intent.path !== draft.path
    || !Number.isSafeInteger(intent.generation) || intent.generation < 0 || intent.generation > draft.generation
    || (intent.generation === draft.generation && intent.content_before !== draft.content)
    || (size !== undefined && (intent.generation !== draft.generation || intent.size !== size))
    || !Number.isSafeInteger(intent.size) || intent.size < 1 || intent.size > 5 * 1024 * 1024
    || typeof intent.content_before !== 'string' || typeof intent.content_after !== 'string' || !intent.content_after
    || ![intent.asset_path, intent.reference, intent.hash].every(value => typeof value === 'string' && value.trim())
    || !intent.content_after.includes(intent.reference)) {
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
  let epoch = 0
  let unconfirmed: { draft: Draft; size: number } | null = null
  function bind() {
    epoch++; unconfirmed = null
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
  function requireCurrentInput(intent: ImageIntent) {
    const draft = notes.state.view?.draft
    if (notes.state.composing || draft?.id !== intent.draft_id || draft.path !== intent.path
      || notes.state.generation !== intent.generation || notes.state.content !== intent.content_before) {
      throw Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
  }
  async function accept(intent: ImageIntent, active: () => boolean) {
    state.pending = { ...intent }
    if (intent.state === 'committed') {
      await notes.acceptImage(intent, () => editor()?.acceptImage(intent.content_before, intent.content_after) ?? false)
    } else if (intent.state === 'cancelled') {
      await notes.checkResult()
    } else return
    if (!active()) return
    if (notes.state.view?.pending_image !== null) throw Error(invalidReceipt)
    state.pending = null; state.unknown = false; state.error = ''
  }
  async function apply(original: ImageIntent, active: () => boolean) {
    requireCurrentInput(original)
    const result = await rpc<ImageIntent>({ kind: 'apply_image', operation_id: original.operation_id })
    if (!active()) return
    requireReceipt(result, original, ['committed'])
    await accept(result, active)
  }
  async function perform(action: (active: () => boolean) => Promise<void>) {
    if (state.busy) return
    const owner = epoch, document = key(), active = () => owner === epoch && document === key()
    state.busy = true; state.error = ''
    try { await action(active) }
    catch (error) {
      if (!active()) return
      state.error = errorCode(error)
      if (rejected.has(state.error) && !state.unknown) unconfirmed = null
      state.unknown = state.unknown || Boolean(unconfirmed) || (Boolean(state.pending) && !rejected.has(state.error))
    }
    finally { if (active()) state.busy = false }
  }
  async function importFile(file: File, selection: ImageSelection, selectedKey: string, generation: number) {
    if (selectedKey !== key() || generation !== notes.state.generation) { state.error = 'MOBILE_EDITOR_CONTENT_CHANGED'; return }
    if (state.pending || state.unknown) { state.error = 'PENDING_IMAGE_REQUIRES_REVIEW'; return }
    return perform(async active => {
      if (!file.size || file.size > 5 * 1024 * 1024) throw Error('MOBILE_IMAGE_TOO_LARGE')
      if (notes.state.composing) throw Error('INPUT_COMPOSITION_ACTIVE')
      await notes.flush()
      const bytes = new Uint8Array(await file.arrayBuffer())
      let binary = ''
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
      if (!active() || generation !== notes.state.generation) return
      if (notes.state.composing) throw Error('INPUT_COMPOSITION_ACTIVE')
      const draft = { ...notes.state.view!.draft, generation, content: notes.state.content }
      const common = { draft_id: draft.id, edit_session: draft.edit_session, generation, content_base64: btoa(binary) }
      unconfirmed = { draft, size: file.size }
      const intent = await rpc<ImageIntent>('x' in selection ? { kind: 'prepare_canvas_image', ...common, ...selection } : 'template' in selection ? { kind: 'prepare_rich_image', ...common, ...selection } : { kind: 'prepare_image', ...common, ...selection })
      if (!active()) return
      requirePrepared(intent, draft, file.size)
      unconfirmed = null
      const original = { ...intent }
      state.pending = original
      await apply(original, active)
    })
  }
  async function resolve(action: 'check' | 'retry' | 'cancel') {
    return perform(async active => {
      const reviewed = state.pending !== null
      let original = state.pending ? { ...state.pending } : null
      if (!original) {
        const expected = unconfirmed?.draft ?? notes.state.view?.draft
        if (!expected) return
        const result = await rpc<DraftView>({ kind: 'draft_status', draft_id: expected.id })
        if (!active()) return
        requireStatus(result, expected)
        if (result.pending_image === null) {
          unconfirmed = null; state.unknown = false; return
        }
        if (!result.pending_image) throw Error(invalidReceipt)
        requirePrepared(result.pending_image, expected, unconfirmed?.size)
        original = { ...result.pending_image }
        state.pending = original
        unconfirmed = null
      }
      const observed = await rpc<ImageIntent>({ kind: 'observe_image', operation_id: original.operation_id })
      if (!active()) return
      requireReceipt(observed, original, ['prepared', 'committed', 'cancelled'])
      state.unknown = false
      // Discovery is read-only. Only act on an operation shown before this request.
      if (observed.state !== 'prepared' || !reviewed || action === 'check') return accept(observed, active)
      if (action === 'retry') return apply(original, active)
      const cancelled = await rpc<ImageIntent>({ kind: 'cancel_image', operation_id: original.operation_id })
      if (!active()) return
      requireReceipt(cancelled, original, ['cancelled', 'committed'])
      await accept(cancelled, active)
    })
  }
  return { state, bind, importFile, check: () => resolve('check'), retry: () => resolve('retry'), cancel: () => resolve('cancel'), dispose: () => { epoch++ } }
}
