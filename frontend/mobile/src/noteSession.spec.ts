import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createNoteSession, reviewListedSave } from './noteSession'
import { contentHash } from './mutationReceipt'
import type { Draft, DraftView, MobileRequest, NativeRequest, SaveIntent } from './types'

function view(id = 'a', content = 'base'): DraftView {
  return { draft: { id, file_id: null, path: `${id}.md`, base_hash: '', generation: 1, saved_generation: 0, content, edit_session: `lease-${id}` },
    current: null, current_error: null, pending_save: null, pending_mutation: null, pending_image: null }
}
function fileView(id: string, content?: string) {
  const result = view(id, content)
  result.draft.file_id = id
  result.draft.base_hash = 'a'.repeat(64)
  return result
}
function savedView(initial: DraftView, frozen: SaveIntent, hash: string): DraftView {
  const file_id = 'native-file'
  const { path, generation, content } = frozen
  return { ...initial, pending_image: null, draft: { ...initial.draft, file_id, content, generation, saved_generation: generation, base_hash: hash },
    current: { file_id, path, hash, content, revision: 1, deleted: false, is_folder: false } }
}
function intent(draft: Draft, content: string, generation = 2): SaveIntent {
  return { operation_id: 'original-save-id', draft_id: draft.id, generation, file_id: draft.file_id,
    path: draft.path, expected: draft.base_hash, content, state: 'prepared', error: null }
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function tick() { for (let i = 0; i < 20; i++) await Promise.resolve() }

describe('mobile editor persistence and request ownership', () => {
  const sessions: ReturnType<typeof createNoteSession>[] = []
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => { sessions.splice(0).forEach(s => s.dispose()); vi.useRealTimers() })
  function session(fn: (r: MobileRequest) => Promise<unknown>) {
    const rpc = vi.fn(fn), s = createNoteSession(rpc as NativeRequest)
    sessions.push(s); return { s, rpc }
  }
  it.each(['DRAFT_SESSION_CHANGED', 'DRAFT_NOT_FOUND'])(
    'does not replace unsaved ink with recognized Markdown after %s', async code => {
      const original = view('canvas')
      original.draft.path = 'ink.canvas'
      const { s, rpc } = session(async request => {
        if (request.kind === 'open_draft') return original
        if (request.kind === 'persist_draft') throw Error(code)
        throw Error('Unexpected request')
      })
      await s.openDraft('canvas')
      const ink = '{"nodes":[{"originalInk":true}],"edges":[]}'
      s.edit(ink)
      await expect(s.create('recognized.md', '# Recognized')).rejects.toThrow(code)
      expect(s.state.content).toBe(ink)
      expect(rpc.mock.calls.some(([request]) => request.kind === 'create_draft')).toBe(false)
    },
  )
  it('persists original canvas edits before opening a converted Markdown draft',async()=>{
    const original=view('canvas','{"nodes":[],"edges":[]}'),converted=view('text','# Recognized')
    const {s,rpc}=session(async request=>{
      if(request.kind==='open_draft')return original
      if(request.kind==='persist_draft')return {...original.draft,content:request.content,generation:request.generation}
      if(request.kind==='create_draft')return {...converted,draft:{...converted.draft,path:request.path,content:request.content??''}}
      throw Error(`Unexpected ${request.kind}`)
    })
    await s.openDraft('canvas');s.edit('{"nodes":[{"originalInk":true}]}')
    await s.create('recognized.md','# Recognized')
    const calls=rpc.mock.calls.map(([request])=>request)
    expect(calls.findIndex(r=>r.kind==='persist_draft')).toBeLessThan(calls.findIndex(r=>r.kind==='create_draft'))
    expect(s.state.content).toBe('# Recognized')
    expect(calls.filter(r=>r.kind==='create_draft')).toHaveLength(1)
  })

  it.each(['same tick', 'in flight'])('shares a failed draft write until explicit retry (%s)', async timing => {
    const initial = view(), first = deferred<Draft>()
    const writes: MobileRequest[] = []
    const { s } = session(async request => {
      if (request.kind === 'open_draft') return initial
      if (request.kind !== 'persist_draft') throw Error('Unexpected request')
      writes.push(request)
      if (writes.length === 1) return first.promise
      return { ...initial.draft, generation: request.generation, content: request.content }
    })
    await s.openDraft('a')
    s.edit('confirmed')
    const pending = s.flush()
    if (timing === 'in flight') await tick()
    const results = Promise.allSettled([pending, s.flush()])
    await tick()
    const failure = Error('DISK_FULL')
    first.reject(failure)
    expect(await results).toEqual(Array(2).fill({ status: 'rejected', reason: failure }))
    expect(writes).toHaveLength(1)
    expect(s.state.persistedGeneration).toBe(1)
    expect(s.state.error).toBe('DISK_FULL')
    await s.flush()
    expect(writes).toEqual([writes[0], writes[0]])
    expect(s.state.persistedGeneration).toBe(2)
    expect(s.state.error).toBe('')
  })

  it('blocks checkout on the shared background draft failure until navigation is retried', async () => {
    const original = view(), first = deferred<Draft>()
    let recovered = false
    const { s, rpc } = session(async r => {
      if (r.kind === 'open_draft') return r.draft_id === 'a' ? original : view('b')
      if (r.kind === 'persist_draft') return recovered
        ? { ...original.draft, generation: r.generation, content: r.content } : first.promise
      throw Error('Unexpected request')
    })
    await s.openDraft('a')
    s.edit('local edits')
    const writing = s.flush()
    await tick()
    const switching = s.openDraft('b')
    const failures = Promise.all([writing, switching].map(p => expect(p).rejects.toThrow('DISK_FULL')))
    first.reject(Error('DISK_FULL'))
    await failures
    expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'persist_draft'])
    expect(s.state.content).toBe('local edits')
    expect(s.state.loading).toBe(false)
    recovered = true
    await s.openDraft('b')
    expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'persist_draft', 'persist_draft', 'open_draft'])
    expect(s.state.view?.draft.id).toBe('b')
  })

  for (const order of ['flush first', 'save first']) {
    it.each(['disk full', 'lost receipt', 'wrong lease'])(
      'stops overlapping Save and flush on a failed draft receipt (' + order + ', %s)', async failure => {
        const a = view(), gate = deferred<Draft>()
        const { s, rpc } = session(async r => {
          if (r.kind === 'open_draft') return a
          if (r.kind === 'persist_draft') return gate.promise
          throw Error('Unexpected request')
        })
        await s.openDraft('a')
        s.edit('clicked')
        const first = order === 'flush first' ? s.flush() : s.save()
        await tick()
        const second = order === 'flush first' ? s.save() : s.flush()
        const code = failure === 'disk full' ? 'DISK_FULL'
          : failure === 'lost receipt' ? 'MOBILE_HOST_INTERRUPTED' : 'MOBILE_EDITOR_CONTENT_CHANGED'
        const rejected = Promise.all([first, second].map(p => expect(p).rejects.toThrow(code)))
        if (failure === 'wrong lease') gate.resolve({ ...a.draft, content: 'clicked', generation: 2, edit_session: 'foreign' })
        else gate.reject(Error(code))
        await rejected
        expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'persist_draft'])
        expect(s.state).toMatchObject({ content: 'clicked', error: code, saving: false, persistedGeneration: 1,
          savedGeneration: 0, unknownSave: false, pendingSave: null })
      },
    )
  }

  it.each(['already kept', 'older generation'])('requires a fresh Save receipt after a different flush (%s)', async mode => {
    const a = view()
    const { s, rpc } = session(async r => {
      if (r.kind === 'open_draft') return a
      if (r.kind === 'persist_draft') {
        if (r.content === 'older') return { ...a.draft, content: r.content, generation: r.generation }
        throw Error('DRAFT_SESSION_CHANGED')
      }
      throw Error('Unexpected request')
    })
    await s.openDraft('a')
    if (mode === 'older generation') s.edit('older')
    const writing = s.flush()
    if (mode === 'older generation') s.edit('clicked')
    const saving = s.save()
    await writing
    await expect(saving).rejects.toThrow('DRAFT_SESSION_CHANGED')
    const edits = rpc.mock.calls.flatMap(([r]) => r.kind === 'persist_draft' ? [r.content] : [])
    expect(edits).toEqual(mode === 'already kept' ? ['base'] : ['older', 'clicked'])
    expect(rpc.mock.calls.some(([r]) => r.kind === 'prepare_save')).toBe(false)
  })

  it('keeps draft confirmation separate from a lost Save response during a shared write', async () => {
    const a = view(), gate = deferred<Draft>(), apply = deferred<SaveIntent>()
    const frozen = intent(a.draft, 'clicked')
    const { s, rpc } = session(async r => {
      if (r.kind === 'open_draft') return a
      if (r.kind === 'persist_draft') return gate.promise
      if (r.kind === 'prepare_save') return frozen
      if (r.kind === 'apply_save') return apply.promise
      throw Error('Unexpected request')
    })
    await s.openDraft('a')
    s.edit('clicked')
    const initial = s.flush(), save = s.save()
    let complete = false
    const following = s.flush().then(() => { complete = true })
    gate.resolve({ ...a.draft, generation: 2, content: 'clicked' })
    await initial; await tick()
    expect(complete).toBe(false)
    expect(s.state.pendingSave).toEqual(frozen)
    apply.reject(Error('MOBILE_HOST_INTERRUPTED'))
    await expect(save).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
    await following
    expect(s.state).toMatchObject({ unknownSave: true, pendingSave: frozen, persistedGeneration: 2, savedGeneration: 0 })
    expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'persist_draft', 'prepare_save', 'apply_save'])
  })

  it.each(['close', 'reopen'])('scopes a stopped Save to its checkout through later feedback and %s', async action => {
    const a = view(), gate = deferred<Draft>()
    let retry = false
    const { s } = session(async r => {
      if (r.kind === 'open_draft') return a
      if (r.kind === 'persist_draft') {
        if (!retry) return gate.promise
        return { ...a.draft, content: r.content, generation: r.generation }
      }
      throw Error('Unexpected request')
    })
    await s.openDraft('a')
    s.edit('clicked')
    const saving = s.save()
    await tick()
    s.edit('latest')
    const queued = s.flush()
    s.reportError('CANVAS_EDITOR_CONTENT_CHANGED')
    retry = true
    gate.reject(Error('DISK_FULL'))
    await expect(saving).rejects.toThrow('DISK_FULL')
    await queued
    expect(s.state).toMatchObject({ content: 'latest', error: 'CANVAS_EDITOR_CONTENT_CHANGED',
      saveStoppedBeforeWrite: true, savedGeneration: 0, persistedGeneration: 3 })
    s.clearError()
    expect(s.state.saveStoppedBeforeWrite).toBe(true)
    if (action === 'close') await s.close()
    else {
      a.draft = { ...a.draft, content: 'latest', generation: 3 }
      await s.openDraft('a')
    }
    expect(s.state.saveStoppedBeforeWrite).toBe(false)
  })

  it('clears a recovered draft error but cannot clear newer feedback with an older acknowledgement', async () => {
    const a = view(), acknowledgement = deferred<Draft>(); let failing = true, delayed = false
    const { s } = session(async request => {
      if (request.kind === 'open_draft') return a
      if (request.kind === 'persist_draft') {
        if (failing) throw Error('QUOTA_EXCEEDED')
        if (delayed) return acknowledgement.promise
        return { ...a.draft, generation: request.generation, content: request.content }
      }
      throw Error(`Unexpected ${request.kind}`)
    })
    await s.openDraft('a'); s.edit('kept after retry')
    await expect(s.flush()).rejects.toThrow('QUOTA_EXCEEDED'); expect(s.state.error).toBe('QUOTA_EXCEEDED')
    failing = false; await s.flush(); expect(s.state.error).toBe('')
    delayed = true; s.edit('newer input'); const pending = s.flush(); await tick()
    s.reportError('newer feedback')
    acknowledgement.resolve({ ...a.draft, generation: 3, content: 'newer input' }); await pending
    expect(s.state.error).toBe('newer feedback'); expect(s.state.persistedGeneration).toBe(3)
  })

  it.each(['acknowledged', 'failed', 'newer feedback'])(
    'scopes a late handwriting draft error to the next queued receipt (%s)', async outcome => {
      const a = fileView('a'), first = deferred<Draft>(), second = deferred<Draft>()
      const { s } = session(async request => {
        if (request.kind === 'open_draft') return a
        if (request.kind === 'persist_draft') return request.generation === 2 ? first.promise : second.promise
        throw Error('Unexpected request')
      })
      await s.openDraft('a')
      s.edit('first')
      const older = s.flush()
      await tick()
      s.edit('latest')
      const newer = s.flush()
      first.reject(Error('DISK_FULL'))
      await expect(older).rejects.toThrow('DISK_FULL')
      expect(s.state.error).toBe('DISK_FULL')
      if (outcome === 'failed') {
        second.reject(Error('DRAFT_SESSION_CHANGED'))
        await expect(newer).rejects.toThrow('DRAFT_SESSION_CHANGED')
        expect(s.state.error).toBe('DRAFT_SESSION_CHANGED')
        expect(s.state.persistedGeneration).toBe(1)
      } else {
        if (outcome === 'newer feedback') s.reportError('newer feedback')
        second.resolve({ ...a.draft, generation: 3, content: 'latest' })
        await newer
        expect(s.state.persistedGeneration).toBe(3)
        expect(s.state.error).toBe(outcome === 'newer feedback' ? 'newer feedback' : '')
      }
      expect(s.state.content).toBe('latest')
    },
  )

  it('does not acknowledge a handwriting draft receipt that lost the original file ID', async () => {
    const a = fileView('a')
    const { s } = session(async r => {
      if (r.kind === 'open_draft') return a
      if (r.kind === 'persist_draft') return { ...a.draft, file_id: null, generation: r.generation, content: r.content }
      throw Error('Unexpected request')
    })
    await s.openDraft('a')
    s.edit('latest')
    await expect(s.close()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(s.state.view?.draft.file_id).toBe('a')
    expect(s.state.persistedGeneration).toBe(1)
    expect(s.state.content).toBe('latest')
  })

  it.each(['committed', 'no save', 'wrong generation'])('checks handwriting draft file identity during a first save (%s)', async scenario => {
    const a = view(), frozen = intent(a.draft, 'base', 1)
    const { s } = session(async r => {
      if (r.kind === 'open_draft') return a
      if (r.kind === 'persist_draft') return { ...a.draft, generation: r.generation, content: r.content,
        base_hash: r.generation === 1 ? '' : 'cae662172fd450bb0cd710a769079c05bfc5d8e35efa6576edc7d0377afdd4a2',
        file_id: r.generation === 1 ? null : 'new-file', saved_generation: r.generation === 1 || scenario === 'wrong generation' ? 0 : 1 }
      if (r.kind === 'prepare_save') return frozen
      if (r.kind === 'apply_save') return { ...frozen, state: 'committed' }
      if (r.kind === 'draft_status') throw Error('MOBILE_HOST_INTERRUPTED')
      throw Error('Unexpected request')
    })
    await s.openDraft('a')
    if (scenario !== 'no save') await s.save()
    s.edit('latest')
    if (scenario === 'committed') {
      await s.flush()
      expect(s.state.saveRefreshError?.outcome).toBe('committed')
      expect(s.state.persistedGeneration).toBe(2)
    } else {
      await expect(s.close()).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      expect(s.state.persistedGeneration).toBe(1)
    }
    expect(s.state.view?.draft.file_id).toBeNull()
    expect(s.state.content).toBe('latest')
  })

  it('does not reflush a draft after the native discard was already acknowledged', async () => {
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft' || request.kind === 'draft_status') return { ...view(), pending_image: null }
      if (request.kind === 'discard_draft') return { discarded: true, draft_id: 'a', edit_session: 'lease-a', generation: 1 }
      throw Error(`Unexpected ${request.kind}`)
    })
    await s.openDraft('a'); s.edit('explicitly discarded input')
    const confirm = s.reviewDiscard()!
    await confirm(() => true); await vi.advanceTimersByTimeAsync(400)
    await expect(confirm(() => true)).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(s.state.view).toBeNull()
    expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'draft_status', 'discard_draft'])
  })

  it.each(['a', 'b'])('invalidates a discard review after opening draft %s', async id => {
    const { s, rpc } = session(async r => {
      if (r.kind === 'open_draft') return view(r.draft_id)
      throw Error('unexpected request')
    })
    await s.openDraft('a')
    const confirm = s.reviewDiscard()!
    await s.openDraft(id)
    await expect(confirm(() => true)).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
    expect(s.state.view?.draft.id).toBe(id)
    expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'open_draft'])
  })

  it('checks the persisted revision after an in-flight write before discarding', async () => {
    const write = deferred<Draft>()
    const stored = { ...view().draft, generation: 2, content: 'reviewed' }
    const { s, rpc } = session(async r => {
      if (r.kind === 'open_draft') return view()
      if (r.kind === 'persist_draft') return write.promise
      if (r.kind === 'draft_status') return { ...view(), draft: stored, pending_image: null }
      if (r.kind === 'discard_draft') return { discarded: true, draft_id: 'a', edit_session: 'lease-a', generation: 2 }
      throw Error('unexpected request')
    })
    await s.openDraft('a'); s.edit(stored.content)
    const flushing = s.flush()
    await tick()
    const confirming = s.reviewDiscard()!(() => true)
    await tick()
    expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'persist_draft'])
    write.resolve(stored)
    await Promise.all([flushing, confirming])
    expect(rpc.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'discard_draft', generation: 2 })
    expect(s.state.view).toBeNull()
  })

  it('saves exactly the clicked text while retaining later typing as an uncommitted draft', async () => {
    const initial = view(), prepared = deferred<SaveIntent>(), frozen = intent(initial.draft, 'first')
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft') return initial
      if (request.kind === 'persist_draft') return { ...initial.draft, generation: request.generation, content: request.content }
      if (request.kind === 'prepare_save') return prepared.promise
      if (request.kind === 'apply_save') {
        Object.assign(initial, savedView(initial, frozen, 'a7937b64b8caa58f03721bb6bacf5c78cb235febe0e70b1b84cd99541461a08e'))
        return { ...frozen, state: 'committed' }
      }
      if (request.kind === 'draft_status') return initial
      throw Error(`Unexpected ${request.kind}`)
    })
    await s.openDraft('a'); s.edit('first')
    const saving = s.save(); await tick()
    s.edit('later typing'); prepared.resolve(frozen); await saving
    expect(s.state.content).toBe('later typing')
    expect(s.state.generation).toBe(3); expect(s.state.savedGeneration).toBe(2)
    expect(rpc.mock.calls.filter(([r]) => r.kind === 'persist_draft').map(([r]) => r)).toEqual([
      { kind: 'persist_draft', draft_id: 'a', edit_session: 'lease-a', generation: 2, content: 'first' },
    ])
    await s.flush(); expect(s.state.persistedGeneration).toBe(3); expect(s.state.savedGeneration).toBe(2)
  })

  it.each(['rejected', 'cancelled', 'other id', 'other payload', 'prepared', 'committed', 'lost read',
    'missing reason', 'transport reason', 'new session', 'file appeared', 'pending image', 'pending mutation', 'disposed'])(
    'checks a vanished first save by its original operation without replay (%s)', async scenario => {
      const opened = { ...view('copy', 'reviewed bytes'), pending_image: null }
      const frozen = intent(opened.draft, opened.draft.content, 1)
      const observed = deferred<SaveIntent>()
      const { s, rpc } = session(async r => {
        if (r.kind === 'open_draft') return opened
        if (r.kind === 'persist_draft') return { ...opened.draft, generation: r.generation, content: r.content }
        if (r.kind === 'prepare_save') return frozen
        if (r.kind === 'apply_save') throw Error('MOBILE_HOST_INTERRUPTED')
        if (r.kind === 'draft_status') {
          const status = { ...opened, draft: { ...opened.draft } }
          if (scenario === 'new session') status.draft.edit_session = 'other'
          if (scenario === 'file appeared') status.draft.file_id = 'other'
          if (scenario === 'pending image') Object.assign(status, { pending_image: { operation_id: 'other' } })
          if (scenario === 'pending mutation') Object.assign(status, { pending_mutation: { operation_id: 'other' } })
          return status
        }
        if (r.kind === 'observe_save') return observed.promise
        throw Error('Unexpected ' + r.kind)
      })
      await s.openDraft('copy')
      await expect(s.save()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
      const checking = s.checkResult().then(() => true, () => false)
      await tick()
      const canRead = !['new session', 'file appeared', 'pending image', 'pending mutation'].includes(scenario)
      expect(rpc.mock.calls.filter(([r]) => r.kind === 'observe_save').map(([r]) => r))
        .toEqual(canRead ? [{ kind: 'observe_save', operation_id: frozen.operation_id }] : [])
      s.edit('newer text')
      if (canRead) await Promise.all([s.checkResult(), s.cancelOriginal(), s.retryOriginal()])
      if (scenario === 'disposed') s.dispose()
      const reply: SaveIntent = { ...frozen, state: 'rejected', error: 'REVISION_CONFLICT' }
      if (scenario === 'other id') reply.operation_id = 'unrelated'
      if (scenario === 'other payload') reply.content = 'newer text'
      if (scenario === 'missing reason') reply.error = null
      if (scenario === 'transport reason') reply.error = 'MOBILE_HOST_INTERRUPTED'
      if (scenario === 'prepared' || scenario === 'committed' || scenario === 'cancelled') {
        reply.state = scenario
        reply.error = null
      }
      if (scenario === 'lost read') observed.reject(Error('MOBILE_HOST_INTERRUPTED'))
      else observed.resolve(reply)
      const resolved = scenario === 'rejected' || scenario === 'cancelled'
      expect(await checking).toBe(resolved || scenario === 'disposed')
      expect(s.state.pendingSave).toEqual(resolved ? null : frozen)
      expect(s.state.unknownSave).toBe(!resolved)
      if (resolved) expect(s.state.error).toBe(scenario === 'rejected' ? 'REVISION_CONFLICT' : '')
      expect(s.state.savedGeneration).toBe(0)
      expect(s.state.content).toBe('newer text')
      expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual([
        'open_draft', 'persist_draft', 'prepare_save', 'apply_save', 'draft_status', ...(canRead ? ['observe_save'] : []),
      ])
    },
  )

  it('checks an unknown original read-only and retries the same frozen operation explicitly', async () => {
    const initial = view(), frozen = intent(initial.draft, 'changed')
    let failed = false, committed = false
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft') return initial
      if (request.kind === 'persist_draft') return { ...initial.draft, generation: request.generation, content: request.content }
      if (request.kind === 'prepare_save') return frozen
      if (request.kind === 'observe_save') return frozen
      if (request.kind === 'apply_save') {
        if (!failed) { failed = true; throw Error('MOBILE_HOST_INTERRUPTED') }
        committed = true; return { ...frozen, state: 'committed' }
      }
      if (request.kind === 'draft_status') return committed
        ? savedView(initial, frozen, 'd67e2e944994496c8d8ec76eed0cf9f09679448d584b532bebf941852a37f5ed')
        : { ...initial, draft: { ...initial.draft, content: 'changed', generation: 2 }, pending_save: frozen, pending_image: null }
      throw Error(`Unexpected ${request.kind}`)
    })
    await s.openDraft('a'); s.edit('changed')
    await expect(s.save()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
    expect(s.state.unknownSave).toBe(true)
    await s.checkResult()
    expect(rpc.mock.calls.filter(([r]) => r.kind === 'apply_save')).toHaveLength(1)
    await s.retryOriginal()
    expect(rpc.mock.calls.filter(([r]) => r.kind === 'prepare_save')).toHaveLength(1)
    expect(rpc.mock.calls.filter(([r]) => r.kind === 'apply_save').map(([r]) => r)).toEqual([
      { kind: 'apply_save', operation_id: 'original-save-id' }, { kind: 'apply_save', operation_id: 'original-save-id' },
    ])
    expect(s.state.unknownSave).toBe(false); expect(s.state.savedGeneration).toBe(2)
    expect(s.state.saveRefreshError).toBeNull()
  })

  it.each(['retryOriginal', 'cancelOriginal'] as const)(
    'keeps later input and never sends %s for an original rejected by an external edit',
    async action => {
      const initial = { ...view('a', 'frozen before the external edit'), pending_image: null }
      const frozen = intent(initial.draft, initial.draft.content, initial.draft.generation)
      const pending = { ...initial, pending_save: frozen }
      const { s, rpc } = session(async request => {
        if (request.kind === 'open_draft') return pending
        if (request.kind === 'observe_save') return { ...frozen, state: 'rejected', error: 'REVISION_CONFLICT' }
        if (request.kind === 'draft_status') return initial
        throw Error(`Unexpected ${request.kind}`)
      })
      await s.openDraft('a')
      s.edit('newer typing')
      await s[action]()
      expect(rpc.mock.calls.map(([request]) => request)).toEqual([
        { kind: 'open_draft', draft_id: 'a' },
        { kind: 'observe_save', operation_id: 'original-save-id' },
        { kind: 'draft_status', draft_id: 'a' },
      ])
      expect(s.state.pendingSave).toBeNull()
      expect(s.state.unknownSave).toBe(false)
      expect(s.state.error).toBe('REVISION_CONFLICT')
      expect(s.state.content).toBe('newer typing')
      expect(s.state.savedGeneration).toBe(0)
    },
  )

  it('keeps a known cancellation when refreshing the draft fails', async () => {
    const initial = view('a', 'cancelled original')
    const frozen = intent(initial.draft, initial.draft.content, initial.draft.generation)
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft') return { ...initial, pending_save: frozen }
      if (request.kind === 'observe_save') return { ...frozen, state: 'cancelled' }
      if (request.kind === 'draft_status') throw Error('MOBILE_HOST_INTERRUPTED')
      throw Error(`Unexpected ${request.kind}`)
    })
    await s.openDraft('a')
    await expect(s.retryOriginal()).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
    expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'observe_save', 'draft_status'])
    expect(s.state.pendingSave).toBeNull()
    expect(s.state.unknownSave).toBe(false)
    expect(s.state.savedGeneration).toBe(0)
  })

  it.each(['clean reload', 'newer draft', 'regressed save', 'other file'])(
    'checks the active draft when returning to the same note (%s)', async scenario => {
      const initial = fileView('file-a', 'stored')
      initial.draft.saved_generation = 1
      if (scenario !== 'clean reload') initial.draft.generation = 2
      const next = fileView('file-a', 'newer')
      next.draft.edit_session = 'next-session'
      next.draft.saved_generation = 1
      next.draft.generation = 3
      if (scenario === 'clean reload') {
        next.draft.generation = 1
        next.draft.base_hash = 'b'.repeat(64)
        next.draft.path = 'moved.md'
      }
      if (scenario === 'regressed save') next.draft.saved_generation = 0
      if (scenario === 'other file') next.draft.file_id = 'file-b'
      const { s } = session(async request => request.kind === 'open_note' ? initial : next)
      await s.openNote('file-a')
      if (scenario === 'regressed save' || scenario === 'other file') {
        await expect(s.openDraft('file-a')).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
        expect(s.state.view?.draft).toEqual(initial.draft)
        expect(s.state.content).toBe('stored')
      } else {
        await s.openDraft('file-a')
        expect(s.state.view?.draft).toEqual(next.draft)
        expect(s.state.content).toBe('newer')
      }
    },
  )

  it.each(['mutated response', 'stale selection'])(
    'checks a listed existing Canvas save across a %s', async scenario => {
      const opened = fileView('file-a', 'later input')
      opened.draft.path = 'board.canvas'
      opened.draft.generation = 3
      opened.draft.saved_generation = 1
      opened.pending_image = null
      opened.current = { file_id: 'file-a', path: 'board.canvas', hash: await contentHash('external'),
        content: 'external', revision: 3, deleted: false, is_folder: false }
      const validate = await reviewListedSave({ ...intent(opened.draft, 'clicked'), state: 'rejected', error: 'REVISION_CONFLICT' })
      const { s, rpc } = session(async () => opened)
      let active = true
      await s.openDraft('file-a', {
        active: () => active,
        validate(view) {
          const result = validate(view)
          queueMicrotask(() => {
            if (scenario === 'stale selection') active = false
            else {
              opened.current!.content = 'not verified'
              opened.draft.content = 'not reviewed'
            }
          })
          return result
        },
      })
      expect(rpc).toHaveBeenCalledTimes(1)
      if (scenario === 'stale selection') {
        expect(s.state.view).toBeNull()
        expect(s.state.error).toBe('')
      } else {
        expect(s.state.view?.current?.content).toBe('external')
        expect(s.state).toMatchObject({ content: 'later input', savedVersionChanged: true, error: 'REVISION_CONFLICT' })
      }
    },
  )

  it.each(['first replacement', 'invalid later base', 'prepared snapshot'])(
    'preserves the listed Canvas file on checkout with %s', async scenario => {
      const opened = fileView('board', 'newer input')
      opened.pending_image = null
      opened.draft.path = 'board.canvas'
      opened.draft.generation = 3
      const original = intent(opened.draft, 'clicked', 1)
      const prepared = scenario === 'prepared snapshot'
      if (prepared) opened.pending_save = { ...original }
      else {
        Object.assign(original, { state: 'committed', expected: '', file_id: null })
        opened.draft.saved_generation = scenario === 'invalid later base' ? 2 : 1
        opened.draft.base_hash = scenario === 'invalid later base' ? 'invalid' : await contentHash(original.content)
      }
      opened.current = { file_id: prepared ? 'board' : 'replacement', path: opened.draft.path,
        content: 'disk', hash: await contentHash('disk'), revision: 3, deleted: false, is_folder: false }
      const validate = await reviewListedSave(original)
      const { s, rpc } = session(async () => opened)
      const opening = s.openDraft('board', {
        active: () => true,
        validate(view) {
          const result = validate(view)
          if (prepared) queueMicrotask(() => { opened.pending_save!.content = 'substitute' })
          return result
        },
      })
      if (scenario === 'invalid later base') {
        await expect(opening).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
        expect(s.state.view).toBeNull()
      } else {
        await opening
        expect(s.state.content).toBe('newer input')
        if (prepared) expect(s.state.pendingSave).toEqual(original)
        else expect(s.state.view).toMatchObject({ current: null, current_error: 'FILE_IDENTITY_CHANGED' })
      }
      expect(rpc).toHaveBeenCalledTimes(1)
    },
  )

  it.each(['clicked base', 'external base', 'later draft base', 'newer save'])(
    'checks an existing listed commitment against the saved generation (%s)', async scenario => {
      const opened = fileView('file-a', 'clicked')
      opened.pending_image = null
      const original = intent(opened.draft, 'clicked', 1)
      const validate = await reviewListedSave({ ...original, state: 'committed' })
      const later = scenario === 'newer save'
      opened.draft.generation = 2
      opened.draft.content = 'later typing'
      opened.draft.saved_generation = later ? 2 : 1
      opened.draft.base_hash = await contentHash(scenario === 'clicked base' ? 'clicked'
        : scenario === 'external base' ? 'external' : 'later typing')
      opened.current = { file_id: 'file-a', path: opened.draft.path, hash: await contentHash('external'),
        content: 'external', revision: 3, deleted: false, is_folder: false }
      if (later || scenario === 'clicked base') expect(() => validate(opened)).not.toThrow()
      else expect(() => validate(opened)).toThrow('MOBILE_SAVE_NOT_CONFIRMED')
    },
  )

  it.each(['pending_image', 'pending_mutation'] as const)(
    'requires explicit absence of %s before reviewing a draft save', async field => {
      const response = view()
      response.pending_save = intent(response.draft, response.draft.content, 1)
      Reflect.deleteProperty(response, field)
      const { s, rpc } = session(async () => response)
      await expect(s.openDraft('a')).rejects.toThrow('MOBILE_SAVE_NOT_CONFIRMED')
      expect(s.state.view).toBeNull()
      expect(s.state.pendingSave).toBeNull()
      expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft'])
    },
  )

  it('keeps the checked out draft and its original pending save independent of the response', async () => {
    const response = fileView('file-a', 'dirty')
    response.draft.path = 'previous.md'
    const frozen = intent(response.draft, 'dirty', 1)
    response.pending_save = frozen
    const { s } = session(async () => response)
    await s.openNote('file-a')
    response.draft.id = 'other'
    frozen.operation_id = 'unrelated-save'
    expect(s.state.view?.draft.id).toBe('file-a')
    expect(s.state.pendingSave?.operation_id).toBe('original-save-id')
    expect(s.state.view?.pending_save?.operation_id).toBe('original-save-id')
  })

  it.each(['id', 'session', 'path', 'content', 'file', 'hash', 'generation', 'saved', 'current', 'error', 'save', 'image', 'mutation'])(
    'requires a fresh draft before switching to a new Canvas (%s)', async field => {
      const source = fileView('original')
      const created = view('target', '{\n  "nodes": [],\n  "edges": []\n}\n')
      const d = created.draft
      d.path = 'nested/target.CANVAS'
      if (field === 'id') d.id = source.draft.id
      if (field === 'session') d.edit_session = source.draft.edit_session
      if (field === 'path') d.path = 'unrelated.canvas'
      if (field === 'content') d.content = '{"nodes":[],"edges":[],"old":1}'
      if (field === 'file') d.file_id = 'existing'
      if (field === 'hash') d.base_hash = 'a'.repeat(64)
      if (field === 'generation') d.generation = 2
      if (field === 'saved') d.saved_generation = 1
      if (field === 'current') created.current = { file_id: 'existing', path: d.path, hash: 'a'.repeat(64),
        revision: 1, content: d.content, deleted: false, is_folder: false }
      if (field === 'error') created.current_error = 'FILE_NOT_FOUND'
      if (field === 'save') created.pending_save = intent(d, d.content, 1)
      if (field === 'image' || field === 'mutation') Object.assign(created, { ['pending_' + field]: { operation_id: 'old' } })
      const { s, rpc } = session(async request => {
        if (request.kind === 'open_note') return source
        if (request.kind === 'create_draft') return created
        throw Error('Unexpected request')
      })
      await s.openNote('original')
      const epoch = s.viewEpoch
      await expect(s.create('nested/target.CANVAS')).rejects.toThrow('MOBILE_EDITOR_CONTENT_CHANGED')
      expect(s.viewEpoch).toBe(epoch)
      expect(s.state.view).toEqual(source)
      expect(s.state.pendingSave).toBeNull()
      expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_note', 'create_draft'])
    },
  )

  it('accepts the native empty Canvas and keeps vault image paths intact in a fresh draft copy', async () => {
    const blank = view('empty', '{\n  "nodes": [],\n  "edges": []\n}\n')
    blank.draft.path = 'empty.CANVAS'
    const file = 'attachments/aa/' + 'a'.repeat(64) + '.png'
    const content = JSON.stringify({ nodes: [{ id: 'a', type: 'file', file, x: 0, y: 0, width: 100, height: 100 }],
      edges: [], extra: '![image](' + file + ')' }) + '\r\n'
    const copy = view('copy', content)
    copy.draft.path = 'nested/copy.canvas'
    const { s, rpc } = session(async request => {
      if (request.kind === 'create_draft') return request.path === blank.draft.path ? blank : copy
      if (request.kind === 'persist_draft') return { ...blank.draft, generation: 2, content }
      throw Error('Unexpected request')
    })
    await s.create(blank.draft.path)
    expect(s.state.content).toBe(blank.draft.content)
    s.edit(content)
    await s.copy(copy.draft.path)
    expect(rpc.mock.calls.at(-1)?.[0]).toEqual({ kind: 'create_draft', path: 'nested/copy.canvas', content })
    copy.draft.path = 'unrelated.canvas'
    expect(s.state.view?.draft.path).toBe('nested/copy.canvas')
    expect(s.state.content).toBe(content)
  })

  it('serializes opening requests and ignores an earlier failed navigation', async () => {
    const first = deferred<DraftView>()
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_note' && request.file_id === 'first') return first.promise
      if (request.kind === 'open_note' && request.file_id === 'latest') return fileView('latest', 'current note')
      throw Error(`Unexpected ${request.kind}`)
    })
    const old = s.openNote('first').catch(() => undefined); await tick()
    const latest = s.openNote('latest'); await tick()
    expect(rpc.mock.calls).toHaveLength(1)
    first.reject(Error('old navigation error')); await old; await latest
    expect(s.state.view?.draft.id).toBe('latest'); expect(s.state.content).toBe('current note'); expect(s.state.error).toBe('')
  })

  it.each(['save', 'checkResult', 'retryOriginal', 'cancelOriginal'] as const)(
    'does not queue %s behind save navigation or leave the next draft busy', async action => {
      const target = deferred<DraftView>(), a = view(), b = fileView('b')
      if (action !== 'save') a.pending_save = intent(a.draft, a.draft.content, 1)
      const { s, rpc } = session(async request => {
        if (request.kind === 'open_draft') return a
        if (request.kind === 'open_note') return target.promise
        throw Error('Unexpected request')
      })
      await s.openDraft('a')
      const opening = s.openNote('b'); await tick()
      const late = s[action]()
      target.resolve(b)
      await Promise.all([opening, late])
      expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'open_note'])
      expect(s.state.view?.draft.id).toBe('b')
      expect(s.state.saving).toBe(false)
      expect(s.state.error).toBe('')
    },
  )

  it('finishes a delayed original save before save navigation and leaves the new receipt untouched', async () => {
    const observed = deferred<SaveIntent>(), a = view(), b = fileView('b', 'second')
    const first = intent(a.draft, a.draft.content, 1)
    a.pending_save = first
    b.pending_save = { ...intent(b.draft, b.draft.content, 1), operation_id: 'second-save' }
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft') return a
      if (request.kind === 'observe_save') return observed.promise
      if (request.kind === 'cancel_save') return { ...first, state: 'cancelled' }
      if (request.kind === 'draft_status') return { ...a, pending_save: null, pending_image: null }
      if (request.kind === 'open_note') return b
      throw Error('Unexpected request')
    })
    await s.openDraft('a')
    const cancelling = s.cancelOriginal(); await tick()
    const opening = s.openNote('b'); await tick()
    expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'observe_save'])
    observed.resolve(first)
    await Promise.all([cancelling, opening])
    expect(rpc.mock.calls.slice(2).map(([r]) => r)).toEqual([
      { kind: 'cancel_save', operation_id: first.operation_id },
      { kind: 'draft_status', draft_id: 'a' }, { kind: 'open_note', file_id: 'b' },
    ])
    expect(s.state.pendingSave).toEqual(b.pending_save)
    expect(s.state.content).toBe('second')
    expect(s.state.saving).toBe(false)
  })

  it('waits for the previous document draft acknowledgement before leaving it', async () => {
    const saved = deferred<Draft>(), a = view('a', 'a original')
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft') return a
      if (request.kind === 'persist_draft') return saved.promise
      if (request.kind === 'open_note') return fileView('b', 'b original')
      throw Error(`Unexpected ${request.kind}`)
    })
    await s.openDraft('a'); s.edit('a changed')
    const navigation = s.openNote('b'); await tick()
    expect(rpc.mock.calls.some(([r]) => r.kind === 'open_note')).toBe(false)
    saved.resolve({ ...a.draft, generation: 2, content: 'a changed' }); await navigation
    expect(s.state.content).toBe('b original'); expect(s.state.error).toBe('')
  })

  it('does not persist partial IME composition and persists the final composed text', async () => {
    const a = view()
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft') return a
      if (request.kind === 'persist_draft') return { ...a.draft, generation: request.generation, content: request.content }
      throw Error(`Unexpected ${request.kind}`)
    })
    await s.openDraft('a'); s.compositionStart(); s.edit('zhong'); await vi.advanceTimersByTimeAsync(400)
    expect(rpc.mock.calls).toHaveLength(1)
    await expect(s.save()).rejects.toThrow('INPUT_COMPOSITION_ACTIVE')
    s.edit('中文'); s.compositionEnd(); await vi.advanceTimersByTimeAsync(300)
    expect(rpc.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'persist_draft', content: '中文', generation: 3 })
    expect(s.state.persistedGeneration).toBe(3)
  })

  it('retains RAM text after storage failure and a later successful save is not poisoned', async () => {
    const a = view(), frozen = intent(a.draft, 'keep me'); let failing = true
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft') return a
      if (request.kind === 'persist_draft') { if (failing) throw Error('QUOTA_EXCEEDED'); return { ...a.draft, generation: 2, content: 'keep me' } }
      if (request.kind === 'prepare_save') return frozen
      if (request.kind === 'apply_save') return { ...frozen, state: 'committed' }
      if (request.kind === 'draft_status') return savedView(a, frozen, '8dfef3faa531cad70736cb40ad8932ffb50887f5a8fffd209193b545c4e354ae')
      throw Error(`Unexpected ${request.kind}`)
    })
    await s.openDraft('a'); s.edit('keep me')
    await expect(s.save()).rejects.toThrow('QUOTA_EXCEEDED')
    expect(s.state.content).toBe('keep me'); expect(s.state.savedGeneration).toBe(0)
    expect(rpc.mock.calls.some(([r]) => r.kind === 'prepare_save')).toBe(false)
    failing = false; await s.save(); expect(s.state.savedGeneration).toBe(2)
    expect(s.state.saveRefreshError).toBeNull()
  })

  it.each(['DRAFT_SESSION_CHANGED', 'DRAFT_NOT_FOUND'])(
    'limits draft path review recovery after %s to explicit copies, including empty content', async code => {
      const a = view()
      const { s, rpc } = session(async request => {
        if (request.kind === 'open_draft') return a
        if (request.kind === 'persist_draft') throw Error(code)
        if (request.kind === 'create_draft') return view('copy', request.content)
        throw Error('Unexpected request')
      })
      await s.openDraft('a'); s.edit('')
      await expect(s.create('new.md')).rejects.toThrow(code)
      expect(s.state.view?.draft.id).toBe('a')
      await s.copy('copy.md')
      expect(rpc.mock.calls.filter(([r]) => r.kind === 'create_draft')).toEqual([
        [{ kind: 'create_draft', path: 'copy.md', content: '' }],
      ])
      expect(s.state.view?.draft.id).toBe('copy')
      expect(s.state.content).toBe('')
    },
  )

  it('reopens a copy review with the latest Markdown and rebases the imported path once', async () => {
    const asset = 'attachments/ab/ab' + 'c'.repeat(62) + '.png'
    const a = view('a', '![image](' + asset + ')')
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft') return a
      if (request.kind === 'create_draft') throw Error('MOBILE_HOST_INTERRUPTED')
      throw Error('Unexpected request')
    })
    const path = 'New/Copy.md'
    await s.openDraft('a')
    await expect(s.copy(path)).rejects.toThrow('MOBILE_HOST_INTERRUPTED')
    s.edit(a.draft.content + ' 中文')
    expect(s.reviewCopy(path)).toEqual({ path, reason: 'unknown', content: '![image](../' + asset + ') 中文' })
    await expect(s.create(path)).rejects.toThrow()
    expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'create_draft'])
    expect(s.state.content).toBe(a.draft.content + ' 中文')
  })

  it('reopens a copy review after blocking overlapping fresh draft creation', async () => {
    const reply = deferred<DraftView>()
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft') return view()
      if (request.kind === 'create_draft') return reply.promise
      throw Error('Unexpected request')
    })
    await s.openDraft('a')
    const first = s.copy('other.md')
    await tick()
    const second = s.create('other.md')
    reply.reject(Error('MOBILE_HOST_INTERRUPTED'))
    const results = await Promise.allSettled([first, second])
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(rpc.mock.calls.map(([r]) => r.kind)).toEqual(['open_draft', 'create_draft'])
    expect(s.lastCopyPath).toBe('other.md')
  })

  it('preserves current RAM in a new draft when its previous editor lease is no longer valid', async () => {
    const a = view()
    const { s, rpc } = session(async request => {
      if (request.kind === 'open_draft') return a
      if (request.kind === 'persist_draft') throw Error('DRAFT_SESSION_CHANGED')
      if (request.kind === 'create_draft') return view('copy', request.content)
      throw Error(`Unexpected ${request.kind}`)
    })
    await s.openDraft('a'); s.edit('unacknowledged 中文')
    await s.copy('copy.md')
    expect(rpc.mock.calls.at(-1)?.[0]).toEqual({ kind: 'create_draft', path: 'copy.md', content: 'unacknowledged 中文' })
    expect(s.state.view?.draft.id).toBe('copy'); expect(s.state.content).toBe('unacknowledged 中文'); expect(s.state.savedGeneration).toBe(0)
  })
})
