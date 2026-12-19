// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import { installTestDialogApi } from './dialogTestSupport'
import App from './App.vue'
import MobileCanvas from './MobileCanvas.vue'

installTestDialogApi()

const host = vi.hoisted(() => ({ mobileCapabilities: vi.fn(), mobileVault: vi.fn(), mobileRequest: vi.fn() }))
vi.mock('./native', () => host)

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  localStorage.setItem('opennexus.mobile.language', 'en')
  host.mobileCapabilities.mockResolvedValue({ protocol: 1, platform: 'android', workspace: true, notes: true, version: '0.1.0-dev1' })
  host.mobileVault.mockResolvedValue({ vault_id: 'owned-vault', note_count: 0 })
  host.mobileRequest.mockResolvedValue({ items: [], total: 0, directories: [], unsearched_large_notes: 0 })
})

it('changes interface language without rereading or changing the native vault', async () => {
  const wrapper = mount(App)
  await flushPromises()
  expect(wrapper.find('.empty-workspace').exists()).toBe(true)
  const nativeReads = host.mobileRequest.mock.calls.length
  await wrapper.get('.titlebar [aria-label="Settings"]').trigger('click'); await flushPromises()
  await wrapper.get('[aria-label="Interface language"]').setValue('zh-CN')
  await flushPromises()
  expect(wrapper.text()).toContain('开始写作')
  expect(document.documentElement.lang).toBe('zh-CN')
  expect(localStorage.getItem('opennexus.mobile.language')).toBe('zh-CN')
  expect(host.mobileCapabilities).toHaveBeenCalledTimes(1)
  expect(host.mobileVault).toHaveBeenCalledTimes(1)
  expect(host.mobileRequest).toHaveBeenCalledTimes(nativeReads)
  wrapper.unmount()
})

it('switches themes without submitting a path review or changing its original input', async () => {
  const wrapper = mount(App); await flushPromises()
  await wrapper.findAll('button').find(item => item.text() === 'New note')!.trigger('click')
  await wrapper.get('.mobile-dialog input').setValue('未提交 original.md')
  const before = host.mobileRequest.mock.calls.length
  await wrapper.get('.theme-choice [aria-label="Dark"]').trigger('click'); await flushPromises()
  expect(wrapper.get<HTMLInputElement>('.mobile-dialog input').element.value).toBe('未提交 original.md')
  expect(host.mobileRequest).toHaveBeenCalledTimes(before)
  expect(document.documentElement.dataset.theme).toBe('dark')
  wrapper.unmount()
})

it('creates a Canvas through its own native format route and opens free editing instead of Markdown', async () => {
  const raw = '{\n  "nodes": [],\n  "edges": []\n}\n'
  host.mobileRequest.mockImplementation(async request => {
    if (request.kind === 'create_draft') return { draft: { id: 'canvas', file_id: null, path: request.path, base_hash: '', generation: 1, saved_generation: 0, content: raw, edit_session: 'canvas-lease' }, current: null, current_error: null, pending_save: null, pending_mutation: null }
    return { items: [], total: 0, directories: [], unsearched_large_notes: 0 }
  })
  const wrapper = mount(App); await flushPromises()
  await wrapper.findAll('button').find(item => item.text() === 'New canvas')!.trigger('click')
  await wrapper.get('.mobile-dialog input').setValue('Canvas/ideas')
  await wrapper.get('.mobile-dialog form').trigger('submit'); await flushPromises()
  expect(host.mobileRequest).toHaveBeenCalledWith({ kind: 'create_draft', path: 'Canvas/ideas.canvas' })
  expect(wrapper.find('.canvas-viewport').exists()).toBe(true); expect(wrapper.find('.cm-editor').exists()).toBe(false)
  await wrapper.findAll('.canvas-toolbar button').find(item => item.text() === 'Text')!.trigger('click')
  expect(wrapper.findAll('.canvas-node')).toHaveLength(1)
  expect(wrapper.text()).toContain('New text')
  wrapper.unmount()
})

it('resolves a Canvas file reference from the Vault root even when the Canvas is in a nested folder', async () => {
  const target = { file_id: 'target', path: 'Notes/original.md', content: 'original', hash: 'a'.repeat(64),
    revision: 1, deleted: false, is_folder: false }
  host.mobileRequest.mockImplementation(async request => {
    if (request.kind === 'create_draft') return { draft: { id: 'nested', file_id: null, path: request.path, base_hash: '', generation: 1, saved_generation: 0, content: '{\n  "nodes": [],\n  "edges": []\n}\n', edit_session: 'lease' }, current: null, current_error: null, pending_save: null, pending_mutation: null }
    if (request.kind === 'read_path') return target
    if (request.kind === 'open_note') return { draft: { id: 'target-draft', file_id: 'target', path: 'Notes/original.md', base_hash: target.hash, generation: 1, saved_generation: 1, content: 'original', edit_session: 'target-lease' }, current: target, current_error: null, pending_save: null, pending_mutation: null }
    return { items: [], total: 0, directories: [], unsearched_large_notes: 0 }
  })
  const wrapper = mount(App); await flushPromises()
  await wrapper.findAll('button').find(item => item.text() === 'New canvas')!.trigger('click')
  await wrapper.get('.mobile-dialog input').setValue('Canvas/nested.canvas'); await wrapper.get('.mobile-dialog form').trigger('submit'); await flushPromises()
  wrapper.getComponent(MobileCanvas).vm.$emit('link', 'Notes/original.md'); await flushPromises()
  await wrapper.findAll('.mobile-dialog button').find(item => item.text() === 'Open')!.trigger('click'); await flushPromises()
  expect(host.mobileRequest).toHaveBeenCalledWith({ kind: 'read_path', path: 'Notes/original.md' })
  expect(wrapper.get('.titlebar .file-name').text()).toBe('original.md')
  wrapper.unmount()
})

it('keeps native content export reachable from the shared desktop landing without preparing a snapshot automatically', async () => {
  host.mobileCapabilities.mockResolvedValue({protocol:1,platform:'android',workspace:true,notes:true,exports:true,version:'0.1.0-dev1'})
  const wrapper=mount(App);await flushPromises()
  await wrapper.findAll('button').find(button=>button.text()==='Export saved content')!.trigger('click');await flushPromises()
  expect(wrapper.text()).toContain('Prepare content snapshot')
  expect(host.mobileRequest.mock.calls.some(([request])=>request.kind==='prepare_export')).toBe(false)
  wrapper.unmount()
})
