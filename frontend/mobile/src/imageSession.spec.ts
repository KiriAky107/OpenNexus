// @vitest-environment happy-dom
import { createHash } from 'node:crypto'
import { afterEach, expect, it, vi } from 'vitest'
import { createImageSession } from './imageSession'
import { createNoteSession } from './noteSession'
import type { Draft, DraftView, ImageIntent, MobileRequest, NativeRequest } from './types'

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(fn => fn()))
const imageHash = 'f0f13693f907bc8fce43b63e8ee4b1886d35a2e5cf0b2576f63e606c9201fd59'
const imagePath = `attachments/f0/${imageHash}.png`
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
function harness(mode: 'normal' | 'lost-prepare' | 'lost-apply' = 'normal', canvas = false) {
  let draft: Draft = { id: 'a', path: canvas ? 'canvas/a.canvas' : 'notes/a.md', file_id: 'file-a', edit_session: 'lease-a', generation: 1, saved_generation: 1, base_hash: '', content: canvas ? '{"nodes":[],"edges":[],"original":"中文 😀"}\r\n' : '😀\r\n原文' }
  draft.base_hash = createHash('sha256').update(draft.content).digest('hex')
  const saved = { file_id: 'file-a', path: draft.path, content: draft.content, hash: draft.base_hash,
    revision: 1, deleted: false, is_folder: false }
  let intent: ImageIntent | null = null, drop = true
  const calls: MobileRequest[] = []
  const snapshot = (): DraftView => clone({ draft, current: draft.file_id ? saved : null, current_error: null, pending_save: null, pending_mutation: null, pending_image: intent?.state === 'prepared' ? intent : null })
  const rpc = (async (request: MobileRequest) => {
    calls.push(clone(request))
    switch (request.kind) {
      case 'open_draft': return snapshot()
      case 'persist_draft': draft = { ...draft, content: request.content, generation: request.generation }; return clone(draft)
      case 'prepare_canvas_image':
      case 'prepare_rich_image':
      case 'prepare_image':
        if (intent?.state === 'prepared') throw 'PENDING_IMAGE_REQUIRES_REVIEW'
        intent = { operation_id: 'original-image-id', draft_id: draft.id, path: draft.path, generation: draft.generation,
          asset_path: imagePath, reference: canvas ? imagePath : `../${imagePath}`, hash: imageHash, size: 9,
          content_before: draft.content, content_after: request.kind === 'prepare_canvas_image'
            ? JSON.stringify({ ...JSON.parse(draft.content), nodes: [{ id: 'image-original-image-id', type: 'file', file: imagePath, x: request.x, y: request.y, width: 320, height: 240 }] }) + '\n'
            : request.kind === 'prepare_rich_image' ? request.template.replace(`![](opennexus-rich-image-${request.marker})`, `![](../${imagePath})`)
            : draft.content.slice(0, request.from) + `![](../${imagePath})` + draft.content.slice(request.to), state: 'prepared', error: null }
        if (mode === 'lost-prepare' && drop) { drop = false; throw Error('MOBILE_HOST_INTERRUPTED') }
        return clone(intent)
      case 'apply_image':
        intent = { ...intent!, state: 'committed' }; draft = { ...draft, generation: intent.generation + 1, content: intent.content_after }
        if (mode === 'lost-apply' && drop) { drop = false; throw Error('MOBILE_HOST_INTERRUPTED') }
        return clone(intent)
      case 'observe_image': return clone(intent)
      case 'cancel_image': intent = { ...intent!, state: 'cancelled' }; return clone(intent)
      case 'draft_status': return snapshot()
      default: throw Error(`Unexpected ${request.kind}`)
    }
  }) as NativeRequest
  const replies = {
    canInsertImage: () => true,
    status: (view: DraftView): DraftView => view,
    image: (_kind: string, reply: ImageIntent): unknown => reply,
  }
  const intercepted = (async (request: MobileRequest) => {
    const reply = await rpc(request)
    if (request.kind === 'draft_status') return replies.status(reply as DraftView)
    return request.kind.endsWith('_image') ? replies.image(request.kind, reply as ImageIntent) : reply
  }) as NativeRequest
  const notes = createNoteSession(intercepted)
  let inserted = 0
  const image = createImageSession(notes, () => ({ canInsertImage: () => replies.canInsertImage(), acceptImage(before, after) {
    if (notes.state.content !== before) return false
    notes.edit(after); inserted++; return true
  } }), intercepted)
  cleanups.push(() => { image.dispose(); notes.dispose() })
  const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 112])], 'selected.png', { type: 'image/png' })
  function setPending(value: ImageIntent) { intent = clone(value) }
  return { notes, image, replies, calls, file, key: 'a:lease-a', inserted: () => inserted, draft: () => draft, setPending }
}

it.each(['unknownSave', 'checkingSave', 'saving', 'saveRefreshError'] as const)(
  'blocks image reads at the save boundary during %s', async field => {
    const h = harness(); await h.notes.openDraft('a'); h.image.bind()
    if (field === 'saveRefreshError') h.notes.state.saveRefreshError = { outcome: 'committed', code: 'STATUS_INTERRUPTED', reason: '' }
    else h.notes.state[field] = true
    await h.image.importFile(h.file, { from: 4, to: 6 }, h.key, 1)
    expect(h.calls.map(r => r.kind)).toEqual(['open_draft'])
    expect(h.image.state.error).toBe('PENDING_SAVE_REQUIRES_REVIEW')
    expect(h.inserted()).toBe(0)
  },
)

it('freezes exact selected bytes and UTF-16 range before one insertion, keeping Markdown unsaved', async () => {
  const h = harness(); await h.notes.openDraft('a'); h.image.bind()
  await h.image.importFile(h.file, { from: 4, to: 6 }, h.key, 1)
  expect(h.calls.find(r => r.kind === 'prepare_image')).toEqual({ kind: 'prepare_image', draft_id: 'a', edit_session: 'lease-a', generation: 1, from: 4, to: 6, content_base64: 'iVBORw0KGgpw' })
  expect(h.inserted()).toBe(1); expect(h.notes.state.content).toBe(`😀\r\n![](../${imagePath})`)
  expect(h.notes.state.generation).toBe(2); expect(h.notes.state.persistedGeneration).toBe(2); expect(h.notes.state.savedGeneration).toBe(1)
  expect(h.image.state.pending).toBeNull(); expect(h.image.state.error).toBe('')
})

it('recovers a committed import after losing its reply with only the original read and no duplicate insert', async () => {
  const h = harness('lost-apply'); await h.notes.openDraft('a'); h.image.bind()
  await h.image.importFile(h.file, { from: 6, to: 6 }, h.key, 1)
  expect(h.image.state.unknown).toBe(true); expect(h.notes.state.generation).toBe(1)
  await h.image.check()
  expect(h.calls.filter(r => r.kind === 'apply_image')).toHaveLength(1)
  expect(h.calls.filter(r => r.kind === 'observe_image')).toEqual([{ kind: 'observe_image', operation_id: 'original-image-id' }])
  expect(h.inserted()).toBe(1); expect(h.notes.state.generation).toBe(2); expect(h.image.state.unknown).toBe(false)
})

it('freezes a Canvas image node and recovers a lost reply without using Markdown selection offsets', async () => {
  const h = harness('lost-apply', true); await h.notes.openDraft('a'); h.image.bind()
  await h.image.importFile(h.file, { x: -40, y: 120 }, h.key, 1)
  expect(h.calls.find(r => r.kind === 'prepare_canvas_image')).toEqual({ kind: 'prepare_canvas_image', draft_id: 'a', edit_session: 'lease-a', generation: 1, x: -40, y: 120, content_base64: 'iVBORw0KGgpw' })
  expect(h.calls.some(r => r.kind === 'prepare_image')).toBe(false); expect(h.image.state.unknown).toBe(true)
  expect(h.inserted()).toBe(0)
  await h.image.check()
  expect(h.calls.filter(r => r.kind === 'apply_image')).toHaveLength(1)
  expect(h.calls.filter(r => r.kind === 'observe_image')).toHaveLength(1)
  expect(h.inserted()).toBe(1); expect(h.image.state.unknown).toBe(false)
  const actual = JSON.parse(h.notes.state.content)
  expect(actual.original).toBe('中文 😀'); expect(actual.nodes[0]).toMatchObject({ file: imagePath, x: -40, y: 120 })
})

it('finds an unexecuted prepared import read-only, then explicitly retries its original ID', async () => {
  const h = harness('lost-prepare'); await h.notes.openDraft('a'); h.image.bind()
  await h.image.importFile(h.file, { from: 6, to: 6 }, h.key, 1)
  expect(h.image.state.pending).toBeNull(); expect(h.image.state.unknown).toBe(true)
  await h.image.check(); expect(h.calls.some(r => r.kind === 'apply_image')).toBe(false)
  await h.image.retry()
  expect(h.calls.filter(r => r.kind === 'prepare_image')).toHaveLength(1)
  expect(h.calls.filter(r => r.kind === 'apply_image')).toEqual([{ kind: 'apply_image', operation_id: 'original-image-id' }])
  expect(h.inserted()).toBe(1)
})

it('rejects selection from older text and oversize files before any import write', async () => {
  const h = harness(); await h.notes.openDraft('a'); h.image.bind(); h.notes.edit('later text')
  await h.image.importFile(h.file, { from: 0, to: 0 }, h.key, 1)
  expect(h.image.state.error).toBe('MOBILE_EDITOR_CONTENT_CHANGED')
  await h.image.importFile({ size: 5 * 1024 * 1024 + 1 } as File, { from: 0, to: 0 }, h.key, 2)
  expect(h.image.state.error).toBe('MOBILE_IMAGE_TOO_LARGE'); expect(h.calls.some(r => r.kind === 'prepare_image')).toBe(false)
})

it('does not import into another view when file bytes arrive after the original editor was replaced', async () => {
  const h = harness(); await h.notes.openDraft('a'); h.image.bind()
  let resolve!: (value: ArrayBuffer) => void
  const delayed = { size: 4, arrayBuffer: () => new Promise<ArrayBuffer>(yes => { resolve = yes }) } as File
  const pending = h.image.importFile(delayed, { from: 0, to: 0 }, h.key, 1)
  for (let i = 0; i < 20; i++) await Promise.resolve()
  h.image.bind(); resolve(new ArrayBuffer(4)); await pending
  expect(h.calls.some(r => r.kind === 'prepare_image')).toBe(false); expect(h.inserted()).toBe(0); expect(h.image.state.busy).toBe(false)
})

it('freezes the actual rich-editor candidate instead of guessing raw Markdown offsets, recovering one original receipt', async () => {
  const h=harness('lost-apply');await h.notes.openDraft('a');h.image.bind()
  const marker='2a9846b3-58ba-4fa8-b154-7dbdf6ec875e',template=`**中文 😀**\r\n![](opennexus-rich-image-${marker})\r\n`
  await h.image.importFile(h.file,{template,marker},h.key,1)
  expect(h.calls.find(request=>request.kind==='prepare_rich_image')).toEqual({kind:'prepare_rich_image',draft_id:'a',edit_session:'lease-a',generation:1,template,marker,content_base64:'iVBORw0KGgpw'})
  expect(h.calls.some(request=>request.kind==='prepare_image')).toBe(false)
  expect(h.image.state.unknown).toBe(true);await h.image.check()
  expect(h.calls.filter(request=>request.kind==='apply_image')).toHaveLength(1)
  expect(h.inserted()).toBe(1);expect(h.notes.state.content).toBe(`**中文 😀**\r\n![](../${imagePath})\r\n`)
})

async function interruptedCanvas(newFile = false) {
  const h = harness('lost-prepare', true)
  if (newFile) Object.assign(h.draft(), { file_id: null, saved_generation: 0, base_hash: '' })
  await h.notes.openDraft('a'); h.image.bind()
  await h.image.importFile(h.file, { x: 30, y: 70 }, h.key, 1)
  return h
}

const writes = (calls: MobileRequest[]) => calls.filter(r => r.kind === 'apply_image' || r.kind === 'cancel_image')

it.each([
  { id: 'foreign' }, { path: 'other.canvas' }, { edit_session: 'other' }, { generation: 2 },
  { content: 'newer' }, { file_id: 'other' }, { base_hash: 'other' }, { saved_generation: 0 },
])('ignores a mismatched status after lost Canvas prepare %j', async change => {
  const h = await interruptedCanvas()
  h.replies.status = view => ({ ...view, draft: { ...view.draft, ...change } })
  await h.image.check()
  expect(h.calls.some(r => r.kind === 'observe_image')).toBe(false)
  expect(h.image.state.pending).toBeNull()
  expect(h.image.state.unknown).toBe(true)
  expect(h.notes.state.content).toBe(h.draft().content)
})

it.each([
  { draft_id: 'other' }, { path: 'other.canvas' }, { generation: 2 }, { content_before: 'foreign' },
  { operation_id: ' ' }, { state: 'cancelled' }, { size: 99 },
])('does not apply an invalid Canvas prepare %j', async change => {
  const h = harness('normal', true)
  await h.notes.openDraft('a'); h.image.bind()
  h.replies.image = (kind, reply) => kind === 'prepare_canvas_image' ? { ...reply, ...change } : reply
  await h.image.importFile(h.file, { x: 10, y: 10 }, h.key, 1)
  expect(writes(h.calls)).toEqual([])
  expect(h.image.state.pending).toBeNull()
  expect(h.image.state.unknown).toBe(true)
})

it.each(['retry', 'cancel'] as const)('never redirects %s to another image operation', async action => {
  const h = await interruptedCanvas()
  await h.image.check()
  const original = clone(h.image.state.pending)
  h.replies.image = (_, reply) => ({ ...reply, operation_id: 'other' })
  await h.image[action]()
  expect(writes(h.calls)).toEqual([])
  expect(h.image.state.pending).toEqual(original)
  expect(h.image.state.unknown).toBe(true)
  h.replies.image = (_, reply) => reply
  await h.image[action]()
  expect(writes(h.calls)).toEqual([{ kind: action === 'retry' ? 'apply_image' : 'cancel_image', operation_id: 'original-image-id' }])
  expect(h.inserted()).toBe(action === 'retry' ? 1 : 0)
  expect(h.image.state.pending).toBeNull()
})

it.each([
  { draft_id: 'elsewhere' }, { generation: 3 }, { content_after: 'other' }, { hash: 'other' },
  { reference: 'other' }, { asset_path: 'other' }, { size: 3 }, { error: 'UNKNOWN' },
])('keeps the reviewed image when observation changes %j', async change => {
  const h = await interruptedCanvas()
  await h.image.check()
  const original = clone(h.image.state.pending)
  h.replies.image = (_, reply) => ({ ...reply, ...change })
  await h.image.retry()
  expect(writes(h.calls)).toEqual([])
  expect(h.image.state.pending).toEqual(original)
})

it.each(['retry', 'cancel'] as const)('keeps the original operation on a foreign %s receipt', async action => {
  const h = await interruptedCanvas()
  await h.image.check()
  const before = h.notes.state.content
  h.replies.image = (kind, reply) => kind === 'observe_image' ? reply : { ...reply, operation_id: 'other' }
  await h.image[action]()
  expect(h.notes.state.content).toBe(before)
  expect(h.image.state.pending?.operation_id).toBe('original-image-id')
  expect(h.image.state.unknown).toBe(true)
  await h.image.check()
  expect(h.inserted()).toBe(action === 'retry' ? 1 : 0)
  expect(writes(h.calls)).toHaveLength(1)
  expect(h.image.state.pending).toBeNull()
})

it.each(['composition', 'invalid field', 'empty file'])('rejects a late picker without locking the Canvas for %s', async reason => {
  const h = harness('normal', true)
  await h.notes.openDraft('a')
  h.image.bind()
  if (reason === 'composition') h.notes.compositionStart()
  h.replies.canInsertImage = () => reason !== 'invalid field'
  const file = reason === 'empty file' ? new File([], 'empty.png') : h.file
  const importing = h.image.importFile(file, { x: 10, y: 20 }, h.key, 1)
  // A transient busy state makes the editor read-only before the rejection settles.
  expect(h.image.state.busy).toBe(false)
  await importing
  expect(h.image.state.error).toBe(reason === 'empty file' ? 'MOBILE_IMAGE_TOO_LARGE'
    : reason === 'composition' ? 'INPUT_COMPOSITION_ACTIVE' : 'CANVAS_EDITOR_CONTENT_CHANGED')
  expect(h.notes.state.composing).toBe(reason === 'composition')
  expect(h.calls.map(call => call.kind)).toEqual(['open_draft'])
  expect(h.image.state.pending).toBeNull()
  expect(h.image.state.unknown).toBe(false)
})

it.each(['flush', 'digest', 'reopen during read', 'reopen during prepare'])(
  'stops the initial Canvas import after interruption during %s', async stage => {
    const h = harness('normal', true)
    await h.notes.openDraft('a'); h.image.bind()
    const reopen = async () => { await h.notes.openDraft('a'); h.image.bind() }
    const file = { size: h.file.size, arrayBuffer: async () => {
      if (stage === 'reopen during read') await reopen()
      return h.file.arrayBuffer()
    } } as File
    h.replies.image = async (kind, reply) => {
      if (stage === 'reopen during prepare' && kind === 'prepare_canvas_image') await reopen()
      return reply
    }
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    const hashing = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
      if (stage === 'digest') h.image.pauseReview()
      return digest(algorithm, data)
    })
    try {
      const task = h.image.importFile(file, { x: 5, y: 7 }, h.key, 1)
      if (stage === 'flush') h.image.pauseReview()
      await task
      expect(hashing).toHaveBeenCalledTimes(stage === 'digest' || stage === 'reopen during prepare' ? 1 : 0)
    } finally { hashing.mockRestore() }
    expect(h.calls.filter(r => r.kind === 'prepare_canvas_image')).toHaveLength(stage === 'reopen during prepare' ? 1 : 0)
    expect(writes(h.calls)).toEqual([])
    expect(h.image.state.busy).toBe(false)
    expect(h.image.state.pending?.operation_id).toBe(stage === 'reopen during prepare' ? 'original-image-id' : undefined)
    expect(h.inserted()).toBe(0)
  },
)

it.each(['selection', 'file read', 'prepare reply'])('guards pending Canvas fields during %s', async phase => {
  const h = harness('normal', true)
  await h.notes.openDraft('a'); h.image.bind()
  let ready = phase !== 'selection', reads = 0
  h.replies.canInsertImage = () => ready
  h.replies.image = (kind, reply) => {
    if (kind === 'prepare_canvas_image' && phase === 'prepare reply') ready = false
    return reply
  }
  const file = { size: h.file.size, arrayBuffer: async () => {
    reads++
    if (phase === 'file read') ready = false
    return h.file.arrayBuffer()
  } } as File
  await h.image.importFile(file, { x: 10, y: 20 }, h.key, 1)
  expect(reads).toBe(phase === 'selection' ? 0 : 1)
  expect(h.calls.filter(r => r.kind === 'prepare_canvas_image')).toHaveLength(phase === 'prepare reply' ? 1 : 0)
  expect(writes(h.calls)).toEqual([])
  expect(h.inserted()).toBe(0)
  expect(h.image.state.error).toBe('CANVAS_EDITOR_CONTENT_CHANGED')
  if (phase === 'prepare reply') {
    await h.image.cancel()
    expect(writes(h.calls)).toEqual([{ kind: 'cancel_image', operation_id: 'original-image-id' }])
    expect(h.image.state.pending).toBeNull()
  }
})

it.each(['prepared', 'committed'] as const)('guards pending Canvas fields on a recovered %s image', async state => {
  const h = state === 'prepared' ? await interruptedCanvas() : harness('lost-apply', true)
  if (state === 'committed') {
    await h.notes.openDraft('a'); h.image.bind()
    await h.image.importFile(h.file, { x: 30, y: 70 }, h.key, 1)
  } else await h.image.check()
  const before = h.notes.state.content
  h.replies.canInsertImage = () => false
  await h.image.retry()
  expect(h.notes.state.content).toBe(before)
  expect(h.inserted()).toBe(0)
  expect(writes(h.calls)).toHaveLength(state === 'committed' ? 1 : 0)
  expect(h.image.state.pending?.operation_id).toBe('original-image-id')
  h.replies.canInsertImage = () => true
  await h.image.retry()
  expect(h.inserted()).toBe(1)
  expect(writes(h.calls)).toEqual([{ kind: 'apply_image', operation_id: 'original-image-id' }])
  expect(h.image.state.pending).toBeNull()
})

it('keeps later Canvas input while the prepare reply is in flight', async () => {
  const h = harness('normal', true)
  await h.notes.openDraft('a'); h.image.bind()
  h.replies.image = (kind, reply) => {
    if (kind === 'prepare_canvas_image') h.notes.edit('later input')
    return reply
  }
  await h.image.importFile(h.file, { x: 5, y: 7 }, h.key, 1)
  await h.image.retry()
  expect(writes(h.calls)).toEqual([])
  expect(h.notes.state.content).toBe('later input')
  expect(h.image.state.pending?.operation_id).toBe('original-image-id')
})

it('requires review before acting on a newly discovered Canvas import', async () => {
  const h = await interruptedCanvas()
  await h.image.cancel()
  expect(writes(h.calls)).toEqual([])
  expect(h.image.state.pending?.operation_id).toBe('original-image-id')
})

it.each([{ draft_id: 'other' }, { size: 8 }, { content_before: 'changed' }, { operation_id: '' }])(
  'does not adopt an unrelated pending image after a lost prepare %j', async change => {
    const h = await interruptedCanvas()
    h.replies.status = view => ({ ...view, pending_image: { ...view.pending_image!, ...change } })
    await h.image.check()
    expect(h.image.state.pending).toBeNull()
    expect(h.image.state.unknown).toBe(true)
    expect(h.calls.some(r => r.kind === 'observe_image')).toBe(false)
    h.replies.status = view => view
    await h.image.check()
    expect(h.image.state.pending?.operation_id).toBe('original-image-id')
    expect(writes(h.calls)).toEqual([])
  },
)

it.each(['mutation', 'save', 'missing mutation', 'missing save'])(
  'does not adopt a Canvas image from ambiguous prepare status (%s)', async mode => {
    const h = await interruptedCanvas()
    const before = h.notes.state.content
    h.replies.status = view => {
      const { draft } = view
      const common = { operation_id: 'other', file_id: draft.file_id!, path: draft.path,
        expected: draft.base_hash, state: 'prepared' as const, error: null }
      if (mode === 'mutation') view.pending_mutation = { ...common, kind: 'delete', destination: '' }
      if (mode === 'save') view.pending_save = { ...common, draft_id: draft.id,
        generation: draft.generation, content: draft.content }
      if (mode === 'missing mutation') Reflect.deleteProperty(view, 'pending_mutation')
      if (mode === 'missing save') Reflect.deleteProperty(view, 'pending_save')
      return view
    }
    await h.image.check()
    expect(h.image.state.error).toBe('MOBILE_IMAGE_NOT_CONFIRMED')
    expect(h.image.state.pending).toBeNull()
    expect(h.image.state.unknown).toBe(true)
    expect(h.calls.some(r => r.kind === 'observe_image')).toBe(false)
    h.replies.status = view => view
    await h.image.check()
    expect(h.image.state.pending?.operation_id).toBe('original-image-id')
    expect(h.calls.filter(r => r.kind === 'observe_image')).toEqual([{ kind: 'observe_image', operation_id: 'original-image-id' }])
    expect(writes(h.calls)).toEqual([])
    expect(h.notes.state.content).toBe(before)
  },
)

it.each(['missing save', 'missing mutation', 'foreign file', 'wrong base', 'foreign draft', 'both'])(
  'keeps checking an absent image with ambiguous operation fields (%s)', async mode => {
    const h = await interruptedCanvas(true)
    h.replies.status = view => {
      view.pending_image = null
      const { draft } = view
      if (mode === 'missing save') Reflect.deleteProperty(view, 'pending_save')
      if (mode === 'missing mutation') Reflect.deleteProperty(view, 'pending_mutation')
      if (mode === 'foreign file' || mode === 'both') {
        view.pending_mutation = { operation_id: 'delete', file_id: 'other', path: draft.path, expected: 'a'.repeat(64),
          kind: 'delete', destination: '', state: 'prepared', error: null }
      }
      if (mode === 'foreign draft' || mode === 'wrong base' || mode === 'both') {
        view.pending_save = { operation_id: 'save', file_id: null, draft_id: mode === 'foreign draft' ? 'other' : draft.id,
          expected: mode === 'wrong base' ? 'wrong' : '', path: draft.path, generation: draft.generation,
          content: draft.content, state: 'prepared', error: null }
      }
      return view
    }
    await h.image.check()
    expect(h.image.state.unknown).toBe(true)
    expect(h.notes.state.pendingSave).toBeNull()
    expect(h.notes.state.view?.pending_mutation).toBeNull()
    h.replies.status = view => ({ ...view, pending_image: null })
    await h.image.check()
    expect(h.image.state.unknown).toBe(false)
    expect(h.notes.state.content).toBe(h.draft().content)
    expect(h.calls.slice(-2).map(r => r.kind)).toEqual(['draft_status', 'draft_status'])
    expect(writes(h.calls)).toEqual([])
  },
)

it('allows draft writes after ruling out a Canvas image with a pending rename', async () => {
  const h = await interruptedCanvas()
  const { file_id, path, base_hash } = h.draft()
  h.replies.status = view => ({ ...view, pending_image: null, pending_mutation: {
    operation_id: 'move', kind: 'rename', file_id: file_id!, path, expected: base_hash,
    destination: 'moved.canvas', state: 'prepared', error: null,
  } })
  await h.image.check()
  expect(h.notes.state.view?.pending_mutation?.operation_id).toBe('move')
  h.notes.edit('{"nodes":[],"edges":[],"later":true}')
  const before = h.calls.length
  await h.image.importFile(h.file, { x: 30, y: 70 }, h.key, 2)
  expect(h.image.state.error).toBe('OPERATION_RECOVERY_REQUIRED')
  await expect(h.notes.save()).rejects.toThrow('OPERATION_RECOVERY_REQUIRED')
  expect(h.calls.slice(before)).toEqual([])
  await h.notes.flush()
  expect(h.draft().content).toBe(h.notes.state.content)
  expect(h.calls.slice(before).map(r => r.kind)).toEqual(['persist_draft'])
})

it('keeps a missing status field distinct from confirmed absence', async () => {
  const h = await interruptedCanvas()
  h.replies.status = view => { delete view.pending_image; return view }
  await h.image.check()
  expect(h.image.state.unknown).toBe(true)
  h.replies.status = view => ({ ...view, pending_image: null })
  await h.image.check()
  expect(h.image.state.unknown).toBe(false)
  expect(writes(h.calls)).toEqual([])
})

it.each(['base', 'new file', 'missing image', 'other image', 'missing mutation', 'unconfirmed edit'])(
  'keeps the reopened Canvas draft intact on a mismatched cancellation status (%s)', async variant => {
    const h = await interruptedCanvas(variant === 'new file')
    h.notes.edit('{"nodes":[],"edges":[],"later":true}')
    await h.notes.openDraft('a'); h.image.bind()
    const before = clone(h.notes.state.view)
    const original = clone(h.image.state.pending!)
    if (variant === 'unconfirmed edit') h.notes.edit('{"nodes":[],"latest":true}')
    const content = h.notes.state.content
    h.replies.status = view => {
      if (variant === 'base') view.draft.base_hash = 'unrelated'
      if (variant === 'new file') view.draft.file_id = 'another'
      if (variant === 'missing image') delete view.pending_image
      if (variant === 'other image') view.pending_image = { ...original, operation_id: 'another' }
      if (variant === 'missing mutation') Reflect.deleteProperty(view, 'pending_mutation')
      if (variant === 'unconfirmed edit') Object.assign(view.draft, { generation: 3, content })
      return view
    }
    await h.image.cancel()
    expect(h.notes.state.view).toEqual(before)
    expect(h.notes.state.persistedGeneration).toBe(2)
    expect(h.notes.state.content).toBe(content)
    expect(h.image.state.unknown).toBe(true)
    expect(h.image.state.pending?.state).toBe('cancelled')
    h.replies.status = view => view
    await h.image.check()
    expect(h.image.state.pending).toBeNull()
    expect(h.notes.state.content).toBe(content)
    expect(writes(h.calls)).toEqual([{ kind: 'cancel_image', operation_id: original.operation_id }])
  },
)

it('keeps a reopened Canvas draft write error visible when cancelling an old image', async () => {
  const h = await interruptedCanvas()
  await h.notes.openDraft('a'); h.image.bind()
  h.notes.reportError('QUOTA_EXCEEDED')
  await h.image.cancel()
  expect(h.notes.state.error).toBe('QUOTA_EXCEEDED')
  expect(h.image.state.pending).toBeNull()
})

it.each(['Canvas', 'Markdown', 'lost apply', 'new draft'])(
  'guards draft writes during image status interruption in %s', async mode => {
    const h = harness(mode === 'lost apply' ? 'lost-apply' : 'normal', mode !== 'Markdown')
    if (mode === 'new draft') Object.assign(h.draft(), { file_id: null, base_hash: '', saved_generation: 0 })
    await h.notes.openDraft('a'); h.image.bind()
    h.replies.status = () => { throw Error('MOBILE_HOST_INTERRUPTED') }
    await h.image.importFile(h.file, mode === 'Markdown' ? { from: 0, to: 0 } : { x: 7, y: 10 }, h.key, 1)
    if (mode === 'lost apply') await h.image.check()
    expect(h.image.state.pending?.state).toBe('committed')
    expect(h.notes.state.persistedGeneration).toBe(1)
    await expect(h.notes.flush()).rejects.toThrow('MOBILE_IMAGE_NOT_CONFIRMED')
    expect(h.calls.some(r => r.kind === 'persist_draft')).toBe(false)
    expect(h.notes.state.persistedGeneration).toBe(1)
    h.replies.status = view => view
    await h.image.check()
    expect(h.inserted()).toBe(1)
    expect(h.notes.state.persistedGeneration).toBe(2)
    expect(h.image.state.pending).toBeNull()
    expect(writes(h.calls)).toEqual([{ kind: 'apply_image', operation_id: 'original-image-id' }])
    await h.notes.flush()
    expect(h.calls.some(r => r.kind === 'persist_draft')).toBe(false)
    const next = h.notes.state.content + '\n'
    h.notes.edit(next)
    await h.notes.flush()
    expect(h.draft().content).toBe(next)
    expect(h.draft().generation).toBe(3)
  },
)

for (const action of ['retry', 'cancel'] as const) {
  it.each(['external', 'restored', 'moved', 'missing', 'foreign', 'invalid hash', 'ambiguous', 'unfiled', 'read error'])(
    'checks the original Canvas file independently of image ' + action + ' (%s)', async scenario => {
      const unfiled = scenario === 'unfiled'
      const h = harness('lost-prepare', true)
      const base = h.draft().base_hash
      if (unfiled) Object.assign(h.draft(), { file_id: null, base_hash: '', saved_generation: 0 })
      await h.notes.openDraft('a'); h.image.bind()
      const content = '{"nodes":[],"edges":[],"external":true}'
      const other = { file_id: 'file-a', path: h.draft().path, content, revision: 2,
        hash: createHash('sha256').update(content).digest('hex'), deleted: false, is_folder: false }
      if (!unfiled) {
        h.replies.status = view => ({ ...view, current: { ...other } })
        await h.notes.checkResult()
        expect(h.notes.state.savedVersionChanged).toBe(true)
      }
      const before = clone(h.notes.state.view)
      await h.image.importFile(h.file, { x: 30, y: 70 }, h.key, 1)
      await h.image.check()
      const original = clone(h.image.state.pending!)
      const reply = { ...other }
      h.replies.status = view => {
        if (scenario === 'restored') return view
        if (scenario === 'missing') return { ...view, current: null, current_error: 'FILE_NOT_FOUND' }
        if (scenario === 'read error') return { ...view, current: null, current_error: 'FILESYSTEM_ERROR' }
        if (scenario === 'foreign') reply.file_id = 'replacement'
        if (scenario === 'moved') reply.path = 'moved.canvas'
        if (scenario === 'invalid hash') reply.content = 'different'
        return { ...view, current: reply, current_error: scenario === 'ambiguous' ? 'FILE_NOT_FOUND' : null }
      }
      await h.image[action]()
      const accepted = ['external', 'restored', 'moved', 'missing'].includes(scenario)
      if (!accepted) {
        expect(h.notes.state.view).toEqual(before)
        expect(h.notes.state.savedVersionChanged).toBe(!unfiled)
        expect(h.image.state.pending?.state).toBe(action === 'retry' ? 'committed' : 'cancelled')
        expect(h.image.state.unknown).toBe(true)
        h.replies.status = view => unfiled ? view : { ...view, current: { ...other } }
        await h.image.check()
      }
      reply.content = 'mutated after receipt'
      expect(h.notes.state.savedVersionChanged).toBe(!['restored', 'missing', 'unfiled'].includes(scenario))
      expect(h.notes.state.lastSaveConfirmed).toBe(false)
      expect(h.notes.unavailableSaveTarget()).toBe(scenario === 'missing' || scenario === 'moved')
      if (h.notes.state.savedVersionChanged) expect(h.notes.state.view!.current!.content).toBe(content)
      expect(h.notes.state.view!.draft.base_hash).toBe(unfiled ? '' : base)
      expect(h.notes.state.savedGeneration).toBe(unfiled ? 0 : 1)
      expect(h.notes.state.content).toBe(action === 'retry' ? original.content_after : original.content_before)
      expect(h.image.state.pending).toBeNull()
      expect(h.inserted()).toBe(action === 'retry' ? 1 : 0)
      expect(writes(h.calls)).toEqual([{ kind: action === 'retry' ? 'apply_image' : 'cancel_image', operation_id: original.operation_id }])
      expect(h.calls.some(r => r.kind.endsWith('_save') || r.kind === 'persist_draft')).toBe(false)
    },
  )
}

it.each(['MOBILE_IMAGE_NOT_CONFIRMED', 'CANVAS_EDITOR_CONTENT_CHANGED', 'DRAFT_SESSION_CHANGED'])(
  'preserves unrelated feedback while an image status blocks navigation (%s)', async code => {
    const h = harness('normal', true)
    await h.notes.openDraft('a'); h.image.bind()
    h.replies.status = () => { throw Error('MOBILE_HOST_INTERRUPTED') }
    await h.image.importFile(h.file, { x: 7, y: 10 }, h.key, 1)
    const content = h.notes.state.content
    h.notes.reportError(code)
    await expect(h.notes.openNote('another')).rejects.toThrow('MOBILE_IMAGE_NOT_CONFIRMED')
    expect(h.notes.state.error).toBe(code)
    h.replies.status = view => view
    await h.image.check()
    expect(h.image.state.pending).toBeNull()
    expect(h.notes.state).toMatchObject({ error: code, content, persistedGeneration: 2, savedGeneration: 1 })
    expect(h.calls.some(r => r.kind === 'open_note' || r.kind === 'persist_draft')).toBe(false)
    expect(writes(h.calls)).toHaveLength(1)
  },
)

it.each(['interrupted', 'cancelled', 'wrong operation', 'missing draft', 'wrong payload'])(
  'revokes image rescue creation before observing an earlier import (%s)', async stage => {
    const h = harness('normal', true)
    await h.notes.openDraft('a'); h.image.bind()
    h.replies.status = () => { throw Error('DRAFT_NOT_FOUND') }
    await h.image.importFile(h.file, { x: 7, y: 10 }, h.key, 1)
    const original = clone(h.image.state.pending!)
    expect(original.state).toBe('committed')
    h.notes.reportError('QUOTA_EXCEEDED')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    h.replies.image = async (_, reply) => {
      await gate
      if (stage === 'interrupted') throw Error('MOBILE_HOST_INTERRUPTED')
      if (stage === 'missing draft') throw Error('DRAFT_NOT_FOUND')
      if (stage === 'cancelled') return { ...reply, state: 'cancelled' }
      if (stage === 'wrong operation') return { ...reply, operation_id: 'different' }
      return { ...reply, content_after: reply.content_before }
    }
    const check = h.image.check()
    try {
      await expect(h.notes.copy('Before.canvas')).rejects.toThrow('MOBILE_IMAGE_NOT_CONFIRMED')
    } finally { release(); await check }
    const code = stage === 'interrupted' ? 'MOBILE_HOST_INTERRUPTED'
      : stage === 'missing draft' ? 'DRAFT_NOT_FOUND' : 'MOBILE_IMAGE_NOT_CONFIRMED'
    expect(h.image.state.error).toBe(code)
    expect(h.image.state.pending).toEqual(original)
    await expect(h.notes.copy('After.canvas')).rejects.toThrow('MOBILE_IMAGE_NOT_CONFIRMED')
    expect(h.notes.state.error).toBe('QUOTA_EXCEEDED')
    expect(h.notes.state.content).toBe(original.content_after)
    expect(h.calls.filter(r => r.kind === 'draft_status')).toHaveLength(1)
    expect(h.calls.some(r => r.kind === 'create_draft' || r.kind === 'persist_draft')).toBe(false)
    h.replies.image = (_, reply) => reply
    h.replies.status = view => view
    await h.image.check()
    expect(h.image.state.pending).toBeNull()
    expect(h.inserted()).toBe(1)
    expect(writes(h.calls)).toEqual([{ kind: 'apply_image', operation_id: original.operation_id }])
  },
)

it('revokes an unsent image rescue when the original status check restarts during flush', async () => {
  const h = harness('normal', true)
  await h.notes.openDraft('a'); h.image.bind()
  h.replies.status = () => { throw Error('DRAFT_SESSION_CHANGED') }
  await h.image.importFile(h.file, { x: 7, y: 10 }, h.key, 1)
  const copy = h.notes.copy('Recovery.canvas')
  await Promise.resolve()
  h.replies.status = () => { throw Error('MOBILE_HOST_INTERRUPTED') }
  const check = h.notes.acceptImage(h.image.state.pending!, () => false)
  await Promise.all([
    expect(copy).rejects.toThrow('MOBILE_IMAGE_NOT_CONFIRMED'),
    expect(check).rejects.toThrow('MOBILE_HOST_INTERRUPTED'),
  ])
  expect(h.notes.reviewCopy('Recovery.canvas')).toBeUndefined()
  expect(h.calls.some(r => r.kind === 'create_draft' || r.kind === 'persist_draft')).toBe(false)
})

it('reports an actual checkout failure with the same code as an image guard', async () => {
  const notes = createNoteSession((async () => { throw Error('MOBILE_IMAGE_NOT_CONFIRMED') }) as NativeRequest)
  cleanups.push(() => notes.dispose())
  await expect(notes.openNote('another')).rejects.toThrow('MOBILE_IMAGE_NOT_CONFIRMED')
  expect(notes.state.error).toBe('MOBILE_IMAGE_NOT_CONFIRMED')
})

it.each(['base', 'missing image'])('does not adopt a mismatched committed image status (%s)', async variant => {
  const h = await interruptedCanvas()
  await h.image.check()
  const before = clone(h.notes.state.view)
  h.replies.status = view => {
    if (variant === 'base') view.draft.base_hash = 'unrelated'
    else delete view.pending_image
    return view
  }
  await h.image.retry()
  expect(h.notes.state.view).toEqual(before)
  expect(h.notes.state.persistedGeneration).toBe(1)
  expect(h.image.state.pending?.state).toBe('committed')
  h.replies.status = view => view
  await h.image.check()
  expect(h.notes.state.persistedGeneration).toBe(2)
  expect(h.image.state.pending).toBeNull()
  expect(h.inserted()).toBe(1)
  expect(writes(h.calls)).toHaveLength(1)
})

it('allows cancellation but not replay of an older image after reopening a later draft', async () => {
  const h = await interruptedCanvas()
  h.notes.edit('later input')
  await h.notes.openDraft('a'); h.image.bind()
  expect(h.image.state.pending?.operation_id).toBe('original-image-id')
  await h.image.retry()
  expect(writes(h.calls)).toEqual([])
  await h.image.cancel()
  expect(writes(h.calls)).toEqual([{ kind: 'cancel_image', operation_id: 'original-image-id' }])
  expect(h.image.state.pending).toBeNull()
  expect(h.notes.state.content).toBe('later input')
})

it('does not clear another binding while refreshing a committed import', async () => {
  const h = harness('normal', true)
  await h.notes.openDraft('a'); h.image.bind()
  h.replies.status = view => {
    h.notes.state.view!.pending_image = { ...h.image.state.pending!, state: 'prepared', operation_id: 'next-image' }
    h.image.bind()
    return view
  }
  await h.image.importFile(h.file, { x: 7, y: 10 }, h.key, 1)
  expect(h.image.state.pending?.operation_id).toBe('next-image')
  expect(h.image.state.busy).toBe(false)
})

it.each(['same size, other bytes', 'other position', 'other node ID', 'changed metadata', 'wrong path', 'extra node'])(
  'rejects a recovered Canvas candidate with %s before observing or replaying it', async variant => {
    const h = await interruptedCanvas()
    const before = h.notes.state.content
    h.replies.status = view => {
      const item = view.pending_image!
      const after = JSON.parse(item.content_after)
      const node = after.nodes[0]
      if (variant === 'same size, other bytes') {
        item.hash = '1cd153041b3d879295c47092b98f7458eb01d021db67f47e8d7f76d93d8b8ff5'
        node.file = item.reference = item.asset_path = `attachments/1c/${item.hash}.png`
      } else if (variant === 'other position') node.x++
      else if (variant === 'other node ID') node.id = 'image-another-id'
      else if (variant === 'changed metadata') delete after.original
      else if (variant === 'wrong path') node.file = item.reference = item.asset_path = 'attachments/other.png'
      else after.nodes.unshift({ ...node, id: 'second' })
      item.content_after = JSON.stringify(after)
      return view
    }
    await h.image.check()
    expect(h.calls.some(r => r.kind === 'observe_image')).toBe(false)
    expect(h.image.state.unknown).toBe(true)
    expect(h.image.state.pending).toBeNull()
    expect(h.notes.state.content).toBe(before)
    h.replies.status = view => view
    await h.image.check()
    expect(h.image.state.pending?.operation_id).toBe('original-image-id')
    expect(writes(h.calls)).toEqual([])
  },
)

it.each([{ from: 4, to: 6 }, { template: 'line ![](opennexus-rich-image-id)', marker: 'id' }])(
  'checks exact Markdown placement for %j before apply', async selection => {
    const h = harness()
    await h.notes.openDraft('a'); h.image.bind()
    h.replies.image = (kind, reply) => kind.startsWith('prepare_')
      ? { ...reply, content_after: 'wrong ' + reply.content_after } : reply
    await h.image.importFile(h.file, selection, h.key, 1)
    expect(writes(h.calls)).toEqual([])
    expect(h.image.state.error).toBe('MOBILE_IMAGE_NOT_CONFIRMED')
    expect(h.notes.state.content).toBe(h.draft().content)
  },
)

it('pins Canvas placement before asynchronous file reads and permits reordered object keys', async () => {
  const h = harness('normal', true)
  await h.notes.openDraft('a'); h.image.bind()
  const point = { x: 4, y: -20 }
  h.replies.image = (_, reply) => {
    const after = JSON.parse(reply.content_after)
    reply.content_after = JSON.stringify({ original: after.original, edges: [], nodes: after.nodes }, null, 2) + '\n'
    return reply
  }
  const importing = h.image.importFile(h.file, point, h.key, 1)
  point.x = 999
  await importing
  expect(JSON.parse(h.notes.state.content).nodes[0]).toMatchObject({ x: 4, y: -20 })
  expect(h.inserted()).toBe(1)
})

async function reopenedCanvas(variant: string) {
  const h = harness('normal', true)
  const draft = h.draft()
  const nodes = ['a', 'b'].map((id, i) => ({ id, type: 'text', x: i * 140, y: 0, width: 120, height: 80, text: id }))
  const edges = [{ id: 'e', fromNode: 'a', toNode: 'b' }]
  const extra = { original: ['keep', 'all'] }
  if (variant === 'existing image ID') nodes.push({ ...nodes[0]!, id: 'image-old' })
  draft.content = JSON.stringify({ nodes, edges, extra })
  const image = { file: imagePath, id: 'image-old', type: 'file', x: -100, y: 200, width: 320, height: 240 }
  if (variant === 'node') nodes[0]!.text = 'changed'
  if (variant === 'edge') edges.pop()
  if (variant === 'metadata') extra.original.reverse()
  if (variant === 'duplicate') nodes.push({ ...nodes[0]!, id: 'c' })
  if (variant === 'id') image.id = 'image-other'
  if (variant === 'width') image.width++
  if (variant === 'fraction') image.x = 0.5
  if (variant === 'bounds') image.y = 1000001
  if (variant === 'file') image.file = 'other.png'
  h.setPending({
    operation_id: 'old', draft_id: draft.id, path: draft.path, generation: draft.generation,
    asset_path: imagePath, reference: imagePath, hash: imageHash, size: 9, state: 'prepared', error: null,
    content_before: draft.content, content_after: JSON.stringify({ extra, edges, nodes: [...nodes, image] }),
  })
  await h.notes.openDraft('a'); h.image.bind()
  return h
}

it.each(['node', 'edge', 'metadata', 'duplicate', 'existing image ID', 'id', 'width', 'fraction', 'bounds', 'file'])(
  'blocks a changed reopened Canvas image (%s) but allows cancelling the original', async variant => {
    const h = await reopenedCanvas(variant)
    const before = h.notes.state.content
    await h.image.retry()
    expect(writes(h.calls)).toEqual([])
    expect(h.image.state.error).toBe('MOBILE_IMAGE_NOT_CONFIRMED')
    expect(h.image.state.pending?.operation_id).toBe('old')
    await h.image.cancel()
    expect(writes(h.calls)).toEqual([{ kind: 'cancel_image', operation_id: 'old' }])
    expect(h.image.state.pending).toBeNull()
    expect(h.notes.state.content).toBe(before)
    expect(h.draft().content).toBe(before)
  },
)

it('keeps the current editor when a changed reopened Canvas image is reported committed', async () => {
  const h = await reopenedCanvas('edge')
  const before = h.notes.state.content
  h.replies.image = (kind, reply) => kind === 'observe_image' ? { ...reply, state: 'committed' } : reply
  await h.image.check()
  expect(h.inserted()).toBe(0)
  expect(h.notes.state.content).toBe(before)
  expect(h.image.state.error).toBe('MOBILE_IMAGE_NOT_CONFIRMED')
  expect(writes(h.calls)).toEqual([])
})

it.each(['retry', 'cancel'] as const)('ignores stale Canvas image %s during file verification', async action => {
  const h = await reopenedCanvas('valid')
  const next = { ...h.image.state.pending!, operation_id: 'next-image' }
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  const hashing = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (algorithm, data) => {
    h.notes.state.view!.pending_image = next
    h.image.bind()
    return digest(algorithm, data)
  })
  try {
    await h.image[action]()
    expect(hashing).toHaveBeenCalledTimes(1)
    expect(h.image.state.pending).toEqual(next)
    expect(h.notes.state.view!.pending_image).toEqual(next)
    expect(h.notes.state.persistedGeneration).toBe(1)
    expect(writes(h.calls)).toEqual([{ kind: action === 'retry' ? 'apply_image' : 'cancel_image', operation_id: 'old' }])
  } finally { hashing.mockRestore() }
})

it.each(['retry', 'cancel'] as const)('keeps a new binding across the Canvas image review boundary during %s status', async action => {
  const h = await reopenedCanvas('valid')
  const next = { ...h.image.state.pending!, operation_id: 'next-image' }
  h.replies.status = view => {
    h.notes.state.view!.pending_image = next
    h.image.bind()
    return view
  }
  await h.image[action]()
  expect(h.image.state.pending).toEqual(next)
  expect(h.notes.state.view!.pending_image).toEqual(next)
  expect(h.image.state.busy).toBe(false)
  expect(writes(h.calls)).toEqual([{ kind: action === 'retry' ? 'apply_image' : 'cancel_image', operation_id: 'old' }])
})

it.each(['retry', 'cancel'] as const)('drops an old observation at the Canvas image review boundary during %s', async action => {
  const h = await reopenedCanvas('valid')
  const before = h.notes.state.content
  h.replies.image = async (kind, reply) => {
    if (kind === 'observe_image') {
      h.setPending({ ...reply, operation_id: 'next-image' })
      // Reopening can preserve the original draft ID, lease and generation.
      await h.notes.openDraft('a')
    }
    return reply
  }
  await h.image[action]()
  h.image.bind()
  expect(writes(h.calls)).toEqual([])
  expect(h.image.state.pending?.operation_id).toBe('next-image')
  expect(h.notes.state.content).toBe(before)
  expect(h.inserted()).toBe(0)
})

it('accepts a reopened Canvas image with reordered keys and exactly one new node', async () => {
  const h = await reopenedCanvas('valid')
  const after = h.image.state.pending!.content_after
  await h.image.retry()
  expect(h.notes.state.content).toBe(after)
  expect(writes(h.calls)).toEqual([{ kind: 'apply_image', operation_id: 'old' }])
  expect(h.inserted()).toBe(1)
  expect(h.image.state.pending).toBeNull()
})

async function existingCanvas(edited = false) {
  const h = harness('normal', true)
  await h.notes.openDraft('a'); h.image.bind()
  const draft = h.draft()
  const hash = '1cd153041b3d879295c47092b98f7458eb01d021db67f47e8d7f76d93d8b8ff5'
  const path = `attachments/1c/${hash}.png`
  const node = { id: 'image-earlier', type: 'file', file: path, x: 1, y: 2, width: 320, height: 240 }
  h.setPending({
    operation_id: 'earlier', draft_id: draft.id, path: draft.path, generation: draft.generation,
    asset_path: path, reference: path, hash, size: 9, state: 'prepared', error: null,
    content_before: draft.content, content_after: JSON.stringify({ ...JSON.parse(draft.content), nodes: [node] }),
  })
  if (edited) h.notes.edit('{"nodes":[],"edges":[],"later":true}')
  await h.image.importFile(h.file, { x: 80, y: 90 }, h.key, h.notes.state.generation)
  expect(h.image.state.error).toBe('PENDING_IMAGE_REQUIRES_REVIEW')
  expect(h.image.state.pending).toBeNull()
  expect(h.image.state.unknown).toBe(true)
  expect(h.calls.at(-1)?.kind).toBe('prepare_canvas_image')
  return h
}

it.each(['check', 'retry', 'cancel'] as const)('only discovers the existing Canvas import on first %s after rejection', async action => {
  const h = await existingCanvas()
  await h.image[action]()
  expect(h.image.state.pending?.operation_id).toBe('earlier')
  expect(h.calls.slice(-2)).toEqual([
    { kind: 'draft_status', draft_id: 'a' },
    { kind: 'observe_image', operation_id: 'earlier' },
  ])
  expect(writes(h.calls)).toEqual([])
  await h.image.cancel()
  expect(writes(h.calls)).toEqual([{ kind: 'cancel_image', operation_id: 'earlier' }])
  expect(h.image.state.pending).toBeNull()
  expect(h.image.state.unknown).toBe(false)
  expect(h.calls.filter(r => r.kind === 'prepare_canvas_image')).toHaveLength(1)
  expect(h.inserted()).toBe(0)
})

it('keeps the flushed edit when cancelling an existing Canvas import from an older generation', async () => {
  const h = await existingCanvas(true)
  const before = h.notes.state.content
  await h.image.check()
  expect(h.image.state.pending?.generation).toBe(1)
  await h.image.retry()
  expect(writes(h.calls)).toEqual([])
  await h.image.cancel()
  expect(writes(h.calls)).toEqual([{ kind: 'cancel_image', operation_id: 'earlier' }])
  expect(h.notes.state.content).toBe(before)
  expect(h.draft().content).toBe(before)
  expect(h.image.state.pending).toBeNull()
})

it('explicitly retries only the reviewed existing Canvas import', async () => {
  const h = await existingCanvas()
  await h.image.check()
  await h.image.retry()
  expect(writes(h.calls)).toEqual([{ kind: 'apply_image', operation_id: 'earlier' }])
  expect(JSON.parse(h.notes.state.content).nodes[0]).toMatchObject({ id: 'image-earlier', x: 1, y: 2 })
  expect(h.inserted()).toBe(1)
})

it.each(['session', 'draft', 'asset', 'missing'])('does not adopt a bad existing Canvas import response (%s)', async variant => {
  const h = await existingCanvas()
  h.replies.status = view => {
    if (variant === 'session') view.draft.edit_session = 'another'
    if (variant === 'draft') view.pending_image!.draft_id = 'another'
    if (variant === 'asset') view.pending_image!.asset_path = imagePath
    if (variant === 'missing') delete view.pending_image
    return view
  }
  await h.image.check()
  expect(h.calls.some(r => r.kind === 'observe_image')).toBe(false)
  expect(h.image.state.pending).toBeNull()
  expect(h.image.state.unknown).toBe(true)
  h.replies.status = view => view
  await h.image.check()
  expect(h.image.state.pending?.operation_id).toBe('earlier')
  expect(writes(h.calls)).toEqual([])
})

it('a later status error cannot turn a lost prepare into an existing Canvas import rejection', async () => {
  const h = await interruptedCanvas()
  h.replies.status = () => { throw Error('PENDING_IMAGE_REQUIRES_REVIEW') }
  await h.image.check()
  h.replies.status = view => {
    view.pending_image!.content_after = view.pending_image!.content_after.replace('"x":30', '"x":50')
    return view
  }
  await h.image.check()
  expect(h.image.state.pending).toBeNull()
  expect(h.image.state.unknown).toBe(true)
  expect(h.calls.some(r => r.kind === 'observe_image')).toBe(false)
})
