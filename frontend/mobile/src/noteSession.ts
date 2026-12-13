import { reactive } from 'vue'
import { rebaseImportedImages } from './mobileMarkdown'
import { mobileRequest } from './native'
import type { Draft, DraftView, ImageIntent, NativeRequest, SaveIntent } from './types'

export function errorCode(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === 'string' ? error : 'MOBILE_OPERATION_FAILED'
}

interface Capture { epoch: number; id: string; session: string; path: string; generation: number; content: string }
const knownRejection = new Set(['REVISION_CONFLICT', 'INVALID_OPERATION', 'UNSAFE_PATH', 'FILE_IDENTITY_CHANGED', 'SAVE_REQUIRES_REVIEW', 'DRAFT_SESSION_CHANGED', 'DRAFT_GENERATION_CONFLICT', 'PENDING_SAVE_REQUIRES_REVIEW', 'CANVAS_INVALID', 'CANVAS_TOO_LARGE', 'CANVAS_TOO_COMPLEX'])

export function createNoteSession(rpc: NativeRequest = mobileRequest) {
  const state = reactive({
    view: null as DraftView | null, content: '', generation: 0, persistedGeneration: 0, savedGeneration: 0,
    loading: false, saving: false, persisting: false, composing: false, error: '',
    pendingSave: null as SaveIntent | null, unknownSave: false, saveRefreshError: '',
  })
  let epoch = 0, navigation = 0, disposed = false
  let feedback = 0
  // The last acknowledged draft can differ from both the open view and live input.
  let persistedContent = ''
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
    return draft ? { epoch, id: draft.id, session: draft.edit_session, path: draft.path, generation: state.generation, content: state.content } : null
  }
  function current(c: Capture): boolean {
    const view = state.view
    return !disposed && Boolean(view && c.epoch === epoch && c.id === view.draft.id && c.session === view.draft.edit_session)
  }
  // A draft receipt confirms the captured edit only. Navigation can outlive that edit.
  function requireUnchanged(c: Capture | null) {
    if (state.composing) throw new Error('INPUT_COMPOSITION_ACTIVE')
    if (!c && !state.view) return
    if (!c || !current(c) || state.generation !== c.generation || state.content !== c.content) {
      throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
  }
  function clearError() { state.error = ''; feedback++ }
  function reportError(code: string) { state.error = code; feedback++ }
  function fail(c: Capture, error: unknown) { if (current(c)) reportError(errorCode(error)) }
  function stopTimer() { if (timer) { clearTimeout(timer); timer = undefined } }
  function applyView(view: DraftView) {
    epoch++
    state.view = view; state.content = view.draft.content; state.generation = view.draft.generation
    rememberDraft(view.draft.generation, view.draft.content)
    state.savedGeneration = view.draft.saved_generation
    state.pendingSave = view.pending_save; state.unknownSave = Boolean(view.pending_save)
    state.saveRefreshError = ''
    clearError(); state.composing = false
  }
  async function persist(c: Capture, owner: number) {
    if (!current(c)) throw new Error('DRAFT_SESSION_CHANGED')
    state.persisting = true
    try {
      const result = await rpc<Draft>({ kind: 'persist_draft', draft_id: c.id, edit_session: c.session, generation: c.generation, content: c.content })
      if (!result || result.id !== c.id || result.edit_session !== c.session || result.path !== c.path
        || result.generation !== c.generation || result.content !== c.content) {
        throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
      }
      if (current(c)) {
        if (c.generation >= state.persistedGeneration) rememberDraft(c.generation, c.content)
        if (state.error && feedback === owner) clearError()
      }
    } catch (error) {
      if (feedback === owner || !state.error) fail(c, error)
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
  async function flush() {
    stopTimer()
    if (state.composing) throw new Error('INPUT_COMPOSITION_ACTIVE')
    const c = capture()
    if (!c) return
    const owner = feedback
    await enqueue(async () => {
      if (current(c) && c.generation <= state.persistedGeneration) return
      await persist(c, owner)
    })
  }
  async function open(action: () => Promise<DraftView>) {
    const request = ++navigation, previous = capture(), owner = feedback
    state.loading = true
    try {
      await flush()
      const view = await enqueue(() => {
        requireUnchanged(previous)
        return action()
      })
      if (!disposed && request === navigation) {
        requireUnchanged(previous)
        applyView(view)
      }
    } catch (error) {
      if (!disposed && request === navigation && (feedback === owner || !state.error)) reportError(errorCode(error))
      throw error
    } finally { if (!disposed && request === navigation) state.loading = false }
  }
  function matchesPending(draft: Draft, pending: SaveIntent | null) {
    const original = state.pendingSave
    if (pending === null) {
      // A definite rejection may remove the intent without advancing the saved version.
      return !original || !state.unknownSave || draft.saved_generation === original.generation
    }
    if (!pending || pending.state !== 'prepared' || typeof pending.operation_id !== 'string' || !pending.operation_id
      || pending.draft_id !== draft.id || pending.file_id !== draft.file_id || pending.path !== draft.path
      || pending.expected !== draft.base_hash || !Number.isSafeInteger(pending.generation)
      || pending.generation <= draft.saved_generation || pending.generation > draft.generation
      || typeof pending.content !== 'string'
      || (pending.generation === draft.generation && pending.content !== draft.content)) return false
    // A lost prepare response can leave the editor without an operation ID.
    if (!original) return state.unknownSave
    return pending.operation_id === original.operation_id && pending.generation === original.generation
      && pending.content === original.content && pending.expected === original.expected
      && pending.file_id === original.file_id && pending.path === original.path
  }
  async function refresh(c: Capture, source: 'status' | 'image' = 'status') {
    const result = await rpc<DraftView>({ kind: 'draft_status', draft_id: c.id })
    if (!current(c)) return
    const draft = result?.draft, fileId = state.view?.draft.file_id
    if (!draft || draft.edit_session !== c.session) throw new Error('DRAFT_SESSION_CHANGED')
    // A status read may confirm the captured text, never typing that happened during the read.
    const matchesText = draft.generation === state.persistedGeneration
      ? draft.content === persistedContent
      : draft.generation > state.persistedGeneration && draft.generation === c.generation && draft.content === c.content
    if (draft.id !== c.id || draft.path !== c.path || (fileId !== null && draft.file_id !== fileId)
      || !matchesText || (source === 'image' && draft.generation !== c.generation)
      || !Number.isSafeInteger(draft.saved_generation)
      || (draft.saved_generation !== state.savedGeneration && draft.saved_generation !== state.pendingSave?.generation)
      || draft.saved_generation < state.savedGeneration || draft.saved_generation > draft.generation
      || !matchesPending(draft, result.pending_save)) throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    state.view = result
    rememberDraft(draft.generation, draft.content)
    state.savedGeneration = result.draft.saved_generation
    state.pendingSave = result.pending_save; state.unknownSave = Boolean(result.pending_save)
    state.saveRefreshError = ''
  }
  async function refreshAfterSave(c: Capture) {
    try {
      await refresh(c)
    } catch (error) {
      if (current(c)) state.saveRefreshError = errorCode(error)
    }
  }
  async function save() {
    if (state.composing) throw new Error('INPUT_COMPOSITION_ACTIVE')
    const c = capture()
    if (!c || state.saving || state.saveRefreshError) return
    if (state.pendingSave) throw new Error('PENDING_SAVE_REQUIRES_REVIEW')
    if (state.generation === state.savedGeneration && state.view?.draft.file_id) return
    stopTimer(); state.saving = true; clearError()
    const owner = feedback
    return enqueue(async () => {
      let phase: 'persist' | 'prepare' | 'apply' = 'persist'
      try {
        await persist(c, owner)
        phase = 'prepare'
        let intent = await rpc<SaveIntent>({ kind: 'prepare_save', draft_id: c.id, edit_session: c.session, generation: c.generation })
        if (current(c)) state.pendingSave = intent
        phase = 'apply'
        if (intent.state !== 'committed') intent = await rpc<SaveIntent>({ kind: 'apply_save', operation_id: intent.operation_id })
        if (intent.state !== 'committed') throw new Error('MOBILE_SAVE_NOT_CONFIRMED')
        if (current(c)) { state.savedGeneration = intent.generation; state.pendingSave = null; state.unknownSave = false }
        await refreshAfterSave(c)
      } catch (error) {
        if (current(c) && phase !== 'persist') {
          reportError(errorCode(error))
          state.unknownSave = !knownRejection.has(state.error)
        }
        if (phase === 'apply' && knownRejection.has(errorCode(error))) await refresh(c).catch(() => undefined)
        throw error
      } finally { if (current(c)) state.saving = false }
    })
  }
  async function checkResult() {
    const c = capture(); if (!c) return
    const owner = feedback
    return enqueue(async () => {
      const recoveringSavedView = Boolean(state.saveRefreshError)
      try {
        await refresh(c)
        if (current(c) && feedback === owner && !recoveringSavedView) clearError()
      } catch (error) {
        if (current(c) && recoveringSavedView) state.saveRefreshError = errorCode(error)
        else if (feedback === owner || !state.error) fail(c, error)
        throw error
      }
    })
  }
  async function acceptImage(intent: ImageIntent, updateEditor: () => boolean) {
    const c = capture()
    if (!c || c.id !== intent.draft_id || intent.state !== 'committed') throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    if (state.content !== intent.content_after || state.generation !== intent.generation + 1) {
      if (state.content !== intent.content_before || state.generation !== intent.generation || !updateEditor()) throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
    const inserted = capture()
    if (!inserted || !current(c) || inserted.generation !== intent.generation + 1 || inserted.content !== intent.content_after) {
      throw new Error('MOBILE_EDITOR_CONTENT_CHANGED')
    }
    stopTimer()
    await enqueue(() => refresh(inserted, 'image'))
  }
  async function original(action: 'apply_save' | 'cancel_save') {
    const c = capture(), id = state.pendingSave?.operation_id
    if (!c || !id || state.saving) return
    state.saving = true; clearError()
    return enqueue(async () => {
      let receivedResult = false
      try {
        // Only a still-prepared original accepts an explicit retry or cancellation.
        let result = await rpc<SaveIntent>({ kind: 'observe_save', operation_id: id })
        if (result.state === 'prepared') result = await rpc<SaveIntent>({ kind: action, operation_id: id })
        receivedResult = true
        if (current(c)) {
          state.pendingSave = result.state === 'prepared' ? result : null
          state.unknownSave = result.state === 'prepared'
          if (result.state === 'committed') state.savedGeneration = result.generation
          if (result.state === 'rejected') reportError(result.error ?? 'SAVE_REQUIRES_REVIEW')
        }
        if (result.state === 'committed') await refreshAfterSave(c)
        else await refresh(c)
      } catch (error) {
        fail(c, error)
        if (!receivedResult) {
          const rejected = knownRejection.has(errorCode(error))
          if (current(c)) state.unknownSave = !rejected
          if (rejected) await refresh(c).catch(() => undefined)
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
    navigation++; epoch++; state.loading = false; state.view = null; state.content = ''; persistedContent = ''; clearError()
  }
  async function closeAfterDiscard(id: string) {
    stopTimer(); await tail
    if (state.view?.draft.id !== id) return
    navigation++; epoch++; state.view = null; state.content = ''; persistedContent = ''; clearError()
  }
  async function copy(path: string) {
    const c = capture(); if (!c) return
    if (state.composing) throw new Error('INPUT_COMPOSITION_ACTIVE')
    stopTimer()
    // The user explicitly asked for a new copy. Preserve RAM text even when the old lease is invalid.
    const request = ++navigation
    state.loading = true
    try {
      await flush().catch(error => {
        if (!['DRAFT_SESSION_CHANGED', 'DRAFT_NOT_FOUND'].includes(errorCode(error))) throw error
      })
      requireUnchanged(c)
      const content = /\.canvas$/i.test(c.path)
        ? c.content
        : rebaseImportedImages(c.content, c.path, path) ?? c.content
      const view = await enqueue(() => rpc<DraftView>({ kind: 'create_draft', path, content }))
      if (current(c) && request === navigation) {
        requireUnchanged(c)
        applyView(view)
      }
    } catch (error) { fail(c, error); throw error }
    finally { if (!disposed && request === navigation) state.loading = false }
  }
  function dispose() { disposed = true; navigation++; epoch++; stopTimer() }
  return {
    state, edit, flush, save, checkResult, acceptImage, close, closeAfterDiscard, copy, dispose, clearError, reportError,
    openNote: (file_id: string) => open(() => rpc<DraftView>({ kind: 'open_note', file_id })),
    openDraft: (draft_id: string) => open(() => rpc<DraftView>({ kind: 'open_draft', draft_id })),
    create: (path: string) => open(() => rpc<DraftView>({ kind: 'create_draft', path })),
    retryOriginal: () => original('apply_save'), cancelOriginal: () => original('cancel_save'),
    compositionStart: () => { state.composing = true; stopTimer() },
    compositionEnd: () => { state.composing = false; schedule() },
  }
}
