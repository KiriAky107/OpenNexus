import { expect, it } from 'vitest'
import { createNoteSession } from './noteSession'
import type { DraftView, NativeRequest, MobileRequest } from './types'
it('keeps an invalid Canvas draft after a definite validation refusal without inventing an unknown save', async () => {
  const view: DraftView = { draft: { id: 'canvas', file_id: null, path: 'a.canvas', content: '{ invalid', edit_session: 'lease', base_hash: '', generation: 1, saved_generation: 0 }, current: null, current_error: null, pending_save: null, pending_mutation: null }
  const rpc = async (request: MobileRequest) => {
    if (request.kind === 'open_draft') return view
    if (request.kind === 'persist_draft') return { ...view.draft, content: request.content, generation: request.generation }
    if (request.kind === 'prepare_save') throw Error('CANVAS_INVALID')
    throw Error(`Unexpected ${request.kind}`)
  }
  const session = createNoteSession(rpc as NativeRequest)
  await session.openDraft('canvas'); await expect(session.save()).rejects.toThrow('CANVAS_INVALID')
  expect(session.state.content).toBe('{ invalid'); expect(session.state.error).toBe('CANVAS_INVALID')
  expect(session.state.unknownSave).toBe(false); expect(session.state.pendingSave).toBeNull(); session.dispose()
})

const initial: DraftView = {
  draft: { id: 'board', file_id: 'file-a', path: 'a.canvas', edit_session: 'edit-a', base_hash: 'base',
    generation: 1, saved_generation: 1, content: '{"nodes":[],"edges":[]}' },
  current: null, current_error: null, pending_save: null, pending_mutation: null,
}
const other = { ...initial, draft: { ...initial.draft, id: 'other', file_id: 'file-b', edit_session: 'edit-b', path: 'b.canvas' } }
const first = '{"nodes":[],"edges":[],"label":"first"}'
const latest = '{"nodes":[],"edges":[],"label":"最新修改"}\r\n'

async function editingCanvas(openOther?: () => Promise<DraftView>) {
  const calls: MobileRequest[] = []
  let resolve!: (value: unknown) => void, reject!: (error: Error) => void
  let started!: () => void
  const writing = new Promise<void>(ready => { started = ready })
  const response = new Promise<unknown>((ok, fail) => { resolve = ok; reject = fail })
  const rpc = async (request: MobileRequest) => {
    calls.push(request)
    if (request.kind === 'open_draft') return initial
    if (request.kind === 'open_note') return openOther ? openOther() : other
    if (request.kind === 'persist_draft') {
      if (calls.filter(call => call.kind === 'persist_draft').length === 1) { started(); return response }
      return { ...initial.draft, content: request.content, generation: request.generation }
    }
    throw Error('Unexpected ' + request.kind)
  }
  const session = createNoteSession(rpc as NativeRequest)
  await session.openDraft('board')
  session.edit(first)
  return { session, calls, writing, resolve, reject, receipt: { ...initial.draft, generation: 2, content: first } }
}

it.each([
  { field: 'id', value: 'other' }, { field: 'edit_session', value: 'edit-b' },
  { field: 'path', value: 'b.canvas' }, { field: 'generation', value: 1 },
  { field: 'generation', value: 3 }, { field: 'content', value: first + '\n' },
])('refuses a mismatched Canvas draft receipt ($field=$value) before switching files', async ({ field, value }) => {
  const { session, calls, writing, resolve, receipt } = await editingCanvas()
  try {
    const opening = session.openNote('file-b')
    await writing
    resolve({ ...receipt, [field]: value })
    await expect(opening).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state).toMatchObject({ view: initial, content: first, generation: 2, persistedGeneration: 1, loading: false })
    expect(calls.map(call => call.kind)).toEqual(['open_draft', 'persist_draft'])
  } finally { session.dispose() }
})

it.each(['close', 'open', 'copy'])('keeps newer Canvas input when an older draft is acknowledged during %s', async action => {
  const { session, calls, writing, resolve, receipt } = await editingCanvas()
  try {
    const leaving = action === 'close' ? session.close() : action === 'copy' ? session.copy('copy.canvas') : session.openNote('file-b')
    await writing
    session.edit(latest)
    resolve(receipt)
    await expect(leaving).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state).toMatchObject({ view: initial, content: latest, generation: 3, persistedGeneration: 2, loading: false })
    expect(calls.map(call => call.kind)).toEqual(['open_draft', 'persist_draft'])
    await session.close()
    expect(calls.at(-1)).toEqual({ kind: 'persist_draft', draft_id: 'board', edit_session: 'edit-a', generation: 3, content: latest })
    expect(session.state.view).toBeNull()
  } finally { session.dispose() }
})

it.each(['QUOTA_EXCEEDED', 'MOBILE_HOST_INTERRUPTED'])('keeps the original Canvas draft on %s and retries only on request', async code => {
  const { session, calls, writing, reject } = await editingCanvas()
  try {
    const closing = session.close()
    await writing
    reject(Error(code))
    await expect(closing).rejects.toThrow(code)
    expect(session.state).toMatchObject({ view: initial, error: code, content: first, persistedGeneration: 1 })
    expect(calls.map(call => call.kind)).toEqual(['open_draft', 'persist_draft'])
    await session.close()
    expect(calls).toHaveLength(3)
    expect(calls[2]).toEqual(calls[1])
    expect(session.state.view).toBeNull()
  } finally { session.dispose() }
})

it('keeps newer Canvas input while the destination file is opening', async () => {
  let started!: () => void, complete!: (view: DraftView) => void
  const opening = new Promise<void>(ready => { started = ready })
  const { session, writing, resolve, receipt } = await editingCanvas(() => {
    started()
    return new Promise<DraftView>(ok => { complete = ok })
  })
  try {
    const leaving = session.openNote('file-b')
    await writing
    resolve(receipt)
    await opening
    session.edit(latest)
    complete(other)
    await expect(leaving).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state).toMatchObject({ view: initial, content: latest, generation: 3, persistedGeneration: 2, loading: false })
  } finally { session.dispose() }
})

it('does not prepare a save for an unconfirmed Canvas draft', async () => {
  const { session, calls, writing, resolve } = await editingCanvas()
  try {
    const saving = session.save()
    await writing
    resolve(null)
    await expect(saving).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state).toMatchObject({ content: first, persistedGeneration: 1, saving: false, unknownSave: false })
    expect(calls.map(call => call.kind)).toEqual(['open_draft', 'persist_draft'])
  } finally { session.dispose() }
})

it('preserves feedback reported after the Canvas write was queued but before it started', async () => {
  const { session, writing, resolve, receipt } = await editingCanvas()
  try {
    const flushing = session.flush()
    session.reportError('CANVAS_EDITOR_CONTENT_CHANGED')
    await writing
    resolve(receipt)
    await flushing
    expect(session.state).toMatchObject({ error: 'CANVAS_EDITOR_CONTENT_CHANGED', persistedGeneration: 2 })
  } finally { session.dispose() }
})

it('keeps newer Canvas feedback when an earlier write fails', async () => {
  const { session, writing, reject } = await editingCanvas()
  try {
    const saving = session.flush()
    await writing
    session.edit(latest)
    session.reportError('CANVAS_EDITOR_CONTENT_CHANGED')
    reject(Error('MOBILE_HOST_INTERRUPTED'))
    await expect(saving).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
    expect(session.state).toMatchObject({ error: 'CANVAS_EDITOR_CONTENT_CHANGED', content: latest, persistedGeneration: 1 })
  } finally { session.dispose() }
})
