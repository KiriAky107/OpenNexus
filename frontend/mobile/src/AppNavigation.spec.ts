// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { installTestDialogApi } from './dialogTestSupport'
import App from './App.vue'

installTestDialogApi()

const host = vi.hoisted(() => ({ mobileCapabilities: vi.fn(), mobileVault: vi.fn(), mobileRequest: vi.fn(), mobileOnBack: vi.fn(), mobileBackground: vi.fn() }))
vi.mock('./native', () => host)
const unregister = vi.fn()
let back: () => void
let persist: ((request: { generation: number; content: string }) => Promise<unknown>) | undefined
let format = 'markdown'
const draft = () => ({ id: 'owned', file_id: null, path: format === 'canvas' ? 'owned.canvas' : 'owned.md', base_hash: '', generation: 1, saved_generation: 0, content: format === 'canvas' ? '{\n  "nodes": [],\n  "edges": []\n}\n' : '', edit_session: 'lease' })
const button = (wrapper: ReturnType<typeof mount>, label: string) => { const found = wrapper.findAll('button').find(item => item.text() === label); if (!found) throw Error(`Missing ${label}`); return found }

beforeEach(() => {
  localStorage.clear(); localStorage.setItem('opennexus.mobile.language', 'en')
  vi.clearAllMocks(); format = 'markdown'; persist = undefined
  host.mobileCapabilities.mockResolvedValue({ protocol: 1, platform: 'android', workspace: true, notes: true, navigation: true, version: '0.1.0-dev1' })
  host.mobileVault.mockResolvedValue({ vault_id: 'owned', note_count: 0 })
  host.mobileOnBack.mockImplementation(async handler => { back = handler; return { unregister } })
  host.mobileBackground.mockResolvedValue({ state: 'backgrounded' })
  host.mobileRequest.mockImplementation(async request => {
    if (request.kind === 'create_draft') return { draft: draft(), current: null, current_error: null, pending_save: null, pending_mutation: null }
    if (request.kind === 'persist_draft') return persist ? persist(request) : { ...draft(), generation: request.generation, content: request.content }
    return { items: [], total: 0, directories: [], unsearched_large_notes: 0 }
  })
})

async function create(wrapper: ReturnType<typeof mount>) {
  await button(wrapper, format === 'canvas' ? 'New canvas' : 'New note').trigger('click')
  await wrapper.get('.mobile-dialog input').setValue(format === 'canvas' ? 'owned.canvas' : 'owned.md')
  await wrapper.get('.mobile-dialog form').trigger('submit'); await flushPromises()
}

it('uses one native Back listener and backgrounds only from the root, with cleanup on unmount', async () => {
  const wrapper = mount(App); await flushPromises()
  expect(host.mobileOnBack).toHaveBeenCalledTimes(1)
  await wrapper.get('.titlebar [aria-label="Settings"]').trigger('click'); await flushPromises()
  await wrapper.get('[aria-label="Interface language"]').setValue('zh-CN'); expect(host.mobileBackground).not.toHaveBeenCalled()
  back(); await flushPromises(); expect(wrapper.find('dialog').exists()).toBe(false); expect(host.mobileBackground).not.toHaveBeenCalled()
  back(); await flushPromises(); expect(host.mobileBackground).toHaveBeenCalledTimes(1)
  wrapper.unmount(); expect(unregister).toHaveBeenCalledTimes(1)
  back(); await flushPromises(); expect(host.mobileBackground).toHaveBeenCalledTimes(1)
})

it('coalesces repeated Back presses while a draft acknowledgement is pending and never exits early', async () => {
  const wrapper = mount(App); await flushPromises(); await create(wrapper)
  // The real Canvas emits document edits through this same session boundary.
  const editor = wrapper.getComponent({ name: 'MobileEditor' }); editor.vm.$emit('update:modelValue', '原文 retained')
  let acknowledge!: (value: unknown) => void
  persist = request => new Promise(resolve => { acknowledge = () => resolve({ ...draft(), generation: request.generation, content: request.content }) })
  back(); back(); await flushPromises()
  expect(wrapper.find('.editor-page').exists()).toBe(true); expect(host.mobileBackground).not.toHaveBeenCalled()
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')).toHaveLength(1)
  acknowledge(undefined); await flushPromises()
  expect(wrapper.find('.editor-page').exists()).toBe(false); expect(host.mobileBackground).not.toHaveBeenCalled()
  back(); await flushPromises(); expect(host.mobileBackground).toHaveBeenCalledTimes(1)
  wrapper.unmount()
})

it('keeps the editor and original input when Back encounters a real persistence rejection', async () => {
  const wrapper = mount(App); await flushPromises(); await create(wrapper)
  wrapper.getComponent({ name: 'MobileEditor' }).vm.$emit('update:modelValue', 'unsaved original')
  persist = async () => { throw Error('QUOTA_EXCEEDED') }
  back(); await flushPromises()
  expect(wrapper.find('.editor-page').exists()).toBe(true); expect(wrapper.text()).toContain('Storage is full')
  expect(host.mobileBackground).not.toHaveBeenCalled()
  persist = undefined; back(); await flushPromises()
  expect(wrapper.find('.editor-page').exists()).toBe(false)
  wrapper.unmount()
})

it.each(['create', 'copy'])('keeps one draft path review while Back and submit repeat during %s', async action => {
  format = 'canvas'
  const wrapper = mount(App)
  try {
    await flushPromises(); await create(wrapper)
    if (action === 'create') await wrapper.get('.mobile-files button[aria-label="New note"]').trigger('click')
    else await button(wrapper, 'Keep as a new note').trigger('click')
    await wrapper.get('.mobile-dialog input').setValue('target')
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    host.mobileRequest.mockClear().mockImplementation(async request => {
      if (request.kind !== 'create_draft') throw Error('Unexpected request')
      await gate
      return { draft: { ...draft(), id: 'next', path: request.path, edit_session: 'next-session',
        content: request.content ?? '' }, current: null, current_error: null, pending_save: null, pending_mutation: null }
    })
    const form = wrapper.get('.mobile-dialog form')
    await form.trigger('submit'); await flushPromises()
    back(); await form.trigger('submit'); await flushPromises()
    expect(wrapper.find('.mobile-dialog').exists()).toBe(true)
    expect(host.mobileBackground).not.toHaveBeenCalled()
    finish(); await flushPromises()
    expect(wrapper.find('.mobile-dialog').exists()).toBe(false)
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'create_draft')).toHaveLength(1)
    expect(wrapper.get('.titlebar .file-name').text()).toBe(action === 'copy' ? 'target.canvas' : 'target.md')
  } finally { wrapper.unmount() }
})

it('closes a creation review before leaving the vault and never submits it on Back', async () => {
  const wrapper = mount(App); await flushPromises()
  await button(wrapper, 'New note').trigger('click'); await wrapper.get('.mobile-dialog input').setValue('unsubmitted.md')
  back(); await flushPromises()
  expect(wrapper.find('.mobile-dialog').exists()).toBe(false)
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'create_draft')).toBe(false)
  expect(host.mobileBackground).not.toHaveBeenCalled()
  wrapper.unmount()
})

it('closes the shared phone file drawer on Back without leaving or submitting the edited document', async () => {
  const width = window.innerWidth
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
  const wrapper = mount(App)
  try {
    await flushPromises(); await create(wrapper)
    wrapper.getComponent({ name: 'MobileEditor' }).vm.$emit('update:modelValue', 'keep the original unsaved input')
    await wrapper.get('.titlebar [aria-label="Files"]').trigger('click')
    expect(wrapper.get('.app-shell').classes()).toContain('secondary-open')
    const writes = host.mobileRequest.mock.calls.filter(([request]) => request.kind === 'persist_draft').length
    back(); await flushPromises()
    expect(wrapper.get('.app-shell').classes()).not.toContain('secondary-open')
    expect(wrapper.find('.editor-page').exists()).toBe(true)
    expect(host.mobileRequest.mock.calls.filter(([request]) => request.kind === 'persist_draft')).toHaveLength(writes)
    expect(host.mobileBackground).not.toHaveBeenCalled()
  } finally {
    wrapper.unmount(); Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  }
})

it('uses drawers at tablet portrait width and desktop columns only when landscape width is available', async () => {
  const width = window.innerWidth
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 })
  const wrapper = mount(App)
  try {
    await flushPromises()
    expect(wrapper.get('.app-shell').classes()).toContain('compact')
    const reads = host.mobileRequest.mock.calls.length
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
    window.dispatchEvent(new Event('resize')); await wrapper.vm.$nextTick()
    expect(wrapper.get('.app-shell').classes()).not.toContain('compact')
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 800 })
    window.dispatchEvent(new Event('resize')); await wrapper.vm.$nextTick()
    expect(wrapper.get('.app-shell').classes()).toContain('compact')
    expect(host.mobileRequest).toHaveBeenCalledTimes(reads)
  } finally { wrapper.unmount(); Object.defineProperty(window, 'innerWidth', { configurable: true, value: width }) }
})

it('closes the file drawer only after its actual asynchronous note open succeeds', async () => {
  const width=window.innerWidth
  Object.defineProperty(window,'innerWidth',{configurable:true,value:390})
  const entry={file_id:'owned-original',path:'notes/original.md',hash:'original-hash',revision:1,deleted:false,is_folder:false}
  let acknowledge!: (value: unknown) => void
  let reject!: (error: unknown) => void
  host.mobileRequest.mockImplementation(async request => {
    if (request.kind === 'list_notes') {
      return request.directory === 'notes'
        ? { items: [entry], total: 1, directories: [], unsearched_large_notes: 0 }
        : { items: [], total: 0, directories: ['notes'], unsearched_large_notes: 0 }
    }
    if (request.kind==='open_note') return new Promise((resolve,fail)=>{acknowledge=resolve;reject=fail})
    return {items:[],total:0}
  })
  const wrapper=mount(App)
  try {
    await flushPromises()
    await wrapper.get('.titlebar [aria-label="Files"]').trigger('click')
    await wrapper.get('.tree-node[aria-label="notes"]').trigger('click'); await flushPromises()
    const note = () => wrapper.get('.tree-node[aria-label="notes/original.md"]')
    await note().trigger('click'); await flushPromises()
    expect(wrapper.get('.app-shell').classes()).toContain('secondary-open')
    expect(wrapper.find('.editor-page').exists()).toBe(false)
    const content='**原文 😀 / original Markdown**\r\n'
    acknowledge({draft:{id:'original-draft',file_id:entry.file_id,path:entry.path,base_hash:entry.hash,
      generation:1,saved_generation:1,content,edit_session:'owned-lease'},current:{...entry,content},
      current_error:null,pending_save:null,pending_mutation:null})
    await flushPromises()
    expect(wrapper.get('.app-shell').classes()).not.toContain('secondary-open')
    expect(wrapper.get('.main-content').attributes('inert')).toBeUndefined()
    expect(wrapper.getComponent({name:'MobileEditor'}).props('modelValue')).toBe(content)
    const opens = () => host.mobileRequest.mock.calls.flatMap(([request]) => request.kind === 'open_note' ? [request] : [])
    expect(opens()).toEqual([{ kind: 'open_note', file_id: entry.file_id }])
    await wrapper.get('.titlebar [aria-label="Files"]').trigger('click')
    await note().trigger('click'); await flushPromises()
    reject(Error('FILE_NOT_FOUND'));await flushPromises()
    expect(opens()).toEqual(Array(2).fill({ kind: 'open_note', file_id: entry.file_id }))
    expect(wrapper.get('.app-shell').classes()).toContain('secondary-open')
    expect(wrapper.getComponent({name:'MobileEditor'}).props('modelValue')).toBe(content)
    expect(host.mobileRequest.mock.calls.some(([r])=>r.kind==='persist_draft'||r.kind==='prepare_save'||r.kind==='apply_save')).toBe(false)
  } finally {wrapper.unmount();Object.defineProperty(window,'innerWidth',{configurable:true,value:width})}
})

it('consumes native Back to collapse formatting before leaving or persisting the document', async () => {
  const collapse = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
  const rich = defineComponent({ setup(_, { expose }) { expose({ handleBack: collapse }); return () => h('div', 'Shared rich editor') } })
  const wrapper = mount(App, { global: { stubs: { RichEditor: rich } } })
  try {
    await flushPromises(); await create(wrapper)
    await button(wrapper, 'Writing').trigger('click'); await flushPromises()
    const writes = host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft').length
    back(); await flushPromises()
    expect(collapse).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.editor-page').exists()).toBe(true)
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')).toHaveLength(writes)
    back(); await flushPromises()
    expect(collapse).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.editor-page').exists()).toBe(false)
  } finally { wrapper.unmount() }
})

function canvasFiles(firstContent?: string) {
  const entries = ['a', 'b'].map(id => ({ file_id: id, path: id + '.canvas', hash: id, revision: 1, deleted: false, is_folder: false }))
  function view(entry: typeof entries[number]) {
    const content = firstContent !== undefined && entry.file_id === 'a' ? firstContent : JSON.stringify({ nodes: [{ id: 'shared', type: 'link', x: 0, y: 0, width: 180, height: 90, url: 'https://example.org/' + entry.file_id }], edges: [] })
    return {
      draft: { ...draft(), id: 'draft-' + entry.file_id, edit_session: 'session-' + entry.file_id, file_id: entry.file_id, path: entry.path, content, saved_generation: 1 },
      current: { ...entry, content }, current_error: null, pending_save: null, pending_mutation: null,
    }
  }
  let resolve!: () => void, reject!: (reason: Error) => void
  host.mobileRequest.mockImplementation(async request => {
    if (request.kind === 'list_notes') return { items: entries, total: 2, directories: [], unsearched_large_notes: 0 }
    if (request.kind === 'open_note') {
      const entry = entries.find(item => item.file_id === request.file_id)!
      if (entry.file_id === 'a') return view(entry)
      return new Promise((ok, fail) => { resolve = () => ok(view(entry)); reject = fail })
    }
    if (request.kind === 'persist_draft') return { ...view(entries[0]!).draft, generation: request.generation, content: request.content }
    return { items: [], total: 0 }
  })
  return { complete: () => resolve(), fail: () => reject(Error('FILE_NOT_FOUND')) }
}

it.each([false, true])('persists a multiline node only after a committed change (edited %s)', async edited => {
  const text = '开头\r\n原文 😀\r保留\n末尾'
  const node = { id: 'shared', type: 'text', x: 0, y: 0, width: 180, height: 90, text }
  const source = JSON.stringify({ nodes: [node], edges: [] }, null, 2).replaceAll('\n', '\r\n') + '\r\n'
  const navigation = canvasFiles(source)
  const wrapper = mount(App)
  try {
    const field = await openCanvasField(wrapper)
    await field.trigger('compositionstart')
    await field.setValue(text.replace('原文', '原文修'))
    const next = edited ? text.replace('原文', '原文修改') : text
    field.element.value = next
    await field.trigger('compositionend')
    await field.trigger('input')
    await wrapper.get('.tree-node[aria-label="b.canvas"]').trigger('click')
    await flushPromises()
    const writes = host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')
    expect(writes).toHaveLength(edited ? 1 : 0)
    if (edited) expect(writes[0]![0]).toMatchObject({
      draft_id: 'draft-a', edit_session: 'session-a', generation: 2, content: source.replace('原文', '原文修改'),
    })
    navigation.complete()
    await flushPromises()
    expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toContain('https://example.org/b')
  } finally { wrapper.unmount() }
})

it.each([false, true])('persists repair line endings only for real edits (edited %s)', async edited => {
  const raw = '{\r\n"nodes":[],\r"meta":"😀",\n"edges":?\r\n}'
  const navigation = canvasFiles(raw)
  const wrapper = mount(App)
  try {
    await flushPromises()
    await wrapper.get('.tree-node[aria-label="a.canvas"]').trigger('click')
    await flushPromises()
    await button(wrapper, 'Review original JSON').trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    const content = edited ? raw.replace('?', '中文') : raw
    await field.trigger('compositionstart')
    await field.setValue(raw.replace('?', '中'))
    field.element.value = content
    await field.trigger('compositionend')
    await wrapper.get('.tree-node[aria-label="b.canvas"]').trigger('click')
    await flushPromises()
    const writes = host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')
    expect(writes).toHaveLength(edited ? 1 : 0)
    if (edited) expect(writes[0]![0]).toMatchObject({ draft_id: 'draft-a', edit_session: 'session-a', generation: 2, content })
    navigation.complete()
    await flushPromises()
    expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toContain('https://example.org/b')
  } finally { wrapper.unmount() }
})

it('keeps repair line endings through a restored draft and a second edit', async () => {
  const source = '{\r\n"nodes":[],\r"meta":"原",\n"edges":?\r\n}'
  const pending = source.replace('原', '原文 😀')
  const repaired = pending.replace('?', '[]')
  canvasFiles(source)
  const wrapper = mount(App)
  try {
    await flushPromises()
    const open = () => wrapper.get('.tree-node[aria-label="a.canvas"]').trigger('click')
    await open()
    await flushPromises()
    await button(wrapper, 'Review original JSON').trigger('click')
    await wrapper.get('.repair textarea').setValue(pending)
    back(); await flushPromises()
    back(); await flushPromises()
    expect(wrapper.find('.canvas-editor').exists()).toBe(false)
    const persisted = host.mobileRequest.mock.calls.findIndex(([r]) => r.kind === 'persist_draft')
    expect(persisted).toBeGreaterThanOrEqual(0)
    const stored = await host.mobileRequest.mock.results[persisted]!.value
    expect(stored.content).toBe(pending)
    host.mobileRequest.mockResolvedValueOnce({
      draft: { ...stored, edit_session: 'recovered' },
      current: { file_id: 'a', path: 'a.canvas', hash: 'a', revision: 1, content: source },
      current_error: null, pending_save: null, pending_mutation: null,
    })
    await open()
    await flushPromises()
    await button(wrapper, 'Review original JSON').trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    expect(field.element.value).toBe(pending.replace(/\r\n?/g, '\n'))
    await field.setValue(repaired)
    await wrapper.get('.repair button').trigger('click')
    expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(repaired)
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it.each(['success', 'failure'])('flushes Canvas repair text under the original draft and ignores late input during navigation (%s)', async outcome => {
  const navigation = canvasFiles('{broken')
  const wrapper = mount(App)
  try {
    await flushPromises()
    await wrapper.get('.tree-node[aria-label="a.canvas"]').trigger('click')
    await flushPromises()
    await button(wrapper, 'Review original JSON').trigger('click')
    const value = '{修复中 😀'
    await wrapper.get('.repair textarea').setValue(value)
    back(); await flushPromises()
    expect(wrapper.find('.repair').exists()).toBe(false)
    await button(wrapper, 'Review original JSON').trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    expect(field.element.value).toBe(value)
    await wrapper.get('.tree-node[aria-label="b.canvas"]').trigger('click')
    await flushPromises()
    expect(field.element.disabled).toBe(true)
    field.element.value = '{late'
    field.element.dispatchEvent(new Event('input', { bubbles: true }))
    if (outcome === 'success') navigation.complete()
    else navigation.fail()
    await flushPromises()
    const writes = host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')
    expect(writes).toHaveLength(1)
    expect(writes[0]![0]).toMatchObject({ draft_id: 'draft-a', edit_session: 'session-a', content: value })
    if (outcome === 'success') {
      expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toContain('https://example.org/b')
    } else {
      expect(wrapper.get<HTMLTextAreaElement>('.repair textarea').element.value).toBe(value)
    }
  } finally { wrapper.unmount() }
})

it.each(['invalid', 'repaired'])('retains the %s canvas draft on storage failure until an explicit retry', async state => {
  const navigation = canvasFiles('{broken')
  const wrapper = mount(App)
  try {
    await flushPromises()
    await wrapper.get('.tree-node[aria-label="a.canvas"]').trigger('click')
    await flushPromises()
    await button(wrapper, 'Review original JSON').trigger('click')
    const content = state === 'invalid' ? '{修复中 😀' : '{"nodes":[],"edges":[],"extra":"修复 😀"}'
    await wrapper.get('.repair textarea').setValue(content)
    if (state === 'repaired') await wrapper.get('.repair button').trigger('click')
    host.mobileRequest.mockRejectedValueOnce(Error('QUOTA_EXCEEDED'))
    const other = wrapper.get('.tree-node[aria-label="b.canvas"]')
    await other.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Storage is full')
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(1)
    const writes = () => host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')
    expect(writes()).toHaveLength(1)
    const request = writes()[0]![0]
    expect(request).toMatchObject({ draft_id: 'draft-a', edit_session: 'session-a', content })
    if (state === 'invalid') expect(wrapper.get<HTMLTextAreaElement>('.repair textarea').element.value).toBe(content)
    else expect(wrapper.find('.canvas-viewport').exists()).toBe(true)
    expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(content)
    await button(wrapper, 'Keep draft again').trigger('click')
    await flushPromises()
    expect(writes()[1]![0]).toEqual(request)
    expect(wrapper.text()).not.toContain('Storage is full')
    await other.trigger('click')
    await flushPromises()
    navigation.complete()
    await flushPromises()
    expect(writes()).toHaveLength(2)
    expect(host.mobileRequest.mock.calls.some(([r]) => ['prepare_save', 'apply_save'].includes(r.kind))).toBe(false)
    expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toContain('https://example.org/b')
  } finally { wrapper.unmount() }
})

async function openCanvasField(wrapper: ReturnType<typeof mount>) {
  await flushPromises()
  await wrapper.get('.tree-node[aria-label="a.canvas"]').trigger('click')
  await flushPromises()
  await wrapper.get('[data-node="shared"]').trigger('keydown', { key: 'Enter' })
  return wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea')
}

it.each([
  ['URL', 'https://example.org/unfinished', 'cancel'],
  ['Note / image', 'Notes/中文.md', 'confirm'],
])('keeps a pending Canvas reference (%s) until explicit resolution', async (label, value, action) => {
  const navigation = canvasFiles()
  host.mobileCapabilities.mockResolvedValue({ protocol: 1, platform: 'android', workspace: true, notes: true, navigation: true, exports: true, version: '0.1.0-dev1' })
  const wrapper = mount(App)
  try {
    const property = await openCanvasField(wrapper)
    await button(wrapper, label).trigger('click')
    const input = wrapper.get<HTMLInputElement>('.canvas-dialog input')
    await input.setValue(value)
    await property.trigger('compositionstart')
    await property.setValue('https://example.org/late')
    for (const action of ['Rename', 'Delete', 'Keep as a new note', 'Export saved content']) {
      expect(button(wrapper, action).element).toHaveProperty('disabled', true)
    }
    const other = wrapper.get('.tree-node[aria-label="b.canvas"]')
    await other.trigger('click'); await flushPromises()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(1)
    expect(wrapper.get('.mobile-files button[aria-label="New note"]').element).toHaveProperty('disabled', true)
    back(); await flushPromises()
    expect(wrapper.get<HTMLInputElement>('.canvas-dialog input').element.value).toBe(value)
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'persist_draft')).toBe(false)
    if (action === 'confirm') await wrapper.get('.canvas-dialog form').trigger('submit')
    else await wrapper.get('.canvas-dialog button[type="button"]').trigger('click')
    expect(wrapper.find('.canvas-dialog').exists()).toBe(false)
    await other.trigger('click'); await flushPromises()
    const writes = host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')
    expect(writes).toHaveLength(action === 'confirm' ? 1 : 0)
    if (action === 'confirm') expect(writes[0]![0]).toMatchObject({
      draft_id: 'draft-a', edit_session: 'session-a', content: expect.stringContaining(value),
    })
    navigation.complete()
    await flushPromises()
    expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).not.toContain(value)
    expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toContain('https://example.org/b')
  } finally { wrapper.unmount() }
})

it('closes an empty Canvas reference with Back without leaving the canvas', async () => {
  canvasFiles()
  const wrapper = mount(App)
  try {
    await openCanvasField(wrapper)
    await button(wrapper, 'URL').trigger('click')
    back(); await flushPromises()
    expect(wrapper.find('.canvas-dialog').exists()).toBe(false)
    expect(wrapper.find('[data-node="shared"]').exists()).toBe(true)
    expect(wrapper.get('.mobile-files button[aria-label="New note"]').element).toHaveProperty('disabled', false)
  } finally { wrapper.unmount() }
})

it.each(['success', 'failure'])('ignores a late Canvas reference request during navigation (%s)', async outcome => {
  const navigation = canvasFiles()
  const wrapper = mount(App)
  try {
    await openCanvasField(wrapper)
    await wrapper.get('.tree-node[aria-label="b.canvas"]').trigger('click')
    await flushPromises()
    const canvas = wrapper.getComponent({ name: 'MobileCanvas' })
    expect(canvas.props('readOnly')).toBe(true)
    wrapper.getComponent({ name: 'CanvasToolbar' }).vm.$emit('addLink')
    await flushPromises()
    expect(wrapper.find('.canvas-dialog').exists()).toBe(false)
    if (outcome === 'success') navigation.complete()
    else navigation.fail()
    await flushPromises()
    expect(wrapper.find('.canvas-dialog').exists()).toBe(false)
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'persist_draft')).toBe(false)
  } finally { wrapper.unmount() }
})

async function pickCanvasImage(wrapper: ReturnType<typeof mount>) {
  wrapper.getComponent({ name: 'MobileCanvas' }).vm.$emit('image')
  await flushPromises()
  return wrapper.get<HTMLInputElement>('input[type="file"]')
}

// Report a short read so a valid picker reaches the byte reader but never prepares a native write.
function returnImage(input: HTMLInputElement, read = vi.fn(async () => new ArrayBuffer(0))) {
  const file = new File(['x'], 'selected.png', { type: 'image/png' })
  Object.defineProperty(file, 'arrayBuffer', { value: read })
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  input.dispatchEvent(new Event('change', { bubbles: true }))
  return read
}

it.each(['reopen', 'loading', 'failed switch', 'edit', 'cancel'])('ignores an obsolete Canvas image picker after %s', async reason => {
  const navigation = canvasFiles()
  const wrapper = mount(App)
  try {
    const field = await openCanvasField(wrapper)
    const picker = await pickCanvasImage(wrapper)
    if (reason === 'cancel') await picker.trigger('cancel')
    else if (reason === 'edit') await field.setValue('https://example.org/edit')
    else {
      const target = reason === 'reopen' ? 'a' : 'b'
      await wrapper.get('.tree-node[aria-label="' + target + '.canvas"]').trigger('click')
      await flushPromises()
      expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(2)
      if (reason === 'failed switch') { navigation.fail(); await flushPromises() }
    }
    const read = returnImage(picker.element)
    await flushPromises()
    if (reason === 'loading') { navigation.complete(); await flushPromises() }
    expect(read).not.toHaveBeenCalled()
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'prepare_canvas_image')).toBe(false)
    const expected = reason === 'edit' ? 'edit' : reason === 'loading' ? 'b' : 'a'
    expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toContain('https://example.org/' + expected)
  } finally { wrapper.unmount() }
})

it.each(['same draft', 'different draft', 'round trip'])('isolates the new Canvas image picker from a previous selection on the %s', async route => {
  const navigation = canvasFiles()
  const wrapper = mount(App)
  try {
    await openCanvasField(wrapper)
    const previous = await pickCanvasImage(wrapper)
    if (route !== 'same draft') {
      await wrapper.get('.tree-node[aria-label="b.canvas"]').trigger('click')
      await flushPromises()
      navigation.complete()
      await flushPromises()
      if (route === 'round trip') {
        await wrapper.get('.tree-node[aria-label="a.canvas"]').trigger('click')
        await flushPromises()
      }
    }
    const current = await pickCanvasImage(wrapper)
    const stale = returnImage(previous.element)
    await flushPromises()
    expect(stale).not.toHaveBeenCalled()
    const fresh = returnImage(current.element)
    await flushPromises()
    expect(fresh).toHaveBeenCalledTimes(1)
    const duplicate = returnImage(current.element)
    await flushPromises()
    expect(duplicate).not.toHaveBeenCalled()
    expect(host.mobileRequest.mock.calls.some(([r]) => ['prepare_canvas_image', 'persist_draft'].includes(r.kind))).toBe(false)
  } finally { wrapper.unmount() }
})

it('opens only the latest Canvas image picker when requests overlap before render', async () => {
  canvasFiles()
  const wrapper = mount(App)
  try {
    await openCanvasField(wrapper)
    const old = await pickCanvasImage(wrapper)
    const clicked: HTMLInputElement[] = []
    wrapper.get('.editor-page').element.addEventListener('click', event => {
      if (event.target instanceof HTMLInputElement && event.target.type === 'file') clicked.push(event.target)
    })
    const canvas = wrapper.getComponent({ name: 'MobileCanvas' })
    canvas.vm.$emit('image')
    canvas.vm.$emit('image')
    const stale = returnImage(old.element)
    await flushPromises()
    expect(stale).not.toHaveBeenCalled()
    expect(clicked).toHaveLength(1)
    expect(clicked[0]).toBe(wrapper.get('input[type="file"]').element)
    expect(clicked[0]).not.toBe(old.element)
    const fresh = returnImage(clicked[0]!)
    await flushPromises()
    expect(fresh).toHaveBeenCalledTimes(1)
  } finally { wrapper.unmount() }
})

it('holds navigation during a Canvas file read even when the same draft can reopen', async () => {
  canvasFiles()
  const wrapper = mount(App)
  try {
    await openCanvasField(wrapper)
    const picker = await pickCanvasImage(wrapper)
    let finish!: (bytes: ArrayBuffer) => void
    const read = vi.fn(async () => new Promise<ArrayBuffer>(resolve => { finish = resolve }))
    returnImage(picker.element, read)
    await flushPromises()
    expect(read).toHaveBeenCalledTimes(1)
    const same = wrapper.get('.tree-node[aria-label="a.canvas"]')
    await same.trigger('click')
    await flushPromises()
    finish(new ArrayBuffer(0))
    await flushPromises()
    const opens = () => host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')
    expect(opens()).toHaveLength(1)
    await same.trigger('click')
    await flushPromises()
    expect(opens()).toHaveLength(2)
  } finally { wrapper.unmount() }
})

it.each(['undo', 'discard'])('protects unfinished Canvas fields from %s during composition and persists only confirmed edits', async action => {
  const navigation = canvasFiles()
  const wrapper = mount(App)
  try {
    const url = await openCanvasField(wrapper)
    const width = wrapper.get<HTMLInputElement>('input[aria-label="width"]')
    const other = wrapper.get('.tree-node[aria-label="b.canvas"]')
    const discard = () => button(wrapper, 'Discard unapplied property values')
    const apply = () => action === 'undo'
      ? wrapper.getComponent({ name: 'CanvasToolbar' }).vm.$emit('undo')
      : discard().trigger('click')
    await width.setValue('')
    await url.trigger('compositionstart')
    await url.setValue('https://example.org/预览')
    await apply()
    await flushPromises()
    expect(width.element.value).toBe('')
    expect(discard().element).toHaveProperty('disabled', true)
    await wrapper.get('button[aria-label="Collapse right sidebar"]').trigger('click')
    await other.trigger('click')
    await flushPromises()
    expect(url.element.value).toBe('https://example.org/预览')
    expect(wrapper.find('.canvas-properties').exists()).toBe(true)
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'persist_draft')).toBe(false)
    url.element.value = 'https://example.org/确认'
    await url.trigger('compositionend')
    await other.trigger('click')
    await flushPromises()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(1)
    await apply()
    await flushPromises()
    const restored = wrapper.get<HTMLInputElement>('input[aria-label="width"]')
    expect(restored.element).not.toBe(width.element)
    expect(restored.element.value).toBe('180')
    await width.setValue('999')
    expect(restored.element.value).toBe('180')
    await wrapper.get('button[aria-label="Collapse right sidebar"]').trigger('click')
    expect(wrapper.find('.canvas-properties').exists()).toBe(false)
    await other.trigger('click')
    await flushPromises()
    const writes = host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')
    expect(writes).toHaveLength(1)
    expect(writes[0]![0]).toMatchObject({ draft_id: 'draft-a', edit_session: 'session-a', generation: 2 })
    expect(JSON.parse(writes[0]![0].content).nodes[0]).toMatchObject({ width: 180, url: 'https://example.org/确认' })
    navigation.complete()
    await flushPromises()
  } finally { wrapper.unmount() }
})

it('keeps unfinished Canvas properties when switching files from the sidebar', async () => {
  const navigation = canvasFiles()
  const wrapper = mount(App)
  try {
    const field = await openCanvasField(wrapper)
    await field.setValue('https:')
    await wrapper.get('.tree-node[aria-label="b.canvas"]').trigger('click')
    await flushPromises()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(1)
    expect(field.element.value).toBe('https:')
    expect(wrapper.get('.mobile-files button[aria-label="New note"]').element).toHaveProperty('disabled', true)
    expect(button(wrapper, 'Review file or link').element).toHaveProperty('disabled', true)
    await field.setValue('https://example.org/fixed')
    await wrapper.get('.tree-node[aria-label="b.canvas"]').trigger('click')
    await flushPromises()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(2)
    const writes = host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')
    expect(writes).toHaveLength(1)
    expect(writes[0]![0]).toMatchObject({ draft_id: 'draft-a', edit_session: 'session-a', content: expect.stringContaining('https://example.org/fixed') })
    navigation.complete()
    await flushPromises()
    expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toContain('https://example.org/b')
  } finally { wrapper.unmount() }
})

it.each([true, false])('waits for both Canvas fields before switching files (URL first %s)', async urlFirst => {
  const navigation = canvasFiles()
  const wrapper = mount(App)
  try {
    const url = await openCanvasField(wrapper)
    const label = wrapper.get<HTMLInputElement>('.canvas-properties input[aria-label="Label"]')
    const canvas = wrapper.getComponent({ name: 'MobileCanvas' })
    const other = wrapper.get('.tree-node[aria-label="b.canvas"]')
    await url.trigger('compositionstart')
    await url.setValue('https://example.org/文档')
    await url.trigger('blur')
    await label.trigger('focus')
    await label.trigger('compositionstart')
    await label.setValue('新标签')
    const first = urlFirst ? url : label
    const last = urlFirst ? label : url
    await first.trigger('compositionend')
    await other.trigger('click')
    await flushPromises()
    expect(canvas.emitted('compositionEnd')).toBeUndefined()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(1)
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'persist_draft')).toBe(false)
    await last.trigger('compositionend')
    await other.trigger('click')
    await flushPromises()
    expect(canvas.emitted('compositionStart')).toHaveLength(1)
    expect(canvas.emitted('compositionEnd')).toHaveLength(1)
    const writes = host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')
    expect(writes).toHaveLength(1)
    expect(writes[0]![0]).toMatchObject({ draft_id: 'draft-a', edit_session: 'session-a', generation: 3 })
    expect(JSON.parse(writes[0]![0].content).nodes[0]).toMatchObject({ label: '新标签', url: 'https://example.org/文档' })
    navigation.complete()
    await flushPromises()
  } finally { wrapper.unmount() }
})

it('keeps the same Canvas during composition when switching files from the sidebar', async () => {
  const navigation = canvasFiles()
  const wrapper = mount(App)
  try {
    const field = await openCanvasField(wrapper)
    await field.trigger('compositionstart')
    field.element.value = 'https://example.org/中文'
    await field.trigger('input')
    const other = wrapper.get('.tree-node[aria-label="b.canvas"]')
    await other.trigger('click')
    await flushPromises()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(1)
    expect(wrapper.find('.feedback[role="alert"]').exists()).toBe(false)
    expect(field.element.value).toBe('https://example.org/中文')
    await field.trigger('compositionend')
    await other.trigger('click')
    await flushPromises()
    navigation.complete()
    await flushPromises()
    const writes = host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')
    expect(writes).toHaveLength(1)
    expect(writes[0]![0]).toMatchObject({ draft_id: 'draft-a', content: expect.stringContaining('https://example.org/中文') })
    expect(wrapper.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toContain('https://example.org/b')
  } finally { wrapper.unmount() }
})

it.each(['success', 'failure'])('locks Canvas properties while switching files and ignores late input (%s)', async outcome => {
  const navigation = canvasFiles()
  const wrapper = mount(App)
  try {
    const field = await openCanvasField(wrapper)
    await wrapper.get('.tree-node[aria-label="b.canvas"]').trigger('click')
    await flushPromises()
    const canvas = wrapper.getComponent({ name: 'MobileCanvas' })
    const before = canvas.props('modelValue')
    field.element.value = 'https://example.org/late'
    await field.trigger('input')
    expect(canvas.props('modelValue')).toBe(before)
    expect(field.element.readOnly).toBe(true)
    await field.trigger('compositionstart')
    expect(canvas.emitted('compositionStart')).toBeUndefined()
    if (outcome === 'success') navigation.complete()
    else navigation.fail()
    await flushPromises()
    if (outcome === 'success') {
      await field.trigger('compositionend')
      await wrapper.get('[data-node="shared"]').trigger('keydown', { key: 'Enter' })
    }
    const current = wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea')
    expect(current.element).not.toBe(field.element)
    expect(current.element.readOnly).toBe(false)
    await current.trigger('compositionstart')
    field.element.value = 'https://example.org/stale'
    await field.trigger('compositionend')
    await field.trigger('input')
    expect(current.element.value).toBe(outcome === 'success' ? 'https://example.org/b' : 'https://example.org/a')
    await current.trigger('compositionend')
    if (outcome === 'failure') expect(canvas.props('modelValue')).toBe(before)
    expect(wrapper.find('.canvas-editor [role="alert"]').exists()).toBe(false)
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'persist_draft')).toBe(false)
  } finally { wrapper.unmount() }
})

it('retains an unfinished Canvas property on Back and closes a valid property panel before leaving', async () => {
  format = 'canvas'
  const wrapper = mount(App); await flushPromises(); await create(wrapper)
  await button(wrapper, 'URL').trigger('click'); await wrapper.get('.canvas-dialog input').setValue('https://example.org/')
  await wrapper.get('.canvas-dialog form').trigger('submit')
  const url = wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea'); await url.setValue('h')
  back(); await flushPromises()
  expect(url.element.value).toBe('h'); expect(wrapper.find('.canvas-properties').exists()).toBe(true)
  expect(host.mobileBackground).not.toHaveBeenCalled()
  await url.setValue('https://example.org/new'); back(); await flushPromises()
  expect(wrapper.find('.canvas-properties').exists()).toBe(false); expect(wrapper.find('.editor-page').exists()).toBe(true)
  back(); await flushPromises(); expect(wrapper.find('.editor-page').exists()).toBe(false)
  wrapper.unmount()
})

it('removes a listener that finishes registering after the editor was unmounted', async () => {
  let registered!: (value: { unregister: () => void }) => void
  host.mobileOnBack.mockImplementation(() => new Promise(resolve => { registered = resolve }))
  const wrapper = mount(App); await flushPromises(); wrapper.unmount()
  registered({ unregister }); await flushPromises()
  expect(unregister).toHaveBeenCalledTimes(1)
  expect(host.mobileBackground).not.toHaveBeenCalled()
})

it('does not leave a Canvas while Chinese composition owns the property field', async () => {
  format = 'canvas'
  const wrapper = mount(App); await flushPromises(); await create(wrapper); await button(wrapper, 'Text').trigger('click')
  const field = wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea')
  await field.trigger('compositionstart'); field.element.value = '中文组合'; await field.trigger('input')
  const before = host.mobileRequest.mock.calls.length
  back(); await flushPromises()
  expect(wrapper.find('.canvas-properties').exists()).toBe(true); expect(field.element.value).toBe('中文组合')
  expect(host.mobileRequest.mock.calls.length).toBe(before); expect(host.mobileBackground).not.toHaveBeenCalled()
  await field.trigger('compositionend'); await flushPromises(); back(); await flushPromises()
  expect(wrapper.find('.canvas-properties').exists()).toBe(false); expect(wrapper.find('.editor-page').exists()).toBe(true)
  wrapper.unmount()
})

it('shows a retryable startup failure if the promised Android Back listener cannot register', async () => {
  host.mobileOnBack.mockRejectedValue(Error('native listener unavailable'))
  const wrapper = mount(App); await flushPromises()
  expect(wrapper.find('.startup-card').exists()).toBe(true); expect(wrapper.text()).toContain('Android Back navigation could not initialize')
  expect(wrapper.find('.notes-page').exists()).toBe(false)
  host.mobileOnBack.mockImplementation(async handler => { back = handler; return { unregister } })
  await button(wrapper, 'Try again').trigger('click'); await flushPromises()
  expect(wrapper.find('.empty-workspace').exists()).toBe(true)
  wrapper.unmount()
})
