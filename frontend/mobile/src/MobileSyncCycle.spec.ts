// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { appLocale } from '../../src/i18n'
import { installTestDialogApi } from './dialogTestSupport'
import MobileSyncCycle from './MobileSyncCycle.vue'
import { mobileOnSyncActivity, mobileSyncCycle } from './native'
import type { CycleReply, CycleSnapshot, CycleStatus, SyncTarget } from './syncCycleTypes'

vi.mock('./native', () => ({ mobileSyncCycle: vi.fn(), mobileOnSyncActivity: vi.fn() }))
installTestDialogApi()
const ids = Array.from({ length: 10 }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`)
const target: SyncTarget = { vault_id: ids[0]!, binding_id: ids[1]!, expected: {
  revision: 1, generation: 1, operation_id: ids[2]!, endpoint: 'https://sync.example/', account: 'owned-reader',
} }
const status = (): CycleStatus => ({ vault_id: target.vault_id, binding: { id: target.binding_id, remote_vault: 'owned-remote', endpoint: target.expected.endpoint, account: target.expected.account, cursor: 1 },
  paused: false, incoming_boundary: null, pending_outbox: 2, queued_jobs: 1, pending_decisions: 0, open_conflicts: 1, attempts: [], next_after: null, last_cycle_success: null,
  conflicts: [{ sequence: 3, file_id: ids[3]!, local_path: 'notes/原文.md', recorded_local_hash: 'd'.repeat(64), remote: {
    vault_id: 'owned-remote', sequence: 3, file_id: ids[3]!, base_revision: 1, path: 'notes/原文.md', operation: 'put', hash: 'e'.repeat(64), size: 1, operation_id: ids[4]!,
  } }] })
const result = (): CycleReply => ({ kind: 'result', response: { kind: 'status', status: status() } })
const content = (text: string) => ({ exists: true, text, hash: 'a'.repeat(64), byte_size: new TextEncoder().encode(text).length, preview_bytes: new TextEncoder().encode(text).length, truncated: false })
const release = vi.fn()
let wrapper: VueWrapper | undefined, receive: ((snapshot: CycleSnapshot) => void) | undefined
async function button(label: string) {
  const node = wrapper!.findAll('button').find(item => item.text() === label)
  expect(node, label).toBeDefined(); await node!.trigger('click'); await flushPromises()
}
beforeEach(() => {
  appLocale.value = 'zh-CN'; vi.clearAllMocks(); vi.spyOn(crypto, 'randomUUID').mockReturnValue(ids[9]! as ReturnType<typeof crypto.randomUUID>)
  vi.mocked(mobileOnSyncActivity).mockImplementation(async handler => { receive = handler; return release })
  vi.mocked(mobileSyncCycle).mockImplementation(async command => {
    if (command.action === 'stop') return { kind: 'stopped', state: 'cancelled' }
    if (command.action === 'activity') return { kind: 'activity', snapshot: { state: 'inactive' } }
    if (command.request.action === 'status' || command.request.action === 'now') return result()
    if (command.request.action === 'decision') return { kind: 'result', response: { kind: 'decision', decision: null } }
    if (command.request.action === 'review') return { kind: 'result', response: { kind: 'review', review: {
      vault_id: target.vault_id, binding_id: target.binding_id, sequence: 3, file_id: ids[3]!, local_file_id: ids[3]!,
      local_path: 'notes/原文.md', remote: { path: 'notes/原文.md', sequence: 3, base_revision: 1, operation: 'put' },
      local: content('中文\r\n'), incoming: content('<script>原文</script>'), base: content('共同基线'), related: [], fingerprint: 'b'.repeat(64),
    } } }
    throw new Error('SYNC_NETWORK_ERROR')
  })
})
afterEach(() => { wrapper?.unmount(); wrapper = undefined; receive = undefined; vi.restoreAllMocks(); appLocale.value = 'zh-CN' })

it('reuses desktop activity and verified content, renders original text safely and starts no cycle on mount', async () => {
  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises()
  expect(wrapper.findComponent({ name: 'SyncActivity' }).exists()).toBe(true)
  expect(wrapper.text()).toContain('冲突记录摘要，并非当前文件摘要')
  expect(vi.mocked(mobileSyncCycle).mock.calls).toHaveLength(1)
  await button('读取原决策与正文差异')
  expect(wrapper.findComponent({ name: 'SyncConflictContent' }).exists()).toBe(true)
  expect(wrapper.text()).toContain('三方比较'); expect(wrapper.text()).toContain('基线 → 远端')
  expect(wrapper.text()).toContain('<script>原文</script>'); expect(wrapper.find('script').exists()).toBe(false)
  expect(wrapper.findAll('pre').map(node => node.element.textContent).join('')).toContain('中文\r\n')
  expect(vi.mocked(mobileSyncCycle).mock.calls.every(([command]) => command.action === 'run' && ['status', 'decision', 'review'].includes(command.request.action))).toBe(true)
})

it('explains matching content with different file identities before the user chooses', async () => {
  const base = vi.mocked(mobileSyncCycle).getMockImplementation()!
  vi.mocked(mobileSyncCycle).mockImplementation(async command => {
    const reply = await base(command)
    if (reply.kind !== 'result' || reply.response.kind !== 'review') return reply
    const review = reply.response.review
    return { kind: 'result', response: { kind: 'review', review: {
      ...review, local_file_id: ids[5]!, incoming: review.local, base: null,
    } } }
  })
  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises()
  await button('读取原决策与正文差异')
  expect(wrapper.text()).toContain('两边内容相同，文件编号不同，仍需选择。')
  expect(wrapper.text()).toContain('原路径会使用远端文件编号。')
  appLocale.value = 'en'; await flushPromises()
  expect(wrapper.text()).toContain('The contents match and the file IDs differ.')
  expect(wrapper.text()).toContain('Save local copy and use remote also saves a copy')
  expect(vi.mocked(mobileSyncCycle).mock.calls.map(([command]) => command.action === 'run' && command.request.action)).toEqual(['status', 'decision', 'review'])
})

it('explains the effect of each recreated-path deletion choice before confirmation', async () => {
  const base = vi.mocked(mobileSyncCycle).getMockImplementation()!
  vi.mocked(mobileSyncCycle).mockImplementation(async command => {
    const reply = await base(command)
    if (reply.kind !== 'result') return reply
    if (reply.response.kind === 'status') {
      const snapshot = reply.response.status
      return { kind: 'result', response: { kind: 'status', status: {
        ...snapshot, conflicts: snapshot.conflicts.map(item => ({
          ...item, remote: { ...item.remote, operation: 'delete', hash: null, size: 0 },
        })),
      } } }
    }
    if (reply.response.kind !== 'review') return reply
    const review = reply.response.review
    return { kind: 'result', response: { kind: 'review', review: {
      ...review, local_file_id: ids[5]!, remote: { ...review.remote, operation: 'delete' },
      incoming: { exists: false, text: null, hash: '', byte_size: 0, preview_bytes: 0, truncated: false },
    } } }
  })
  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises()
  await button('读取原决策与正文差异')
  expect(wrapper.text()).toContain('远端删除的是旧文件，目前此路径上是另一个本地文件。')
  expect(wrapper.text()).toContain('其他路径中的版本可能仍会保留。')
  const choices = [
    ['保留本地', '在原路径保留本地正文，并使用远端已删除文件的编号。'],
    ['采用远端', '将当前本地文件从原路径移入本地回收位置。'],
    ['另存本地副本并采用远端', '先把本地正文保存到指定副本路径，再从原路径移除当前文件。'],
  ] as const
  expect(wrapper.get('.review').findAll('li').map(item => item.text())).toEqual(choices.map(([label, effect]) => label + ' ' + effect))
  await wrapper.get('input').setValue('notes/copy.md')
  for (const [label, effect] of choices) {
    await button(label)
    expect(wrapper.get('dialog').get('p').text()).toBe(effect)
    if (label === choices[2][0]) expect(wrapper.get('dialog').text()).toContain('notes/copy.md')
    await button('取消')
  }
  await button('采用远端')
  appLocale.value = 'en'; await flushPromises()
  expect(wrapper.get('dialog').get('p').text()).toBe('Move the current file from the original path to local recovery storage.')
  expect(wrapper.text()).toContain('A version at another path may still be kept.')
  expect(vi.mocked(mobileSyncCycle).mock.calls.map(([command]) => command.action === 'run' && command.request.action)).toEqual(['status', 'decision', 'review'])
})

it('explains keeping local and copying local in the confirmation for the exact choice', async () => {
  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises()
  await button('读取原决策与正文差异')
  await button('保留本地')
  expect(wrapper.get('dialog').get('p').text()).toBe('保留本次审核中显示的本地版本。')
  await button('取消')

  await wrapper.get('input').setValue('notes/本地副本.md')
  await button('另存本地副本并采用远端')
  expect(wrapper.get('dialog').get('p').text()).toBe('将已审核的本地正文保存到副本路径，再采用已审核的远端版本。')
  expect(wrapper.get('dialog').text()).toContain('notes/本地副本.md')
  appLocale.value = 'en'; await flushPromises()
  expect(wrapper.get('dialog').get('p').text()).toBe('Save the reviewed local content at the copy path, then use the reviewed remote version.')
  expect(vi.mocked(mobileSyncCycle).mock.calls.map(([command]) => command.action === 'run' && command.request.action)).toEqual(['status', 'decision', 'review'])
})

it('keeps frozen body across language changes and reads a lost original before explicit retry', async () => {
  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises()
  await button('读取原决策与正文差异'); await button('采用远端')
  expect(wrapper.get('dialog').get('p').text()).toBe('采用远端会替换已保存的本地内容。请核对本次选择、目标路径和已审核摘要。')
  const codes = wrapper.get('dialog').findAll('code').map(node => node.text()), calls = vi.mocked(mobileSyncCycle).mock.calls.length
  appLocale.value = 'en'; await flushPromises()
  expect(wrapper.get('dialog').text()).toContain('Confirm this original content')
  expect(wrapper.get('dialog').findAll('code').map(node => node.text())).toEqual(codes)
  expect(vi.mocked(mobileSyncCycle).mock.calls).toHaveLength(calls)
  await button('Confirm this original content')
  const original = vi.mocked(mobileSyncCycle).mock.calls.at(-1)![0]
  expect(original).toEqual({ action: 'run', request: { action: 'resolve', target, sequence: 3, choice: 'remote', destination: '', expected_hash: 'a'.repeat(64), fingerprint: 'b'.repeat(64) } })
  expect(wrapper.text()).toContain('Original conflict decision')
  expect(wrapper.findAll('button').find(node => node.text() === 'Review and continue original decision')).toBeUndefined()
  await button('Read original decision')
  await button('Review and continue original decision')
  expect(vi.mocked(mobileSyncCycle).mock.calls.filter(([command]) => command.action === 'run' && command.request.action === 'resolve')).toHaveLength(1)
  await button('Confirm this original content')
  expect(vi.mocked(mobileSyncCycle).mock.calls.at(-1)![0]).toEqual(original)
})

it('reads the original delete twice before reselecting a nested copy for a different file', async () => {
  const originalPath = 'notes/original.md'
  const destination = 'notes/Résumé.md/part.md/nested-copy.md'
  const sequence = 3
  const local = content('recreated content')
  const fingerprint = 'b'.repeat(64)
  const native = vi.mocked(mobileSyncCycle)
  const base = native.getMockImplementation()!
  native.mockImplementation(async command => {
    if (command.action === 'run' && command.request.action === 'resolve') throw 'PATH_CONFLICT'
    const reply = await base(command)
    if (reply.kind !== 'result') return reply
    if (reply.response.kind === 'status') {
      const snapshot = reply.response.status
      return { kind: 'result', response: { kind: 'status', status: {
        ...snapshot, binding: { ...snapshot.binding, cursor: sequence },
        conflicts: snapshot.conflicts.map(item => ({
          ...item, local_path: originalPath, recorded_local_hash: local.hash,
          remote: { ...item.remote, path: originalPath, operation: 'delete', hash: null, size: 0 },
        })),
      } } }
    }
    if (reply.response.kind !== 'review') return reply
    const review = reply.response.review
    return { kind: 'result', response: { kind: 'review', review: {
      ...review, local_path: originalPath, local_file_id: ids[5]!, local, fingerprint,
      remote: { ...review.remote, path: originalPath, operation: 'delete' },
      incoming: { exists: false, text: null, hash: '', byte_size: 0, preview_bytes: 0, truncated: false },
    } } }
  })

  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises()
  await button('读取原决策与正文差异')
  expect(wrapper.text()).toContain('远端删除的是旧文件，目前此路径上是另一个本地文件。')
  await wrapper.get('input').setValue(destination)
  await button('另存本地副本并采用远端')
  const frozen = wrapper.get('dialog')
  expect(frozen.text()).toContain(destination)
  expect(frozen.get('code').text()).toBe(fingerprint)
  await button('确认此原内容')

  expect(wrapper.text()).toContain('副本路径发生冲突。请先只读查询原决策。')
  expect(wrapper.findAll('button').some(item => item.text() === '返回并重选副本路径')).toBe(false)
  const callsAfterConfirm = native.mock.calls.length
  const decisionRead = { action: 'run', request: { action: 'decision', target, sequence } }
  const reviewRead = { action: 'run', request: { action: 'review', target, sequence } }
  expect(native.mock.calls.slice(1, callsAfterConfirm).map(([command]) => command)).toEqual([
    decisionRead, reviewRead, {
      action: 'run', request: {
        action: 'resolve', target, sequence, choice: 'copy', destination, expected_hash: local.hash, fingerprint,
      },
    },
  ])

  await button('只读查询原决策')
  expect(wrapper.text()).toContain('已确认未保存原决策。请重新审核并选择另一条副本路径。')
  expect(wrapper.findAll('button').some(item => item.text() === '审核并继续原决策')).toBe(false)
  expect(native.mock.calls.slice(callsAfterConfirm).map(([command]) => command)).toEqual([decisionRead])
  await button('返回并重选副本路径')
  expect(wrapper.text()).toContain('远端删除的是旧文件，目前此路径上是另一个本地文件。')
  expect((wrapper.get('input').element as HTMLInputElement).value).toBe('')
  expect(wrapper.find('dialog').exists()).toBe(false)
  expect(native.mock.calls.slice(callsAfterConfirm).map(([command]) => command)).toEqual([
    decisionRead, decisionRead, reviewRead,
  ])
})

it('reopens review for another copy path only after a read verifies no original decision', async () => {
  const base = vi.mocked(mobileSyncCycle).getMockImplementation()!
  let rejected = false
  let lookupUnavailable = true
  vi.mocked(mobileSyncCycle).mockImplementation(async command => {
    if (command.action === 'run' && command.request.action === 'resolve') {
      rejected = true
      throw 'PATH_CONFLICT'
    }
    if (command.action === 'run' && command.request.action === 'decision' && rejected && lookupUnavailable) throw 'SYNC_NETWORK_ERROR'
    return base(command)
  })

  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises()
  await button('读取原决策与正文差异')
  await wrapper.get('input').setValue('notes/conflict-copy.md')
  await button('另存本地副本并采用远端')
  await button('确认此原内容')
  expect(wrapper.text()).toContain('副本路径发生冲突。请先只读查询原决策。')
  expect(wrapper.text()).toContain('目标路径与现有文件或本次恢复所需的位置冲突。')
  await button('只读查询原决策')
  expect(wrapper.findAll('button').find(node => node.text() === '返回并重选副本路径')).toBeUndefined()
  expect(wrapper.findAll('button').find(node => node.text() === '审核并继续原决策')).toBeUndefined()

  lookupUnavailable = false
  await button('只读查询原决策')
  expect(wrapper.text()).toContain('已确认未保存原决策。请重新审核并选择另一条副本路径。')
  appLocale.value = 'en'; await flushPromises()
  expect(wrapper.text()).toContain('The original decision was not saved. Review the conflict and choose another copy path.')
  expect(wrapper.findAll('button').find(node => node.text() === 'Review and continue original decision')).toBeUndefined()
  await button('Go back and choose another copy path')
  expect((wrapper.get('input').element as HTMLInputElement).value).toBe('')
  await wrapper.get('input').setValue('notes/another-copy.md')
  await button('Save local copy and use remote')
  expect(wrapper.get('dialog').text()).toContain('notes/another-copy.md')
  expect(vi.mocked(mobileSyncCycle).mock.calls.map(([command]) => command.action === 'run' && command.request.action))
    .toEqual(['status', 'decision', 'review', 'resolve', 'decision', 'decision', 'decision', 'review'])
})

it('keeps the five original IDs and frozen destination if a copy path conflict already has a decision', async () => {
  const base = vi.mocked(mobileSyncCycle).getMockImplementation()!
  let rejected = false
  vi.mocked(mobileSyncCycle).mockImplementation(async command => {
    if (command.action === 'run' && command.request.action === 'resolve') {
      rejected = true
      throw 'PATH_CONFLICT'
    }
    if (command.action === 'run' && command.request.action === 'decision' && rejected) {
      return { kind: 'result', response: { kind: 'decision', decision: {
        sequence: 3, choice: 'copy', destination: 'notes/original-copy.md', expected_hash: 'a'.repeat(64), fingerprint: 'b'.repeat(64),
        operation_id: ids[4]!, rename_id: ids[5]!, copy_id: ids[6]!, retire_id: ids[7]!, restore_id: ids[8]!, state: 'pending',
      } } }
    }
    return base(command)
  })
  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises()
  await button('读取原决策与正文差异')
  await wrapper.get('input').setValue('notes/original-copy.md')
  await button('另存本地副本并采用远端')
  await button('确认此原内容')
  await button('只读查询原决策')
  const original = wrapper.get('[aria-label="原冲突决策"]')
  expect(original.findAll('code').map(node => node.text())).toEqual(ids.slice(4, 9))
  expect(wrapper.findAll('button').find(node => node.text() === '返回并重选副本路径')).toBeUndefined()
  await button('审核并继续原决策')
  expect(wrapper.get('dialog').text()).toContain('notes/original-copy.md')
  expect(vi.mocked(mobileSyncCycle).mock.calls.filter(([command]) => command.action === 'run' && command.request.action === 'resolve')).toHaveLength(1)
})

it('closes a frozen review on identity change and releases exactly the owning event listener on unmount', async () => {
  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises()
  await button('读取原决策与正文差异'); await button('保留本地')
  expect(wrapper.find('dialog').exists()).toBe(true)
  await wrapper.setProps({ target: { ...target, expected: { ...target.expected, revision: 2 } } }); await flushPromises()
  expect(wrapper.find('dialog').exists()).toBe(false)
  expect(vi.mocked(mobileSyncCycle).mock.calls.some(([command]) => command.action === 'run' && command.request.action === 'resolve')).toBe(false)
  wrapper.unmount(); wrapper = undefined
  expect(release).toHaveBeenCalledOnce()
  receive?.({ state: 'inactive' })
})

it('shows a stale review as a content change in both languages without replaying the frozen confirmation', async () => {
  const original = vi.mocked(mobileSyncCycle).getMockImplementation()!
  vi.mocked(mobileSyncCycle).mockImplementation(async command => {
    if (command.action === 'run' && command.request.action === 'resolve') throw 'SYNC_REVIEW_CHANGED'
    return original(command)
  })
  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises()
  await button('读取原决策与正文差异'); await button('采用远端'); await button('确认此原内容')
  expect(wrapper.text()).toContain('文件修订已变化，请刷新并审核冲突。 (SYNC_REVIEW_CHANGED)')
  const calls = vi.mocked(mobileSyncCycle).mock.calls.length
  appLocale.value = 'en'; await flushPromises()
  expect(wrapper.text()).toContain('The file revision changed. Refresh and review the conflict. (SYNC_REVIEW_CHANGED)')
  expect(vi.mocked(mobileSyncCycle).mock.calls).toHaveLength(calls)
  expect(vi.mocked(mobileSyncCycle).mock.calls.filter(([command]) => command.action === 'run' && command.request.action === 'resolve')).toEqual([
    [{ action: 'run', request: { action: 'resolve', target, sequence: 3, choice: 'remote', destination: '', expected_hash: 'a'.repeat(64), fingerprint: 'b'.repeat(64) } }],
  ])
})

it('keeps original Stop available during a pending cycle and refuses its late completion or progress', async () => {
  let complete!: (reply: CycleReply) => void
  const original = vi.mocked(mobileSyncCycle).getMockImplementation()!
  vi.mocked(mobileSyncCycle).mockImplementation(async command => command.action === 'run' && command.request.action === 'now'
    ? new Promise(resolve => { complete = resolve }) : original(command))
  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises(); await button('立即同步一轮')
  const snapshot: CycleSnapshot = { state: 'known', observation: { target, invocation_id: ids[9]!, generation: 1, error: null,
    activity: { running: true, phase: 'pull', transfer: null, uploaded_revisions: 1, received_revisions: 2, started_at: 100, finished_at: null } } }
  receive?.(snapshot); await flushPromises(); await button('停止本轮')
  expect(wrapper.text()).toContain('本轮已停止')
  receive?.(snapshot); complete(result()); await flushPromises()
  expect(wrapper.text()).toContain('本轮已停止')
  expect(vi.mocked(mobileSyncCycle).mock.calls.find(([command]) => command.action === 'stop')?.[0]).toEqual({ action: 'stop', target, invocation_id: ids[9] })
  expect(wrapper.findAll('button').find(node => node.text() === '立即同步一轮')?.attributes('disabled')).toBeDefined()
})

it('releases a listener that arrives after unmount and never creates a stop or transfer as cleanup', async () => {
  let attached!: (release: () => void) => void
  vi.mocked(mobileOnSyncActivity).mockImplementation(() => new Promise(resolve => { attached = resolve }))
  wrapper = mount(MobileSyncCycle, { props: { target } }); await flushPromises(); wrapper.unmount(); wrapper = undefined
  attached(release); await flushPromises()
  expect(release).toHaveBeenCalledOnce()
  expect(vi.mocked(mobileSyncCycle).mock.calls.every(([command]) => command.action === 'run' && command.request.action === 'status')).toBe(true)
})
