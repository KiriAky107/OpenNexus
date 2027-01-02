import { expect, it, vi } from 'vitest'
import { createNoteSession, reviewListedSave } from './noteSession'
import { contentHash } from './mutationReceipt'
import type { Draft, DraftView, NativeRequest, MobileRequest, SaveIntent } from './types'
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
  draft: { id: 'board', file_id: 'file-a', path: 'a.canvas', edit_session: 'edit-a', base_hash: 'a461bf77bc4e4d732f7afc121c70e7f70ed8bf225a082a4e01951d1eb6b5c278',
    generation: 1, saved_generation: 1, content: '{"nodes":[],"edges":[]}' },
  current: null, current_error: null, pending_save: null, pending_mutation: null,
}
const other = { ...initial, draft: { ...initial.draft, id: 'other', file_id: 'file-b', edit_session: 'edit-b', path: 'b.canvas' } }
const first = '{"nodes":[],"edges":[],"label":"first"}'
const latest = '{"nodes":[],"edges":[],"label":"最新修改"}\r\n'

const firstHash = '63d0a0f75865f1cbe967efffd33c6113d2d79c8a93ede41d514609b014d7927d'

async function firstSaveRecovery(lost: boolean, interrupt?: 'open_note' | 'observe_save') {
  const calls: MobileRequest[] = []
  const draft = { ...initial.draft, file_id: null, base_hash: '', saved_generation: 0, content: first }
  const intent: SaveIntent = { operation_id: 'save-first', draft_id: draft.id, file_id: null, expected: '',
    generation: 1, path: draft.path, content: first, state: 'prepared', error: null }
  const saved = { ...draft, file_id: 'new-file', base_hash: firstHash, saved_generation: 1 }
  const current = { file_id: saved.file_id, path: saved.path, content: first, hash: firstHash,
    deleted: false, is_folder: false, revision: 1 }
  const status: DraftView = { ...initial, draft: { ...saved }, current, pending_image: null }
  const observed = { ...intent, state: 'committed' }
  let failRead = !lost
  const rpc = async (request: MobileRequest) => {
    calls.push(request)
    if (request.kind === interrupt) throw Error('MOBILE_HOST_INTERRUPTED')
    if (request.kind === 'open_draft') return calls.length === 1 ? { ...initial, draft } : status
    if (request.kind === 'open_note') return status
    if (request.kind === 'observe_save') return observed
    if (request.kind === 'persist_draft') return { ...(request.generation === 1 ? draft : saved),
      generation: request.generation, content: request.content }
    if (request.kind === 'prepare_save') return intent
    if (request.kind === 'apply_save') {
      if (lost) throw Error('MOBILE_HOST_INTERRUPTED')
      return { ...intent, state: 'committed' }
    }
    if (request.kind === 'draft_status') {
      if (failRead) { failRead = false; throw Error('MOBILE_HOST_INTERRUPTED') }
      return status
    }
    throw Error('Unexpected ' + request.kind)
  }
  const session = createNoteSession(rpc as NativeRequest)
  await session.openDraft(draft.id)
  if (lost) await expect(session.save()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
  else await session.save()
  return { session, calls, saved, status, current, intent, observed }
}

for (const lost of [false, true]) {
  it.each(['draft', 'file', 'clean', 'external', 'deleted', 'same path', 'wrong base', 'wrong file', 'wrong path',
    'wrong current', 'bad hash', 'stale text', 'other generation', 'old lease', 'late input', 'clean replacement',
    ...(lost ? ['wrong operation', 'not committed', 'prepared', 'substituted'] : [])])(
    `checks first Canvas save on reopen (lost apply: ${lost}, %s)`, async scenario => {
      const { session, calls, saved, status, current, intent, observed } = await firstSaveRecovery(lost)
      try {
        const later = JSON.stringify({ nodes: [
          { id: 'text', type: 'text', text: 'more', opennexusHandwriting: { strokes: [{ points: [{ x: 9, y: 8 }] }] } },
          { id: 'image', type: 'file', file: 'assets/photo.png' },
        ], edges: [] })
        const prepared = scenario === 'prepared' || scenario === 'substituted'
        const dirty = !prepared && scenario !== 'clean replacement' && scenario !== 'clean'
        if (dirty) session.edit(later)
        status.draft = { ...saved, edit_session: 'edit-c', ...(dirty ? { generation: 2, content: later } : {}) }
        const next = status.draft
        if (scenario === 'same path') next.id = 'other'
        if (scenario === 'wrong base') next.base_hash = 'a'.repeat(64)
        if (scenario === 'wrong file') next.file_id = current.file_id = 'replacement'
        if (scenario === 'wrong path') next.path = current.path = 'b.canvas'
        if (scenario === 'wrong current') current.file_id = 'replacement'
        if (scenario === 'bad hash') current.content = latest
        if (scenario === 'stale text') next.content = first
        if (scenario === 'other generation') next.generation++
        if (scenario === 'old lease') next.edit_session = saved.edit_session
        if (scenario === 'deleted') { status.current = null; status.current_error = 'FILE_NOT_FOUND' }
        if (scenario === 'external' || scenario === 'clean replacement') {
          current.content = latest
          current.hash = await contentHash(latest)
          if (!dirty) { next.content = latest; next.base_hash = current.hash }
        }
        if (scenario === 'wrong operation') observed.operation_id = 'other'
        if (scenario === 'not committed') observed.state = 'prepared'
        if (prepared) {
          Object.assign(next, { file_id: null, base_hash: '', saved_generation: 0 })
          status.current = null
          status.pending_save = { ...intent, operation_id: scenario === 'prepared' ? intent.operation_id : 'other' }
        }
        let edited = false
        const review = { active() {
          if (scenario === 'late input' && !edited && calls.at(-1)?.kind === 'open_note') {
            edited = true
            queueMicrotask(() => session.edit(later + ' '))
          }
          return true
        } }
        const opening = prepared || scenario === 'draft' || scenario === 'deleted'
          ? session.openDraft('board') : session.openNote(next.file_id!, review)
        const bound = ['draft', 'file', 'clean', 'external', 'deleted'].includes(scenario)
        const badReceipt = ['wrong operation', 'not committed', 'substituted'].includes(scenario)
        if (bound || scenario === 'prepared') {
          await opening
          expect(session.state.view?.draft).toEqual(next)
          expect(session.state).toMatchObject({ content: dirty ? later : first, savedGeneration: bound ? 1 : 0,
            pendingSave: bound ? null : intent, saveRefreshError: null, savedVersionChanged: scenario === 'external' })
        } else {
          await expect(opening).rejects.toThrow(badReceipt ? 'MOBILE_SAVE_NOT_CONFIRMED' : 'MOBILE_EDITOR_CONTENT_CHANGED')
          expect(session.state.view?.draft).toMatchObject({ file_id: null, edit_session: 'edit-a' })
          expect(session.state.content).toBe(edited ? later + ' ' : dirty ? later : first)
          if (lost) expect(session.state).toMatchObject({ pendingSave: intent, saveReviewNeedsCheck: true })
          else expect(session.state.saveRefreshError?.outcome).toBe('committed')
          await session.retryOriginal()
          await session.cancelOriginal()
        }
        const observe = lost && !prepared && (bound || badReceipt)
        expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind))
          .toEqual(['prepare_save', 'apply_save', ...(observe ? ['observe_save'] : [])])
        if (observe) expect(calls.at(-1)).toEqual({ kind: 'observe_save', operation_id: intent.operation_id })
      } finally { session.dispose() }
    },
  )
}

it.each(['open_note', 'observe_save'] as const)('locks first Canvas save on reopen interrupted at %s', async step => {
  const { session, status, intent, calls } = await firstSaveRecovery(true, step)
  try {
    status.draft.edit_session = 'edit-c'
    await expect(session.openNote('new-file')).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
    expect(session.state).toMatchObject({ content: first, pendingSave: intent, saveReviewNeedsCheck: true })
    expect(session.state.view?.draft).toMatchObject({ file_id: null, edit_session: 'edit-a' })
    await session.retryOriginal()
    await session.cancelOriginal()
    expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind))
      .toEqual(['prepare_save', 'apply_save', ...(step === 'observe_save' ? ['observe_save'] : [])])
  } finally { session.dispose() }
})

it.each(['lost prepare', 'still prepared', 'foreign prepare', 'rejected', 'unsafe', 'cancelled', 'false commit',
  'missing outcome', 'wrong receipt', 'cancel error', 'quota rejection', 'lost observation', 'late typing', 'repeat conflict'])(
  'settles an unfiled Canvas on checkout after %s', async scenario => {
    const calls: MobileRequest[] = []
    const draft = { ...initial.draft, file_id: null, base_hash: '', saved_generation: 0, content: first }
    const intent: SaveIntent = { operation_id: 'save-new', draft_id: draft.id, file_id: null, expected: '',
      generation: 1, path: draft.path, content: first, state: 'prepared', error: null }
    const prepareOnly = ['lost prepare', 'still prepared', 'foreign prepare'].includes(scenario)
    let lease = 0
    const session = createNoteSession((async (r: MobileRequest) => {
      calls.push(r)
      if (r.kind === 'open_draft') {
        if (!lease++) return { ...initial, draft }
        const pending_save = scenario === 'still prepared' ? intent
          : scenario === 'foreign prepare' ? { ...intent, content: 'other' } : null
        return { ...initial, draft: { ...draft, content: latest, generation: 2, edit_session: 'rotated-' + lease },
          pending_save, pending_image: null }
      }
      if (r.kind === 'persist_draft') return { ...draft, generation: r.generation, content: r.content }
      if (r.kind === 'prepare_save' && !prepareOnly) return intent
      if (r.kind === 'prepare_save' || r.kind === 'apply_save') throw Error('MOBILE_HOST_INTERRUPTED')
      if (r.kind === 'observe_save') {
        if (scenario === 'late typing') session.edit(latest + ' ')
        if (scenario === 'lost observation') throw Error('MOBILE_HOST_INTERRUPTED')
        if (scenario === 'missing outcome') return intent
        if (scenario === 'false commit') return { ...intent, state: 'committed' }
        if (scenario === 'cancelled' || scenario === 'cancel error') {
          return { ...intent, state: 'cancelled', error: scenario === 'cancel error' ? 'QUOTA_EXCEEDED' : null }
        }
        return { ...intent, state: 'rejected', operation_id: scenario === 'wrong receipt' ? 'foreign' : intent.operation_id,
          error: scenario === 'unsafe' ? 'UNSAFE_PATH' : scenario === 'quota rejection' ? 'QUOTA_EXCEEDED' : 'REVISION_CONFLICT' }
      }
      throw Error('Unexpected ' + r.kind)
    }) as NativeRequest)
    try {
      await session.openDraft(draft.id)
      await expect(session.save()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
      session.edit(latest)
      const opening = session.openDraft(draft.id)
      if (['lost prepare', 'still prepared', 'rejected', 'cancelled', 'unsafe', 'repeat conflict'].includes(scenario)) {
        await opening
        if (scenario === 'repeat conflict') await session.openDraft(draft.id)
        const conflict = scenario === 'rejected' || scenario === 'repeat conflict'
        expect(session.state).toMatchObject({ firstSaveConflict: conflict, unknownSave: scenario === 'still prepared',
          pendingSave: scenario === 'still prepared' ? intent : null, saveReviewNeedsCheck: false,
          error: conflict ? 'REVISION_CONFLICT' : scenario === 'unsafe' ? 'UNSAFE_PATH' : '' })
        expect(session.state.view?.draft.edit_session).toBe('rotated-' + lease)
      } else {
        await expect(opening).rejects.toThrow(scenario === 'late typing' ? 'MOBILE_EDITOR_CONTENT_CHANGED'
          : scenario === 'lost observation' ? 'MOBILE_HOST_INTERRUPTED' : 'MOBILE_SAVE_NOT_CONFIRMED')
        expect(session.state.view?.draft.edit_session).toBe('edit-a')
        expect(session.state).toMatchObject({ unknownSave: true, firstSaveConflict: false,
          pendingSave: prepareOnly ? null : intent, saveReviewNeedsCheck: !prepareOnly })
        await session.retryOriginal()
        await session.cancelOriginal()
      }
      expect(session.state).toMatchObject({ content: scenario === 'late typing' ? latest + ' ' : latest,
        persistedGeneration: 2, savedGeneration: 0 })
      expect(calls.filter(r => r.kind.endsWith('_save'))).toEqual([
        { kind: 'prepare_save', draft_id: 'board', generation: 1, edit_session: 'edit-a' },
        ...(!prepareOnly ? [{ kind: 'apply_save', operation_id: 'save-new' }, { kind: 'observe_save', operation_id: 'save-new' }] : []),
      ])
    } finally { session.dispose() }
  },
)

for (const outcome of ['cancelled', 'rejected'] as const) {
  it.each(['reopen', 'listed', 'missing', 'settled on checkout', 'interrupted', 'same id', 'false commit',
    'lost prepare', 'new prepare', 'new checkout', 'new status', 'invalid base', 'stale lease', 'later typing'])(
    'keeps a settled first Canvas save closed after ' + outcome + ' (%s)', async scenario => {
      const calls: MobileRequest[] = []
      const draft = { ...initial.draft, file_id: null, base_hash: '', saved_generation: 0, content: first }
      const intent: SaveIntent = { ...original, operation_id: 'old', file_id: null, expected: '', generation: 1 }
      const conflict = outcome === 'rejected'
      const receipt = { ...intent, state: outcome, error: conflict ? 'REVISION_CONFLICT' : null }
      const stored: DraftView = { ...initial, draft, pending_image: null }
      let status: DraftView = stored
      let prepare = intent, lease = 0, reads = 0
      const session = createNoteSession((async (r: MobileRequest) => {
        calls.push(r)
        if (r.kind === 'open_draft') {
          if (!lease++) return { ...stored, pending_save: scenario === 'listed' ? null : intent }
          return { ...status, draft: { ...status.draft, edit_session: scenario === 'stale lease' ? draft.edit_session : 'lease-' + lease } }
        }
        if (r.kind === 'observe_save') return receipt
        if (r.kind === 'draft_status') {
          if (++reads === 1 && scenario === 'interrupted') throw Error('STATUS_INTERRUPTED')
          return status
        }
        if (r.kind === 'persist_draft') return { ...draft, edit_session: r.edit_session, generation: r.generation, content: r.content }
        if (r.kind === 'prepare_save') {
          if (['lost prepare', 'new checkout', 'new status'].includes(scenario)) throw Error('MOBILE_HOST_INTERRUPTED')
          return scenario === 'false commit' ? { ...prepare, state: 'committed' } : prepare
        }
        if (r.kind === 'apply_save') throw Error('MOBILE_HOST_INTERRUPTED')
        throw Error('Unexpected ' + r.kind)
      }) as NativeRequest)
      try {
        const reopen = () => session.openDraft('board')
        if (scenario === 'listed') {
          await session.openDraft('board', { active: () => true, validate: await reviewListedSave(receipt) })
        } else {
          await reopen()
          if (scenario === 'settled on checkout') await reopen()
          else if (scenario === 'missing') await session.checkResult()
          else if (scenario === 'interrupted') {
            await expect(session.cancelOriginal()).rejects.toThrow('STATUS_INTERRUPTED')
            await session.checkResult()
          } else await session.cancelOriginal()
        }
        expect(session.state).toMatchObject({ firstSaveConflict: conflict, pendingSave: null, savedGeneration: 0 })
        if (scenario.startsWith('new ')) prepare = { ...intent, operation_id: 'fresh' }
        if (scenario === 'same id' || scenario === 'false commit') {
          await expect(session.save()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
        } else if (scenario.startsWith('new ') || scenario === 'lost prepare') {
          await expect(session.save()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
        }
        session.edit(latest)
        status = { ...stored, draft: { ...draft, generation: 2, content: latest }, pending_save: prepare }
        if (scenario === 'new status' || scenario === 'lost prepare') {
          await session.flush()
          if (scenario === 'lost prepare') await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
          status.pending_save = { ...intent, operation_id: 'fresh' }
          await session.checkResult()
          status.pending_save.operation_id = 'mutated after read'
        } else if (scenario === 'new checkout') await reopen()
        else if (scenario === 'invalid base' || scenario === 'stale lease' || scenario === 'later typing') {
          status.pending_save = null
          if (scenario === 'invalid base') status.draft.base_hash = firstHash
          if (scenario === 'later typing') status.draft.content = first
          await expect(reopen()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
        } else if (scenario !== 'new prepare') await expect(reopen()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
        if (scenario.startsWith('new ') || scenario === 'lost prepare') {
          expect(session.state.pendingSave?.operation_id).toBe('fresh')
          expect(session.state.firstSaveConflict).toBe(false)
        } else {
          await session.retryOriginal()
          await session.cancelOriginal()
          expect(session.state.pendingSave).toBeNull()
          expect(session.state.firstSaveConflict).toBe(conflict)
        }
        expect(session.state).toMatchObject({ content: latest, generation: 2, savedGeneration: 0 })
        expect(calls.filter(r => r.kind === 'apply_save' || r.kind === 'cancel_save')).toEqual(
          scenario === 'new prepare' ? [{ kind: 'apply_save', operation_id: 'fresh' }] : [])
      } finally { session.dispose() }
    },
  )
}

it.each([true, false])('binds the first Canvas save to the original version after newer typing (lost apply: %s)', async lost => {
  const { session, calls, saved, status, current } = await firstSaveRecovery(lost)
  try {
    session.edit(latest)
    await session.flush()
    const newer = { ...saved, generation: 2, content: latest }
    const unrelated = { ...newer, file_id: 'foreign' }
    for (const wrong of [
      { draft: unrelated, current: { ...current, file_id: 'foreign' } },
      { draft: { ...newer, file_id: null } }, { draft: { ...newer, saved_generation: 2 } },
      { draft: { ...newer, base_hash: 'a'.repeat(64) } }, { current: { ...current, path: 'b.canvas' } },
      { current: { ...current, file_id: 'other' } }, { current: { ...current, content: latest } },
      { current: null }, { current_error: 'FILE_NOT_FOUND' },
    ]) {
      Object.assign(status, { draft: newer, current, current_error: null }, wrong)
      await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      expect(session.state.view?.draft.file_id).toBeNull()
      expect(session.state.content).toBe(latest)
      if (lost) expect(session.state.pendingSave?.operation_id).toBe('save-first')
      else expect(session.state.saveRefreshError?.outcome).toBe('committed')
    }
    Object.assign(status, { draft: newer, current, current_error: null })
    await session.checkResult()
    expect(session.state.view?.draft).toEqual(newer)
    expect(session.state).toMatchObject({ content: latest, generation: 2, persistedGeneration: 2, savedGeneration: 1,
      pendingSave: null, unknownSave: false, saveRefreshError: null })
    expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind)).toEqual(['prepare_save', 'apply_save'])
  } finally { session.dispose() }
})

it.each(['retryOriginal', 'cancelOriginal'] as const)(
  'guards a first Canvas file assignment against queued and later %s', async action => {
    const { session, calls, intent, observed, saved, status } = await firstSaveRecovery(true)
    try {
      session.edit(latest)
      observed.state = 'prepared'
      const writing = session.flush()
      const decision = session[action]()
      await writing
      await decision
      await session[action]()
      expect(session.state).toMatchObject({ content: latest, persistedGeneration: 2, savedGeneration: 0,
        pendingSave: intent, unknownSave: true, saveReviewNeedsCheck: true })
      expect(session.state.view?.draft.file_id).toBeNull()
      const later = { ...saved, generation: 2, content: latest }
      const current = status.current
      Object.assign(status, { draft: { ...later, file_id: null, base_hash: '', saved_generation: 0 },
        current: null, pending_save: intent })
      await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      await session[action]()
      expect(session.state.saveReviewNeedsCheck).toBe(true)
      Object.assign(status, { draft: later, current, pending_save: null })
      await session.checkResult()
      expect(session.state).toMatchObject({ content: latest, savedGeneration: 1, pendingSave: null,
        saveReviewNeedsCheck: false, view: { draft: later } })
      expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind)).toEqual(['prepare_save', 'apply_save'])
    } finally { session.dispose() }
  },
)

it.each(['image', 'mutation', 'missing field', 'valid'])(
  'guards a first Canvas file assignment while still prepared (%s)', async scenario => {
    const { session, calls, intent, status } = await firstSaveRecovery(true)
    try {
      session.edit(latest)
      Object.assign(status.draft, { base_hash: '', file_id: null, saved_generation: 0 })
      status.pending_save = intent
      status.current = null
      if (scenario === 'image') Object.assign(status, { pending_image: { operation_id: 'other' } })
      if (scenario === 'mutation') Object.assign(status, { pending_mutation: { operation_id: 'other' } })
      if (scenario === 'missing field') delete status.pending_image
      if (scenario !== 'valid') {
        await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
        expect(session.state.saveReviewNeedsCheck).toBe(true)
        Object.assign(status, { pending_mutation: null, pending_image: null })
      }
      await session.checkResult()
      expect(session.state).toMatchObject({ pendingSave: intent, unknownSave: true, saveReviewNeedsCheck: false,
        savedGeneration: 0, persistedGeneration: 1, content: latest })
      expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind)).toEqual(['prepare_save', 'apply_save'])
    } finally { session.dispose() }
  },
)

it.each(['lost', 'invalid', 'recovered', 'missing'])(
  'guards a first Canvas file assignment after prepare alone (%s)', async scenario => {
    const calls: MobileRequest[] = []
    const draft = { ...initial.draft, file_id: null, base_hash: '', saved_generation: 0, content: first }
    const intent: SaveIntent = { operation_id: 'first-intent', draft_id: draft.id, path: draft.path,
      file_id: null, expected: '', generation: 1, content: first, state: 'prepared', error: null }
    const later = { ...draft, generation: 2, content: latest }
    const assigned = { ...later, file_id: 'new-file', base_hash: firstHash, saved_generation: 1 }
    let correct = false
    const session = createNoteSession((async (r: MobileRequest) => {
      calls.push(r)
      if (r.kind === 'open_draft') return { ...initial, draft }
      if (r.kind === 'prepare_save') {
        if (scenario === 'invalid') return { ...intent, operation_id: '' }
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (r.kind === 'persist_draft') return r.generation === 1 ? draft : correct ? later : assigned
      if (r.kind === 'draft_status') return { ...initial, pending_image: null, draft: correct ? later : assigned,
        pending_save: correct && scenario === 'recovered' ? intent : null }
      throw Error('Unexpected ' + r.kind)
    }) as NativeRequest)
    try {
      await session.openDraft('board')
      await expect(session.save()).rejects.toThrow(scenario === 'invalid' ? 'MOBILE_SAVE_NOT_CONFIRMED' : 'MOBILE_HOST_INTERRUPTED')
      session.edit(latest)
      if (scenario !== 'missing') await expect(session.flush()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      expect(session.state).toMatchObject({ content: latest, persistedGeneration: 1, savedGeneration: 0,
        pendingSave: null, unknownSave: true, view: { draft } })
      correct = true
      await session.flush()
      await session.checkResult()
      expect(session.state).toMatchObject({ content: latest, persistedGeneration: 2, savedGeneration: 0,
        pendingSave: scenario === 'recovered' ? intent : null, unknownSave: scenario === 'recovered' })
      expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind)).toEqual(['prepare_save'])
    } finally { session.dispose() }
  },
)

for (const lost of [false, true]) {
  it.each(['pending image', 'missing image field', 'pending mutation', 'unreadable', 'external edit', 'deleted'])(
    `guards a first Canvas file assignment on status (lost apply: ${lost}, %s)`, async scenario => {
      const { session, calls, saved, status, intent, current } = await firstSaveRecovery(lost)
      try {
        session.edit(latest)
        await session.flush()
        status.draft = { ...saved, generation: 2, content: latest }
        if (scenario === 'pending image') Object.assign(status, { pending_image: { operation_id: 'other' } })
        if (scenario === 'missing image field') delete status.pending_image
        if (scenario === 'pending mutation') Object.assign(status, { pending_mutation: { operation_id: 'other' } })
        if (scenario === 'unreadable' || scenario === 'deleted') {
          status.current = null
          status.current_error = scenario === 'deleted' ? 'FILE_NOT_FOUND' : 'FILESYSTEM_ERROR'
        }
        if (scenario === 'external edit') {
          status.current = { ...current, content: 'external', hash: await contentHash('external'), revision: 2 }
        }
        if (scenario !== 'external edit' && scenario !== 'deleted') {
          await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
          expect(session.state).toMatchObject({ content: latest, savedGeneration: lost ? 0 : 1,
            pendingSave: lost ? intent : null, view: { draft: { file_id: null } } })
          if (!lost) expect(session.state.saveRefreshError?.outcome).toBe('committed')
          Object.assign(status, { pending_image: null, pending_mutation: null, current, current_error: null })
        }
        await session.checkResult()
        expect(session.state).toMatchObject({ pendingSave: null, savedGeneration: 1, content: latest,
          savedVersionChanged: scenario === 'external edit', view: { draft: status.draft } })
        expect(session.unavailableSaveTarget()).toBe(scenario === 'deleted')
        expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind)).toEqual(['prepare_save', 'apply_save'])
      } finally { session.dispose() }
    },
  )
}

it.each(['other-file', null])('rejects a changed file ID after the first Canvas save (%s)', async fileId => {
  const { session, saved, calls } = await firstSaveRecovery(false)
  try {
    session.edit(latest)
    await session.flush()
    Object.assign(saved, { file_id: fileId })
    session.edit(latest + ' ')
    await expect(session.close()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state.persistedGeneration).toBe(2)
    expect(session.state.content).toBe(latest + ' ')
    expect(session.state.view?.draft.file_id).toBeNull()
    expect(calls.filter(r => r.kind === 'apply_save')).toHaveLength(1)
  } finally { session.dispose() }
})

it('refuses a file assignment before the first Canvas save', async () => {
  const draft = { ...initial.draft, file_id: null, base_hash: '', saved_generation: 0 }
  const session = createNoteSession((async (request: MobileRequest) => {
    if (request.kind === 'open_draft') return { ...initial, draft }
    if (request.kind === 'draft_status') return { ...initial, draft: { ...draft, file_id: 'foreign' } }
    throw Error('Unexpected ' + request.kind)
  }) as NativeRequest)
  try {
    await session.openDraft(draft.id)
    await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state.view?.draft).toEqual(draft)
  } finally { session.dispose() }
})

it.each(['unavailable', 'external edit'])('checks the first Canvas save separately from a later file read (%s)', async scenario => {
  const { session, status, current, saved } = await firstSaveRecovery(true)
  try {
    session.edit(latest)
    status.draft = { ...saved, base_hash: 'a'.repeat(64) }
    await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    status.draft = saved
    if (scenario === 'unavailable') {
      status.current = null
      status.current_error = 'FILE_NOT_FOUND'
    } else {
      status.current = { ...current, revision: 2, content: 'changed',
        hash: 'd67e2e944994496c8d8ec76eed0cf9f09679448d584b532bebf941852a37f5ed' }
    }
    await session.checkResult()
    expect(session.state.view).toEqual(status)
    expect(session.state).toMatchObject({ content: latest, generation: 2, savedGeneration: 1, persistedGeneration: 1 })
  } finally { session.dispose() }
})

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
  { field: 'base_hash', value: firstHash }, { field: 'base_hash', value: null },
  { field: 'saved_generation', value: 0 }, { field: 'saved_generation', value: 2 },
  { field: 'saved_generation', value: true }, { field: 'saved_generation', value: undefined },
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

const original = {
  operation_id: 'save-a', draft_id: 'board', generation: 2, file_id: 'file-a', path: 'a.canvas',
  expected: initial.draft.base_hash, content: first, state: 'prepared' as const, error: null,
}
const pendingView: DraftView = {
  ...initial, draft: { ...initial.draft, generation: 2, content: first }, pending_save: original,
  pending_image: null, current: { file_id: original.file_id, path: original.path, hash: original.expected,
    content: initial.draft.content, revision: 1, deleted: false, is_folder: false },
}

it.each(['retryOriginal', 'cancelOriginal'] as const)(
  'blocks %s queued behind a Canvas draft write that loses its session', async action => {
    let reject!: (error: Error) => void
    const response = new Promise<Draft>((_, fail) => { reject = fail })
    const calls: MobileRequest[] = []
    const session = createNoteSession((async (request: MobileRequest) => {
      calls.push(request)
      if (request.kind === 'open_draft') return pendingView
      if (request.kind === 'persist_draft') return response
      throw Error('Unexpected ' + request.kind)
    }) as NativeRequest)
    try {
      await session.openDraft('board')
      session.edit(latest)
      const writing = session.flush()
      await Promise.resolve()
      expect(session.state.persisting).toBe(true)
      const queued = session[action]()
      reject(Error('DRAFT_SESSION_CHANGED'))
      await expect(writing).rejects.toThrow('DRAFT_SESSION_CHANGED')
      await queued
      await session[action]()
      expect(session.state).toMatchObject({ saving: false, saveReviewNeedsCheck: true, content: latest, pendingSave: original })
      expect(calls.map(r => r.kind)).toEqual(['open_draft', 'persist_draft'])
    } finally { session.dispose() }
  },
)

it.each(['open_note', 'open_draft'] as const)(
  'requires a matching Canvas status before resuming save review after interrupted %s', async kind => {
    const calls: MobileRequest[] = []
    let reads = 0
    const session = createNoteSession((async (request: MobileRequest) => {
      calls.push(request)
      if (calls.length === 1) return pendingView
      if (request.kind === kind) throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'draft_status') return ++reads === 1
        ? { ...pendingView, pending_save: { ...original, operation_id: 'other' } } : pendingView
      throw Error('Unexpected ' + request.kind)
    }) as NativeRequest)
    try {
      await session.openDraft('board')
      await expect(kind === 'open_note' ? session.openNote('file-a') : session.openDraft('board'))
        .rejects.toThrow('MOBILE_HOST_INTERRUPTED')
      await session.retryOriginal()
      await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      await session.cancelOriginal()
      expect(session.state.saveReviewNeedsCheck).toBe(true)
      await session.checkResult()
      expect(session.state).toMatchObject({ pendingSave: original, saveReviewNeedsCheck: false, content: first })
      expect(calls.map(r => r.kind)).toEqual(['open_draft', kind, 'draft_status', 'draft_status'])
    } finally { session.dispose() }
  },
)

for (const kind of ['open_note', 'open_draft'] as const) {
  it.each(['old session', 'new session', 'lost prepare', 'lost prepare rotated', 'late input'])(
    'binds prepared Canvas review to a fresh session on ' + kind + ' (%s)', async scenario => {
      const calls: MobileRequest[] = []
      const lost = scenario.startsWith('lost prepare')
      const rotated = scenario === 'new session' || scenario === 'lost prepare rotated'
      const next = structuredClone(pendingView)
      Object.assign(next.draft, { generation: 3, content: latest })
      if (rotated || scenario === 'late input') next.draft.edit_session = 'rotated'
      const session = createNoteSession((async (r: MobileRequest) => {
        calls.push(r)
        if (calls.length === 1) return lost ? initial : pendingView
        if (r.kind === 'persist_draft') return { ...initial.draft, generation: r.generation, content: r.content }
        if (r.kind === 'prepare_save') throw Error('MOBILE_HOST_INTERRUPTED')
        if (r.kind === kind) {
          if (scenario === 'late input') session.edit(latest + ' ')
          return next
        }
        throw Error('Unexpected ' + r.kind)
      }) as NativeRequest)
      try {
        await session.openDraft('board')
        if (lost) {
          session.edit(first)
          await expect(session.save()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
        }
        session.edit(latest)
        const reopening = kind === 'open_note' ? session.openNote('file-a') : session.openDraft('board')
        if (rotated) {
          await reopening
          expect(session.state).toMatchObject({ content: latest, pendingSave: original, saveReviewNeedsCheck: false })
          expect(session.state.view?.draft.edit_session).toBe('rotated')
        } else {
          await expect(reopening).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
          expect(session.state.view?.draft.edit_session).toBe('edit-a')
          expect(session.state).toMatchObject({ pendingSave: lost ? null : original, unknownSave: true,
            saveReviewNeedsCheck: !lost, content: scenario === 'late input' ? latest + ' ' : latest })
          await session.retryOriginal()
          await session.cancelOriginal()
        }
        expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind)).toEqual(lost ? ['prepare_save'] : [])
      } finally { session.dispose() }
    },
  )
}

it.each(['rotated', 'host error', 'other draft', 'other path', 'other file', 'empty session', 'interrupted'])(
  'scopes pending Canvas status after interrupted checkout (%s)', async mode => {
    const calls: MobileRequest[] = []
    const changed = structuredClone(pendingView)
    changed.draft.edit_session = 'another-session'
    if (mode === 'other draft') changed.draft.id = 'elsewhere'
    if (mode === 'other path') changed.draft.path = 'elsewhere.canvas'
    if (mode === 'other file') changed.draft.file_id = 'elsewhere'
    if (mode === 'empty session') changed.draft.edit_session = ''
    const lost = mode === 'rotated' || mode === 'host error'
    let reads = 0
    const session = createNoteSession((async (r: MobileRequest) => {
      calls.push(r)
      if (calls.length === 1) return pendingView
      if (r.kind === 'open_draft') throw Error('MOBILE_HOST_INTERRUPTED')
      if (r.kind === 'draft_status') {
        if (++reads > 1) return pendingView
        if (mode === 'interrupted') throw Error('MOBILE_HOST_INTERRUPTED')
        if (mode === 'host error') throw Error('DRAFT_SESSION_CHANGED')
        return changed
      }
      if (r.kind === 'open_note') return { ...pendingView, draft: { ...pendingView.draft, edit_session: 'fresh' } }
      throw Error('Unexpected ' + r.kind)
    }) as NativeRequest)
    try {
      await session.openDraft('board')
      await expect(session.openDraft('board')).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
      await expect(session.checkResult()).rejects.toThrow(mode === 'interrupted' ? 'MOBILE_HOST_INTERRUPTED' : 'DRAFT_SESSION_CHANGED')
      expect(session.state.saveReviewNeedsCheck).toBe(true)
      if (lost) {
        await expect(session.checkResult()).rejects.toThrow('DRAFT_SESSION_CHANGED')
        await session.retryOriginal()
        await session.cancelOriginal()
        expect(session.state).toMatchObject({ pendingSave: original, saveReviewNeedsCheck: true, content: first })
        expect(reads).toBe(1)
        await session.openNote('file-a')
        expect(session.state.view?.draft.edit_session).toBe('fresh')
      } else {
        await session.checkResult()
        expect(reads).toBe(2)
      }
      expect(session.state).toMatchObject({ pendingSave: original, saveReviewNeedsCheck: false })
      expect(calls.some(r => r.kind.endsWith('_save'))).toBe(false)
    } finally { session.dispose() }
  },
)

async function checkingCanvas(view = pendingView) {
  const calls: MobileRequest[] = []
  let complete!: (view: DraftView) => void, reject!: (error: Error) => void, start!: () => void
  const started = new Promise<void>(ok => { start = ok })
  const status = new Promise<DraftView>((ok, fail) => { complete = ok; reject = fail })
  const session = createNoteSession((async (request: MobileRequest) => {
    calls.push(request)
    if (request.kind === 'open_draft') return view
    if (request.kind === 'draft_status') { start(); return status }
    if (request.kind === 'persist_draft') return { ...view.draft, generation: request.generation, content: request.content }
    throw Error('Unexpected ' + request.kind)
  }) as NativeRequest)
  await session.openDraft(view.draft.id)
  return { session, calls, started, complete, reject }
}

it.each(['rotated', 'host error', 'unrelated', 'interrupted'])(
  'checks Canvas session ownership when a queued flush reaches the host (%s)', async mode => {
    const { session, calls, started, complete, reject } = await checkingCanvas()
    try {
      const checking = session.checkResult()
      await started
      session.edit(latest)
      const writing = session.flush()
      const lost = mode === 'rotated' || mode === 'host error'
      const code = mode === 'interrupted' ? 'MOBILE_HOST_INTERRUPTED' : 'DRAFT_SESSION_CHANGED'
      if (mode === 'host error' || mode === 'interrupted') reject(Error(code))
      else complete({ ...pendingView, draft: { ...pendingView.draft,
        id: lost ? original.draft_id : 'elsewhere', edit_session: 'rotated' } })
      await expect(checking).rejects.toThrow(code)
      if (lost) {
        await expect(writing).rejects.toThrow(code)
        await expect(session.close()).rejects.toThrow(code)
        await expect(session.create('other.canvas')).rejects.toThrow(code)
        expect(session.state).toMatchObject({ content: latest, pendingSave: original,
          saveReviewNeedsCheck: true, persistedGeneration: 2, persisting: false })
        expect(calls.map(c => c.kind)).toEqual(['open_draft', 'draft_status'])
      } else {
        await writing
        expect(session.state.persistedGeneration).toBe(3)
        expect(calls.map(c => c.kind)).toEqual(['open_draft', 'draft_status', 'persist_draft'])
      }
    } finally { session.dispose() }
  },
)

it.each([
  { label: 'draft ID', change: { id: 'other' } }, { label: 'file ID', change: { file_id: 'file-b' } }, { label: 'path', change: { path: 'b.canvas' } },
  { label: 'older generation', change: { generation: 1 } }, { label: 'same version with different text', change: { content: first + '\n' } },
  { label: 'future generation', change: { generation: 3, content: latest, saved_generation: 3 } },
  { label: 'unrequested save', change: { saved_generation: 2 } },
  { label: 'regressed save', change: { saved_generation: 0 } }, { label: 'impossible save', change: { saved_generation: 3 } },
  { label: 'non-integer save', change: { saved_generation: 1.5 } },
])('rejects unrelated Canvas status before updating the view or skipping a flush ($label)', async ({ change }) => {
  const clean = { ...pendingView, pending_save: null }
  const { session, calls, started, complete } = await checkingCanvas(clean)
  try {
    const checking = session.checkResult()
    await started
    session.edit(latest)
    complete({ ...pendingView, draft: { ...pendingView.draft, ...change }, pending_save: null })
    await expect(checking).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state).toMatchObject({ view: clean, pendingSave: null, unknownSave: false,
      persistedGeneration: 2, savedGeneration: 1, content: latest })
    await session.flush()
    expect(calls.map(c => c.kind)).toEqual(['open_draft', 'draft_status', 'persist_draft'])
    expect(calls.at(-1)).toMatchObject({ generation: 3, content: latest })
  } finally { session.dispose() }
})

it.each([
  { operation_id: 'save-b' }, { draft_id: 'other' }, { content: latest }, { expected: 'other' },
  { path: 'b.canvas' }, { generation: 1 }, { file_id: 'file-b' },
])('keeps the original save when Canvas status substitutes %o', async change => {
  const { session, calls, complete } = await checkingCanvas()
  try {
    complete({ ...pendingView, pending_save: { ...original, ...change } })
    await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state.pendingSave).toEqual(original)
    expect(calls.map(c => c.kind)).toEqual(['open_draft', 'draft_status'])
  } finally { session.dispose() }
})

it.each(['checkResult', 'retryOriginal', 'cancelOriginal'] as const)(
  'does not queue %s behind a pending Canvas status check that returns another ID', async action => {
    const { session, calls, started, complete } = await checkingCanvas()
    try {
      const checking = session.checkResult()
      const overlap = session[action]()
      await started
      session.edit(latest)
      complete({ ...pendingView, pending_save: { ...original, operation_id: 'other' } })
      const results = await Promise.allSettled([checking, overlap])
      expect(calls.map(r => r.kind)).toEqual(['open_draft', 'draft_status'])
      expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled'])
      expect(session.state).toMatchObject({
        error: 'MOBILE_EDITOR_CONTENT_CHANGED', pendingSave: original, unknownSave: true, content: latest,
      })
      await session.flush()
      expect(calls.at(-1)).toMatchObject({ kind: 'persist_draft', content: latest, generation: 3 })
    } finally { session.dispose() }
  },
)

it('does not start a fresh save behind a pending Canvas status check', async () => {
  const { session, calls, started, complete } = await checkingCanvas({ ...pendingView, pending_save: null })
  try {
    const checking = session.checkResult()
    await started
    const saving = session.save()
    complete({ ...pendingView, pending_save: null })
    await Promise.all([checking, saving])
    expect(calls.map(r => r.kind)).toEqual(['open_draft', 'draft_status'])
    expect(session.state.savedGeneration).toBe(1)
  } finally { session.dispose() }
})

it('keeps the unknown save ID when Canvas status omits it without confirming the generation', async () => {
  const { session, complete } = await checkingCanvas()
  try {
    complete({ ...pendingView, pending_save: null, current: null })
    await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state.pendingSave).toEqual(original)
    expect(session.state.unknownSave).toBe(true)
  } finally { session.dispose() }
})

it('accepts Canvas status confirming the original save while typing continues', async () => {
  const { session, started, complete, calls } = await checkingCanvas()
  try {
    const checking = session.checkResult()
    await started
    session.edit(latest)
    complete({ ...pendingView, draft: { ...pendingView.draft, saved_generation: 2, base_hash: firstHash },
      pending_save: null, pending_image: null, current: { file_id: original.file_id, path: original.path,
        content: first, hash: firstHash, revision: 2, deleted: false, is_folder: false } })
    await checking
    expect(session.state).toMatchObject({ content: latest, generation: 3, persistedGeneration: 2,
      savedGeneration: 2, pendingSave: null, unknownSave: false })
    expect(calls.map(c => c.kind)).toEqual(['open_draft', 'draft_status'])
  } finally { session.dispose() }
})

it('refuses pre-insertion Canvas status when confirming a committed image', async () => {
  const { session, calls, complete } = await checkingCanvas(initial)
  try {
    complete(initial)
    const inserting = session.acceptImage({
      operation_id: 'insert-a', draft_id: 'board', path: 'a.canvas', generation: 1, asset_path: 'attachments/a.png',
      reference: 'attachments/a.png', hash: 'image-hash', size: 4, content_before: initial.draft.content,
      content_after: first, state: 'committed', error: null,
    }, () => { session.edit(first); return true })
    await expect(inserting).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state).toMatchObject({ content: first, generation: 2, persistedGeneration: 1 })
    expect(calls.map(c => c.kind)).toEqual(['open_draft', 'draft_status'])
  } finally { session.dispose() }
})

it('accepts Canvas status for a flushed edit while a newer edit remains in RAM', async () => {
  const { session, complete } = await checkingCanvas(initial)
  try {
    session.edit(first)
    await session.flush()
    session.edit(latest)
    complete({ ...pendingView, pending_save: null })
    await session.checkResult()
    expect(session.state).toMatchObject({ content: latest, persistedGeneration: 2, generation: 3 })
  } finally { session.dispose() }
})

it.each(['moved', 'missing', 'replacement', 'independent snapshot'])(
  'checks a still prepared Canvas save before retry and rescue (%s)', async scenario => {
    const calls: MobileRequest[] = []
    const response = structuredClone(pendingView)
    if (scenario === 'moved') response.current!.path = 'moved.canvas'
    if (scenario === 'missing') { response.current = null; response.current_error = 'FILE_NOT_FOUND' }
    if (scenario === 'replacement') response.current!.file_id = 'replacement'
    const session = createNoteSession((async (r: MobileRequest) => {
      calls.push(r)
      if (r.kind === 'open_draft') return pendingView
      if (r.kind === 'draft_status') return response
      if (r.kind === 'persist_draft') return { ...pendingView.draft, generation: r.generation, content: r.content }
      if (r.kind === 'create_draft') return { ...initial, pending_image: null, draft: {
        ...initial.draft, id: 'rescued', path: r.path, edit_session: 'new', file_id: null,
        saved_generation: 0, base_hash: '', content: r.content,
      } }
      throw Error('Unexpected ' + r.kind)
    }) as NativeRequest)
    try {
      await session.openDraft('board')
      session.edit(latest)
      if (scenario === 'replacement') await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      else await session.checkResult()
      if (scenario === 'independent snapshot') {
        response.pending_save!.operation_id = 'other'
        response.current!.path = 'other.canvas'
        response.draft.content = 'other'
        expect(session.state.view).toEqual(pendingView)
        expect(session.state.pendingSave).toEqual(original)
      } else {
        await session.retryOriginal()
        expect(calls.map(r => r.kind)).toEqual(['open_draft', 'draft_status'])
      }
      await session.copy('rescued.canvas')
      expect(calls.at(-1)).toEqual({ kind: 'create_draft', path: 'rescued.canvas', content: latest })
      expect(session.state.content).toBe(latest)
      expect(calls.some(r => r.kind.endsWith('_save'))).toBe(false)
    } finally { session.dispose() }
  },
)

it.each(['success', 'failure'])('keeps newer feedback on delayed Canvas status %s', async outcome => {
  const { session, complete, reject, started } = await checkingCanvas()
  try {
    const checking = session.checkResult()
    session.reportError('CANVAS_EDITOR_CONTENT_CHANGED')
    await started
    if (outcome === 'success') { complete(pendingView); await checking }
    else {
      reject(Error('MOBILE_HOST_INTERRUPTED'))
      await expect(checking).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
    }
    expect(session.state.error).toBe('CANVAS_EDITOR_CONTENT_CHANGED')
  } finally { session.dispose() }
})

const committed = { ...original, state: 'committed' as const }
const savedView = {
  ...pendingView, pending_save: null, pending_image: null,
  draft: { ...pendingView.draft, saved_generation: 2, base_hash: firstHash },
  current: { file_id: original.file_id, path: original.path, content: first, hash: firstHash,
    revision: 2, deleted: false, is_folder: false },
}

for (const mode of ['confirmed', 'lost']) {
  it.each(['clicked base', 'old base', 'changed hash', 'newer text hash', 'future save', 'regression', 'different session'])(
    `checks the bound Canvas draft after a ${mode} save (%s)`, async scenario => {
      const calls: MobileRequest[] = []
      const later = { ...savedView.draft, generation: 3, content: latest }
      const result = { ...later }
      if (scenario === 'old base') Object.assign(result, { base_hash: original.expected, saved_generation: 1 })
      if (scenario === 'changed hash') result.base_hash = original.expected
      if (scenario === 'newer text hash') result.base_hash = await contentHash(latest)
      if (scenario === 'future save') result.saved_generation = 3
      if (scenario === 'regression') result.saved_generation = 0
      if (scenario === 'different session') result.edit_session = 'other'
      const session = createNoteSession((async (r: MobileRequest) => {
        calls.push(r)
        if (r.kind === 'open_draft') return pendingView
        if (r.kind === 'observe_save') return committed
        if (r.kind === 'draft_status') throw Error('STATUS_INTERRUPTED')
        if (r.kind === 'persist_draft') {
          session.edit(latest + ' ')
          return result
        }
        throw Error('Unexpected ' + r.kind)
      }) as NativeRequest)
      try {
        await session.openDraft('board')
        if (mode === 'confirmed') await session.retryOriginal()
        session.edit(latest)
        const valid = scenario === 'clicked base' || (mode === 'lost' && scenario === 'old base')
        if (valid) await session.flush()
        else await expect(session.flush()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
        expect(session.state).toMatchObject({ content: latest + ' ', generation: 4, persistedGeneration: valid ? 3 : 2,
          savedGeneration: mode === 'lost' ? 1 : 2, pendingSave: mode === 'lost' ? original : null,
          saveRefreshError: mode === 'lost' ? null : { outcome: 'committed', code: 'STATUS_INTERRUPTED' } })
        if (mode === 'lost') expect(session.state.saveReviewNeedsCheck).toBe(scenario !== 'old base')
        expect(calls.map(r => r.kind)).toEqual(['open_draft',
          ...(mode === 'confirmed' ? ['observe_save', 'draft_status'] : []), 'persist_draft'])
      } finally { session.dispose() }
    },
  )
}

it.each(['flush', 'reopen', 'pending status', 'missing status', 'review clicks'])(
  'keeps a bound Canvas draft from reverting to a pre-save base during %s', async scenario => {
    const calls: MobileRequest[] = []
    const advanced = { ...savedView.draft, generation: 3, content: latest }
    const stale = { ...pendingView, draft: { ...pendingView.draft, generation: 3, content: latest } }
    let correct = false
    const session = createNoteSession((async (r: MobileRequest) => {
      calls.push(r)
      if (calls.length === 1) return pendingView
      if (r.kind === 'persist_draft') return r.generation === 3 ? advanced
        : { ...stale.draft, generation: r.generation, content: r.content }
      if (r.kind === 'open_draft') return { ...stale, draft: { ...stale.draft, edit_session: 'other' } }
      if (r.kind === 'draft_status') return correct ? { ...savedView, draft: advanced }
        : scenario === 'missing status' ? { ...stale, pending_save: null } : stale
      throw Error('Unexpected ' + r.kind)
    }) as NativeRequest)
    try {
      await session.openDraft('board')
      session.edit(latest)
      await session.flush()
      if (scenario === 'flush') {
        session.edit(latest + ' ')
        await expect(session.flush()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      } else if (scenario === 'reopen') {
        await expect(session.openDraft('board')).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      } else if (scenario !== 'review clicks') {
        await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      }
      await session.retryOriginal()
      await session.cancelOriginal()
      expect(session.state).toMatchObject({ pendingSave: original, savedGeneration: 1, persistedGeneration: 3,
        saveReviewNeedsCheck: true, content: scenario === 'flush' ? latest + ' ' : latest })
      expect(calls.filter(r => r.kind.endsWith('_save'))).toEqual([])
      if (scenario === 'reopen') return
      correct = true
      await session.checkResult()
      expect(session.state).toMatchObject({ savedGeneration: 2, persistedGeneration: 3, pendingSave: null,
        saveReviewNeedsCheck: false, content: scenario === 'flush' ? latest + ' ' : latest })
    } finally { session.dispose() }
  },
)

for (const mode of ['confirmed', 'lost']) {
  it.each(['later draft', 'wrong base', 'foreign file', 'bad current', 'pending image', 'unknown save',
    'dirty reload', 'clean reload', 'moved clean', 'false reload', 'draft reload', 'late input',
    'old file session', 'old draft session', 'old reload session', 'newer rotated draft',
    ...(mode === 'lost' ? ['wrong receipt', 'still prepared', 'late observation', 'lost observation'] : [])])(
    `checks the ${mode} Canvas save on recheckout (%s)`, async scenario => {
      const calls: MobileRequest[] = []
      const observation = ['wrong receipt', 'still prepared', 'late observation', 'lost observation'].includes(scenario)
      const clean = observation || ['clean reload', 'moved clean', 'false reload', 'draft reload', 'old reload session'].includes(scenario)
      const external = '{"nodes":[],"edges":[],"label":"external"}'
      const hash = await contentHash(external)
      const next: DraftView = structuredClone(savedView)
      next.draft.edit_session = 'rotated'
      next.current = { ...savedView.current, content: external, hash, revision: 3 }
      if (!clean) Object.assign(next.draft, { generation: 3, content: latest })
      if (clean || scenario === 'dirty reload') Object.assign(next.draft, { content: external, base_hash: hash })
      if (scenario.startsWith('old ')) next.draft.edit_session = initial.draft.edit_session
      if (scenario === 'newer rotated draft') Object.assign(next.draft, { generation: 4, content: external })
      if (scenario === 'wrong base') next.draft.base_hash = hash
      if (scenario === 'foreign file') next.current.file_id = 'other'
      if (scenario === 'bad current' || scenario === 'false reload') next.current.content = first
      if (scenario === 'moved clean') next.current.path = next.draft.path = 'renamed.canvas'
      if (scenario === 'pending image') Object.assign(next, { pending_image: { operation_id: 'other' } })
      if (scenario === 'unknown save') next.pending_save = { ...original, operation_id: 'other', generation: 3,
        content: latest, expected: firstHash }
      const session = createNoteSession((async (r: MobileRequest) => {
        calls.push(r)
        if (calls.length === 1) return initial
        if (r.kind === 'persist_draft') {
          // Once apply succeeds the host returns the clicked base even if status was lost.
          const stored = mode === 'confirmed' && r.generation > original.generation ? savedView.draft : initial.draft
          return { ...stored, generation: r.generation, content: r.content }
        }
        if (r.kind === 'prepare_save') return original
        if (r.kind === 'apply_save') {
          if (mode === 'lost') throw Error('MOBILE_HOST_INTERRUPTED')
          return committed
        }
        if (r.kind === 'draft_status') throw Error('STATUS_INTERRUPTED')
        if (r.kind === 'observe_save') {
          if (scenario === 'still prepared') return original
          if (scenario === 'lost observation') throw Error('MOBILE_HOST_INTERRUPTED')
          if (scenario === 'late observation') session.edit('still editing')
          return scenario === 'wrong receipt' ? { ...committed, operation_id: 'other' } : committed
        }
        if (r.kind === 'open_draft' || r.kind === 'open_note') return next
        throw Error('Unexpected ' + r.kind)
      }) as NativeRequest)
      try {
        await session.openDraft('board')
        session.edit(first)
        if (mode === 'lost') await expect(session.save()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
        else await session.save()
        if (!clean) session.edit(latest)
        let edited = false
        const review = { active() {
          if (scenario === 'late input' && !edited && calls.at(-1)?.kind === 'open_note') {
            edited = true
            queueMicrotask(() => session.edit('still editing'))
          }
          return true
        } }
        const byDraft = ['draft reload', 'old draft session', 'newer rotated draft'].includes(scenario)
        const reopening = byDraft ? session.openDraft('board') : session.openNote('file-a', review)
        const allowed = ['later draft', 'clean reload', 'moved clean', 'newer rotated draft'].includes(scenario)
        if (allowed) {
          await reopening
          expect(session.state.view?.draft).toEqual(next.draft)
          expect(session.state).toMatchObject({ savedGeneration: 2, content: clean || scenario === 'newer rotated draft' ? external : latest,
            pendingSave: null, saveRefreshError: null, savedVersionChanged: !clean })
        } else {
          const reason = scenario === 'lost observation' ? 'MOBILE_HOST_INTERRUPTED'
            : scenario === 'wrong receipt' || scenario === 'still prepared' ? 'MOBILE_SAVE_NOT_CONFIRMED' : 'MOBILE_EDITOR_CONTENT_CHANGED'
          await expect(reopening).rejects.toThrow(reason)
          expect(session.state.view?.draft.edit_session).toBe('edit-a')
          expect(session.state.content).toBe(edited || scenario === 'late observation' ? 'still editing' : clean ? first : latest)
          if (mode === 'confirmed') expect(session.state.saveRefreshError?.outcome).toBe('committed')
          else expect(session.state).toMatchObject({ pendingSave: original, saveReviewNeedsCheck: true })
          await session.retryOriginal()
          await session.cancelOriginal()
        }
        const observed = mode === 'lost' && (observation || ['clean reload', 'moved clean'].includes(scenario))
        expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind))
          .toEqual(['prepare_save', 'apply_save', ...(observed ? ['observe_save'] : [])])
        if (observed) expect(calls.at(-1)).toEqual({ kind: 'observe_save', operation_id: original.operation_id })
      } finally { session.dispose() }
    },
  )
}

it('guards Canvas receipt refresh across repeated status failures and a newer draft write failure', async () => {
  const calls: MobileRequest[] = []
  let reads = 0, writes = 0
  const session = createNoteSession((async (request: MobileRequest) => {
    calls.push(request)
    if (request.kind === 'open_draft') return initial
    if (request.kind === 'persist_draft') {
      if (++writes === 2) throw Error('FILESYSTEM_ERROR')
      return { ...initial.draft, generation: request.generation, content: request.content }
    }
    if (request.kind === 'prepare_save') return original
    if (request.kind === 'apply_save') throw Error('REVISION_CONFLICT')
    if (request.kind === 'draft_status') {
      if (++reads < 3) throw Error('STATUS_INTERRUPTED_' + reads)
      return { ...pendingView, pending_save: null }
    }
    throw Error('Unexpected ' + request.kind)
  }) as NativeRequest)
  try {
    await session.openDraft('board')
    session.edit(first)
    await expect(session.save()).rejects.toThrow('REVISION_CONFLICT')
    await session.retryOriginal(); await session.cancelOriginal()
    session.edit(latest)
    await expect(session.flush()).rejects.toThrow('FILESYSTEM_ERROR')
    await expect(session.checkResult()).rejects.toThrow('STATUS_INTERRUPTED_2')
    expect(session.state.error).toBe('FILESYSTEM_ERROR')
    await session.checkResult()
    expect(session.state).toMatchObject({ error: 'FILESYSTEM_ERROR', pendingSave: null, savedGeneration: 1,
      content: latest, persistedGeneration: 2, generation: 3 })
    await session.flush()
    expect(session.state.persistedGeneration).toBe(3)
    expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind)).toEqual(['prepare_save', 'apply_save'])
  } finally { session.dispose() }
})

it.each(['MOBILE_HOST_INTERRUPTED', 'DRAFT_PATH_IN_USE'])(
  'reopens a copy review only in its original checkout after %s', async code => {
    const calls: MobileRequest[] = []
    const session = createNoteSession((async (request: MobileRequest) => {
      calls.push(request)
      if (request.kind === 'open_draft') return calls.length === 1 ? pendingView
        : { ...pendingView, draft: { ...pendingView.draft, edit_session: 'reopened' } }
      if (request.kind === 'create_draft') throw Error(code)
      throw Error('Unexpected ' + request.kind)
    }) as NativeRequest)
    try {
      await session.openDraft('board')
      await expect(session.copy('review.canvas')).rejects.toThrow(code)
      await expect(session.copy('review.canvas')).rejects.toThrow()
      expect(calls.map(r => r.kind)).toEqual(['open_draft', 'create_draft'])
      await session.openDraft('board')
      await expect(session.copy('review.canvas')).rejects.toThrow(code)
      expect(calls.map(r => r.kind)).toEqual(['open_draft', 'create_draft', 'open_draft', 'create_draft'])
      expect(session.state.pendingSave).toEqual(original)
    } finally { session.dispose() }
  },
)

it.each(['same', 'different'])('ignores a reentrant rescue copy while waiting for a receipt (%s path)', async target => {
  const calls: MobileRequest[] = []
  let release!: () => void, started!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const sent = new Promise<void>(resolve => { started = resolve })
  const session = createNoteSession((async (request: MobileRequest) => {
    calls.push(request)
    if (request.kind === 'open_draft') return pendingView
    if (request.kind === 'create_draft') {
      started()
      await gate
      throw Error('MOBILE_HOST_INTERRUPTED')
    }
    throw Error('Unexpected ' + request.kind)
  }) as NativeRequest)
  try {
    await session.openDraft('board')
    const firstCopy = session.copy('copy.canvas')
    await sent
    const second = session.copy(target === 'same' ? 'copy.canvas' : 'other.canvas')
    release()
    const results = await Promise.allSettled([firstCopy, second])
    expect(results[0].status).toBe('rejected')
    expect(calls.map(r => r.kind)).toEqual(['open_draft', 'create_draft'])
    expect(session.state).toMatchObject({ content: first, pendingSave: original, loading: false, error: 'MOBILE_HOST_INTERRUPTED' })
  } finally { release(); session.dispose() }
})

it.each(['content', 'id', 'edit_session', 'path', 'file_id', 'pending_save', 'ok'])(
  'keeps the Canvas save boundary until an exact new copy receipt (%s)', async field => {
    const calls: MobileRequest[] = []
    const session = createNoteSession((async (request: MobileRequest) => {
      calls.push(request)
      if (request.kind === 'open_draft') return pendingView
      if (request.kind === 'observe_save') return committed
      if (request.kind === 'draft_status') throw Error('STATUS_INTERRUPTED')
      if (request.kind === 'persist_draft') return { ...savedView.draft, generation: request.generation, content: request.content }
      if (request.kind === 'create_draft') {
        const draft = { id: 'copy', path: 'copy.canvas', edit_session: 'copy-session', generation: 1,
          saved_generation: 0, content: latest, file_id: null, base_hash: '' }
        return { ...initial, draft: field === 'ok' ? draft : { ...draft, [field]: savedView.draft[field as keyof typeof savedView.draft] },
          pending_save: field === 'pending_save' ? original : null }
      }
      throw Error('Unexpected ' + request.kind)
    }) as NativeRequest)
    try {
      await session.openDraft('board')
      await session.retryOriginal()
      session.edit(latest)
      if (field === 'ok') {
        await session.copy('copy.canvas')
        expect(session.state.view?.draft.id).toBe('copy')
        expect(session.state.saveRefreshError).toBeNull()
      } else {
        await expect(session.copy('copy.canvas')).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
        expect(session.state.view?.draft.id).toBe('board')
        expect(session.state.saveRefreshError).toMatchObject({ outcome: 'committed', code: 'STATUS_INTERRUPTED' })
      }
      expect(session.state.content).toBe(latest)
      expect(calls.map(r => r.kind)).toEqual(['open_draft', 'observe_save', 'draft_status', 'persist_draft', 'create_draft'])
      expect(calls.at(-1)).toEqual({ kind: 'create_draft', path: 'copy.canvas', content: latest })
    } finally { session.dispose() }
  },
)

async function saveCanvasWith(replies: Partial<Record<MobileRequest['kind'], unknown>>, recovering = false) {
  const calls: MobileRequest[] = []
  const session = createNoteSession((async (request: MobileRequest) => {
    calls.push(request)
    if (request.kind === 'open_draft') return recovering ? pendingView : initial
    if (request.kind === 'persist_draft') return { ...initial.draft, generation: request.generation, content: request.content }
    if (request.kind in replies) return replies[request.kind]
    throw Error('Unexpected ' + request.kind)
  }) as NativeRequest)
  await session.openDraft('board')
  session.edit(recovering ? latest : first)
  return { session, calls }
}

it.each([
  { operation_id: '' }, { operation_id: '   ' }, { draft_id: 'other' }, { generation: 3 },
  { expected: 'wrong' }, { content: first + '\r\n' }, { path: 'b.canvas' }, { file_id: null },
  { state: 'cancelled' }, { state: 'rejected' }, { state: 'committed', content: latest },
])('blocks Canvas save before applying an invalid prepare receipt %o', async change => {
  const { session, calls } = await saveCanvasWith({
    prepare_save: { ...original, ...change }, apply_save: committed, draft_status: savedView,
  })
  try {
    await expect(session.save()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
    expect(session.state).toMatchObject({ content: first, pendingSave: null, unknownSave: true, savedGeneration: 1 })
    await expect(session.save()).rejects.toThrow('PENDING_SAVE_REQUIRES_REVIEW')
    expect(calls.map(r => r.kind)).toEqual(['open_draft', 'persist_draft', 'prepare_save'])
  } finally { session.dispose() }
})

it.each([
  { operation_id: 'save-b' }, { content: latest }, { draft_id: 'other' }, { generation: 3 },
  { file_id: 'file-b' }, { path: 'b.canvas' }, { expected: 'changed' }, { error: 'FILESYSTEM_ERROR' },
])('retains the original Canvas save on a mismatched apply receipt %o', async change => {
  const { session, calls } = await saveCanvasWith({
    prepare_save: original, apply_save: { ...committed, ...change }, draft_status: savedView,
  })
  try {
    await expect(session.save()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
    expect(session.state).toMatchObject({ pendingSave: original, unknownSave: true, savedGeneration: 1, content: first })
    expect(calls.at(-1)).toEqual({ kind: 'apply_save', operation_id: 'save-a' })
  } finally { session.dispose() }
})

it.each(['retryOriginal', 'cancelOriginal'] as const)(
  'guards manual Canvas recovery from a file identity rejection before first save on %s', async action => {
    const { session, intent, observed, calls } = await firstSaveRecovery(true)
    try {
      session.edit(latest)
      Object.assign(observed, { state: 'rejected', error: 'FILE_IDENTITY_CHANGED' })
      await expect(session[action]()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
      expect(session.state).toMatchObject({ pendingSave: intent, unknownSave: true, saveReviewNeedsCheck: true,
        savedGeneration: 0, content: latest })
      expect(calls.at(-1)).toEqual({ kind: 'observe_save', operation_id: intent.operation_id })
    } finally { session.dispose() }
  },
)

it.each<['retryOriginal' | 'cancelOriginal', 'observe_save' | 'cancel_save', SaveIntent['state'], string | null]>([
  ['retryOriginal', 'observe_save', 'rejected', null],
  ['retryOriginal', 'observe_save', 'rejected', 'PRIVATE_DETAIL'],
  ['cancelOriginal', 'observe_save', 'rejected', 'QUOTA_EXCEEDED'],
  ['cancelOriginal', 'observe_save', 'cancelled', 'FILESYSTEM_ERROR'],
  ['retryOriginal', 'observe_save', 'prepared', 'QUOTA_EXCEEDED'],
  ['cancelOriginal', 'observe_save', 'prepared', 'PRIVATE_DETAIL'],
  ['cancelOriginal', 'cancel_save', 'cancelled', 'QUOTA_EXCEEDED'],
  ['cancelOriginal', 'cancel_save', 'rejected', 'FILESYSTEM_ERROR'],
  ['cancelOriginal', 'cancel_save', 'rejected', null],
  ['cancelOriginal', 'cancel_save', 'rejected', 'PRIVATE_DETAIL'],
])('guards manual Canvas recovery against inconsistent %s %s %s %s', async (action, rpc, state, error) => {
  const { session, calls } = await saveCanvasWith({
    observe_save: rpc === 'observe_save' ? { ...original, state, error } : original,
    cancel_save: { ...original, state, error }, draft_status: pendingView,
  }, true)
  try {
    await expect(session[action]()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
    expect(session.state).toMatchObject({ error: 'MOBILE_SAVE_NOT_CONFIRMED', pendingSave: original,
      unknownSave: true, saveReviewNeedsCheck: true, savedGeneration: 1, content: latest })
    await session.retryOriginal()
    await session.cancelOriginal()
    expect(calls.map(r => r.kind)).toEqual(['open_draft', 'observe_save', ...(rpc === 'cancel_save' ? [rpc] : [])])
    await session.checkResult()
    expect(session.state).toMatchObject({ pendingSave: original, saveReviewNeedsCheck: false, content: latest })
  } finally { session.dispose() }
})

it.each<['observe_save' | 'cancel_save', string | null, string | null, boolean]>([
  ['observe_save', 'QUOTA_EXCEEDED', 'FILESYSTEM_ERROR', false],
  ['cancel_save', 'FILESYSTEM_ERROR', null, false],
  ['cancel_save', 'QUOTA_EXCEEDED', 'FILESYSTEM_ERROR', false],
  ['cancel_save', 'QUOTA_EXCEEDED', 'QUOTA_EXCEEDED', true],
  ['observe_save', 'FILESYSTEM_ERROR', 'FILESYSTEM_ERROR', true],
  ['cancel_save', null, null, true],
])('guards manual Canvas recovery on %s cancellation from %s to %s', async (rpc, prior, error, valid) => {
  const pending = { ...original, error: prior }
  const calls: MobileRequest[] = []
  const session = createNoteSession((async (r: MobileRequest) => {
    calls.push(r)
    if (r.kind === 'open_draft') return { ...pendingView, pending_save: pending }
    if (r.kind === rpc) return { ...pending, state: 'cancelled', error }
    if (r.kind === 'observe_save') return pending
    if (r.kind === 'draft_status') return { ...pendingView, pending_save: null }
    throw Error('Unexpected ' + r.kind)
  }) as NativeRequest)
  try {
    await session.openDraft('board')
    session.edit(latest)
    if (valid) await session.cancelOriginal()
    else await expect(session.cancelOriginal()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
    expect(session.state).toMatchObject({ pendingSave: valid ? null : pending, unknownSave: !valid,
      saveReviewNeedsCheck: !valid, savedGeneration: 1, content: latest })
    expect(calls.map(r => r.kind)).toEqual(['open_draft', 'observe_save',
      ...(rpc === 'cancel_save' ? [rpc] : []), ...(valid ? ['draft_status'] : [])])
  } finally { session.dispose() }
})

it.each(['FILE_IDENTITY_CHANGED', 'INVALID_OPERATION', 'REVISION_CONFLICT', 'UNSAFE_PATH'])(
  'guards manual Canvas recovery while accepting a native rejection %s', async error => {
    const { session, calls } = await saveCanvasWith({
      observe_save: original, cancel_save: { ...original, state: 'rejected', error },
      draft_status: { ...pendingView, pending_save: null },
    }, true)
    try {
      await session.cancelOriginal()
      expect(session.state).toMatchObject({ pendingSave: null, unknownSave: false, savedGeneration: 1, content: latest, error })
      expect(calls.map(r => r.kind)).toEqual(['open_draft', 'observe_save', 'cancel_save', 'draft_status'])
    } finally { session.dispose() }
  },
)

it.each(['retryOriginal', 'cancelOriginal'] as const)('checks the original Canvas save before %s', async action => {
  const { session, calls } = await saveCanvasWith({
    observe_save: { ...original, operation_id: 'save-b' }, apply_save: committed,
    cancel_save: { ...original, state: 'cancelled' }, draft_status: savedView,
  }, true)
  try {
    await expect(session[action]()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
    expect(calls.slice(1)).toEqual([{ kind: 'observe_save', operation_id: 'save-a' }])
    expect(session.state).toMatchObject({ pendingSave: original, unknownSave: true, content: latest, savedGeneration: 1 })
  } finally { session.dispose() }
})

it.each([
  { observe_save: { ...committed, generation: 3 } },
  { observe_save: { ...original, state: 'cancelled', expected: 'other' } },
  { observe_save: { ...original, state: 'unknown' } },
  { observe_save: original, apply_save: { ...committed, path: 'other.canvas' } },
  { observe_save: original, cancel_save: { ...original, state: 'cancelled', operation_id: 'other' } },
])('rejects an unrelated recovery receipt for a Canvas save %o', async replies => {
  const { session, calls } = await saveCanvasWith({ ...replies, draft_status: savedView }, true)
  try {
    const recovery = 'cancel_save' in replies ? session.cancelOriginal() : session.retryOriginal()
    await expect(recovery).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
    expect(session.state).toMatchObject({ pendingSave: original, unknownSave: true, content: latest, savedGeneration: 1 })
    expect(calls.some(r => r.kind === 'draft_status')).toBe(false)
  } finally { session.dispose() }
})

function otherPreparedBoard() {
  const next = structuredClone(pendingView)
  next.draft.id = next.pending_save!.draft_id = 'different'
  next.draft.file_id = next.pending_save!.file_id = next.current!.file_id = 'file-b'
  next.draft.path = next.pending_save!.path = next.current!.path = 'other.canvas'
  next.draft.edit_session = 'next'
  next.pending_save!.operation_id = 'second'
  return next
}

it.each(['late edit', 'edit and undo', 'composition', 'stale selection', 'changed reply', 'valid'])(
  'keeps Canvas edits and save ownership during file verification (%s)', async scenario => {
    const next = otherPreparedBoard()
    const expected = structuredClone(next)
    const calls: MobileRequest[] = []
    const session = createNoteSession((async (r: MobileRequest) => {
      calls.push(r)
      if (r.kind === 'open_draft') return pendingView
      if (r.kind === 'open_note') return next
      throw Error('Unexpected ' + r.kind)
    }) as NativeRequest)
    const digest = crypto.subtle.digest.bind(crypto.subtle)
    const hashing = vi.spyOn(crypto.subtle, 'digest')
    try {
      await session.openDraft('board')
      let selected = true
      hashing.mockImplementationOnce(async (algorithm, data) => {
        await session.retryOriginal()
        await session.cancelOriginal()
        if (scenario === 'stale selection') selected = false
        if (scenario === 'composition') session.compositionStart()
        if (scenario === 'late edit' || scenario === 'edit and undo') session.edit(latest)
        if (scenario === 'edit and undo') session.edit(first)
        if (scenario === 'changed reply') {
          next.current!.content = latest
          next.draft.content = latest
          next.pending_save!.operation_id = original.operation_id
        }
        return digest(algorithm, data)
      })
      const opening = session.openNote('file-b', { active: () => selected })
      if (scenario === 'composition') await expect(opening).rejects.toThrow('INPUT_COMPOSITION_ACTIVE')
      else if (scenario === 'late edit' || scenario === 'edit and undo') {
        await expect(opening).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      } else await opening
      expect(hashing).toHaveBeenCalledTimes(1)
      expect(session.state.loading).toBe(false)
      if (scenario === 'valid' || scenario === 'changed reply') {
        expect(session.state.view).toEqual(expected)
        expect(session.state.pendingSave).toEqual(expected.pending_save)
      } else {
        expect(session.state.view?.draft.id).toBe(original.draft_id)
        expect(session.state.pendingSave).toEqual(original)
        expect(session.state.content).toBe(scenario === 'late edit' ? latest : first)
        expect(session.state.generation).toBe(scenario === 'late edit' ? 3 : scenario === 'edit and undo' ? 4 : 2)
      }
      expect(calls.map(r => r.kind)).toEqual(['open_draft', 'open_note'])
    } finally { hashing.mockRestore(); session.dispose() }
  },
)

for (const kind of ['open_note', 'open_draft'] as const) {
  it.each(['prepared', 'cancelled', 'rejected'] as const)(
    'prevents a different Canvas from reusing the original save ID on ' + kind + ' (%s)', async state => {
      const next = otherPreparedBoard()
      next.pending_save!.operation_id = original.operation_id
      const calls: MobileRequest[] = []
      const session = createNoteSession((async (r: MobileRequest) => {
        calls.push(r)
        if (calls.length === 1) return pendingView
        if (r.kind === 'observe_save') return { ...original, state, error: state === 'rejected' ? 'REVISION_CONFLICT' : null }
        if (r.kind === 'draft_status') return { ...pendingView, pending_save: null }
        if (r.kind === kind) return next
        throw Error('Unexpected ' + r.kind)
      }) as NativeRequest)
      try {
        await session.openDraft('board')
        if (state !== 'prepared') await session.retryOriginal()
        const before = calls.length
        const opening = kind === 'open_note' ? session.openNote('file-b') : session.openDraft('different')
        await expect(opening).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
        expect(session.state.view?.draft.id).toBe(original.draft_id)
        expect(session.state.content).toBe(first)
        expect(session.state.pendingSave).toEqual(state === 'prepared' ? original : null)
        expect(calls.slice(before).map(r => r.kind)).toEqual([kind])
      } finally { session.dispose() }
    },
  )
}

it.each(['listed', 'missing', 'same id', 'lost prepare', 'new id', 'lost new id', 'switch'])(
  'protects an unwritten Canvas save on a subsequent action (%s)', async scenario => {
    const calls: MobileRequest[] = []
    const ended: SaveIntent = { ...original, state: 'cancelled' }
    const status = { ...pendingView, pending_save: null }
    const next = scenario === 'switch' ? otherPreparedBoard() : structuredClone(pendingView)
    next.draft.edit_session = 'next'
    const fresh = { ...original, operation_id: 'new' }
    if (scenario === 'lost new id') next.pending_save = fresh
    const session = createNoteSession((async (r: MobileRequest) => {
      calls.push(r)
      if (calls.length === 1) return scenario === 'listed' ? status : pendingView
      if (r.kind === 'persist_draft') return status.draft
      if (r.kind === 'observe_save') return ended
      if (r.kind === 'draft_status') return status
      if (r.kind === 'open_note') return next
      if (r.kind === 'prepare_save') {
        if (scenario.startsWith('lost ')) throw Error('MOBILE_HOST_INTERRUPTED')
        return scenario === 'new id' ? fresh : original
      }
      if (r.kind === 'apply_save') throw Error('MOBILE_HOST_INTERRUPTED')
      throw Error('Unexpected ' + r.kind)
    }) as NativeRequest)
    try {
      const review = scenario === 'listed' ? { active: () => true, validate: await reviewListedSave(ended) } : undefined
      await session.openDraft('board', review)
      if (scenario === 'missing') await session.checkResult()
      else if (!review) await session.retryOriginal()
      if (scenario === 'lost new id') {
        await expect(session.save()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
        await session.openNote('file-a')
        expect(session.state.pendingSave).toEqual(fresh)
        expect(calls.some(r => r.kind === 'apply_save')).toBe(false)
        return
      }
      if (scenario === 'new id') {
        await expect(session.save()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
        expect(session.state.pendingSave).toEqual(fresh)
        expect(calls.at(-1)).toEqual({ kind: 'apply_save', operation_id: fresh.operation_id })
        return
      }
      if (scenario === 'switch') {
        await session.openNote('file-b')
        expect(session.state.pendingSave).toEqual(next.pending_save)
        return
      }
      if (scenario === 'same id') await expect(session.save()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
      if (scenario === 'lost prepare') await expect(session.save()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
      await expect(session.openNote('file-a')).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
      await session.retryOriginal()
      expect(session.state.pendingSave).toBeNull()
      expect(calls.some(r => r.kind === 'apply_save')).toBe(false)
    } finally { session.dispose() }
  },
)

for (const target of ['open_note', 'open_draft'] as const) {
  it.each(['stale prepared', 'foreign current', 'corrupt current', 'missing error', 'wrong base', 'new generation',
    'same session', 'pending image', 'pending mutation', 'moved', 'missing', 'external', 'late input', 'repeat'])(
    'protects an unwritten Canvas save on ' + target + ' (%s)', async scenario => {
      const calls: MobileRequest[] = []
      const rejected = target === 'open_note'
      const next = structuredClone(pendingView)
      next.pending_save = null
      Object.assign(next.draft, { generation: 3, content: latest, edit_session: 'next' })
      if (scenario === 'stale prepared') next.pending_save = { ...original }
      if (scenario === 'foreign current') next.current!.file_id = 'replacement'
      if (scenario === 'corrupt current') next.current!.content = first
      if (scenario === 'missing error') next.current = null
      if (scenario === 'wrong base') next.draft.base_hash = firstHash
      if (scenario === 'new generation') Object.assign(next.draft, { generation: 4, content: 'other input' })
      if (scenario === 'same session') next.draft.edit_session = initial.draft.edit_session
      if (scenario === 'pending image') delete next.pending_image
      if (scenario === 'pending mutation') Object.assign(next, { pending_mutation: { operation_id: 'foreign' } })
      if (scenario === 'moved') next.current!.path = 'moved.canvas'
      if (scenario === 'missing') { next.current = null; next.current_error = 'FILE_NOT_FOUND' }
      if (scenario === 'external') next.current = { ...next.current!, content: first, hash: firstHash, revision: 2 }
      const session = createNoteSession((async (r: MobileRequest) => {
        calls.push(r)
        if (calls.length === 1) return pendingView
        if (r.kind === 'observe_save') return rejected ? { ...original, state: 'rejected', error: 'REVISION_CONFLICT' } : original
        if (r.kind === 'cancel_save') return { ...original, state: 'cancelled' }
        if (r.kind === 'draft_status') {
          if (rejected) throw Error('STATUS_INTERRUPTED')
          return { ...pendingView, pending_save: null }
        }
        if (r.kind === 'persist_draft') return { ...initial.draft, content: r.content, generation: r.generation }
        if (r.kind === target) return next
        throw Error('Unexpected ' + r.kind)
      }) as NativeRequest)
      try {
        await session.openDraft('board')
        if (rejected) await expect(session.retryOriginal()).rejects.toThrow('STATUS_INTERRUPTED')
        else await session.cancelOriginal()
        session.edit(latest)
        let edited = false
        const review = { active() {
          if (scenario === 'late input' && !edited && calls.at(-1)?.kind === target && calls.length > 1) {
            edited = true
            session.edit('later input')
          }
          return true
        } }
        const reopen = () => target === 'open_note' ? session.openNote('file-a', review) : session.openDraft('board', review)
        if (['moved', 'missing', 'external', 'repeat'].includes(scenario)) {
          await reopen()
          expect(session.state).toMatchObject({ content: latest, savedGeneration: 1, pendingSave: null, unknownSave: false,
            saveRefreshError: null, savedVersionChanged: scenario === 'external' })
          expect(session.unavailableSaveTarget()).toBe(scenario === 'missing' || scenario === 'moved')
          if (rejected) expect(session.state.error).toBe('REVISION_CONFLICT')
          if (scenario === 'repeat') {
            next.draft.edit_session = 'again'
            next.pending_save = { ...original }
            await expect(reopen()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
          }
          if (next.current) next.current.content = 'changed afterwards'
          expect(session.state.view?.current?.content).not.toBe('changed afterwards')
        } else {
          const reason = scenario === 'stale prepared' ? 'MOBILE_SAVE_NOT_CONFIRMED' : 'MOBILE_EDITOR_CONTENT_CHANGED'
          await expect(reopen()).rejects.toThrow(reason)
          expect(session.state.view?.draft.edit_session).toBe(initial.draft.edit_session)
          expect(session.state.saveRefreshError?.outcome).toBe(rejected ? 'rejected' : undefined)
          expect(session.state.content).toBe(edited ? 'later input' : latest)
        }
        await session.retryOriginal()
        await session.cancelOriginal()
        expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind))
          .toEqual(rejected ? ['observe_save'] : ['observe_save', 'cancel_save'])
        expect(calls.filter(r => r.kind === 'persist_draft')).toHaveLength(1)
      } finally { session.dispose() }
    },
  )
}

for (const outcome of ['rejected', 'cancelled'] as const) {
  it.each(['changed base', 'foreign file', 'corrupt file', 'missing error', 'ambiguous target', 'new image',
    'pending mutation', 'stale intent', 'false commit', 'moved', 'missing', 'external', 'interrupted'])(
    'checks the original Canvas file after a ' + outcome + ' save (%s)', async scenario => {
      const status = structuredClone(pendingView)
      status.pending_save = null
      const receipt = { ...original, state: outcome, error: outcome === 'rejected' ? 'REVISION_CONFLICT' : null }
      const cancel = outcome === 'cancelled'
      const { session, calls } = await saveCanvasWith({
        observe_save: cancel ? original : receipt, cancel_save: receipt, draft_status: status,
      }, true)
      try {
        if (scenario === 'changed base') status.draft.base_hash = firstHash
        if (scenario === 'foreign file') status.current!.file_id = 'another'
        if (scenario === 'corrupt file') status.current!.content = first
        if (scenario === 'missing error') status.current = null
        if (scenario === 'ambiguous target') status.current_error = 'FILE_NOT_FOUND'
        if (scenario === 'new image') delete status.pending_image
        if (scenario === 'pending mutation') status.pending_mutation = { operation_id: 'move', file_id: original.file_id,
          path: original.path, destination: 'next.canvas', kind: 'rename', expected: original.expected, state: 'prepared', error: null }
        if (scenario === 'stale intent') status.pending_save = { ...original }
        if (scenario === 'false commit') status.draft.saved_generation = original.generation
        if (scenario === 'moved') status.current!.path = 'moved.canvas'
        if (scenario === 'missing') { status.current = null; status.current_error = 'FILE_NOT_FOUND' }
        if (scenario === 'external') status.current = { ...status.current!, hash: firstHash, content: first, revision: 2 }
        if (scenario === 'interrupted') status.current_error = 'FILESYSTEM_ERROR'
        const result = cancel ? session.cancelOriginal() : session.retryOriginal()
        if (['external', 'missing', 'moved'].includes(scenario)) {
          await result
          expect(session.state.savedVersionChanged).toBe(scenario === 'external')
          expect(session.state.lastSaveConfirmed).toBe(false)
          expect(session.unavailableSaveTarget()).toBe(scenario !== 'external')
          if (scenario !== 'external') await session.save()
        } else {
          await expect(result).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
          expect(session.state).toMatchObject({ view: pendingView, saveRefreshError: { outcome },
            content: latest, generation: 3, persistedGeneration: 2, savedGeneration: 1, unknownSave: false, pendingSave: null })
          await session.save()
          await session.retryOriginal()
          await session.cancelOriginal()
          Object.assign(status, structuredClone(pendingView), { pending_save: null })
          status.current!.file_id = 'replacement'
          await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
          expect(session.state.saveRefreshError?.outcome).toBe(outcome)
          status.current!.file_id = original.file_id
          await session.checkResult()
        }
        status.draft.base_hash = 'changed after response'
        if (status.current) status.current.path = 'changed.canvas'
        expect(session.state.view?.draft.base_hash).toBe(original.expected)
        expect(session.state.view?.current?.path).not.toBe('changed.canvas')
        expect(session.state).toMatchObject({ content: latest, savedGeneration: 1, pendingSave: null,
          saveRefreshError: null, unknownSave: false })
        expect(calls.filter(r => r.kind.endsWith('_save'))).toEqual([
          { kind: 'observe_save', operation_id: original.operation_id },
          ...(cancel ? [{ kind: 'cancel_save', operation_id: original.operation_id }] : []),
        ])
      } finally { session.dispose() }
    },
  )
}

it.each(['direct', 'prepare', 'retry', 'observe', 'cancel'])(
  'validates the acknowledged Canvas save across multiple bad status reads (%s)', async route => {
    const recovering = !['direct', 'prepare'].includes(route)
    const status = structuredClone(savedView)
    status.draft.base_hash = 'a'.repeat(64)
    const { session, calls } = await saveCanvasWith({
      prepare_save: route === 'prepare' ? committed : original,
      observe_save: route === 'observe' ? committed : original,
      cancel_save: committed, apply_save: committed, draft_status: status,
    }, recovering)
    try {
      if (!recovering) await session.save()
      else if (route === 'cancel') await session.cancelOriginal()
      else await session.retryOriginal()
      const writes = calls.filter(r => r.kind.endsWith('_save'))
      expect(session.state).toMatchObject({ savedGeneration: 2, pendingSave: null, unknownSave: false,
        saveRefreshError: { outcome: 'committed', code: 'MOBILE_EDITOR_CONTENT_CHANGED' } })
      expect(session.state.view?.draft.base_hash).toBe(initial.draft.base_hash)
      session.edit(latest)
      await session.save()
      await session.retryOriginal()
      await session.cancelOriginal()
      status.draft.base_hash = firstHash
      status.current.content = latest
      await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      status.current.content = first
      status.current.file_id = 'foreign'
      await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      expect(session.state.saveRefreshError?.outcome).toBe('committed')
      expect(session.state.view?.draft.base_hash).toBe(initial.draft.base_hash)
      status.current.file_id = original.file_id
      await session.checkResult()
      expect(session.state).toMatchObject({ savedGeneration: 2, pendingSave: null, unknownSave: false,
        content: latest, generation: 3, saveRefreshError: null })
      expect(session.state.view?.draft.base_hash).toBe(firstHash)
      expect(calls.filter(r => r.kind.endsWith('_save'))).toEqual(writes)
      expect(calls.filter(r => r.kind === 'draft_status')).toHaveLength(4)
    } finally { session.dispose() }
  },
)

it('accepts a committed Canvas save from prepare without another apply', async () => {
  const { session, calls } = await saveCanvasWith({ prepare_save: committed, draft_status: savedView })
  try {
    await session.save()
    expect(session.state).toMatchObject({ savedGeneration: 2, pendingSave: null, unknownSave: false })
    expect(calls.map(r => r.kind)).toEqual(['open_draft', 'persist_draft', 'prepare_save', 'draft_status'])
  } finally { session.dispose() }
})

it('accepts a Canvas save committed during cancellation without replacing later input', async () => {
  const { session, calls } = await saveCanvasWith({
    observe_save: original, cancel_save: committed, draft_status: savedView,
  }, true)
  try {
    await session.cancelOriginal()
    expect(session.state).toMatchObject({ savedGeneration: 2, pendingSave: null, unknownSave: false, content: latest })
    expect(calls.map(r => r.kind)).toEqual(['open_draft', 'observe_save', 'cancel_save', 'draft_status'])
  } finally { session.dispose() }
})

it('requires explicit review of a previously failed Canvas save returned by prepare', async () => {
  const failed = { ...original, error: 'FILESYSTEM_ERROR' }
  const { session, calls } = await saveCanvasWith({ prepare_save: failed, apply_save: committed, draft_status: savedView })
  try {
    await expect(session.save()).rejects.toThrow('PENDING_SAVE_REQUIRES_REVIEW')
    expect(session.state).toMatchObject({ pendingSave: failed, savedGeneration: 1, content: first })
    expect(calls.at(-1)?.kind).toBe('prepare_save')
  } finally { session.dispose() }
})

it.each([true, false])('checks the clicked Canvas save after lost prepare and later draft persistence (matches=%s)', async matches => {
  const status = {
    ...pendingView, draft: { ...pendingView.draft, content: latest, generation: 3 },
    pending_save: { ...original, content: matches ? first : 'unrelated' },
  }
  const { session, calls } = await saveCanvasWith({ prepare_save: null, draft_status: status })
  try {
    await expect(session.save()).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
    session.edit(latest)
    await session.flush()
    if (matches) await session.checkResult()
    else await expect(session.checkResult()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(session.state.pendingSave).toEqual(matches ? original : null)
    expect(session.state).toMatchObject({ unknownSave: true, savedGeneration: 1, persistedGeneration: 3, content: latest })
    expect(calls.map(r => r.kind)).toEqual(['open_draft', 'persist_draft', 'prepare_save', 'persist_draft', 'draft_status'])
  } finally { session.dispose() }
})

it('never sends a Canvas save after disposal while prepare is pending', async () => {
  let resolve!: (value: typeof original) => void, start!: () => void
  const started = new Promise<void>(ok => { start = ok })
  const prepare = new Promise<typeof original>(ok => { resolve = ok })
  const { session, calls } = await saveCanvasWith({ get prepare_save() { start(); return prepare } })
  const saving = session.save()
  await started
  session.dispose()
  resolve(original)
  await saving
  expect(calls.at(-1)?.kind).toBe('prepare_save')
})
