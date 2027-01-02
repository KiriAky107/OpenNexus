// @vitest-environment happy-dom
import { createHash } from 'node:crypto'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { EditorView } from '@codemirror/view'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installTestDialogApi } from './dialogTestSupport'
import App from './App.vue'
import { contentHash } from './mutationReceipt'
import * as handwritingAi from './handwritingAi'
import { emptyHandwriting, type Handwriting } from '../../src/features/editor/handwriting'
import MobilePreview from './MobilePreview.vue'
import type { Draft, DraftView, ImageIntent, MobileRequest, MutationIntent, NoteDocument, SaveIntent } from './types'

installTestDialogApi()

const host = vi.hoisted(() => ({ mobileCapabilities: vi.fn(), mobileVault: vi.fn(), mobileRequest: vi.fn(), mobileOpenExternal: vi.fn(), mobileOnBack: vi.fn(), mobileBackground: vi.fn() }))
vi.mock('./native', () => host)
let wrapper: VueWrapper | undefined
let doc: NoteDocument, draft: Draft, pending: SaveIntent | null, mutation: MutationIntent | null, present: boolean
let image: ImageIntent | null
const imageHash = 'f0f13693f907bc8fce43b63e8ee4b1886d35a2e5cf0b2576f63e606c9201fd59'
const imagePath = `attachments/f0/${imageHash}.png`
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const snapshot = (): DraftView => clone({ draft, current: draft.file_id && present ? doc : null, current_error: draft.file_id && !present ? 'FILE_NOT_FOUND' : null, pending_save: pending, pending_mutation: mutation?.state === 'prepared' ? mutation : null, pending_image: image?.state === 'prepared' ? image : null })
async function api(request: MobileRequest): Promise<unknown> {
  switch (request.kind) {
    case 'list_notes': return { items: present ? [clone(doc)] : [], total: present ? 1 : 0, directories: [], unsearched_large_notes: 0 }
    case 'list_drafts': return { items: draft.generation !== draft.saved_generation || !draft.file_id ? [{ ...clone(draft), bytes: new TextEncoder().encode(draft.content).length }] : [], total: draft.generation !== draft.saved_generation || !draft.file_id ? 1 : 0 }
    case 'list_pending': return { items: [], total: 0 }
    case 'open_note': case 'open_draft': case 'draft_status': return snapshot()
    case 'read_note': return clone(doc)
    case 'create_draft':
      draft = { id: 'new-draft', file_id: null, path: request.path, base_hash: '', content: request.content ?? '', generation: 1, saved_generation: 0, edit_session: 'new-lease' }
      return snapshot()
    case 'persist_draft': draft = { ...draft, generation: request.generation, content: request.content }; return clone(draft)
    case 'prepare_save':
      pending = { operation_id: 'original-native-save', draft_id: draft.id, file_id: draft.file_id, generation: draft.generation, path: draft.path, expected: draft.base_hash, content: draft.content, state: 'prepared', error: null }
      return clone(pending)
    case 'observe_save': return clone(pending)
    case 'apply_save': {
      const frozen = pending!
      const hash = createHash('sha256').update(frozen.content).digest('hex')
      doc = { ...doc, path: frozen.path, content: frozen.content, hash, revision: 2 }
      present = true
      draft = { ...draft, file_id: doc.file_id, saved_generation: frozen.generation, base_hash: doc.hash }; pending = null
      return { ...frozen, state: 'committed' }
    }
    case 'prepare_mutation':
      mutation = { operation_id: 'original-native-file-action', kind: request.action, file_id: request.file_id, expected: request.expected, path: doc.path, destination: request.destination, state: 'prepared', error: null }
      return clone(mutation)
    case 'observe_mutation': return clone(mutation)
    case 'apply_mutation': mutation = { ...mutation!, state: 'committed' }; if (mutation.kind === 'delete') present = false; return clone(mutation)
    case 'cancel_mutation': mutation = { ...mutation!, state: 'cancelled' }; return clone(mutation)
    case 'discard_draft': return { discarded: true, draft_id: request.draft_id, edit_session: request.edit_session, generation: request.generation }
    case 'prepare_image':
      if (image?.state === 'prepared') throw Error('PENDING_IMAGE_REQUIRES_REVIEW')
      image = { operation_id: 'original-native-image', draft_id: draft.id, path: draft.path, generation: draft.generation,
        asset_path: imagePath, reference: imagePath, hash: imageHash, size: 9,
        content_before: draft.content, content_after: draft.content.slice(0,request.from)+`![](${imagePath})`+draft.content.slice(request.to),state:'prepared',error:null }
      return clone(image)
    case 'apply_image': image = { ...image!, state: 'committed' }; draft = { ...draft, content:image.content_after,generation:image.generation+1 }; return clone(image)
    case 'observe_image': return clone(image)
    case 'cancel_image': image = { ...image!, state: 'cancelled' }; return clone(image)
    default: throw Error(`Unexpected native request: ${request.kind}`)
  }
}
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('opennexus.mobile.language', 'en'); vi.clearAllMocks()
  doc = { file_id: 'file-a', path: 'original.md', hash: 'a'.repeat(64), revision: 1, deleted: false, is_folder: false, content: 'original\r\n中文 😀' }
  draft = { id: 'draft-a', file_id: doc.file_id, path: doc.path, base_hash: doc.hash, generation: 0, saved_generation: 0, content: doc.content, edit_session: 'lease-a' }
  pending = null; mutation = null; image = null; present = true
  host.mobileCapabilities.mockResolvedValue({ protocol: 1, platform: 'android', workspace: true, notes: true, version: '0.1.0-dev1' })
  host.mobileVault.mockResolvedValue({ vault_id: 'owned-vault', note_count: 1 })
  host.mobileRequest.mockImplementation(api)
})
afterEach(() => { wrapper?.unmount(); wrapper = undefined })
async function start() { wrapper = mount(App, { attachTo: document.body }); await flushPromises(); return wrapper }
function button(label: string) { const found = wrapper!.findAll('button').find(b => b.text() === label); expect(found, label).toBeDefined(); return found! }
async function open() { await wrapper!.get('.tree-node[aria-label="original.md"]').trigger('click'); await flushPromises() }

it('opens a reviewed original external link only after the explicit confirmation',async()=>{
  host.mobileCapabilities.mockResolvedValue({protocol:1,platform:'android',workspace:true,notes:true,external_links:true,version:'0.1.0-dev1'})
  host.mobileOpenExternal.mockResolvedValue({state:'opened'})
  await start();await open();await wrapper!.get('.file-actions summary').trigger('click');await button('Read preview').trigger('click');await flushPromises()
  wrapper!.getComponent(MobilePreview).vm.$emit('link','https://example.com/original?a=%25');await flushPromises()
  expect(host.mobileOpenExternal).not.toHaveBeenCalled();expect(wrapper!.get('.mobile-dialog').text()).toContain('https://example.com/original?a=%25')
  await button('Open').trigger('click');await flushPromises();expect(host.mobileOpenExternal).toHaveBeenCalledExactlyOnceWith('https://example.com/original?a=%25')
  expect(doc.content).toBe('original\r\n中文 😀')
})

it('keeps an uppercase-scheme address exact in review and the native request without changing the document',async()=>{
  const original='HTTPS://example.invalid/original?literal=%252F_%25&utf8=%F0%9F%98%80#original'
  const before=clone(doc)
  host.mobileCapabilities.mockResolvedValue({protocol:1,platform:'android',workspace:true,notes:true,external_links:true,version:'0.1.0-dev1'})
  host.mobileOpenExternal.mockResolvedValue({state:'opened'})
  await start();await open();await wrapper!.get('.file-actions summary').trigger('click');await button('Read preview').trigger('click');await flushPromises()
  wrapper!.getComponent(MobilePreview).vm.$emit('link',original);await flushPromises()
  expect(wrapper!.get('.mobile-dialog').text()).toContain(original)
  expect(host.mobileOpenExternal).not.toHaveBeenCalled()
  await button('Open').trigger('click');await flushPromises()
  expect(host.mobileOpenExternal).toHaveBeenCalledExactlyOnceWith(original)
  expect(doc).toEqual(before)
})

it('resolves a reviewed local link through a bounded native path read before switching the editor',async()=>{
  host.mobileRequest.mockImplementation(async (request:MobileRequest)=>{
    if(request.kind==='read_path')return {...doc,file_id:'linked-file',path:'dir/中文.md',content:'linked original'}
    if(request.kind==='open_note' && request.file_id==='linked-file'){
      draft={...draft,id:'linked-draft',file_id:'linked-file',path:'dir/中文.md',content:'linked original',edit_session:'linked-lease'}
      doc={...doc,file_id:'linked-file',path:draft.path,content:draft.content}
      return snapshot()
    }
    return api(request)
  })
  await start();await open();await wrapper!.get('.file-actions summary').trigger('click');await button('Read preview').trigger('click');await flushPromises()
  wrapper!.getComponent(MobilePreview).vm.$emit('link','dir/%E4%B8%AD%E6%96%87.md');await flushPromises();await button('Open').trigger('click');await flushPromises()
  expect(host.mobileRequest.mock.calls.find(([r])=>r.kind==='read_path')?.[0]).toEqual({kind:'read_path',path:'dir/中文.md'})
  expect(wrapper!.get('.titlebar .file-name').text()).toBe('中文.md')
  expect(wrapper!.get('.cm-editor').text()).toContain('linked original')
})

it('imports the selected original image into the real editor at its raw cursor and keeps undo', async () => {
  doc.hash = draft.base_hash = await contentHash(doc.content)
  await start(); await open()
  const original = doc.content, view = EditorView.findFromDOM(wrapper!.get('.cm-editor').element as HTMLElement)!
  view.dispatch({ selection: { anchor: view.state.doc.length } })
  await wrapper!.get('.file-actions summary').trigger('click'); await button('Add image').trigger('click')
  const input = wrapper!.get('input[type="file"]')
  Object.defineProperty(input.element,'files',{ value:[new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 112])],'chosen.png',{ type:'image/png' })],configurable:true })
  await input.trigger('change')
  await vi.waitFor(() => expect(draft.content).toBe(original + `![](${imagePath})`))
  await flushPromises()
  expect(host.mobileRequest.mock.calls.find(([r])=>r.kind==='prepare_image')?.[0]).toMatchObject({ from:original.length,to:original.length,content_base64:'iVBORw0KGgpw' })
  expect(doc.content).toBe(original)
  expect(wrapper!.get('.save-status').text()).toBe('Draft kept on this device')
  await button('Undo').trigger('click'); await flushPromises()
  expect(wrapper!.emitted('error')).toBeUndefined()
  expect(view.state.doc.toString()).toBe(original.replace(/\r\n/g,'\n'))
})

it('unlocks the editor after reviewing and cancelling an earlier image import', async () => {
  doc.hash = draft.base_hash = await contentHash(doc.content)
  await start(); await open()
  const original = draft.content
  const hash = '1cd153041b3d879295c47092b98f7458eb01d021db67f47e8d7f76d93d8b8ff5'
  const path = `attachments/1c/${hash}.png`
  image = {
    operation_id: 'prior-import', draft_id: draft.id, path: draft.path, generation: draft.generation,
    asset_path: path, reference: path, hash, size: 9, content_before: original,
    content_after: original + `![](${path})`, state: 'prepared', error: null,
  }
  await wrapper!.get('.file-actions summary').trigger('click')
  await button('Add image').trigger('click')
  const input = wrapper!.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', {
    value: [new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 112])], 'new.png', { type: 'image/png' })],
  })
  await input.trigger('change')
  await vi.waitFor(() => expect(wrapper!.text()).toContain('PENDING_IMAGE_REQUIRES_REVIEW'))
  expect(button('Add image').attributes('disabled')).toBeDefined()
  expect(wrapper!.text()).not.toContain('Cancel original intent')
  await button('Check original result').trigger('click'); await flushPromises()
  expect(wrapper!.text()).toContain('prior-import')
  expect(wrapper!.text()).toContain(path)
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'cancel_image')).toBe(false)
  await button('Cancel original intent').trigger('click'); await flushPromises()
  expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => ['cancel_image', 'apply_image'].includes(r.kind)))
    .toEqual([{ kind: 'cancel_image', operation_id: 'prior-import' }])
  await vi.waitFor(() => expect(button('Add image').attributes('disabled')).toBeUndefined())
  expect(draft.content).toBe(original)
  expect(doc.content).toBe(original)
})

it('checks and discards only the local draft while leaving saved note bytes unchanged', async () => {
  await start(); await open()
  const original = doc.content
  const view = EditorView.findFromDOM(wrapper!.get('.cm-editor').element as HTMLElement)!
  view.dispatch({ changes: { from: view.state.doc.length, insert: ' unfinished' } }); await flushPromises()
  await wrapper!.get('.file-actions summary').trigger('click'); await button('Discard draft').trigger('click')
  const confirm = wrapper!.get('.mobile-dialog').findAll('button').find(b => b.text() === 'Discard draft')!
  await confirm.trigger('click'); await flushPromises()
  expect(wrapper!.find('.cm-editor').exists()).toBe(false); expect(doc.content).toBe(original)
  const actions = host.mobileRequest.mock.calls.map(([r]) => r.kind)
  expect(actions.indexOf('draft_status')).toBeLessThan(actions.indexOf('discard_draft'))
  expect(actions.includes('apply_save')).toBe(false)
})

async function openBoard() {
  const openingPrepared = pending && !wrapper!.findComponent({ name: 'MobileCanvas' }).exists()
  await wrapper!.get('.tree-node[aria-label="board.canvas"]').trigger('click')
  await flushPromises()
  if (openingPrepared) await vi.waitFor(() => expect(wrapper!.findComponent({ name: 'MobileCanvas' }).exists()).toBe(true))
}

function linkFixture() {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('original')
  const target = { ...doc, path: 'Notes/target.md', file_id: 'linked', content: 'on disk', hash: 'b'.repeat(64) }
  const view = { ...snapshot(), current: clone(target), draft: { ...draft, id: 'linked-draft', edit_session: 'linked-session',
    file_id: target.file_id, path: target.path, content: target.content, base_hash: target.hash } }
  return { target, view }
}

it.each(['wrong path', 'empty id', 'folder', 'deleted', 'bad hash', 'bad revision', 'bad content',
  'moved', 'wrong id', 'new revision', 'other hash', 'changed content', 'missing current', 'read error',
  'clean path', 'clean base', 'clean content', 'dirty recovery', 'self'])(
  'binds Canvas reference review to both native reads (%s)', async scenario => {
    const { target, view } = linkFixture()
    if (scenario === 'self') Object.assign(target, doc)
    const path = target.path
    const badRead: Record<string, object> = {
      'wrong path': { path: 'foreign.md' }, 'empty id': { file_id: ' ' }, folder: { is_folder: true },
      deleted: { deleted: true }, 'bad hash': { hash: '' }, 'bad revision': { revision: -1 }, 'bad content': { content: null },
    }
    if (badRead[scenario]) Object.assign(target, badRead[scenario])
    if (scenario === 'moved') view.current.path = 'other.md'
    if (scenario === 'wrong id') view.current.file_id = 'other'
    if (scenario === 'new revision') view.current.revision++
    if (scenario === 'other hash') view.current.hash = 'c'.repeat(64)
    if (scenario === 'changed content') view.current.content = 'foreign'
    if (scenario === 'missing current') Object.assign(view, { current: null })
    if (scenario === 'read error') view.current_error = 'FILE_NOT_FOUND'
    if (scenario === 'clean path') view.draft.path = 'elsewhere.md'
    if (scenario === 'clean base') view.draft.base_hash = 'c'.repeat(64)
    if (scenario === 'clean content') view.draft.content = 'foreign'
    if (scenario === 'dirty recovery') Object.assign(view.draft, {
      generation: 2, content: 'recovered edits', path: 'before.md', base_hash: 'c'.repeat(64),
    })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'read_path') return target
      if (request.kind === 'open_note' && request.file_id === 'linked') return view
      return api(request)
    })
    await start(); await openBoard()
    await (await selectBoardText()).setValue('keep this')
    const editor = wrapper!.getComponent({ name: 'MobileCanvas' })
    editor.vm.$emit('link', path); await flushPromises()
    await button('Open').trigger('click'); await flushPromises()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(
      badRead[scenario] || scenario === 'self' ? 1 : 2)
    if (scenario === 'dirty recovery') {
      expect(wrapper!.get('.cm-editor').text()).toContain('recovered edits')
      return
    }
    if (scenario === 'self') expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
    else {
      expect(wrapper!.get('.mobile-dialog [role="alert"]').text()).toContain('Current input was kept')
      await wrapper!.get('.mobile-dialog .quiet').trigger('click'); await flushPromises()
    }
    expect(wrapper!.get('.titlebar .file-name').text()).toBe('board.canvas')
    expect(editor.props('modelValue')).toContain('keep this')
    await button('Undo').trigger('click'); await flushPromises()
    expect(editor.props('modelValue')).toBe(board('original'))
  },
)

it.each(['edit', 'late input', 'reopen', 'replace read', 'replace checkout', 'replace failed checkout', 'late checkout'])(
  'retires an obsolete Canvas reference review (%s)', async scenario => {
    const { target, view } = linkFixture()
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'read_path') {
        if (!scenario.endsWith('checkout')) await gate
        return target
      }
      if (request.kind === 'open_note' && request.file_id === target.file_id) {
        await gate
        if (scenario === 'replace failed checkout') throw Error('FILE_NOT_FOUND')
        return view
      }
      return api(request)
    })
    await start(); await openBoard()
    const editor = wrapper!.getComponent({ name: 'MobileCanvas' })
    editor.vm.$emit('link', target.path); await flushPromises()
    if (scenario === 'edit') editor.vm.$emit('update:modelValue', board('changed'))
    const confirm = button('Open')
    await confirm.trigger('click'); await confirm.trigger('click'); await flushPromises()
    if (scenario.startsWith('late')) editor.vm.$emit('update:modelValue', board('changed'))
    if (scenario === 'reopen') await openBoard()
    if (scenario.startsWith('replace')) editor.vm.$emit('link', 'next.md')
    finish(); await flushPromises()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'read_path')).toHaveLength(scenario === 'edit' ? 0 : 1)
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note' && r.file_id === target.file_id))
      .toHaveLength(scenario.endsWith('checkout') ? 1 : 0)
    expect(wrapper!.get('.titlebar .file-name').text()).toBe('board.canvas')
    if (scenario === 'reopen') expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
    else if (scenario.startsWith('replace')) {
      expect(wrapper!.get('.mobile-dialog pre').text()).toBe('next.md')
      expect(wrapper!.find('.mobile-dialog [role="alert"]').exists()).toBe(false)
    } else {
      expect(editor.props('modelValue')).toBe(board('changed'))
      expect(wrapper!.get('.mobile-dialog [role="alert"]').text()).toContain('Current input was kept')
    }
  },
)

async function selectBoardText() {
  await wrapper!.get('[data-node-id="a"]').trigger('keydown', { key: 'Enter' })
  return wrapper!.get<HTMLTextAreaElement>('.canvas-properties textarea')
}

function board(text: string) {
  return JSON.stringify({
    nodes: [{ id: 'a', type: 'text', x: 0, y: 0, width: 150, height: 100, text, vendor: { label: text } }],
    edges: [], vendorRoot: [text],
  })
}

function pendingBoardImage(id: string): ImageIntent {
  const after = JSON.parse(draft.content)
  after.nodes.push({ id: 'image-' + id, type: 'file', file: imagePath, x: 10, y: 20, width: 320, height: 240 })
  return {
    operation_id: id, draft_id: draft.id, path: draft.path, generation: draft.generation,
    asset_path: imagePath, reference: imagePath, hash: imageHash, size: 9, state: 'prepared', error: null,
    content_before: draft.content, content_after: JSON.stringify(after),
  }
}

function prepareBoardSave(id: string) {
  draft = { ...draft, generation: 1, content: board(id) }
  pending = {
    operation_id: id, draft_id: draft.id, file_id: draft.file_id, generation: draft.generation,
    path: draft.path, expected: draft.base_hash, content: draft.content, state: 'prepared', error: null,
  }
}

for (const entry of ['cold start', 'reopen']) {
  it.each(['image', 'mutation', 'unknown image', 'unknown mutation'])(
    `rejects ambiguous Canvas save review from the file tree on ${entry} (%s)`, async mode => {
      doc.path = draft.path = 'board.canvas'
      doc.content = board('saved')
      doc.hash = draft.base_hash = await contentHash(doc.content)
      prepareBoardSave('tree-save')
      const app = await start()
      if (entry === 'reopen') {
        await openBoard()
        await (await selectBoardText()).setValue('later edit')
      }
      const previous = app.findComponent({ name: 'MobileCanvas' })
      let disputed = true
      host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
        if (r.kind !== 'open_note') return api(r)
        draft.edit_session = disputed ? 'disputed' : 'verified'
        const view = snapshot()
        if (!disputed) return view
        if (mode === 'image') view.pending_image = pendingBoardImage('image-review')
        if (mode === 'mutation') view.pending_mutation = { kind: 'delete', operation_id: 'delete-review',
          file_id: doc.file_id, path: doc.path, expected: doc.hash, destination: '', state: 'prepared', error: null }
        if (mode === 'unknown image') delete view.pending_image
        if (mode === 'unknown mutation') Reflect.deleteProperty(view, 'pending_mutation')
        return view
      })
      const row = app.get('.tree-node[aria-label="board.canvas"]')
      await row.trigger('click')
      await vi.waitFor(() => expect(app.text()).toContain('MOBILE_SAVE_NOT_CONFIRMED'))
      expect(app.text()).not.toContain('image-review')
      if (entry === 'reopen') {
        expect(app.getComponent({ name: 'MobileCanvas' }).element).toBe(previous.element)
        expect(JSON.parse(draft.content).nodes[0].text).toBe('later edit')
        expect(button('Retry original content').attributes('disabled')).toBeDefined()
        expect(button('Cancel original intent').attributes('disabled')).toBeDefined()
      } else {
        expect(app.find('.editor-page').exists()).toBe(false)
        expect(app.text()).not.toContain('tree-save')
      }
      disputed = false
      await row.trigger('click')
      await vi.waitFor(() => expect(button('Retry original content').attributes('disabled')).toBeUndefined())
      expect(button('Cancel original intent').attributes('disabled')).toBeUndefined()
      expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
      expect(app.get('details pre').text()).toBe(pending!.content)
      expect(app.text()).toContain('tree-save')
      expect(host.mobileRequest.mock.calls.some(([r]) => /_(save|image|mutation)$/.test(r.kind))).toBe(false)
    },
  )
}

for (const entry of ['cold start', 'switch']) {
  it.each(['same', 'moved', 'missing', 'replacement', 'bad digest', 'read failure', 'both versions'])(
    `verifies pending Canvas saves opened from the file tree after ${entry} (%s)`, async mode => {
      const other = snapshot()
      doc = { ...doc, file_id: 'board-id', path: 'board.canvas', content: board('saved') }
      doc.hash = await contentHash(doc.content)
      draft = { ...draft, id: 'board-draft', file_id: doc.file_id, path: doc.path, base_hash: doc.hash, edit_session: 'board-lease' }
      prepareBoardSave('tree-save')
      const frozen = clone(pending!)
      draft = { ...draft, generation: draft.generation + 1, content: board('later input') }
      const original = snapshot()
      const disputed = board('unverified version')
      host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
        if (r.kind === 'list_notes') return { items: [other.current, clone(doc)], total: 2, directories: [], unsearched_large_notes: 0 }
        if (r.kind !== 'open_note') return api(r)
        if (r.file_id === other.draft.file_id) return other
        const view = snapshot()
        if (mode === 'moved') view.current!.path = 'moved.canvas'
        if (mode === 'missing') { view.current = null; view.current_error = 'FILE_NOT_FOUND' }
        if (mode === 'replacement') view.current!.file_id = 'different-file'
        if (mode === 'bad digest') view.current!.content = disputed
        if (mode === 'read failure') { view.current = null; view.current_error = 'FILESYSTEM_ERROR' }
        if (mode === 'both versions') view.current_error = 'FILE_NOT_FOUND'
        return view
      })
      const app = await start()
      if (entry === 'switch') {
        await open()
        expect(app.find('.cm-editor').exists()).toBe(true)
      }
      await openBoard()
      await vi.waitFor(() => expect(app.text()).toContain(frozen.operation_id))
      const check = !['same', 'moved', 'missing'].includes(mode)
      expect(button('Retry original content').attributes('disabled') !== undefined).toBe(mode !== 'same')
      expect(button('Cancel original intent').attributes('disabled') !== undefined).toBe(check)
      const retained = () => {
        expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
        expect(app.get('details pre').text()).toBe(frozen.content)
        expect(app.text()).not.toContain(disputed)
      }
      retained()
      if (check) {
        await button('Check original result').trigger('click')
        await vi.waitFor(() => expect(button('Retry original content').attributes('disabled')).toBeUndefined())
        expect(button('Cancel original intent').attributes('disabled')).toBeUndefined()
        retained()
      }
      expect(snapshot()).toEqual(original)
      expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.endsWith('_save') || r.kind === 'persist_draft')).toBe(false)
    },
  )
}

it.each(['foreign file', 'foreign save', 'future save', 'saved already', 'changed payload', 'wrong base', 'terminal save'])(
  'preserves the current Canvas on an invalid regular checkout (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('original')
    const other = { ...doc, file_id: 'file-b', path: 'other.canvas', content: board('other') }
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_notes') return { items: [clone(doc), other], total: 2, directories: [], unsearched_large_notes: 0 }
      if (request.kind !== 'open_note' || request.file_id !== other.file_id) return api(request)
      const target = { ...draft, file_id: other.file_id, path: other.path, id: 'draft-b', generation: 1, content: other.content }
      const save: SaveIntent = { operation_id: 'wrong-save', draft_id: target.id, file_id: target.file_id,
        path: target.path, generation: 1, expected: target.base_hash, content: target.content, state: 'prepared', error: null }
      if (scenario === 'foreign file') target.file_id = 'file-c'
      if (scenario === 'foreign save') save.draft_id = 'draft-c'
      if (scenario === 'future save') save.generation++
      if (scenario === 'saved already') target.saved_generation = 1
      if (scenario === 'changed payload') save.content = board('unrelated')
      if (scenario === 'wrong base') save.expected = 'b'.repeat(64)
      if (scenario === 'terminal save') save.state = 'committed'
      return { ...snapshot(), draft: target, current: other, pending_save: scenario === 'foreign file' ? null : save }
    })
    await start(); await openBoard()
    await (await selectBoardText()).setValue('keep my input')
    await wrapper!.get('.tree-node[aria-label="other.canvas"]').trigger('click'); await flushPromises()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(2)
    expect(wrapper!.get<HTMLTextAreaElement>('.canvas-properties textarea').element.value).toBe('keep my input')
    expect(wrapper!.text()).not.toContain('wrong-save')
    await button('Undo').trigger('click'); await flushPromises()
    expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('original'))
  },
)

it.each(['clean', 'later edit', 'failed refresh', 'late checkout', 'foreign current', 'different draft', 'foreign mutation', 'missing file'])(
  'requires a fresh choice when first save binds a recovery row to a file (%s)', async scenario => {
    const path = 'New/手写.canvas'
    const saved = board('first')
    const later = board('later input')
    const dirty = scenario !== 'clean'
    doc = { ...doc, file_id: 'first-file', path, content: saved, hash: await contentHash(saved) }
    draft = { ...draft, file_id: null, path, base_hash: '', generation: dirty ? 2 : 1, saved_generation: 0,
      content: dirty ? later : saved }
    pending = { operation_id: 'first-save', draft_id: draft.id, file_id: null, path, expected: '',
      generation: 1, content: saved, state: 'prepared', error: null }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let checkouts = 0
    let failed = false
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_drafts' && checkouts && scenario === 'failed refresh' && !failed) {
        failed = true
        throw Error('DATABASE_ERROR')
      }
      if (request.kind !== 'open_draft') return api(request)
      // The native checkout observes the first save before returning the draft.
      checkouts++
      draft = { ...draft, edit_session: 'session-' + checkouts, file_id: doc.file_id, saved_generation: 1, base_hash: doc.hash }
      pending = null
      const view = snapshot()
      if (checkouts === 1) await gate
      else if (scenario === 'foreign current') view.current = { ...doc, file_id: 'unrelated' }
      else if (scenario === 'different draft') view.draft.id = 'same-path-other-id'
      else if (scenario === 'foreign mutation') view.pending_mutation = {
        operation_id: 'unrelated', file_id: 'other-file', kind: 'delete', path,
        destination: '', expected: doc.hash, state: 'prepared', error: null,
      }
      else if (scenario === 'missing file') { view.current = null; view.current_error = 'FILE_NOT_FOUND' }
      return view
    })
    const app = await start()
    await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    const oldRow = app.get('.notes-page .note-row')
    const startAt = host.mobileRequest.mock.calls.length
    const refresh = async () => { await button('Refresh').trigger('click'); await flushPromises() }
    await oldRow.trigger('click'); await flushPromises()
    expect(checkouts).toBe(1)
    if (scenario === 'late checkout') await refresh()
    release(); await flushPromises()
    expect(app.find('.editor-page').exists()).toBe(false)
    if (scenario !== 'late checkout') {
      await oldRow.trigger('click'); await flushPromises()
      expect(checkouts).toBe(1)
      expect(app.find('.notes-page .note-row').exists()).toBe(false)
      expect(app.get('.notes-page [role="alert"]').text()).toContain('Refresh')
      if (scenario === 'clean') {
        await switchCanvasLanguage('zh-CN')
        expect(app.get('.notes-page [role="alert"]').text()).toContain('刷新')
        await switchCanvasLanguage('en')
      }
      await refresh()
      if (scenario === 'failed refresh') {
        expect(failed).toBe(true)
        expect(app.find('.notes-page .note-row').exists()).toBe(false)
        await refresh()
      }
    }
    await oldRow.trigger('click'); await flushPromises()
    expect(checkouts).toBe(1)
    expect(app.find('.editor-page').exists()).toBe(false)
    expect(app.find('.notes-page [role="alert"]').exists()).toBe(false)
    if (dirty) {
      await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
      if (scenario === 'different draft' || scenario === 'foreign mutation') {
        expect(app.find('.editor-page').exists()).toBe(false)
        expect(app.get('.notes-page [role="alert"]').text()).toContain('Refresh')
      } else {
        expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(later)
        expect(app.text()).not.toContain('first-save')
        if (scenario === 'foreign current' || scenario === 'missing file') {
          expect(app.get('.save-target-feedback').text()).toContain('no longer available')
          expect(button('Save').attributes('disabled')).toBeDefined()
          await button('Save').trigger('click')
        }
      }
    } else expect(app.find('.notes-page .note-row').exists()).toBe(false)
    const actions = host.mobileRequest.mock.calls.slice(startAt).map(([r]) => r).filter(r => !r.kind.startsWith('list_'))
    expect(actions).toEqual(Array.from({ length: dirty ? 2 : 1 }, () => ({ kind: 'open_draft', draft_id: draft.id })))
    expect(doc.content).toBe(saved)
    expect(draft.content).toBe(dirty ? later : saved)
  },
)

it.each(['wrong draft', 'wrong file', 'wrong path', 'older draft', 'late refresh', 'later typing'])(
  'binds a regular checkout to one visible draft row (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('selected')
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind !== 'open_draft') return api(request)
      const view = snapshot()
      if (scenario === 'wrong draft') view.draft.id = 'another'
      if (scenario === 'wrong file') view.draft.file_id = 'another'
      if (scenario === 'wrong path') view.draft.path = 'another.canvas'
      if (scenario === 'older draft') view.draft.generation = 0
      if (scenario === 'later typing') { view.draft.generation++; view.draft.content = board('later') }
      if (!['later typing', 'late refresh'].includes(scenario)) view.pending_save = null
      await gate
      return view
    })
    await start()
    await wrapper!.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    const row = wrapper!.get('.notes-page .note-row')
    await row.trigger('click'); await flushPromises()
    await row.trigger('click'); await flushPromises()
    if (scenario === 'late refresh') { await button('Refresh').trigger('click'); await flushPromises() }
    finish(); await flushPromises()
    if (scenario === 'late refresh') { await row.trigger('click'); await flushPromises() }
    const requests = host.mobileRequest.mock.calls.map(([r]) => r)
    expect(requests.filter(r => r.kind === 'open_draft')).toEqual([{ kind: 'open_draft', draft_id: draft.id }])
    expect(requests.some(r => /^(prepare|apply|cancel|persist)_/.test(r.kind))).toBe(false)
    if (scenario === 'later typing') {
      await vi.waitFor(() => expect(wrapper!.find('.editor-page').exists()).toBe(true))
      expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('later'))
      expect(wrapper!.text()).toContain('selected')
    } else {
      expect(wrapper!.find('.editor-page').exists()).toBe(false)
      expect(wrapper!.find('.notes-page').exists()).toBe(true)
    }
  },
)

it.each(['create', 'copy'])('keeps Canvas input and undo after a mismatched fresh draft response (%s)', async action => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('original')
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind !== 'create_draft') return api(request)
    return { ...snapshot(), current: null, draft: { ...draft, id: 'new', file_id: null, path: request.path,
      edit_session: 'new-session', generation: 1, base_hash: '', content: 'unrelated' } }
  })
  await start(); await openBoard()
  await (await selectBoardText()).setValue('retained')
  if (action === 'create') await wrapper!.get('.mobile-files button[aria-label="New note"]').trigger('click')
  else {
    await wrapper!.get('.file-actions summary').trigger('click')
    await button('Keep as a new note').trigger('click')
  }
  await wrapper!.get('.mobile-dialog input').setValue(' Folder//./target ')
  await wrapper!.get('.mobile-dialog form').trigger('submit'); await flushPromises()
  expect(wrapper!.get('.mobile-dialog [role="alert"]').text()).toContain('Current input was kept')
  const requests = host.mobileRequest.mock.calls.map(([r]) => r)
  expect(requests.filter(r => r.kind === 'create_draft')).toEqual([action === 'create'
    ? { kind: 'create_draft', path: 'Folder/target.md' }
    : { kind: 'create_draft', path: 'Folder/target.canvas', content: draft.content }])
  expect(requests.some(r => /^(prepare|apply|cancel)_/.test(r.kind))).toBe(false)
  await wrapper!.get('.mobile-dialog button[type="button"].quiet').trigger('click'); await flushPromises()
  expect(wrapper!.get<HTMLTextAreaElement>('.canvas-properties textarea').element.value).toBe('retained')
  await button('Undo').trigger('click'); await flushPromises()
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('original'))
})

for (const action of ['create', 'copy']) {
  it.each(['reopen', 'edit', 'undo', 'late input', 'replaced during flush', 'replaced after send'])(
    action + ' rejects a stale Canvas draft path review (%s)', async scenario => {
      doc.path = draft.path = 'board.canvas'
      doc.content = draft.content = board('original')
      let finish!: () => void
      const gate = new Promise<void>(resolve => { finish = resolve })
      host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
        if (request.kind === 'persist_draft' && scenario === 'replaced during flush') await gate
        if (request.kind === 'create_draft') {
          await gate
          return { ...snapshot(), current: null, draft: { ...draft, id: 'new', file_id: null, path: request.path,
            edit_session: 'new-session', generation: 1, base_hash: '', content: request.content ?? '' } }
        }
        return api(request)
      })
      await start(); await openBoard()
      const editor = wrapper!.getComponent({ name: 'MobileCanvas' })
      if (scenario === 'replaced during flush') editor.vm.$emit('update:modelValue', board('unflushed'))
      if (action === 'create') await wrapper!.get('.mobile-files button[aria-label="New note"]').trigger('click')
      else await button('Keep as a new note').trigger('click')
      await wrapper!.get('.mobile-dialog input').setValue('target')
      const form = wrapper!.get('.mobile-dialog form')
      if (scenario === 'reopen') await openBoard()
      if (scenario === 'edit' || scenario === 'undo') editor.vm.$emit('update:modelValue', board('changed'))
      if (scenario === 'undo') editor.vm.$emit('update:modelValue', board('original'))
      await form.trigger('submit'); await flushPromises()
      if (scenario === 'late input') editor.vm.$emit('update:modelValue', board('changed'))
      if (scenario.startsWith('replaced')) editor.vm.$emit('link', 'nested/other.md')
      finish(); await flushPromises()
      const sends = host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'create_draft')
      expect(sends).toHaveLength(['late input', 'replaced after send'].includes(scenario) ? 1 : 0)
      expect(wrapper!.get('.titlebar .file-name').text()).toBe('board.canvas')
      const text = scenario === 'edit' || scenario === 'late input' ? 'changed'
        : scenario === 'replaced during flush' ? 'unflushed' : 'original'
      expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board(text))
      if (scenario === 'reopen') expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
      else if (scenario.startsWith('replaced')) expect(wrapper!.get('.mobile-dialog').text()).toContain('nested/other.md')
      else expect(wrapper!.get('.mobile-dialog [role="alert"]').text()).toContain('Current input was kept')
    },
  )
}

async function startBoardSwitch(review: 'image' | 'save' | null) {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('first')
  if (review) doc.hash = draft.base_hash = await contentHash(doc.content)
  if (review === 'image') image = pendingBoardImage('first-image')
  if (review === 'save') prepareBoardSave('first-save')
  const other = { ...doc, file_id: 'file-b', path: 'other.canvas', content: board('second') }
  let finish!: (success: boolean) => void
  const gate = new Promise<boolean>(resolve => { finish = resolve })
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'list_notes') return { items: [clone(doc), other], total: 2, directories: [], unsearched_large_notes: 0 }
    if (request.kind === 'cancel_save') {
      const result = { ...pending!, state: 'cancelled' }
      pending = null
      return result
    }
    if (request.kind === 'open_note' && request.file_id === other.file_id) {
      if (!await gate) throw Error('FILE_NOT_FOUND')
      doc = other
      draft = { ...draft, id: 'draft-b', file_id: other.file_id, path: other.path, content: other.content, edit_session: 'lease-b' }
      if (review) doc.hash = draft.base_hash = createHash('sha256').update(doc.content).digest('hex')
      image = review === 'image' ? pendingBoardImage('second-image') : null
      if (review === 'save') prepareBoardSave('second-save')
      return snapshot()
    }
    return api(request)
  })
  await start(); await openBoard()
  const switchToOther = async () => {
    await wrapper!.get('.tree-node[aria-label="other.canvas"]').trigger('click')
    await flushPromises()
  }
  return { switchToOther, finish }
}

it.each(['pointercancel', 'lostpointercapture', 'pointerup'])(
  'keeps the current Canvas pointer when the old document receives a late %s', async event => {
    const { switchToOther, finish } = await startBoardSwitch(null)
    const old = wrapper!.get('.canvas-viewport')
    const first = { button: 0, pointerId: 1, clientX: 10, clientY: 10 }
    await wrapper!.get('[data-node="a"]').trigger('pointerdown', first)
    await old.trigger('pointermove', { ...first, clientX: 95 })
    await switchToOther()
    finish(true)
    await flushPromises()
    const viewport = wrapper!.get('.canvas-viewport')
    expect(viewport.element).not.toBe(old.element)
    expect(draft.content).toBe(board('second'))
    host.mobileRequest.mockClear()
    const second = { ...first, pointerId: 2 }
    await wrapper!.get('[data-node="a"]').trigger('pointerdown', second)
    await viewport.trigger('pointermove', { ...second, clientX: 40 })
    await old.trigger(event, first)
    await viewport.trigger(event, first)
    await viewport.trigger('pointerup', { ...second, clientX: 40 })
    const expected = JSON.parse(board('second'))
    expected.nodes[0].x = 30
    const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
    expect(JSON.parse(canvas.props('modelValue'))).toEqual(expected)
    expect(canvas.emitted('update:modelValue')).toHaveLength(1)
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
    finally { visibility.mockRestore() }
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind === 'persist_draft')).toEqual([
      { kind: 'persist_draft', draft_id: 'draft-b', edit_session: 'lease-b', generation: 1, content: draft.content },
    ])
    expect(JSON.parse(draft.content)).toEqual(expected)
    expect(doc.content).toBe(board('second'))
  },
)

it('persists only the next completed Canvas drag after pointer capture is denied', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('first')
  const before = clone(draft)
  await start()
  await openBoard()
  host.mobileRequest.mockClear()
  const viewport = wrapper!.get('.canvas-viewport')
  Object.assign(viewport.element, { setPointerCapture() {}, hasPointerCapture: (id: number) => id !== 1 })
  const first = { button: 0, pointerId: 1, clientX: 10, clientY: 10 }
  const second = { ...first, pointerId: 2 }
  await wrapper!.get('[data-node="a"]').trigger('pointerdown', first)
  await viewport.trigger('pointermove', { ...first, clientX: 95 })
  await wrapper!.get('[data-node="a"]').trigger('pointerdown', second)
  await viewport.trigger('pointermove', { ...second, clientX: 40 })
  await viewport.trigger('pointerup', second)
  await viewport.trigger('pointerup', first)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
  finally { visibility.mockRestore() }
  const expected = JSON.parse(before.content)
  expected.nodes[0].x = 30
  expect(JSON.parse(draft.content)).toEqual(expected)
  expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind === 'persist_draft')).toEqual([
    { kind: 'persist_draft', draft_id: before.id, edit_session: before.edit_session, generation: before.generation + 1, content: draft.content },
  ])
  expect(doc.content).toBe(before.content)
})

it.each(['confirmed', 'no edit', 'storage full'])('flushes only confirmed Canvas repair text before suspension (%s)', async mode => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = '{\r\n"nodes":BROKEN,\n"edges":[]\r\n}'
  const before = clone(draft)
  const confirmed = mode === 'no edit' ? before.content : before.content.replace('BROKEN', 'pending')
  const repaired = confirmed.replace(/pending|BROKEN/, '[]')
  await start(); await openBoard()
  await button('Review original JSON').trigger('click')
  const old = wrapper!.get<HTMLTextAreaElement>('.repair textarea')
  host.mobileRequest.mockClear()
  const writes = () => host.mobileRequest.mock.calls.map(([r]) => r).filter(r => /^(persist|prepare|apply|discard)_/.test(r.kind))
  const generation = mode === 'no edit' ? 0 : 1
  const receipt = (generation: number, content: string) => ({
    kind: 'persist_draft', draft_id: before.id, edit_session: before.edit_session, generation, content,
  })
  // happy-dom needs the LF values that a WebView textarea exposes.
  if (generation) await old.setValue(confirmed.replaceAll('\r\n', '\n'))
  await old.trigger('compositionstart')
  await old.setValue('{preview')
  if (mode === 'storage full') host.mobileRequest.mockRejectedValueOnce(Error('QUOTA_EXCEEDED'))
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    old.element.value = '{late'
    old.element.dispatchEvent(new Event('compositionend', { bubbles: true }))
    old.element.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    const initial = generation ? [receipt(generation, confirmed)] : []
    expect(writes()).toEqual(initial)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    if (mode === 'storage full') {
      expect(draft).toEqual(before)
      expect(wrapper!.text()).toContain('Storage is full')
      expect(wrapper!.get<HTMLTextAreaElement>('.repair textarea').element.value).toBe(confirmed.replaceAll('\r\n', '\n'))
      expect(writes()).toEqual(initial)
      await button('Keep draft again').trigger('click'); await flushPromises()
      initial.push(receipt(generation, confirmed))
    }
    expect(writes()).toEqual(initial)
    expect(draft.content).toBe(confirmed)
    await wrapper!.get('.repair textarea').setValue(repaired.replaceAll('\r\n', '\n'))
    await wrapper!.get('.repair button').trigger('click')
    expect(wrapper!.find('.canvas-viewport').exists()).toBe(true)
    const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
    await button('Undo').trigger('click')
    expect(canvas.props('modelValue')).toBe(repaired)
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(writes()).toEqual([...initial, receipt(generation + 1, repaired)])
    expect(doc.content).toBe(before.content)
  } finally { visibility.mockRestore() }
})

it.each(['before render', 'resumed', 'late end', 'lost reply', 'storage full', 'undo'])(
  'protects confirmed Canvas input across suspension after composition ended (%s)', async stage => {
    doc.path = draft.path = 'board.canvas'
    const original = board('original')
    doc.content = draft.content = original
    const app = await start()
    await openBoard()
    const old = await selectBoardText()
    const canvas = app.getComponent({ name: 'MobileCanvas' })
    const writes: MobileRequest[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'persist_draft' || r.kind.endsWith('_save')) writes.push(r)
      if (r.kind === 'persist_draft' && writes.length === 1) {
        await gate
        if (stage === 'storage full') throw Error('DISK_FULL')
        if (stage === 'lost reply') { await api(r); throw Error('MOBILE_HOST_INTERRUPTED') }
      }
      return api(r)
    })
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    const show = (value: 'visible' | 'hidden') => {
      visibility.mockReturnValue(value)
      document.dispatchEvent(new Event('visibilitychange'))
    }
    try {
      await old.trigger('compositionstart')
      await old.setValue('第一段')
      await old.trigger('compositionend')
      const first = canvas.props('modelValue')
      expect(JSON.parse(first).nodes[0].text).toBe('第一段')
      show('hidden')
      if (stage === 'before render') {
        old.element.value = 'late input'
        old.element.dispatchEvent(new Event('input', { bubbles: true }))
      }
      await flushPromises()
      expect(writes).toHaveLength(1)
      expect(canvas.props('modelValue')).toBe(first)
      show('visible')
      const current = app.get<HTMLTextAreaElement>('.canvas-properties textarea')
      await current.trigger('compositionstart')
      await current.setValue('第二段 \u{1F600}')
      if (stage === 'late end') {
        old.element.value = 'late end'
        await old.trigger('compositionend')
        expect(canvas.props('modelValue')).toBe(first)
      }
      await current.trigger('compositionend')
      const second = canvas.props('modelValue')
      expect(JSON.parse(second).nodes[0].text).toBe('第二段 \u{1F600}')
      if (stage === 'resumed') await old.setValue('stale')
      if (stage === 'undo') await button('Undo').trigger('click')
      const expected = stage === 'undo' ? first : second
      expect(canvas.props('modelValue')).toBe(expected)
      show('hidden'); show('hidden')
      release(); await flushPromises()
      const owner = { kind: 'persist_draft', draft_id: draft.id, edit_session: draft.edit_session }
      expect(writes).toEqual([{ ...owner, content: first, generation: 1 },
        { ...owner, content: expected, generation: stage === 'undo' ? 3 : 2 }])
      expect(draft.content).toBe(expected)
      expect(canvas.props('modelValue')).toBe(expected)
      expect(doc.content).toBe(original)
    } finally { release(); visibility.mockRestore() }
  },
)

it.each(['discard', 'fix', 'undo'])('guards a newer invalid Canvas width across draft recovery and %s', async action => {
  doc.path = draft.path = 'board.canvas'
  const text = '一\r\n二\n三\r四'
  const original = board(text)
  doc.content = draft.content = original
  const app = await start()
  await openBoard()
  const field = await selectBoardText()
  const width = () => app.get<HTMLInputElement>('input[aria-label="width"]')
  const canvas = app.getComponent({ name: 'MobileCanvas' })
  const discard = () => button('Discard unapplied property values')
  host.mobileRequest.mockClear()
  await field.setValue('一\n二改\n三\n四')
  const confirmed = canvas.props('modelValue')
  const expected = JSON.parse(original)
  expected.nodes[0].text = text.replace('二', '二改')
  expect(JSON.parse(confirmed)).toEqual(expected)
  await width().setValue('')
  const old = discard()
  await width().setValue('0')
  await old.trigger('click')
  expect(width().element.value).toBe('0')
  expect(button('Save').attributes('disabled')).toBeDefined()
  const suspend = async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
    finally { visibility.mockRestore() }
    document.dispatchEvent(new Event('visibilitychange'))
  }
  await suspend()
  expect(draft.content).toBe(confirmed)
  expect(width().element.value).toBe('0')
  const stale = width()
  if (action === 'fix') await width().setValue('270')
  else if (action === 'undo') await button('Undo').trigger('click')
  else await discard().trigger('click')
  expect(width().element.value).toBe(action === 'fix' ? '270' : '150')
  const final = canvas.props('modelValue')
  if (action === 'fix') expected.nodes[0].width = 270
  expect(JSON.parse(final)).toEqual(expected)
  await button('Undo').trigger('click')
  // Fixing the width after resuming belongs to a new undo group.
  expect(canvas.props('modelValue')).toBe(action === 'fix' ? confirmed : original)
  await button('Redo').trigger('click')
  await selectBoardText()
  await stale.setValue('360')
  await suspend()
  expect(canvas.props('modelValue')).toBe(final)
  const owner = { kind: 'persist_draft', draft_id: draft.id, edit_session: draft.edit_session }
  expect(host.mobileRequest.mock.calls.map(([r]) => r)).toEqual([
    { ...owner, generation: 1, content: confirmed },
    { ...owner, generation: action === 'fix' ? 4 : 3, content: final },
  ])
  expect(doc.content).toBe(original)
})

it.each(['node', 'edge', 'two fields', 'no edit', 'storage full'])(
  'persists only confirmed suspended Canvas properties and accepts the next edit (%s)', async mode => {
    doc.path = draft.path = 'board.canvas'
    const original = JSON.parse(board('original'))
    const edge = mode === 'edge'
    if (edge) {
      original.nodes.push({ ...original.nodes[0], id: 'b', x: 210 })
      original.edges.push({ id: 'ab', fromNode: 'a', toNode: 'b', label: 'original', vendor: true })
    }
    doc.content = draft.content = JSON.stringify(original)
    const before = clone(draft)
    await start(); await openBoard()
    await selectBoardText()
    if (edge) await wrapper!.findAll('.canvas-node-list button').find(item => item.text() === 'original' && !item.attributes('data-list-node-id'))!.trigger('click')
    const control = () => wrapper!.get<HTMLInputElement | HTMLTextAreaElement>(
      edge ? 'input[aria-label="Connection label"]' : '.canvas-properties textarea',
    )
    const old = control()
    const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
    host.mobileRequest.mockClear()
    const writes = () => host.mobileRequest.mock.calls.map(([r]) => r).filter(r => /^(persist|prepare|apply|discard)_/.test(r.kind))
    const generation = mode === 'no edit' ? 0 : 1
    if (generation) await old.setValue('confirmed')
    const accepted = canvas.props('modelValue')
    await old.trigger('compositionstart')
    await old.setValue('未确认')
    await old.trigger('blur')
    if (mode === 'two fields') {
      const label = wrapper!.get('input[aria-label="Label"]')
      await label.trigger('compositionstart')
      await label.setValue('未确认标签')
    }
    expect(canvas.emitted('compositionEnd')).toBeUndefined()
    if (mode === 'storage full') host.mobileRequest.mockRejectedValueOnce(Error('QUOTA_EXCEEDED'))
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      old.element.value = 'late'
      for (const type of ['compositionend', 'input']) old.element.dispatchEvent(new Event(type, { bubbles: true }))
      await flushPromises()
      const receipt = (generation: number, content: string) => ({
        kind: 'persist_draft', draft_id: before.id, edit_session: before.edit_session, generation, content,
      })
      const expected = generation ? [receipt(generation, accepted)] : []
      expect(writes()).toEqual(expected)
      expect(canvas.props('modelValue')).toBe(accepted)
      expect(canvas.emitted('compositionEnd')).toHaveLength(1)
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
      if (mode === 'storage full') {
        expect(draft).toEqual(before)
        expect(writes()).toEqual(expected)
        await button('Keep draft again').trigger('click'); await flushPromises()
        expected.push(receipt(generation, accepted))
      }
      expect(draft.content).toBe(accepted)
      const current = control()
      expect(current.element.value).toBe(generation ? 'confirmed' : 'original')
      await current.trigger('compositionstart')
      await current.setValue('新内容')
      await old.trigger('compositionend')
      expect(canvas.props('modelValue')).toBe(accepted)
      await current.trigger('compositionend')
      const result = canvas.props('modelValue')
      if (edge) original.edges[0].label = '新内容'
      else original.nodes[0].text = '新内容'
      expect(JSON.parse(result)).toEqual(original)
      visibility.mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
      expect(writes()).toEqual([...expected, receipt(generation + 1, result)])
      expect(draft.content).toBe(result)
      expect(doc.content).toBe(before.content)
    } finally { visibility.mockRestore() }
  },
)

it.each(['edited', 'unchanged'])('saves only the confirmed Canvas behind a suspended URL reference (%s)', async mode => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('original')
  await start(); await openBoard()
  const field = await selectBoardText()
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  host.mobileRequest.mockClear()
  const writes = () => host.mobileRequest.mock.calls.map(([r]) => r).filter(r => /^(persist|prepare|apply|discard)_/.test(r.kind))
  if (mode === 'edited') await field.setValue('confirmed')
  const accepted = canvas.props('modelValue')
  await button('URL').trigger('click')
  const old = wrapper!.get<HTMLInputElement>('.canvas-dialog input')
  const form = wrapper!.get('.canvas-dialog form')
  const url = 'https://example.org/confirmed'
  await old.setValue(url)
  await old.trigger('compositionstart')
  old.element.value = url + '/preview'
  await old.trigger('input')
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    old.element.dispatchEvent(new Event('compositionend', { bubbles: true }))
    form.element.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushPromises()
    const expected = mode === 'edited' ? [{
      kind: 'persist_draft', draft_id: draft.id, edit_session: draft.edit_session, generation: 1, content: accepted,
    }] : []
    expect(writes()).toEqual(expected)
    expect(canvas.props('modelValue')).toBe(accepted)
    expect(draft.content).toBe(accepted)
    expect(canvas.emitted('compositionEnd')).toHaveLength(1)
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(wrapper!.get<HTMLInputElement>('.canvas-dialog input').element.value).toBe(url)
    expect(writes()).toEqual(expected)
    await wrapper!.get('.canvas-dialog form').trigger('submit')
    expect(JSON.parse(canvas.props('modelValue')).nodes.at(-1)).toMatchObject({ type: 'link', url })
    expect(doc.content).toBe(board('original'))
  } finally { visibility.mockRestore() }
})

it.each(['change', 'blur'])('resumes Canvas draft writes after a URL reference %s without compositionend', async event => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('original')
  await start(); await openBoard()
  const field = await selectBoardText()
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  host.mobileRequest.mockClear()
  const writes = () => host.mobileRequest.mock.calls.map(([r]) => r).filter(r => /^(persist|prepare|apply|discard)_/.test(r.kind))
  const receipt = (generation: number, content: string) => ({
    kind: 'persist_draft', draft_id: 'draft-a', edit_session: 'lease-a', generation, content,
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await field.setValue('confirmed')
    const accepted = canvas.props('modelValue')
    await button('URL').trigger('click')
    const old = wrapper!.get<HTMLInputElement>('.canvas-dialog input')
    const url = 'https://example.org/start'
    await old.setValue(url)
    await old.trigger('compositionstart')
    old.element.value = url + '/new'
    await old.trigger('input')
    await vi.advanceTimersByTimeAsync(350)
    expect(writes()).toEqual([])
    await old.trigger(event)
    await vi.advanceTimersByTimeAsync(350)
    expect(writes()).toEqual([receipt(1, accepted)])
    expect(draft.content).toBe(accepted)
    const expected = event === 'change' ? url + '/new' : url
    expect(wrapper!.get<HTMLInputElement>('.canvas-dialog input').element.value).toBe(expected)
    expect(canvas.props('modelValue')).toBe(accepted)
    await wrapper!.get('.canvas-dialog form').trigger('submit')
    const added = canvas.props('modelValue')
    expect(JSON.parse(added).nodes.at(-1)).toMatchObject({ type: 'link', url: expected })
    await vi.advanceTimersByTimeAsync(350)
    expect(writes()).toEqual([receipt(1, accepted), receipt(2, added)])
    expect(doc.content).toBe(board('original'))
  } finally { vi.useRealTimers() }
})

it.each(['disk full', 'lost receipt', 'late success'])(
  'never replays an undone Canvas reference after overlapping draft writes (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    const original = board('original')
    doc.content = draft.content = original
    await start(); await openBoard()
    const canvas = () => wrapper!.getComponent({ name: 'MobileCanvas' })
    const writes: MobileRequest[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let recovered = false
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'open_note') draft = { ...draft, edit_session: 'lease-reopened' }
      if (r.kind === 'persist_draft') {
        writes.push(r)
        if (writes.length === 1) {
          const stored = scenario === 'disk full' ? null : await api(r)
          await gate
          if (scenario === 'late success') return stored
          throw Error(scenario === 'disk full' ? 'DISK_FULL' : 'MOBILE_HOST_INTERRUPTED')
        }
        if (r.generation === 2 && !recovered) throw Error('DISK_FULL')
      }
      return api(r)
    })
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const suspend = () => document.dispatchEvent(new Event('visibilitychange'))
    try {
      await button('URL').trigger('click')
      await wrapper!.get('.canvas-dialog input').setValue('https://example.org/added')
      await wrapper!.get('.canvas-dialog form').trigger('submit')
      const added = canvas().props('modelValue')
      expect(JSON.parse(added).nodes.at(-1).url).toBe('https://example.org/added')
      suspend(); await flushPromises()
      suspend()
      await button('Undo').trigger('click')
      suspend(); await flushPromises()
      expect(writes).toHaveLength(1)
      release(); await flushPromises()
      const owner = { kind: 'persist_draft', draft_id: 'draft-a', edit_session: 'lease-a' }
      const first = { ...owner, generation: 1, content: added }
      const undo = { ...owner, generation: 2, content: original }
      expect(writes).toEqual([first, undo])
      expect(draft.content).toBe(scenario === 'disk full' ? original : added)
      expect(canvas().props('modelValue')).toBe(original)
      expect(wrapper!.find('.canvas-node.selected').exists()).toBe(false)
      expect(wrapper!.text()).toContain('DISK_FULL')
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      recovered = true
      await button('Keep draft again').trigger('click'); await flushPromises()
      expect(draft).toMatchObject({ content: original, generation: 2 })
      expect(wrapper!.text()).not.toContain('DISK_FULL')
      await openBoard()
      expect(draft.edit_session).toBe('lease-reopened')
      expect(writes).toEqual([first, undo, undo])
      expect(canvas().props('modelValue')).toBe(original)
      expect(wrapper!.find('.canvas-node.selected').exists()).toBe(false)
      expect(doc.content).toBe(original)
      expect(pending).toBeNull()
    } finally { release(); visibility.mockRestore() }
  },
)

it.each(['confirmed', 'lost apply', 'lost draft', 'disk full'])(
  'freezes a Canvas Save during background persistence and keeps the later undo (%s)', async outcome => {
    doc.path = draft.path = 'board.canvas'
    const original = board('original')
    doc.content = draft.content = original
    doc.hash = draft.base_hash = await contentHash(original)
    await start(); await openBoard()
    const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
    const writes: MobileRequest[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'persist_draft' || r.kind.endsWith('_save')) writes.push(r)
      if (r.kind === 'persist_draft' && writes.length === 1) {
        await gate
        if (outcome === 'disk full') throw Error('DISK_FULL')
        if (outcome === 'lost draft') { await api(r); throw Error('MOBILE_HOST_INTERRUPTED') }
      }
      if (r.kind === 'apply_save' && outcome === 'lost apply') {
        await api(r)
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      return api(r)
    })
    const suspend = () => {
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      try { document.dispatchEvent(new Event('visibilitychange')) } finally { visibility.mockRestore() }
    }
    try {
      await (await selectBoardText()).setValue('clicked')
      const clicked = canvas.props('modelValue')
      suspend(); await flushPromises()
      await button('Save').trigger('click')
      await button('Undo').trigger('click')
      expect(canvas.props('modelValue')).toBe(original)
      suspend(); await flushPromises()
      expect(writes).toHaveLength(1)
      release()
      await vi.waitFor(() => expect(draft.generation).toBe(2))
      await flushPromises()
      const owner = { draft_id: 'draft-a', edit_session: 'lease-a' }
      const committed = outcome === 'confirmed' || outcome === 'lost apply'
      expect(writes).toEqual([
        { kind: 'persist_draft', ...owner, generation: 1, content: clicked },
        ...(committed ? [
          { kind: 'prepare_save', ...owner, generation: 1 },
          { kind: 'apply_save', operation_id: 'original-native-save' },
        ] : []),
        { kind: 'persist_draft', ...owner, generation: 2, content: original },
      ])
      expect(doc.content).toBe(committed ? clicked : original)
      expect(draft).toMatchObject({ saved_generation: committed ? 1 : 0, content: original })
      expect(canvas.props('modelValue')).toBe(original)
      expect(wrapper!.text().includes('The last Save stopped before writing the file.')).toBe(!committed)
      if (outcome === 'lost apply') {
        expect(wrapper!.text()).toContain('original-native-save')
        await button('Check original result').trigger('click')
        await vi.waitFor(() => expect(wrapper!.text()).not.toContain('Check original result'))
        expect(writes.filter(r => r.kind === 'apply_save')).toHaveLength(1)
        expect(canvas.props('modelValue')).toBe(original)
      }
    } finally { release() }
  },
)

it.each(['DISK_FULL', 'MOBILE_HOST_INTERRUPTED'])(
  'keeps a stopped Canvas Save visible when a later draft succeeds (%s)', async code => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('original')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    const app = await start()
    await openBoard()
    const field = await selectBoardText()
    const writes: MobileRequest[] = []
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'persist_draft' || r.kind.endsWith('_save')) writes.push(r)
      if (r.kind === 'persist_draft' && writes.length === 1) {
        if (code === 'MOBILE_HOST_INTERRUPTED') await api(r)
        throw Error(code)
      }
      return api(r)
    })
    const stopped = 'The last Save stopped before writing the file.'
    await field.setValue('first')
    await button('Save').trigger('click'); await flushPromises()
    expect(app.text()).toContain(stopped)
    expect(app.text()).toContain(code)
    expect(app.text()).not.toContain('Check the original operation first')
    expect(app.text()).toContain(code === 'DISK_FULL' ? 'Storage is full' : 'Could not confirm the draft on this device.')
    await button('Keep draft again').trigger('click'); await flushPromises()
    expect(app.text()).not.toContain(code)
    expect(app.text()).toContain(stopped)
    await field.setValue('current')
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
    finally { hidden.mockRestore() }
    expect(app.text()).toContain('Draft kept on this device')
    expect(app.text()).toContain(stopped)
    expect(doc.content).toBe(board('original'))
    expect(draft.saved_generation).toBe(0)
    expect(JSON.parse(draft.content).nodes[0].text).toBe('current')
    expect(writes.map(r => r.kind)).toEqual(['persist_draft', 'persist_draft', 'persist_draft'])
    await switchCanvasLanguage('zh-CN')
    expect(app.text()).toContain('上次保存未写入文件')
    await switchCanvasLanguage('en')
    await button('Save').trigger('click')
    await vi.waitFor(() => expect(draft.saved_generation).toBe(2))
    await vi.waitFor(() => expect(app.get('.save-status').text()).toBe('Saved'))
    expect(app.text()).not.toContain(stopped)
    expect(doc.content).toBe(draft.content)
    expect(writes.filter(r => r.kind.endsWith('_save'))).toEqual([
      { kind: 'prepare_save', draft_id: 'draft-a', edit_session: 'lease-a', generation: 2 },
      { kind: 'apply_save', operation_id: 'original-native-save' },
    ])
  },
)

it.each(['Back', 'Recover drafts', 'Check operations', 'system Back', 'successful switch'])(
  'does not close the previous Canvas during checkout (%s)', async action => {
    let back!: () => void
    host.mobileCapabilities.mockResolvedValueOnce({
      protocol: 1, platform: 'android', workspace: true, notes: true, navigation: true, version: '0.1.0-dev1',
    })
    host.mobileOnBack.mockImplementationOnce(async (handler: () => void) => {
      back = handler
      return { unregister: vi.fn() }
    })
    const { switchToOther, finish } = await startBoardSwitch(null)
    const app = wrapper!
    const field = await selectBoardText()
    await field.setValue('confirmed')
    // Close the inspector first so system Back reaches the document.
    back(); await flushPromises()
    const before = app.getComponent({ name: 'MobileCanvas' }).props('modelValue')
    host.mobileRequest.mockClear()
    await switchToOther()
    const closeButton = app.get('.titlebar button[aria-label="Back"]')
    const disabled = closeButton.attributes('disabled')
    const success = action === 'successful switch'
    if (action === 'system Back' || success) back()
    else if (action === 'Back') closeButton.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    else await app.get(`button[title="${action}"]`).trigger('click')
    await flushPromises()
    finish(success)
    await flushPromises()
    expect(host.mobileRequest.mock.calls.map(([r]) => r.kind)).toEqual(['persist_draft', 'open_note'])
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(success ? board('second') : before)
    expect(app.text()).not.toContain('DRAFT_SESSION_CHANGED')
    expect(disabled).toBeDefined()
    expect(closeButton.attributes('disabled')).toBeUndefined()
    if (!success) {
      expect(app.text()).toContain('FILE_NOT_FOUND')
      await button('Undo').trigger('click'); await flushPromises()
      expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('first'))
    }
  },
)

it.each(['search', 'folder', 'before checkout', 'other file', 'other error', 'invalid receipt'])(
  'keeps the Canvas edit session consistent when the file list changes during %s', async mode => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('original')
    const other = { ...doc, file_id: 'other', path: 'other.canvas', content: board('other') }
    const switching = mode === 'other file' || mode === 'other error'
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let reviewing = false
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_notes') {
        const filtered = request.query || request.directory
        return { items: filtered ? [other] : [clone(doc), other], total: filtered ? 1 : 2,
          directories: filtered ? [] : ['nested'], unsearched_large_notes: 0 }
      }
      if (request.kind === 'persist_draft') {
        if (mode === 'before checkout') await gate
        if (request.edit_session !== draft.edit_session) throw Error('DRAFT_SESSION_CHANGED')
      }
      if (reviewing && request.kind === 'open_note') {
        await gate
        if (mode === 'other error') throw Error('FILE_NOT_FOUND')
        if (switching) return { ...snapshot(), current: other, draft: { ...draft, id: 'draft-b',
          file_id: other.file_id, path: other.path, content: other.content, edit_session: 'lease-b' } }
        draft = { ...draft, edit_session: 'rotated' }
        const view = snapshot()
        if (mode === 'invalid receipt') view.draft.content = board('wrong')
        return view
      }
      return api(request)
    })
    const app = await start()
    await openBoard()
    const original = app.getComponent({ name: 'MobileCanvas' })
    const input = await selectBoardText()
    await input.setValue('confirmed')
    const kept = original.props('modelValue')
    host.mobileRequest.mockClear()
    reviewing = true
    await app.get(switching ? '.tree-node[aria-label="other.canvas"]' : '.tree-node[aria-label="board.canvas"]').trigger('click')
    await flushPromises()
    if (mode === 'folder') await app.get('.tree-node[aria-label="nested"]').trigger('click')
    else {
      await app.get('.file-search input').setValue('other')
      await app.get('.file-search').trigger('submit')
    }
    await flushPromises()
    release()
    await flushPromises()
    expect(app.findAll('.mobile-files .tree-node').map(row => row.text())).toEqual(['other.canvas'])
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(mode === 'before checkout' ? 0 : 1)
    const current = app.getComponent({ name: 'MobileCanvas' })
    expect(current.props('modelValue')).toBe(kept)
    expect(doc.content).toBe(board('original'))
    if (mode === 'invalid receipt') {
      expect(current.element).toBe(original.element)
      expect(app.text()).toContain('MOBILE_EDITOR_CONTENT_CHANGED')
      return
    }
    expect(app.text()).not.toContain('FILE_NOT_FOUND')
    if (switching || mode === 'before checkout') {
      expect(current.element).toBe(original.element)
      await button('Undo').trigger('click'); await flushPromises()
      expect(current.props('modelValue')).toBe(board('original'))
      return
    }
    const next = await selectBoardText()
    await next.setValue('after refresh')
    await app.get('.titlebar button[aria-label="Back"]').trigger('click'); await flushPromises()
    const writes = host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind === 'persist_draft')
    expect(writes.map(r => r.edit_session)).toEqual(['lease-a', 'rotated'])
    expect(JSON.parse(draft.content).nodes[0].text).toBe('after refresh')
    expect(app.findComponent({ name: 'MobileCanvas' }).exists()).toBe(false)
  },
)

it.each(['confirmed', 'lost apply', 'later input', 'stale content', 'wrong operation', 'same path', 'different file',
  'delayed observation', 'delayed wrong operation'])(
  'checks the first Canvas file binding across a search during reopen (%s)', async mode => {
    const first = board('first')
    draft = { ...draft, file_id: null, path: 'board.canvas', base_hash: '', generation: 1, content: first }
    present = false
    const observing = mode.startsWith('delayed ')
    const wrongOperation = mode === 'wrong operation' || mode === 'delayed wrong operation'
    const lost = observing || mode === 'lost apply' || wrongOperation
    const later = observing || mode === 'later input' || mode === 'different file'
    let committed!: SaveIntent
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_notes' && request.query) return { items: [], total: 0, directories: [], unsearched_large_notes: 0 }
      if (request.kind === 'apply_save') {
        committed = await api(request) as SaveIntent
        if (lost) throw Error('MOBILE_HOST_INTERRUPTED')
        return committed
      }
      if (request.kind === 'draft_status') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'observe_save') {
        if (observing) await gate
        return wrongOperation ? { ...committed, operation_id: 'other-operation' } : committed
      }
      if (request.kind === 'persist_draft' && request.edit_session !== draft.edit_session) throw Error('DRAFT_SESSION_CHANGED')
      if (request.kind === 'open_note') {
        if (!observing) await gate
        const result = snapshot()
        if (mode === 'same path') result.draft.id = 'another-draft'
        else if (mode === 'stale content') result.draft.content = board('stale')
        else if (mode === 'different file') result.draft.file_id = 'another-file'
        result.draft.edit_session = 'new-session'
        if (mode !== 'same path') draft.edit_session = result.draft.edit_session
        return result
      }
      return api(request)
    })
    const app = await start()
    await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
    await button('Save').trigger('click'); await flushPromises()
    const original = app.getComponent({ name: 'MobileCanvas' })
    if (later) await (await selectBoardText()).setValue('newer')
    const kept = original.props('modelValue')
    await app.get('.file-search').trigger('submit'); await flushPromises()
    await openBoard()
    await vi.waitFor(() => expect(host.mobileRequest).toHaveBeenCalledWith({ kind: 'open_note', file_id: doc.file_id }))
    if (observing) {
      await vi.waitFor(() => expect(host.mobileRequest).toHaveBeenCalledWith({ kind: 'observe_save', operation_id: committed.operation_id }))
      expect(original.props('readOnly')).toBe(true)
      expect(JSON.parse(draft.content).nodes[0].text).toBe('newer')
    }
    await app.get('.file-search input').setValue('no matches')
    await app.get('.file-search').trigger('submit'); await flushPromises()
    release()
    await vi.waitFor(() => expect(app.get('.editor-page').attributes('aria-busy')).toBe('false'))
    expect(app.find('.mobile-files .tree-node').exists()).toBe(false)
    const current = app.getComponent({ name: 'MobileCanvas' })
    expect(current.props('modelValue')).toBe(kept)
    expect(doc.content).toBe(first)
    const saves = host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))
    expect(saves.map(r => r.kind)).toEqual(lost ? ['prepare_save', 'apply_save', 'observe_save'] : ['prepare_save', 'apply_save'])
    if (lost) expect(saves[2].operation_id).toBe(committed.operation_id)
    if (wrongOperation || ['stale content', 'same path', 'different file'].includes(mode)) {
      expect(current.element).toBe(original.element)
      if (mode === 'same path') expect(app.text()).not.toContain('MOBILE_EDITOR_CONTENT_CHANGED')
      else expect(app.text()).toContain(wrongOperation ? 'MOBILE_SAVE_NOT_CONFIRMED' : 'MOBILE_EDITOR_CONTENT_CHANGED')
      return
    }
    expect(current.element).not.toBe(original.element)
    await (await selectBoardText()).setValue('after reopen')
    await app.get('.titlebar button[aria-label="Back"]').trigger('click'); await flushPromises()
    expect(draft.edit_session).toBe('new-session')
    expect(JSON.parse(draft.content).nodes[0].text).toBe('after reopen')
    expect(app.findComponent({ name: 'MobileCanvas' }).exists()).toBe(false)
  },
)

it.each(['old session', 'new session', 'wrong operation'])(
  'keeps prepared Canvas review bound when search hides a pending checkout (%s)', async mode => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('prepared-save')
    const app = await start()
    await openBoard()
    const original = app.getComponent({ name: 'MobileCanvas' })
    await (await selectBoardText()).setValue('later input')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_notes' && request.query) return { items: [], total: 0, directories: [], unsearched_large_notes: 0 }
      if (request.kind !== 'open_note') return api(request)
      const result = snapshot()
      draft.edit_session = 'rotated'
      if (mode !== 'old session') result.draft.edit_session = draft.edit_session
      if (mode === 'wrong operation') result.pending_save!.operation_id = 'another-save'
      await gate
      return result
    })
    await openBoard()
    expect(draft.edit_session).toBe('rotated')
    await app.get('.file-search input').setValue('no matches')
    await app.get('.file-search').trigger('submit'); await flushPromises()
    expect(app.find('.mobile-files .tree-node').exists()).toBe(false)
    release(); await flushPromises()
    if (mode === 'new session') {
      await vi.waitFor(() => expect(button('Retry original content').attributes('disabled')).toBeUndefined())
    }
    const current = app.getComponent({ name: 'MobileCanvas' })
    expect(current.props('modelValue')).toBe(draft.content)
    expect(JSON.parse(draft.content).nodes[0].text).toBe('later input')
    expect(app.text()).toContain('prepared-save')
    const controls = [button('Retry original content'), button('Cancel original intent')]
    if (mode === 'new session') {
      expect(current.element).not.toBe(original.element)
      for (const control of controls) expect(control.attributes('disabled')).toBeUndefined()
    } else {
      expect(current.element).toBe(original.element)
      expect(app.text()).toContain(mode === 'old session' ? 'MOBILE_EDITOR_CONTENT_CHANGED' : 'MOBILE_SAVE_NOT_CONFIRMED')
      for (const control of controls) {
        expect(control.attributes('disabled')).toBeDefined()
        control.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      }
      await flushPromises()
    }
    expect(doc.content).toBe(board('saved'))
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.endsWith('_save'))).toBe(false)
  },
)

async function retireBoardSession() {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('saved')
  doc.hash = draft.base_hash = await contentHash(doc.content)
  prepareBoardSave('prepared-save')
  const app = await start()
  await openBoard()
  const old = snapshot()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
    if (r.kind === 'open_note') {
      draft.edit_session = 'rotated'
      throw Error('MOBILE_HOST_INTERRUPTED')
    }
    if (r.kind === 'draft_status') {
      if (++reads > 1) return old
      await gate
      return snapshot()
    }
    if (r.kind === 'persist_draft') throw Error('MOBILE_HOST_INTERRUPTED')
    return api(r)
  })
  await openBoard()
  await button('Check original result').trigger('click'); await flushPromises()
  expect(reads).toBe(1)
  const field = await selectBoardText()
  await field.setValue('unsaved input')
  release(); await flushPromises()
  await button('Check original result').trigger('click'); await flushPromises()
  expect(button('Retry original content').attributes('disabled')).toBeDefined()
  expect(button('Cancel original intent').attributes('disabled')).toBeDefined()
  expect(app.text()).toContain('prepared-save')
  expect(app.get<HTMLTextAreaElement>('.canvas-properties textarea').element.value).toBe('unsaved input')
  expect(doc.content).toBe(board('saved'))
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.endsWith('_save'))).toBe(false)
  await button('Keep as a new note').trigger('click')
  expect(app.find('.mobile-dialog form').exists()).toBe(true)
  return app
}

it.each(['success', 'lost receipt', 'wrong content', 'disk full', 'late edit'])(
  'protects later input from stale Canvas status after interrupted checkout (%s)', async mode => {
    const app = await retireBoardSession()
    const canvas = () => app.getComponent({ name: 'MobileCanvas' })
    const content = String(canvas().props('modelValue'))
    const original = snapshot()
    const path = 'Rescue.canvas'
    const copy: Draft = { id: 'copy', edit_session: 'fresh', path, content,
      file_id: null, generation: 1, saved_generation: 0, base_hash: '' }
    const writes: MobileRequest[] = []
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'persist_draft') {
        writes.push(r)
        if (r.edit_session !== copy.edit_session) throw Error('MOBILE_HOST_INTERRUPTED')
        return { ...copy, content: r.content, generation: r.generation }
      }
      if (r.kind !== 'create_draft') return api(r)
      writes.push(r)
      if (mode === 'lost receipt') throw Error('MOBILE_HOST_INTERRUPTED')
      if (mode === 'disk full') throw Error('DISK_FULL')
      if (mode === 'late edit') canvas().vm.$emit('update:modelValue', board('late'))
      return { draft: mode === 'wrong content' ? { ...copy, content: draft.content } : copy,
        current: null, current_error: null, pending_save: null, pending_mutation: null, pending_image: null }
    })
    await app.get('.mobile-dialog input').setValue('Rescue')
    await app.get('.mobile-dialog form').trigger('submit'); await flushPromises()
    const create = { kind: 'create_draft', path, content }
    expect(writes).toEqual([create])
    if (mode === 'success') {
      expect(app.find('.mobile-dialog form').exists()).toBe(false)
      expect(canvas().props('modelValue')).toBe(content)
      await (await selectBoardText()).setValue('copy only')
      const edited = String(canvas().props('modelValue'))
      expect(JSON.parse(edited).nodes[0].text).toBe('copy only')
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      try {
        document.dispatchEvent(new Event('visibilitychange')); await flushPromises()
        expect(writes).toEqual([create, { kind: 'persist_draft', draft_id: copy.id,
          edit_session: copy.edit_session, generation: 2, content: edited }])
      } finally { visibility.mockRestore() }
    } else {
      const form = app.get('.mobile-dialog form')
      if (mode !== 'disk full') await form.trigger('submit')
      await flushPromises()
      expect(writes).toEqual([create])
      expect(canvas().props('modelValue')).toBe(mode === 'late edit' ? board('late') : content)
      expect(button('Retry original content').attributes('disabled')).toBeDefined()
      expect(button('Cancel original intent').attributes('disabled')).toBeDefined()
    }
    expect(snapshot()).toEqual(original)
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.endsWith('_save'))).toBe(false)
  },
)

it.each(['during check', 'after match', 'edit and undo'])(
  'requires fresh review before choosing another Canvas copy path after a late edit (%s)', async mode => {
    const app = await retireBoardSession()
    const canvas = () => app.getComponent({ name: 'MobileCanvas' })
    const original = snapshot(), first = String(canvas().props('modelValue'))
    const path = 'Keep/First.canvas', other = 'Keep/Second.canvas'
    const requests: MobileRequest[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const digest = await contentHash(first)
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      requests.push(r)
      if (r.kind === 'check_draft_copy') {
        await gate
        return { source_draft_id: draft.id, path, matching_hash: r.expected === digest ? digest : null }
      }
      if (r.kind === 'create_draft' && r.path === other) return {
        ...snapshot(), current: null, pending_save: null,
        draft: { ...draft, path: other, id: 'second', edit_session: 'second-session', content: r.content,
          base_hash: '', file_id: null, generation: 1, saved_generation: 0 },
      }
      throw Error('MOBILE_HOST_INTERRUPTED')
    })
    const form = app.get('.mobile-dialog form')
    await form.get('input').setValue(path)
    await form.trigger('submit'); await flushPromises()
    try {
      await button('Check local copy').trigger('click')
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      if (mode !== 'during check') {
        release()
        await vi.waitFor(() => expect(form.text()).toContain('matching local draft'))
      }
      canvas().vm.$emit('update:modelValue', board('later'))
      if (mode === 'edit and undo') canvas().vm.$emit('update:modelValue', first)
    } finally { release() }
    await flushPromises()
    expect(form.text()).not.toContain('matching local draft')
    expect(form.get('[role="alert"]').text()).toContain(path)
    expect(form.text()).not.toContain('choose a different path')
    if (mode === 'during check') {
      const language = app.get('.mobile-dialog .dialog-language select')
      await language.setValue('zh-CN')
      expect(form.text()).toContain('此路径的副本仍需核对')
      expect(form.text()).toContain('保留为新笔记')
      await language.setValue('en')
    }
    await form.get('input').setValue(other)
    expect(button('Create and edit').attributes('disabled')).toBeDefined()
    expect(form.get('[role="alert"]').text()).toContain('Cancel')
    await form.trigger('submit'); await flushPromises()
    expect(requests).toHaveLength(2)
    await form.get('.button-row button[type="button"]').trigger('click')
    const latest = mode === 'edit and undo' ? first : board('later')
    expect(canvas().props('modelValue')).toBe(latest)
    await button('Keep as a new note').trigger('click')
    const reviewed = app.get('.mobile-dialog form')
    expect(reviewed.get<HTMLInputElement>('input').element.value).toBe(path)
    await button('Check local copy').trigger('click')
    await vi.waitFor(() => expect(reviewed.text()).toContain(latest === first ? 'matching local draft' : 'No identical'))
    await reviewed.trigger('submit')
    await reviewed.get('input').setValue(other)
    expect(button('Create and edit').attributes('disabled')).toBeUndefined()
    await reviewed.trigger('submit'); await flushPromises()
    const check = { kind: 'check_draft_copy', source_draft_id: draft.id, path, expected: digest }
    expect(requests).toEqual([{ kind: 'create_draft', path, content: first }, check,
      { ...check, expected: await contentHash(latest) }, { kind: 'create_draft', path: other, content: latest }])
    expect(app.get('.titlebar .file-name').text()).toBe('Second.canvas')
    expect(canvas().props('modelValue')).toBe(latest)
    expect(snapshot()).toEqual(original)
  },
)

it.each(['same', 'external', 'moved', 'missing', 'replacement', 'bad digest', 'no status', 'read failure', 'both versions'])(
  'checks the original Canvas file when recovering a newer draft after rescue (%s)', async mode => {
    const app = await retireBoardSession()
    const rescued = String(app.getComponent({ name: 'MobileCanvas' }).props('modelValue'))
    const frozen = clone(pending!)
    draft = { ...draft, generation: draft.generation + 1, content: board('later native edit'), edit_session: 'recovered' }
    const original = snapshot()
    const external = board('different disk revision'), digest = await contentHash(external)
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'create_draft') return {
        ...snapshot(), current: null, pending_save: null, draft: { id: 'copy', file_id: null, path: r.path,
          base_hash: '', content: r.content, edit_session: 'copy-session', generation: 1, saved_generation: 0 },
      }
      if (r.kind === 'draft_status') return { ...snapshot(), draft: { ...draft, edit_session: 'tree' } }
      if (r.kind !== 'open_draft' && r.kind !== 'open_note') return api(r)
      const view = snapshot()
      if (r.kind === 'open_note') view.draft.edit_session = 'tree'
      if (mode === 'external') view.current = { ...doc, content: external, hash: digest, revision: 2 }
      if (mode === 'moved') view.current!.path = 'moved.canvas'
      if (mode === 'replacement') view.current = { ...doc, file_id: 'other', content: external, hash: digest }
      if (mode === 'bad digest') view.current!.content = external
      if (mode === 'no status') view.current = null
      if (mode === 'read failure') { view.current = null; view.current_error = 'FILESYSTEM_ERROR' }
      if (mode === 'missing' || mode === 'both versions') {
        if (mode === 'missing') view.current = null
        view.current_error = 'FILE_NOT_FOUND'
      }
      return view
    })
    await app.get('.mobile-dialog input').setValue('Rescued')
    await app.get('.mobile-dialog form').trigger('submit'); await flushPromises()
    expect(app.get('.titlebar .file-name').text()).toBe('Rescued.canvas')
    await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    await app.get('.notes-page .note-row').trigger('click')
    await vi.waitFor(() => expect(app.find('.editor-page').exists()).toBe(true))
    const retained = () => {
      expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
      expect(app.text()).toContain(frozen.operation_id)
      expect(app.get('details pre').text()).toBe(frozen.content)
      expect(app.text()).not.toContain(external)
    }
    const check = !['same', 'external', 'moved', 'missing'].includes(mode)
    const review = () => {
      retained()
      expect(button('Retry original content').attributes('disabled') !== undefined)
        .toBe(check || mode === 'moved' || mode === 'missing')
      expect(button('Cancel original intent').attributes('disabled') !== undefined).toBe(check)
    }
    review()
    const editor = app.getComponent({ name: 'MobileCanvas' }).element
    await openBoard()
    await vi.waitFor(() => expect(app.getComponent({ name: 'MobileCanvas' }).element).not.toBe(editor))
    review()
    if (check) {
      await button('Check original result').trigger('click')
      await vi.waitFor(() => expect(button('Retry original content').attributes('disabled')).toBeUndefined())
      expect(button('Cancel original intent').attributes('disabled')).toBeUndefined()
      retained()
    }
    expect(snapshot()).toEqual(original)
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save')
      || ['create_draft', 'open_draft', 'persist_draft'].includes(r.kind))).toEqual([
      { kind: 'create_draft', path: 'Rescued.canvas', content: rescued }, { kind: 'open_draft', draft_id: draft.id },
    ])
  },
)

it('retains confirmed input and undo after a failed repeated Canvas switch', async () => {
  const { switchToOther, finish } = await startBoardSwitch(null)
  const field = await selectBoardText()
  await field.setValue('confirmed')
  await switchToOther(); await switchToOther()
  await field.setValue('late')
  finish(false); await flushPromises()
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(2)
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')).toHaveLength(1)
  expect(JSON.parse(draft.content).nodes[0].text).toBe('confirmed')
  expect(wrapper!.get<HTMLTextAreaElement>('.canvas-properties textarea').element.value).toBe('confirmed')
  await button('Undo').trigger('click'); await flushPromises()
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('first'))
  await button('Redo').trigger('click'); await flushPromises()
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
})

it.each(['Check original result', 'Retry original content', 'Cancel original intent'])(
  'holds %s during a Canvas switch and restores review on failure', async label => {
    const { switchToOther, finish } = await startBoardSwitch('image')
    await switchToOther()
    const action = button(label)
    action.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.endsWith('_image'))).toBe(false)
    expect(action.attributes('disabled')).toBeDefined()
    finish(false); await flushPromises()
    expect(button(label).attributes('disabled')).toBeUndefined()
    expect(wrapper!.text()).toContain('first-image')
    await button('Cancel original intent').trigger('click'); await flushPromises()
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind === 'cancel_image'))
      .toEqual([{ kind: 'cancel_image', operation_id: 'first-image' }])
  },
)

it('ignores the old image review controls after a successful Canvas switch', async () => {
  const { switchToOther, finish } = await startBoardSwitch('image')
  const old = button('Cancel original intent')
  await switchToOther()
  finish(true); await flushPromises()
  expect(wrapper!.text()).toContain('second-image')
  expect(old.element).not.toBe(button('Cancel original intent').element)
  old.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await flushPromises()
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.endsWith('_image'))).toBe(false)
  await button('Cancel original intent').trigger('click'); await flushPromises()
  expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind === 'cancel_image'))
    .toEqual([{ kind: 'cancel_image', operation_id: 'second-image' }])
})

it.each(['Check original result', 'Retry original content', 'Cancel original intent'])(
  'holds %s during save navigation and restores the first Canvas on failure', async label => {
    const { switchToOther, finish } = await startBoardSwitch('save')
    const original = clone(draft)
    await switchToOther()
    const action = button(label)
    action.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    const disabled = action.attributes('disabled')
    finish(false); await flushPromises()
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.endsWith('_save') || r.kind === 'draft_status')).toBe(false)
    expect(disabled).toBeDefined()
    expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(original.content)
    expect(button(label).attributes('disabled')).toBeUndefined()
    await button('Cancel original intent').trigger('click'); await flushPromises()
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))).toEqual([
      { kind: 'observe_save', operation_id: 'first-save' }, { kind: 'cancel_save', operation_id: 'first-save' },
    ])
    expect(draft).toEqual(original)
  },
)

it.each(['Retry original content', 'Cancel original intent'])(
  'rejects a stale %s click after save navigation to another Canvas', async label => {
    const { switchToOther, finish } = await startBoardSwitch('save')
    const old = button(label)
    await switchToOther()
    finish(true)
    await vi.waitFor(() => expect(wrapper!.text()).toContain('second-save'))
    old.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.endsWith('_save'))).toBe(false)
    expect(old.element).not.toBe(button(label).element)
    await button('Retry original content').trigger('click'); await flushPromises()
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))).toEqual([
      { kind: 'observe_save', operation_id: 'second-save' }, { kind: 'apply_save', operation_id: 'second-save' },
    ])
    await vi.waitFor(() => expect(wrapper!.get('.save-status').text()).toBe('Saved'))
    expect(doc.content).toBe(board('second-save'))
  },
)

it.each(['prepared', 'committed', 'rejected', 'interrupted'])(
  'protects later edits and ignores overlapping clicks during a pending Canvas status check (%s)', async outcome => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('review-save')
    await start(); await openBoard()
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    let firstCheck = true
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'draft_status' && firstCheck) {
        firstCheck = false
        await gate
        if (outcome === 'interrupted') throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (request.kind === 'observe_save' && outcome === 'rejected') {
        const result = { ...pending!, state: 'rejected', error: 'REVISION_CONFLICT' }
        pending = null
        return result
      }
      return api(request)
    })
    await button('Check original result').trigger('click'); await flushPromises()
    const controls = ['Check original result', 'Retry original content', 'Cancel original intent'].map(button)
    const disabled = controls.map(control => control.attributes('disabled') !== undefined)
    const text = await selectBoardText()
    await text.setValue('later edit')
    for (const control of controls) control.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    if (outcome === 'committed') {
      doc = { ...doc, content: draft.content, hash: await contentHash(draft.content), revision: 2 }
      draft = { ...draft, saved_generation: draft.generation, base_hash: doc.hash }
      pending = null
    }
    finish(); await flushPromises()
    const requests = () => host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save') || r.kind === 'draft_status')
    expect(requests()).toEqual([{ kind: 'draft_status', draft_id: 'draft-a' }])
    expect(disabled).toEqual([true, true, true])
    if (outcome === 'committed') {
      await vi.waitFor(() => expect(wrapper!.text()).not.toContain('Retry original content'))
      expect(button('Save').attributes('disabled')).toBeUndefined()
    } else {
      if (outcome === 'interrupted') expect(wrapper!.text()).toContain('MOBILE_HOST_INTERRUPTED')
      await vi.waitFor(() => expect(button('Retry original content').attributes('disabled')).toBeUndefined())
      await button('Retry original content').trigger('click'); await flushPromises()
      await vi.waitFor(() => expect(wrapper!.text()).not.toContain('Retry original content'))
      expect(requests().slice(1)).toEqual([
        { kind: 'observe_save', operation_id: 'review-save' },
        ...(outcome === 'rejected' ? [] : [{ kind: 'apply_save', operation_id: 'review-save' }]),
        { kind: 'draft_status', draft_id: 'draft-a' },
      ])
      if (outcome === 'rejected') await vi.waitFor(() => expect(wrapper!.text()).toContain('REVISION_CONFLICT'))
    }
    expect(doc.content).toBe(board(outcome === 'rejected' ? 'saved' : 'review-save'))
    expect(wrapper!.get<HTMLTextAreaElement>('.canvas-properties textarea').element.value).toBe('later edit')
  },
)

it.each(['same', 'rotated'])('loads the new Canvas checkout with %s edit session keys and preserves its extensions', async lease => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('before')
  await start(); await openBoard()
  const old = await selectBoardText()
  if (lease === 'rotated') draft.edit_session = 'lease-b'
  const fresh = board('new\r\ntext')
  doc.content = draft.content = fresh
  await openBoard()
  expect(wrapper!.find('.canvas-properties textarea').exists()).toBe(false)
  await old.setValue('late')
  const current = await selectBoardText()
  expect(current.element.value.replace(/\r\n/g, '\n')).toBe('new\ntext')
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(fresh)
  await current.setValue('updated')
  const expected = JSON.parse(fresh)
  expected.nodes[0].text = 'updated'
  expect(JSON.parse(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue'))).toEqual(expected)
})

it('keeps flushed edits but drops the previous undo stack on Canvas checkout', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('before')
  await start(); await openBoard()
  const text = await selectBoardText()
  await text.setValue('kept')
  await openBoard()
  expect(JSON.parse(draft.content).nodes[0].text).toBe('kept')
  await button('Undo').trigger('click'); await flushPromises()
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
  expect(doc.content).toBe(board('before'))
})

function boardDeletion(): MutationIntent {
  return { operation_id: 'delete-board', kind: 'delete', file_id: doc.file_id, path: doc.path,
    expected: doc.hash, destination: '', state: 'prepared', error: null }
}

for (const entry of ['cold start', 'reopen']) {
  it.each(['pending', 'missing'])(
    `rejects a Canvas image review with a %s mutation field on ${entry}`, async mode => {
      doc.path = draft.path = 'board.canvas'
      doc.content = draft.content = board('saved')
      doc.hash = draft.base_hash = await contentHash(doc.content)
      const app = await start()
      if (entry === 'reopen') {
        await openBoard()
        await (await selectBoardText()).setValue('preserved')
      }
      let disputed = true
      host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
        if (r.kind !== 'open_note') return api(r)
        draft.edit_session = disputed ? 'disputed' : 'verified'
        image ??= pendingBoardImage('board-import')
        const view = snapshot()
        if (disputed && mode === 'pending') view.pending_mutation = boardDeletion()
        if (disputed && mode === 'missing') Reflect.deleteProperty(view, 'pending_mutation')
        return view
      })
      await openBoard()
      expect(app.text()).toContain('MOBILE_IMAGE_NOT_CONFIRMED')
      expect(app.text()).not.toContain('board-import')
      expect(app.text()).not.toContain('Cancel original intent')
      if (entry === 'reopen') {
        expect(JSON.parse(draft.content).nodes[0].text).toBe('preserved')
        expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
      } else expect(app.find('.editor-page').exists()).toBe(false)
      disputed = false
      await openBoard()
      expect(app.text()).toContain('board-import')
      expect(button('Cancel original intent').attributes('disabled')).toBeUndefined()
      expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
      expect(host.mobileRequest.mock.calls.some(([r]) => /_(image|save|mutation)$/.test(r.kind))).toBe(false)
    },
  )
}

it.each(['save', 'delete'])('routes to %s review after ruling out a Canvas image', async mode => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('saved')
  doc.hash = draft.base_hash = await contentHash(doc.content)
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'prepare_canvas_image') throw Error('MOBILE_HOST_INTERRUPTED')
    return api(request)
  })
  const app = await start()
  await openBoard()
  const canvas = app.getComponent({ name: 'MobileCanvas' })
  if (mode === 'save') await (await selectBoardText()).setValue('new text')
  canvas.vm.$emit('image'); await flushPromises()
  const picker = app.get('input[type="file"]')
  const file = new File([new Uint8Array([1, 2])], 'selected.png', { type: 'image/png' })
  Object.defineProperty(picker.element, 'files', { value: [file] })
  await picker.trigger('change')
  await vi.waitFor(() => expect(app.text()).toContain('Check original result'))
  expect(canvas.props('readOnly')).toBe(true)
  if (mode === 'save') {
    expect(JSON.parse(draft.content).nodes[0].text).toBe('new text')
    pending = { operation_id: 'other-save', draft_id: draft.id, file_id: draft.file_id, path: draft.path,
      expected: draft.base_hash, generation: draft.generation, content: draft.content, state: 'prepared', error: null }
  } else mutation = boardDeletion()
  host.mobileRequest.mockClear()
  await button('Check original result').trigger('click'); await flushPromises()
  expect(host.mobileRequest.mock.calls.map(([r]) => r.kind)).toEqual(['draft_status'])
  expect(app.getComponent({ name: 'MobileCanvas' }).element).toBe(canvas.element)
  expect(canvas.props('modelValue')).toBe(draft.content)
  expect(canvas.props('readOnly')).toBe(false)
  if (mode === 'save') {
    expect(app.text()).toContain('other-save')
    expect(button('Retry original content').attributes('disabled')).toBeDefined()
    expect(button('Cancel original intent').attributes('disabled')).toBeDefined()
    await button('Check original result').trigger('click')
    await vi.waitFor(() => expect(button('Retry original content').attributes('disabled')).toBeUndefined())
    expect(button('Cancel original intent').attributes('disabled')).toBeUndefined()
    expect(host.mobileRequest.mock.calls.map(([r]) => r.kind)).toEqual(['draft_status', 'draft_status'])
  } else {
    expect(button('Delete').attributes('disabled')).toBeDefined()
    expect(button('Rename').attributes('disabled')).toBeDefined()
    await (await selectBoardText()).setValue('edit before review')
    expect(button('Save').attributes('disabled')).toBeDefined()
    expect(canvas.props('imageImportBlocked')).toBe(true)
    canvas.vm.$emit('image'); await flushPromises()
    expect(app.find('input[type="file"]').exists()).toBe(false)
    await recoveryListButton().trigger('click'); await flushPromises()
    expect(JSON.parse(draft.content).nodes[0].text).toBe('edit before review')
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'list_pending')).toBe(true)
    expect(host.mobileRequest.mock.calls.some(([r]) => /^(apply|prepare|cancel)_/.test(r.kind))).toBe(false)
  }
})

it('binds the pending image from a second Canvas checkout even with identical draft keys', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = '{"nodes":[],"edges":[]}'
  doc.hash = draft.base_hash = await contentHash(doc.content)
  await start(); await openBoard()
  image = {
    operation_id: 'reopened', draft_id: draft.id, path: draft.path, generation: draft.generation,
    asset_path: imagePath, reference: imagePath, hash: imageHash, size: 9, state: 'prepared', error: null,
    content_before: draft.content, content_after: JSON.stringify({
      nodes: [{ id: 'img', type: 'file', file: imagePath, x: 10, y: 20, width: 320, height: 240 }], edges: [],
    }),
  }
  await openBoard()
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('readOnly')).toBe(true)
  expect(wrapper!.text()).toContain('reopened')
  await button('Cancel original intent').trigger('click'); await flushPromises()
  expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => ['apply_image', 'cancel_image', 'persist_draft'].includes(r.kind)))
    .toEqual([{ kind: 'cancel_image', operation_id: 'reopened' }])
  expect(draft.content).toBe(doc.content)
})

for (const action of ['retry', 'cancel'] as const) {
  it.each(['hidden', 'observing', 'sent', 'status'])(
    'respects the Canvas image review boundary on background during ' + action + ' (%s)', async stage => {
      doc.path = draft.path = 'board.canvas'
      doc.content = board('saved')
      doc.hash = draft.base_hash = await contentHash(doc.content)
      const edited = JSON.parse(board('draft'))
      const ink = emptyHandwriting()
      ink.strokes.push({ id: 'keep', color: '#123456', width: 3, points: [{ x: 9, y: 8, pressure: .7 }] })
      edited.nodes[0].opennexusHandwriting = ink
      draft.content = JSON.stringify(edited)
      draft.generation = 1
      image = pendingBoardImage('reviewed')
      const original = clone(image)
      const label = action === 'retry' ? 'Retry original content' : 'Cancel original intent'
      const write = action === 'retry' ? 'apply_image' : 'cancel_image'
      const hold = stage === 'status' ? 'draft_status' : stage === 'sent' ? write : 'observe_image'
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
        if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgoA' }
        const result = await api(request)
        if (request.kind === hold) await gate
        return result
      })
      await start(); await openBoard()
      host.mobileRequest.mockClear()
      const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
      const calls = () => host.mobileRequest.mock.calls.map(([r]) => r)
      const originalButton = button(label)
      try {
        if (stage !== 'hidden') {
          await originalButton.trigger('click'); await flushPromises()
          expect(calls().some(r => r.kind === hold)).toBe(true)
        }
        visibility.mockReturnValue('hidden')
        document.dispatchEvent(new Event('visibilitychange'))
        await originalButton.trigger('click'); await flushPromises()
        visibility.mockReturnValue('visible')
        document.dispatchEvent(new Event('visibilitychange'))
      } finally { visibility.mockRestore(); release() }
      await flushPromises()
      if (stage === 'observing' || stage === 'hidden') {
        expect(calls()).toEqual(stage === 'hidden' ? [] : [{ kind: 'observe_image', operation_id: 'reviewed' }])
        expect(canvas.props('modelValue')).toBe(original.content_before)
        expect(canvas.props('readOnly')).toBe(true)
        expect(image).toEqual(original)
        if (stage === 'observing') {
          expect(wrapper!.text()).toContain('Review the image')
          await switchCanvasLanguage('zh-CN')
          expect(wrapper!.text()).toContain('请重新核对图片')
          await switchCanvasLanguage('en')
          expect(calls()).toEqual([{ kind: 'observe_image', operation_id: 'reviewed' }])
        }
        await button(label).trigger('click'); await flushPromises()
      }
      const expected = action === 'retry' ? original.content_after : original.content_before
      expect(canvas.props('modelValue')).toBe(expected)
      await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
      expect(draft.content).toBe(expected)
      expect(doc.content).toBe(board('saved'))
      expect(calls().filter(r => /^(apply|cancel|persist|prepare)_/.test(r.kind))).toEqual([{ kind: write, operation_id: 'reviewed' }])
      expect(calls().filter(r => r.kind === 'draft_status')).toEqual([{ kind: 'draft_status', draft_id: draft.id }])
    },
  )
}

for (const terminal of ['cancelled', 'committed'] as const) {
  it.each(['prepared', 'opposite'])(
    'keeps the ' + terminal + ' Canvas image receipt through file reselection after a contradictory reply (%s)', async reply => {
      doc.path = draft.path = 'board.canvas'
      doc.content = board('saved')
      doc.hash = draft.base_hash = await contentHash(doc.content)
      draft.content = board('local')
      draft.generation = 1
      image = pendingBoardImage('original')
      // A moved file and a replacement at its old path are separate entries.
      const moved = reply === 'opposite'
      if (moved) doc.path = 'moved.canvas'
      const prepared = clone(image), disk = clone(doc)
      const cancelled = terminal === 'cancelled'
      const later = reply === 'prepared' ? 'prepared' : cancelled ? 'committed' : 'cancelled'
      let fault = true
      host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
        if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
        if (r.kind === 'list_notes' && moved) {
          const replacement = { ...doc, file_id: 'replacement', path: draft.path }
          return { items: [clone(doc), replacement], total: 2, directories: [], unsearched_large_notes: 0 }
        }
        if (r.kind === 'draft_status' && fault) throw Error('MOBILE_HOST_INTERRUPTED')
        if (image?.state === terminal && fault) {
          if (r.kind === 'observe_image') return { ...prepared, state: later }
          if (r.kind === 'open_note') return { ...snapshot(), pending_image: clone(prepared) }
        }
        return api(r)
      })
      const app = await start()
      const selectFile = async () => {
        await app.get(`.tree-node[aria-label="${doc.path}"]`).trigger('click')
        await flushPromises()
      }
      await selectFile()
      host.mobileRequest.mockClear()
      const calls = () => host.mobileRequest.mock.calls.map(([r]) => r)
      const canvas = app.getComponent({ name: 'MobileCanvas' })
      await button(cancelled ? 'Cancel original intent' : 'Retry original content').trigger('click')
      await vi.waitFor(() => expect(app.text()).toContain('MOBILE_HOST_INTERRUPTED'))
      const kept = clone(draft)
      await button('Check original result').trigger('click'); await flushPromises()
      expect(app.text()).toContain('MOBILE_IMAGE_NOT_CONFIRMED')
      expect(app.text()).toContain(cancelled ? 'Import cancelled' : 'Image imported')
      expect(app.text()).not.toContain('Retry original content')
      expect(app.text()).not.toContain('Cancel original intent')
      expect(calls().filter(r => r.kind === 'draft_status')).toHaveLength(1)
      await selectFile()
      if (moved) await openBoard()
      expect(app.text()).not.toContain('Retry original content')
      expect(app.text()).not.toContain('Cancel original intent')
      expect(calls().some(r => r.kind === 'open_note')).toBe(false)
      expect(canvas.props('readOnly')).toBe(true)
      expect(canvas.props('modelValue')).toBe(kept.content)
      fault = false
      await button('Check original result').trigger('click')
      await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
      expect(app.text()).not.toContain('MOBILE_IMAGE_NOT_CONFIRMED')
      expect(calls().filter(r => r.kind === 'observe_image')).toEqual(
        Array(3).fill({ kind: 'observe_image', operation_id: prepared.operation_id }))
      expect(calls().filter(r => /^(apply|cancel|persist|prepare)_/.test(r.kind))).toEqual([
        { kind: cancelled ? 'cancel_image' : 'apply_image', operation_id: prepared.operation_id },
      ])
      expect(draft).toEqual(kept)
      expect(doc).toEqual(disk)
      expect(kept.content).toBe(cancelled ? prepared.content_before : prepared.content_after)
      await selectFile()
      expect(calls().filter(r => r.kind === 'open_note')).toEqual([{ kind: 'open_note', file_id: disk.file_id }])
    },
  )
}

it.each(['cancel', 'change during cancellation', 'apply', 'unchanged'])(
  'reports the actual file version when reviewing a clean Canvas image (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('original input')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    image = pendingBoardImage('prepared-on-original')
    const original = clone(image)
    const changeDisk = async () => {
      doc.content = board('independent revision')
      doc.hash = await contentHash(doc.content)
      doc.revision++
    }
    const initiallyChanged = scenario === 'cancel' || scenario === 'apply'
    if (initiallyChanged) await changeDisk()
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'cancel_image' && scenario === 'change during cancellation') await changeDisk()
      return api(r)
    })
    const app = await start()
    await openBoard()
    const canvas = app.getComponent({ name: 'MobileCanvas' })
    const status = () => app.get('.save-status')
    const before = status().text()
    expect(canvas.props('modelValue')).toBe(original.content_before)
    host.mobileRequest.mockClear()
    const apply = scenario === 'apply'
    await button(apply ? 'Retry original content' : 'Cancel original intent').trigger('click')
    await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
    const changed = scenario !== 'unchanged'
    expect(status().text()).toBe(apply ? 'Draft kept on this device' : changed ? 'File version differs' : 'Saved')
    expect(status().classes()).toContain(apply ? 'dirty' : changed ? 'conflict' : 'saved')
    expect(before).toBe(initiallyChanged ? 'File version differs' : 'Saved')
    expect(canvas.props('modelValue')).toBe(apply ? original.content_after : original.content_before)
    expect(doc.content).toBe(changed ? board('independent revision') : original.content_before)
    expect((button('Save').element as HTMLButtonElement).disabled).toBe(!apply)
    if (changed) {
      expect(app.text()).toContain('At the last check, the file differed')
      expect(app.get('details.feedback pre').text()).toBe(doc.content)
    } else expect(app.text()).not.toContain('File content at the last check')
    if (changed && !apply) {
      await switchCanvasLanguage('zh-CN')
      expect(status().text()).toBe('文件版本不同')
      expect(canvas.props('modelValue')).toBe(original.content_before)
    }
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => /^(apply|cancel|persist|prepare)_/.test(r.kind)))
      .toEqual([{ kind: apply ? 'apply_image' : 'cancel_image', operation_id: original.operation_id }])
  },
)

it.each(['moved', 'deleted', 'moved during cancellation', 'deleted during cancellation'])(
  'keeps a clean Canvas recoverable when the image target is %s', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('original before import')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    image = pendingBoardImage('original-import')
    const original = clone(draft)
    const loseTarget = () => {
      if (scenario.startsWith('deleted')) present = false
      else doc.path = 'moved.canvas'
    }
    const later = scenario.includes('during')
    if (!later) loseTarget()
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      // Native recovery lists a prepared import even when the draft is clean.
      if (r.kind === 'list_drafts' && image?.state === 'prepared') {
        const { id, file_id, path, generation, saved_generation, content } = draft
        return { items: [{ id, file_id, path, generation, saved_generation,
          bytes: new TextEncoder().encode(content).length }], total: 1 }
      }
      if (r.kind === 'open_draft') draft.edit_session = 'review-lease'
      if (r.kind === 'cancel_image' && later) loseTarget()
      return api(r)
    })
    const app = await start()
    await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
    const oldCanvas = app.getComponent({ name: 'MobileCanvas' })
    const status = () => app.get('.save-status')
    const before = status().text()
    expect(oldCanvas.props('readOnly')).toBe(true)
    expect(oldCanvas.props('modelValue')).toBe(original.content)
    host.mobileRequest.mockClear()
    await button('Cancel original intent').trigger('click')
    await vi.waitFor(() => expect(oldCanvas.props('readOnly')).toBe(false))
    expect(app.get('.save-target-feedback').text()).toContain('no longer available')
    expect(status().text()).toBe('Original unavailable')
    expect(status().classes()).toContain('conflict')
    expect(before).toBe(later ? 'Saved' : 'Original unavailable')
    expect(button('Save').attributes('disabled')).toBeDefined()
    expect(draft).toEqual({ ...original, edit_session: 'review-lease' })
    const disk = clone(doc)
    await switchCanvasLanguage('zh-CN')
    expect(status().text()).toBe('原文件不可用')
    await switchCanvasLanguage('en')
    await app.get('.save-target-feedback button').trigger('click')
    await app.get('.mobile-dialog input').setValue('Recovered')
    await app.get('.mobile-dialog form').trigger('submit'); await flushPromises()
    expect(app.find('.save-target-feedback').exists()).toBe(false)
    expect(status().text()).toBe('Draft kept on this device')
    const copy = app.getComponent({ name: 'MobileCanvas' })
    expect(copy.props('modelValue')).toBe(original.content)
    oldCanvas.vm.$emit('update:modelValue', board('late original edit'))
    await flushPromises()
    expect(copy.props('modelValue')).toBe(original.content)
    await (await selectBoardText()).setValue('new copy edit')
    await vi.waitFor(() => expect(draft.content).toContain('new copy edit'))
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => /^(apply|cancel|persist|prepare|create)_/.test(r.kind)))
      .toEqual([
        { kind: 'cancel_image', operation_id: 'original-import' },
        { kind: 'create_draft', path: 'Recovered.canvas', content: original.content },
        { kind: 'persist_draft', draft_id: 'new-draft', edit_session: 'new-lease', generation: 2, content: draft.content },
      ])
    expect(doc).toEqual(disk)
  },
)

it.each(['switch', 'create', 'copy'])(
  'leaves no stale Canvas error after image recovery blocked a %s', async action => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    draft.content = board('local')
    draft.generation = 1
    image = pendingBoardImage('insert')
    const disk = clone(doc), original = clone(image)
    const other = { ...doc, file_id: 'other', path: 'other.canvas' }
    let reads = 0
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'list_notes') return { items: [doc, other], total: 2, directories: [], unsearched_large_notes: 0 }
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'draft_status' && ++reads === 1) throw Error('MOBILE_HOST_INTERRUPTED')
      return api(r)
    })
    const app = await start()
    await openBoard()
    const canvas = app.getComponent({ name: 'MobileCanvas' })
    host.mobileRequest.mockClear()
    await button('Retry original content').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_HOST_INTERRUPTED'))
    if (action === 'switch') {
      await app.get('.tree-node[aria-label="other.canvas"]').trigger('click')
    } else {
      if (action === 'copy') await button('Keep as a new note').trigger('click')
      else await app.get('.mobile-files button[aria-label="New note"]').trigger('click')
      await app.get('.mobile-dialog input').setValue('New/Local')
      await app.get('.mobile-dialog form').trigger('submit'); await flushPromises()
      expect(app.get('.mobile-dialog [role="alert"]').text()).toContain('Check the original result')
      await app.get('.mobile-dialog button[type="button"].quiet').trigger('click')
    }
    await flushPromises()
    expect(canvas.props('readOnly')).toBe(true)
    expect(app.text()).toContain('Image imported')
    await button('Check original result').trigger('click')
    await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
    expect(app.text()).not.toContain('MOBILE_IMAGE_NOT_CONFIRMED')
    expect(app.text()).not.toContain('MOBILE_HOST_INTERRUPTED')
    expect(app.text()).not.toContain('Keep draft again')
    expect(canvas.props('modelValue')).toBe(original.content_after)
    expect(draft).toMatchObject({ content: original.content_after, generation: 2, saved_generation: 0 })
    expect(doc).toEqual(disk)
    const calls = host.mobileRequest.mock.calls.map(([r]) => r)
    expect(calls.filter(r => r.kind !== 'read_image')).toEqual([
      { kind: 'observe_image', operation_id: 'insert' }, { kind: 'apply_image', operation_id: 'insert' },
      { kind: 'draft_status', draft_id: draft.id }, { kind: 'observe_image', operation_id: 'insert' },
      { kind: 'draft_status', draft_id: draft.id },
    ])
  },
)

it.each(['lost', 'late failure', 'wrong draft', 'cancel'])(
  'keeps Canvas changes after an image status interruption (%s)', async stage => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    draft.content = board('original')
    draft.generation = 1
    image = pendingBoardImage('once')
    const original = clone(image)
    const cancelled = stage === 'cancel'
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let interrupted = false
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (request.kind === 'draft_status' && !interrupted) {
        interrupted = true
        if (stage === 'late failure') await gate
        if (stage === 'wrong draft') {
          const reply = snapshot()
          reply.draft.id = 'other'
          return reply
        }
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      return api(request)
    })
    const app = await start()
    await openBoard()
    const canvas = app.getComponent({ name: 'MobileCanvas' })
    host.mobileRequest.mockClear()
    const calls = () => host.mobileRequest.mock.calls.map(([r]) => r)
    const writes = () => calls().filter(r => /^(prepare|apply|cancel|persist)_/.test(r.kind))
    const write = { kind: cancelled ? 'cancel_image' : 'apply_image', operation_id: 'once' }
    await button(cancelled ? 'Cancel original intent' : 'Retry original content').trigger('click')
    await flushPromises()
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
    } finally { release(); visibility.mockRestore() }
    await flushPromises()
    expect(interrupted).toBe(true)
    expect(writes()).toEqual([write])
    expect(canvas.props('readOnly')).toBe(true)
    expect(canvas.props('modelValue')).toBe(cancelled ? original.content_before : original.content_after)
    expect(app.text()).not.toContain('Retry original content')
    expect(app.text()).not.toContain('Cancel original intent')
    expect(app.text()).toContain(cancelled ? 'Import cancelled' : 'Image imported')
    const external = board('external')
    doc = { ...doc, content: external, hash: await contentHash(external), revision: 2 }
    await button('Check original result').trigger('click')
    await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
    expect(app.get('details.feedback pre').text()).toBe(external)
    expect(app.text()).not.toContain('Your save was confirmed')
    expect(calls().filter(r => r.kind === 'observe_image')).toEqual(
      Array(2).fill({ kind: 'observe_image', operation_id: 'once' }))
    expect(writes()).toEqual([write])
    await button('Undo').trigger('click'); await flushPromises()
    expect(canvas.props('modelValue')).toBe(original.content_before)
    await button('Redo').trigger('click'); await flushPromises()
    expect(canvas.props('modelValue')).toBe(cancelled ? original.content_before : original.content_after)
    await (await selectBoardText()).setValue('later input')
    await openBoard()
    const expected = JSON.parse(cancelled ? original.content_before : original.content_after)
    expected.nodes[0].text = 'later input'
    expect(JSON.parse(draft.content)).toEqual(expected)
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
    expect(writes()).toEqual([write, expect.objectContaining({ kind: 'persist_draft', content: draft.content })])
    expect(doc.content).toBe(external)
    expect(draft.base_hash).toBe(await contentHash(board('saved')))
  },
)

it.each(['rotated', 'missing', 'session error', 'lost copy', 'wrong copy', 'foreign draft', 'empty lease', 'transient', 'recheck', 'renewed check', 'in flight'])(
  'protects the imported Canvas when the image checkout changes (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    const edited = JSON.parse(board('edited'))
    const ink = emptyHandwriting()
    ink.strokes.push({ id: 'keep', color: '#123456', width: 3, points: [{ x: 9, y: 8, pressure: .7 }] })
    edited.nodes[0].opennexusHandwriting = ink
    draft.content = JSON.stringify(edited)
    draft.generation = 1
    image = pendingBoardImage('import')
    const receipt = clone(image)
    const path = 'New/Recovery.canvas'
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let reads = 0, interruptObservation = scenario === 'renewed check'
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (interruptObservation && request.kind === 'observe_image' && reads === 1) {
        interruptObservation = false
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (request.kind === 'draft_status') {
        reads++
        if (scenario === 'renewed check') throw Error('DRAFT_SESSION_CHANGED')
        if (scenario === 'missing') throw Error('DRAFT_NOT_FOUND')
        if (scenario === 'session error') throw Error('DRAFT_SESSION_CHANGED')
        if (scenario === 'transient' || reads > 1) throw Error('MOBILE_HOST_INTERRUPTED')
        if (scenario === 'in flight') await gate
        const other = snapshot()
        other.draft.edit_session = scenario === 'empty lease' ? '' : 'replacement'
        if (scenario === 'foreign draft') other.draft.id = 'unrelated'
        other.draft.content = board('other editor')
        other.draft.generation++
        return other
      }
      if (request.kind === 'create_draft') {
        if (scenario === 'lost copy') throw Error('MOBILE_HOST_INTERRUPTED')
        return { ...snapshot(), current: null, draft: { ...draft, id: 'kept', file_id: null, edit_session: 'new',
          generation: 1, saved_generation: 0, base_hash: '', path: request.path,
          content: scenario === 'wrong copy' ? board('wrong') : request.content } }
      }
      if (request.kind === 'check_draft_copy') {
        return { source_draft_id: draft.id, path, matching_hash: scenario === 'lost copy' ? request.expected : null }
      }
      return api(request)
    })
    const app = await start()
    await openBoard()
    host.mobileRequest.mockClear()
    await button('Retry original content').trigger('click'); await flushPromises()
    const canvas = app.getComponent({ name: 'MobileCanvas' })
    const calls = () => host.mobileRequest.mock.calls.map(([r]) => r)
    const writes = () => calls().filter(r => /^(apply|cancel|persist|create|discard|prepare)_/.test(r.kind))
    const applied = { kind: 'apply_image', operation_id: 'import' }
    const copy = { kind: 'create_draft', path, content: receipt.content_after }
    try {
      expect(reads).toBe(1)
      expect(canvas.props('modelValue')).toBe(receipt.content_after)
      expect(canvas.props('readOnly')).toBe(true)
      if (scenario === 'in flight') {
        await button('Keep as a new note').trigger('click')
        expect(app.find('.mobile-dialog').exists()).toBe(false)
      }
    } finally { release() }
    await flushPromises()
    if (scenario === 'renewed check') {
      await button('Check original result').trigger('click'); await flushPromises()
      expect(reads).toBe(1)
      await button('Keep as a new note').trigger('click')
      await app.get('.mobile-dialog input').setValue('New/Recovery')
      await app.get('.mobile-dialog form').trigger('submit'); await flushPromises()
      expect(app.get('.mobile-dialog form').text()).toContain('Check the original result')
      await button('Cancel').trigger('click')
    }
    if (scenario === 'recheck' || scenario === 'renewed check') {
      await button('Check original result').trigger('click'); await flushPromises()
      expect(reads).toBe(2)
    }
    expect(writes()).toEqual([applied])
    const check = button('Check original result')
    await button('Keep as a new note').trigger('click')
    const form = app.get('.mobile-dialog form')
    await form.get('input').setValue('New/Recovery')
    await check.trigger('click'); await flushPromises()
    expect(reads).toBe(scenario === 'recheck' || scenario === 'renewed check' ? 2 : 1)
    await form.trigger('submit'); await flushPromises()
    if (['foreign draft', 'empty lease', 'transient', 'recheck'].includes(scenario)) {
      expect(writes()).toEqual([applied])
      expect(form.text()).toContain('Check the original result')
    } else {
      expect(writes()).toEqual([applied, copy])
      if (scenario === 'lost copy' || scenario === 'wrong copy') {
        await button('Check local copy').trigger('click')
        await vi.waitFor(() => expect(form.text()).toContain(scenario === 'lost copy' ? 'matching local draft' : 'No identical new draft'))
        expect(calls().filter(r => r.kind === 'check_draft_copy')).toEqual([
          { kind: 'check_draft_copy', source_draft_id: draft.id, path, expected: await contentHash(receipt.content_after) },
        ])
        await form.trigger('submit'); await flushPromises()
        expect(writes()).toEqual([applied, copy])
        expect(canvas.props('readOnly')).toBe(true)
        expect(app.find('.mobile-dialog').exists()).toBe(true)
      } else {
        expect(app.find('.mobile-dialog').exists()).toBe(false)
        expect(app.getComponent({ name: 'MobileCanvas' }).props('readOnly')).toBe(false)
        expect(app.text()).not.toContain('Check original result')
      }
    }
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(receipt.content_after)
    expect(doc.content).toBe(board('saved'))
    expect(draft.content).toBe(receipt.content_after)
    expect(image).toEqual({ ...receipt, state: 'committed' })
  },
)

it.each(['hidden submit', 'before send', 'hidden reply', 'resumed', 'lost reply', 'changed path', 'restored path', 'cancelled IME', 'language'])(
  'guards the imported Canvas rescue across a copy interruption (%s)', async stage => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    draft.content = board('edited')
    draft.generation = 1
    image = pendingBoardImage('reviewed')
    const original = clone(image)
    const path = 'New/Recovery.canvas'
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (request.kind === 'draft_status') throw Error('DRAFT_SESSION_CHANGED')
      if (request.kind === 'create_draft') {
        await gate
        if (stage === 'lost reply') throw Error('MOBILE_HOST_INTERRUPTED')
        return { ...snapshot(), current: null, draft: { ...draft, id: 'kept', file_id: null, edit_session: 'new',
          generation: 1, saved_generation: 0, base_hash: '', path: request.path, content: request.content } }
      }
      if (request.kind === 'check_draft_copy') return { source_draft_id: draft.id, path, matching_hash: request.expected }
      return api(request)
    })
    const app = await start()
    await openBoard()
    await button('Retry original content').trigger('click'); await flushPromises()
    await button('Keep as a new note').trigger('click')
    const form = app.get('.mobile-dialog form')
    const input = form.get<HTMLInputElement>('input')
    await input.setValue('New/Recovery')
    host.mobileRequest.mockClear()
    const calls = () => host.mobileRequest.mock.calls.map(([r]) => r)
    const copy = { kind: 'create_draft', path, content: original.content_after }
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const show = (value: 'visible' | 'hidden') => {
      visibility.mockReturnValue(value)
      document.dispatchEvent(new Event('visibilitychange'))
    }
    const unsent = stage === 'hidden submit' || stage === 'before send'
    try {
      if (stage === 'hidden submit') show('hidden')
      form.element.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      if (stage === 'before send') { show('hidden'); show('visible') }
      await flushPromises()
      expect(calls()).toEqual(unsent ? [] : [copy])
      if (stage === 'changed path' || stage === 'restored path') {
        input.element.value = 'Other'
        input.element.dispatchEvent(new Event('input', { bubbles: true }))
        if (stage === 'restored path') {
          input.element.value = 'New/Recovery'
          input.element.dispatchEvent(new Event('input', { bubbles: true }))
        }
      } else if (stage === 'cancelled IME') {
        // Deliver queued IME events even though the form has disabled this input.
        input.element.dispatchEvent(new Event('compositionstart', { bubbles: true }))
        input.element.dispatchEvent(new Event('compositionend', { bubbles: true }))
      } else if (stage === 'language') {
        await app.get('.mobile-dialog select').setValue('zh-CN')
      } else if (!unsent) {
        show('hidden')
        if (stage !== 'hidden reply') show('visible')
      }
      release(); await flushPromises()
      show('visible'); await flushPromises()
    } finally { release(); visibility.mockRestore() }
    expect(draft.content).toBe(original.content_after)
    expect(doc.content).toBe(board('saved'))
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(original.content_after)
    if (stage === 'language') {
      expect(app.get('.titlebar .file-name').text()).toBe('Recovery.canvas')
      expect(app.find('.mobile-dialog').exists()).toBe(false)
      return
    }
    expect(app.get('.titlebar .file-name').text()).toBe('board.canvas')
    expect(app.find('.mobile-dialog').exists()).toBe(true)
    if (stage === 'before send') expect(form.text()).toContain('Copy interrupted')
    if (stage === 'resumed') expect(form.text()).toContain('Could not confirm the copy')
    if (unsent) {
      expect(calls()).toEqual([])
      await form.trigger('submit'); await flushPromises()
      expect(app.get('.titlebar .file-name').text()).toBe('Recovery.canvas')
      expect(calls().filter(r => r.kind === 'create_draft')).toEqual([copy])
      return
    }
    if (stage === 'changed path') {
      expect(input.element.value).toBe('Other')
      expect(form.text()).not.toContain('Check local copy')
      await input.setValue('New//./Recovery')
    }
    await form.trigger('submit'); await flushPromises()
    expect(calls()).toEqual([copy])
    await button('Check local copy').trigger('click')
    await vi.waitFor(() => expect(form.text()).toContain('matching local draft'))
    expect(calls()).toEqual([copy, { kind: 'check_draft_copy', source_draft_id: draft.id, path,
      expected: await contentHash(original.content_after) }])
  },
)

it.each(['resume', 'missing source', 'wrong draft', 'changed content', 'same lease', 'pending image',
  'lost checkout', 'background', 'changed path', 'composing', 'missing identity', 'source alias',
  'existing file', 'file appeared', 'invalid file flag'])(
  'opens a checked image rescue without creating another Canvas (%s)', async stage => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    const edited = JSON.parse(board('edited'))
    const ink = emptyHandwriting()
    ink.strokes.push({ id: 'keep', color: '#123456', width: 3, points: [{ x: 9, y: 8, pressure: .7 }] })
    edited.nodes[0].opennexusHandwriting = ink
    draft.content = JSON.stringify(edited)
    draft.generation = 1
    image = pendingBoardImage('reviewed')
    const original = clone(image)
    const path = 'New/Recovery.canvas', sessionHash = await contentHash('reviewed-session')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (request.kind === 'draft_status') throw Error(stage === 'missing source' ? 'DRAFT_NOT_FOUND' : 'DRAFT_SESSION_CHANGED')
      if (request.kind === 'create_draft') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'check_draft_copy') return {
        source_draft_id: draft.id, path, matching_hash: request.expected,
        copy_id: stage === 'source alias' ? draft.id : 'kept', session_hash: stage === 'missing identity' ? undefined : sessionHash,
        file_exists: stage === 'existing file' ? true : stage === 'invalid file flag' ? 'false' : undefined,
      }
      if (request.kind === 'open_checked_copy') {
        await gate
        if (stage === 'lost checkout') throw Error('MOBILE_HOST_INTERRUPTED')
        if (stage === 'file appeared') throw Error('FILE_ALREADY_EXISTS')
        return { ...snapshot(), current: null, pending_image: stage === 'pending image' ? original : null,
          draft: { ...draft, id: stage === 'wrong draft' ? 'other' : 'kept', file_id: null,
            edit_session: stage === 'same lease' ? 'reviewed-session' : 'new', generation: 1, saved_generation: 0,
            base_hash: '', path, content: stage === 'changed content' ? board('other') : original.content_after } }
      }
      return api(request)
    })
    const app = await start()
    await openBoard()
    await button('Retry original content').trigger('click'); await flushPromises()
    await button('Keep as a new note').trigger('click')
    const form = app.get('.mobile-dialog form'), input = form.get('input')
    await input.setValue('New/Recovery')
    host.mobileRequest.mockClear()
    await form.trigger('submit'); await flushPromises()
    await button('Check local copy').trigger('click')
    await vi.waitFor(() => expect(form.text()).toContain(stage === 'existing file' ? 'A file already uses this path'
      : stage === 'invalid file flag' ? 'Could not check the local draft' : 'matching local draft'))
    const calls = () => host.mobileRequest.mock.calls.map(([r]) => r)
    const expected = await contentHash(original.content_after)
    const source = { source_draft_id: draft.id, path, expected }
    expect(calls()).toEqual([{ kind: 'create_draft', path, content: original.content_after }, { kind: 'check_draft_copy', ...source }])
    const resume = ['resume', 'missing source'].includes(stage)
    const offered = !['missing identity', 'source alias', 'existing file', 'invalid file flag'].includes(stage)
    expect(form.text().includes('Open matching draft')).toBe(offered)
    if (offered) {
      const open = button('Open matching draft')
      try {
        await open.trigger('click'); await open.trigger('click'); await flushPromises()
        expect(calls().slice(2)).toEqual([{ kind: 'open_checked_copy', ...source, copy_id: 'kept', session_hash: sessionHash }])
        if (stage === 'background') {
          const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
          document.dispatchEvent(new Event('visibilitychange'))
          visibility.mockRestore()
          document.dispatchEvent(new Event('visibilitychange'))
        }
        // Queued events can still arrive after the path input has been disabled.
        if (stage === 'changed path') {
          for (const value of ['other', 'New/Recovery']) {
            input.element.value = value
            input.element.dispatchEvent(new Event('input', { bubbles: true }))
          }
        }
        if (stage === 'composing') {
          input.element.dispatchEvent(new Event('compositionstart', { bubbles: true }))
          input.element.dispatchEvent(new Event('compositionend', { bubbles: true }))
        }
      } finally { release() }
      await vi.waitFor(() => {
        if (resume) expect(app.find('.mobile-dialog').exists()).toBe(false)
        else expect(button('Check local copy').attributes('disabled')).toBeUndefined()
      })
      if (!resume) {
        expect(form.text()).not.toContain('Open matching draft')
        await form.trigger('submit'); await flushPromises()
        expect(calls()).toHaveLength(3)
      }
    }
    if (stage === 'existing file' || stage === 'file appeared') {
      expect(form.text()).toContain('A file already uses this path')
      await app.get('.mobile-dialog select').setValue('zh-CN')
      expect(form.text()).toContain('此路径已有文件')
      await form.get('input').setValue('New/Other')
      expect(form.text()).not.toContain('此路径已有文件')
    }
    const canvas = app.getComponent({ name: 'MobileCanvas' })
    expect(canvas.props('modelValue')).toBe(original.content_after)
    expect(canvas.props('readOnly')).toBe(!resume)
    expect(app.get('.titlebar .file-name').text()).toBe(resume ? 'Recovery.canvas' : 'board.canvas')
    expect(calls().filter(r => /^(create|apply|persist|discard|prepare)_/.test(r.kind))).toHaveLength(1)
    expect(doc.content).toBe(board('saved'))
    expect(image).toEqual({ ...original, state: 'committed' })
  },
)

it.each(['changed', 'missing', 'occupied', 'foreign reply', 'missing identity', 'disk error', 'recovered',
  'observe interrupted', 'observe wrong id', 'observe wrong content', 'observe rollback', 'observe missing', 'observe then status'])(
  'requires a fresh match for a lost image rescue after checking the original (%s)', async stage => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    draft.content = board('edited')
    draft.generation = 1
    image = pendingBoardImage('import')
    const original = clone(image)
    doc.hash = draft.base_hash = await contentHash(doc.content)
    const path = 'New/Recovery.canvas', sessionHash = await contentHash('created')
    const observe = stage.startsWith('observe ')
    let reads = 0, observations = 0
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'observe_image' && observe && reads > 0) {
        if (++observations === 2) {
          if (stage === 'observe then status') return api(r)
          throw Error('MOBILE_HOST_INTERRUPTED')
        }
        if (stage === 'observe wrong id') return { ...image, operation_id: 'other' }
        if (stage === 'observe wrong content') return { ...image, content_after: board('different') }
        if (stage === 'observe rollback') return original
        if (stage === 'observe missing') throw Error('DRAFT_NOT_FOUND')
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (r.kind === 'draft_status') {
        if (++reads === 1) throw Error(stage === 'missing' ? 'DRAFT_NOT_FOUND' : 'DRAFT_SESSION_CHANGED')
        if (reads === 2 && stage === 'foreign reply') return { ...snapshot(), draft: { ...draft, id: 'other' } }
        if (reads === 2 && stage === 'disk error') throw Error('FILESYSTEM_ERROR')
        if (stage === 'recovered') return snapshot()
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (r.kind === 'create_draft') throw Error(stage === 'occupied' ? 'DRAFT_PATH_IN_USE' : 'MOBILE_HOST_INTERRUPTED')
      if (r.kind === 'check_draft_copy') return { source_draft_id: draft.id, path, matching_hash: r.expected,
        copy_id: 'kept', session_hash: stage === 'missing identity' ? undefined : sessionHash }
      if (r.kind === 'open_checked_copy') return { ...snapshot(), current: null, draft: {
        ...draft, id: 'kept', path, file_id: null, base_hash: '', generation: 1, saved_generation: 0, edit_session: 'new',
      } }
      return api(r)
    })
    const app = await start()
    await openBoard()
    host.mobileRequest.mockClear()
    await button('Retry original content').trigger('click'); await flushPromises()
    await button('Keep as a new note').trigger('click')
    await app.get('.mobile-dialog input').setValue('New/Recovery')
    await app.get('.mobile-dialog form').trigger('submit'); await flushPromises()
    await button('Cancel').trigger('click')
    const recovered = stage === 'recovered'
    for (let i = 0; i < (recovered ? 1 : 2); i++) {
      await button('Check original result').trigger('click'); await flushPromises()
    }
    if (observe) {
      expect(observations).toBe(2)
      expect(reads).toBe(stage === 'observe then status' ? 2 : 1)
    } else expect(reads).toBe(recovered ? 2 : 3)
    if (recovered) await vi.waitFor(() => expect(app.getComponent({ name: 'MobileCanvas' }).props('readOnly')).toBe(false))
    await button('Keep as a new note').trigger('click')
    const form = app.get('.mobile-dialog form'), input = form.get<HTMLInputElement>('input')
    expect(input.element.value).toBe(path)
    if (!recovered) {
      await input.setValue('New/Another')
      await form.trigger('submit'); await flushPromises()
      expect(form.text()).toContain('Check the original result')
      await input.setValue('New/Recovery')
    }
    expect(form.text()).not.toContain('Open matching draft')
    await form.trigger('submit'); await flushPromises()
    await button('Check local copy').trigger('click')
    await vi.waitFor(() => expect(form.text()).toContain('matching local draft'))
    const resume = ['changed', 'missing', 'observe interrupted', 'observe then status'].includes(stage)
    expect(form.text().includes('Open matching draft')).toBe(resume)
    if (resume) {
      await button('Open matching draft').trigger('click')
      await vi.waitFor(() => expect(app.find('.mobile-dialog').exists()).toBe(false))
    }
    const calls = host.mobileRequest.mock.calls.map(([r]) => r)
    const source = { source_draft_id: draft.id, path, expected: await contentHash(original.content_after) }
    expect(calls.filter(r => /^(apply|cancel|create|prepare|persist|discard|check_draft_copy|open_checked_copy)/.test(r.kind))).toEqual([
      { kind: 'apply_image', operation_id: 'import' }, { kind: 'create_draft', path, content: original.content_after },
      { kind: 'check_draft_copy', ...source },
      ...(resume ? [{ kind: 'open_checked_copy', ...source, copy_id: 'kept', session_hash: sessionHash }] : []),
    ])
    expect(app.get('.titlebar .file-name').text()).toBe(resume ? 'Recovery.canvas' : 'board.canvas')
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(original.content_after)
    expect(doc.content).toBe(board('saved'))
  },
)

it.each(['canvas', 'md'] as const)(
  'rechecks a lost copy checkout and persists only the next edit to the new %s session', async format => {
    const canvas = format === 'canvas'
    const literal = '`![](' + imagePath + ')`'
    if (canvas) {
      doc.path = draft.path = 'board.canvas'
      doc.content = board('saved')
      const edited = JSON.parse(board('edited'))
      const ink = emptyHandwriting()
      ink.strokes.push({ id: 'keep', color: '#123456', width: 3, points: [{ x: 9, y: 8, pressure: .7 }] })
      edited.nodes[0].opennexusHandwriting = ink
      draft.content = JSON.stringify(edited)
      draft.generation = 1
      image = pendingBoardImage('import')
    } else {
      draft.content += '\n' + literal + '\r\n'
      draft.generation = 1
      image = { operation_id: 'import', draft_id: draft.id, path: draft.path, generation: draft.generation,
        asset_path: imagePath, reference: imagePath, hash: imageHash, size: 9, state: 'prepared', error: null,
        content_before: draft.content, content_after: draft.content + '![](' + imagePath + ')' }
    }
    const saved = clone(doc), original = clone(image)
    const path = 'New/归档/Copy.' + format
    const content = canvas ? original.content_after : original.content_before + '![](../../' + imagePath + ')'
    const expected = await contentHash(content)
    const source = { source_draft_id: draft.id, path, expected }
    const copy: Draft = { id: 'kept', edit_session: 'created', path, file_id: null, base_hash: '',
      generation: 1, saved_generation: 0, content }
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'draft_status') throw Error('DRAFT_SESSION_CHANGED')
      if (r.kind === 'create_draft') throw Error('MOBILE_HOST_INTERRUPTED')
      if (r.kind === 'check_draft_copy') return { source_draft_id: draft.id, path, matching_hash: expected,
        copy_id: copy.id, session_hash: await contentHash(copy.edit_session) }
      if (r.kind === 'open_checked_copy') {
        if (copy.edit_session === 'created') {
          copy.edit_session = 'lost'
          throw Error('MOBILE_HOST_INTERRUPTED')
        }
        copy.edit_session = 'resumed'
        return { ...snapshot(), current: null, draft: clone(copy) }
      }
      if (r.kind === 'persist_draft') return { ...copy, content: r.content, generation: r.generation }
      return api(r)
    })
    const app = await start()
    await (canvas ? openBoard() : open())
    host.mobileRequest.mockClear()
    await button('Retry original content').trigger('click'); await flushPromises()
    await button('Keep as a new note').trigger('click')
    const form = app.get('.mobile-dialog form')
    await form.get('input').setValue('New/归档/Copy')
    await form.trigger('submit'); await flushPromises()
    const checkAndOpen = async () => {
      await button('Check local copy').trigger('click')
      await vi.waitFor(() => expect(app.text()).toContain('Open matching draft'))
      await button('Open matching draft').trigger('click')
    }
    await checkAndOpen()
    await vi.waitFor(() => expect(button('Check local copy').attributes('disabled')).toBeUndefined())
    expect(copy.edit_session).toBe('lost')
    expect(form.text()).not.toContain('Open matching draft')
    await form.trigger('submit')
    await button('Cancel').trigger('click')
    await button('Keep as a new note').trigger('click')
    expect(app.get<HTMLInputElement>('.mobile-dialog input').element.value).toBe(path)
    expect(app.text()).not.toContain('Open matching draft')
    await checkAndOpen()
    await vi.waitFor(() => expect(app.find('.mobile-dialog').exists()).toBe(false))
    expect(app.get('.titlebar .file-name').text()).toBe('Copy.' + format)
    const later = '新输入 \u{1F600}'
    if (canvas) {
      expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(content)
      await (await selectBoardText()).setValue(later)
    } else {
      const editor = EditorView.findFromDOM(app.get('.cm-editor').element as HTMLElement)!
      expect(editor.state.doc.toString()).toBe(content.replaceAll('\r\n', '\n'))
      editor.dispatch({ changes: { from: editor.state.doc.length, insert: later } })
    }
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
    finally { visibility.mockRestore() }
    const calls = host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind !== 'read_image')
    const check = { kind: 'check_draft_copy', ...source }
    const checkout = { kind: 'open_checked_copy', ...source, copy_id: copy.id }
    expect(calls).toEqual([
      { kind: 'observe_image', operation_id: 'import' }, { kind: 'apply_image', operation_id: 'import' },
      { kind: 'draft_status', draft_id: draft.id }, { kind: 'create_draft', path, content },
      check, { ...checkout, session_hash: await contentHash('created') },
      check, { ...checkout, session_hash: await contentHash('lost') },
      { kind: 'persist_draft', draft_id: copy.id, edit_session: 'resumed', generation: 2,
        content: canvas ? expect.any(String) : content + later },
    ])
    if (canvas) {
      const next = JSON.parse(content)
      next.nodes[0].text = later
      expect(JSON.parse(calls.at(-1).content)).toEqual(next)
    }
    expect(doc).toEqual(saved)
    expect(draft.content).toBe(original.content_after)
    expect(image).toEqual({ ...original, state: 'committed' })
  },
)

it.each(['Save', 'Retry original content'])(
  'keeps the confirmed Canvas base through interrupted and conflicting refreshes after %s', async action => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('clicked')
    if (action === 'Save') pending = null
    const clicked = draft.content, base = await contentHash(clicked)
    const external = board('external'), changed = await contentHash(external)
    let reads = 0
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'apply_save') {
        const receipt = await api(r)
        draft.base_hash = base
        doc = { ...doc, content: external, hash: changed, revision: 3 }
        return receipt
      }
      if (r.kind === 'draft_status') {
        if (++reads === 1) throw Error('MOBILE_HOST_INTERRUPTED')
        const status = snapshot()
        if (reads === 2) status.draft.base_hash = changed
        return status
      }
      return api(r)
    })
    const app = await start()
    await openBoard()
    host.mobileRequest.mockClear()
    await button(action).trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('The note was saved'))
    const disk = clone(doc)
    await (await selectBoardText()).setValue('later')
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')) }
    finally { visibility.mockRestore() }
    await vi.waitFor(() => expect(draft.generation).toBe(2))
    await button('Refresh note status').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_EDITOR_CONTENT_CHANGED'))
    expect(app.text()).toContain('The note was saved')
    expect(app.text()).not.toContain('Retry original content')
    expect(button('Save').attributes('disabled')).toBeDefined()
    expect(app.find('details.feedback pre').exists()).toBe(false)
    await button('Refresh note status').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('Your save was confirmed'))
    expect(app.get('details.feedback pre').text()).toBe(external)
    expect(app.get<HTMLTextAreaElement>('.canvas-properties textarea').element.value).toBe('later')
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
    expect(draft).toMatchObject({ saved_generation: 1, generation: 2, base_hash: base })
    expect(doc).toEqual(disk)
    expect(reads).toBe(3)
    expect(host.mobileRequest.mock.calls.map(([r]) => r.kind).filter(k => k.endsWith('_save')))
      .toEqual([action === 'Save' ? 'prepare_save' : 'observe_save', 'apply_save'])
  },
)

it.each(['persist', 'prepare', 'apply'])(
  'separates an earlier Canvas commit from a later failed Save at %s', async phase => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('original')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('first')
    pending = null
    const saved = await contentHash(draft.content)
    const external = board('external'), hash = await contentHash(external)
    let first = true, failDraft = phase === 'persist'
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (!first && r.kind === 'persist_draft' && failDraft) {
        failDraft = false
        throw Error('DISK_FULL')
      }
      if (!first && r.kind === 'prepare_save') {
        if (phase === 'prepare') throw Error('REVISION_CONFLICT')
        await api(r)
        pending!.operation_id = 'second'
        return clone(pending)
      }
      if (r.kind === 'apply_save') {
        if (!first) { pending = null; throw Error('REVISION_CONFLICT') }
        const receipt = await api(r)
        doc = { ...doc, content: external, hash, revision: 3 }
        first = false
        return receipt
      }
      return api(r)
    })
    const app = await start()
    await openBoard()
    await button('Save').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('Your save was confirmed'))
    const disk = clone(doc)
    host.mobileRequest.mockClear()
    const field = await selectBoardText()
    await field.setValue('second edit')
    await button('Save').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain(phase === 'persist' ? 'DISK_FULL' : 'REVISION_CONFLICT'))
    await vi.waitFor(() => expect(button('Save').attributes('disabled')).toBeUndefined())
    expect(app.text()).not.toContain('Your save was confirmed')
    expect(app.text()).toContain('At the last check, the file differed from the version this draft was based on.')
    expect(app.get('details.feedback pre').text()).toBe(external)
    if (phase === 'persist') {
      await button('Keep draft again').trigger('click'); await flushPromises()
      expect(app.text()).toContain('The last Save stopped before writing the file.')
    }
    await switchCanvasLanguage('zh-CN')
    expect(app.text()).not.toContain('上次保存已确认')
    expect(app.text()).toContain('上次核对时，文件内容与这份草稿所用的原版不同。')
    expect(app.get('details.feedback summary').text()).toBe('上次核对的文件内容')
    await field.setValue('third edit')
    expect(app.get<HTMLTextAreaElement>('.canvas-properties textarea').element.value).toBe('third edit')
    expect(app.get('details.feedback pre').text()).toBe(external)
    expect(draft).toMatchObject({ generation: 2, saved_generation: 1, base_hash: saved })
    expect(JSON.parse(draft.content).nodes[0].text).toBe('second edit')
    expect(doc).toEqual(disk)
    const saves = host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))
    expect(saves).toEqual(phase === 'persist' ? [] : [
      { kind: 'prepare_save', draft_id: draft.id, edit_session: draft.edit_session, generation: 2 },
      ...(phase === 'apply' ? [{ kind: 'apply_save', operation_id: 'second' }] : []),
    ])
  },
)

it.each(['saved', 'external edit', 'moved', 'replaced', 'external base', 'later base', 'bad hash',
  'foreign ID', 'read failure', 'pending image', 'pending mutation', 'new session'])(
  'binds a lost existing Canvas commit to the clicked version (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    const edited = JSON.parse(board('clicked'))
    const ink = emptyHandwriting()
    ink.strokes.push({ id: 'kept', color: '#123456', width: 3, points: [{ x: 5, y: 8, pressure: .7 }] })
    edited.nodes[0].opennexusHandwriting = ink
    draft.content = JSON.stringify(edited)
    draft.content = pendingBoardImage('kept').content_after
    draft.generation = 3
    draft.saved_generation = 2
    const clicked = clone(draft), base = await contentHash(clicked.content)
    const external = board('external'), externalHash = await contentHash(external)
    let checking = true
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'apply_save') {
        await api(r)
        draft.base_hash = doc.hash = base
        if (scenario === 'moved') doc.path = 'moved.canvas'
        else if (scenario !== 'saved') {
          doc = { ...doc, content: external, hash: externalHash, revision: 3 }
          if (scenario === 'replaced' || scenario === 'foreign ID') doc.file_id = 'other'
        }
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (r.kind === 'draft_status' && checking) {
        const view = snapshot()
        if (scenario === 'external base') view.draft.base_hash = externalHash
        if (scenario === 'later base') view.draft.base_hash = await contentHash(draft.content)
        if (scenario === 'bad hash') view.current!.hash = base
        if (scenario === 'replaced' || scenario === 'read failure') {
          view.current = null
          view.current_error = scenario === 'replaced' ? 'FILE_NOT_FOUND' : 'FILESYSTEM_ERROR'
        }
        if (scenario === 'pending image') view.pending_image = pendingBoardImage('foreign')
        if (scenario === 'pending mutation') Object.assign(view, { pending_mutation: { operation_id: 'foreign' } })
        if (scenario === 'new session') view.draft.edit_session = 'other'
        return view
      }
      return api(r)
    })
    const app = await start()
    await openBoard()
    host.mobileRequest.mockClear()
    await button('Save').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_HOST_INTERRUPTED'))
    const disk = clone(doc)
    await (await selectBoardText()).setValue('later')
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')) }
    finally { visibility.mockRestore() }
    await vi.waitFor(() => expect(draft.generation).toBe(4))
    await button('Check original result').trigger('click')
    const accepted = ['saved', 'external edit', 'moved', 'replaced'].includes(scenario)
    if (accepted) {
      await vi.waitFor(() => expect(app.text()).not.toContain('Check original result'))
      const unavailable = scenario === 'moved' || scenario === 'replaced'
      expect(app.find('.save-target-feedback').exists()).toBe(unavailable)
      expect(button('Save').attributes('disabled') !== undefined).toBe(unavailable)
      if (scenario === 'external edit') {
        expect(app.get('details.feedback pre').text()).toBe(external)
        expect(app.text()).toContain('Your save was confirmed')
        expect(app.text()).not.toContain('REVISION_CONFLICT')
      }
    } else {
      const reason = scenario === 'new session' ? 'DRAFT_SESSION_CHANGED' : 'MOBILE_EDITOR_CONTENT_CHANGED'
      await vi.waitFor(() => expect(app.text()).toContain(reason))
      expect(button('Retry original content').attributes('disabled')).toBeDefined()
      expect(button('Cancel original intent').attributes('disabled')).toBeDefined()
      expect(button('Save').attributes('disabled')).toBeDefined()
      expect(app.find('details.feedback pre').exists()).toBe(false)
    }
    const expected = JSON.parse(clicked.content)
    expected.nodes[0].text = 'later'
    expect(JSON.parse(draft.content)).toEqual(expected)
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
    expect(draft).toMatchObject({ saved_generation: 3, file_id: clicked.file_id, base_hash: base })
    expect(doc).toEqual(disk)
    const saves = () => host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))
    expect(saves()).toEqual([
      { kind: 'prepare_save', draft_id: clicked.id, edit_session: clicked.edit_session, generation: 3 },
      { kind: 'apply_save', operation_id: 'original-native-save' },
    ])
    if (scenario === 'external base' || scenario === 'later base') {
      checking = false
      await button('Check original result').trigger('click')
      await vi.waitFor(() => expect(app.text()).not.toContain('Check original result'))
      expect(app.get('details.feedback pre').text()).toBe(external)
      expect(saves()).toHaveLength(2)
    }
  },
)

it.each(['moved', 'deleted', 'replacement', 'wrong hash', 'unavailable', 'missing error', 'both versions',
  'pending mutation', 'unknown image', 'wrong base', 'changed operation', 'restored', 'quota'])(
  'checks a still prepared Canvas save against its original file (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('save-a')
    const frozen = clone(pending!)
    addLaterBoardInput()
    const later = clone(draft)
    const disk = clone(doc)
    let read = 0
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'cancel_save') {
        pending = null
        return { ...frozen, state: 'cancelled' }
      }
      if (r.kind !== 'draft_status') return api(r)
      const view = snapshot()
      if (++read > 1) return view
      if (scenario === 'moved') view.current!.path = 'moved.canvas'
      if (scenario === 'deleted') { view.current = null; view.current_error = 'FILE_NOT_FOUND' }
      if (scenario === 'replacement') view.current!.file_id = 'other'
      if (scenario === 'wrong hash' || scenario === 'restored') view.current!.content = board('not verified')
      if (scenario === 'unavailable') { view.current = null; view.current_error = 'FILESYSTEM_ERROR' }
      if (scenario === 'missing error') view.current = null
      if (scenario === 'both versions') view.current_error = 'FILE_NOT_FOUND'
      if (scenario === 'pending mutation') view.pending_mutation = { operation_id: 'other', kind: 'delete',
        file_id: doc.file_id, path: draft.path, expected: doc.hash, destination: '', state: 'prepared', error: null }
      if (scenario === 'unknown image') delete view.pending_image
      if (scenario === 'wrong base') view.draft.base_hash = 'f'.repeat(64)
      if (scenario === 'changed operation') view.pending_save!.operation_id = 'other'
      if (scenario === 'quota') view.pending_save!.error = 'QUOTA_EXCEEDED'
      return view
    })
    const app = await start()
    await openBoard()
    host.mobileRequest.mockClear()
    const check = async () => {
      await button('Check original result').trigger('click')
      await vi.waitFor(() => expect(button('Check original result').attributes('disabled')).toBeUndefined())
    }
    await check()
    const unavailable = scenario === 'moved' || scenario === 'deleted'
    expect(app.find('.save-target-feedback').exists()).toBe(unavailable)
    expect(button('Retry original content').attributes('disabled') !== undefined).toBe(scenario !== 'quota')
    expect(button('Cancel original intent').attributes('disabled') !== undefined).toBe(!unavailable && scenario !== 'quota')
    if (scenario === 'quota') expect(app.text()).toContain('QUOTA_EXCEEDED')
    else {
      button('Retry original content').element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await flushPromises()
    }
    const actions = () => host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))
    expect(actions()).toEqual([])
    if (scenario === 'restored') {
      await check()
      expect(button('Retry original content').attributes('disabled')).toBeUndefined()
      expect(button('Cancel original intent').attributes('disabled')).toBeUndefined()
    }
    if (unavailable) {
      await button('Cancel original intent').trigger('click')
      await vi.waitFor(() => expect(app.text()).not.toContain('Check original result'))
      expect(actions()).toEqual([{ kind: 'observe_save', operation_id: frozen.operation_id },
        { kind: 'cancel_save', operation_id: frozen.operation_id }])
    }
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(later.content)
    expect(draft).toEqual(later)
    expect(doc).toEqual(disk)
  },
)

it.each(['external edit', 'moved', 'replaced', 'cancelled', 'disk full', 'new session', 'foreign ID',
  'bad hash', 'changed base', 'wrong receipt', 'prepared', 'committed', 'disk rejection', 'lost observation'])(
  'checks a missing existing Canvas save without replay (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    const edited = JSON.parse(board('edited'))
    const ink = emptyHandwriting()
    ink.strokes.push({ id: 'keep', color: '#123456', width: 3, points: [{ x: 9, y: 8, pressure: .7 }] })
    edited.nodes[0].opennexusHandwriting = ink
    draft.generation = 3
    draft.saved_generation = 2
    draft.content = JSON.stringify(edited)
    draft.content = pendingBoardImage('import').content_after
    const original = clone(draft)
    const external = board('external'), hash = await contentHash(external)
    let frozen: SaveIntent
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'apply_save') {
        frozen = clone(pending!)
        pending = scenario === 'disk full' ? { ...frozen, error: 'QUOTA_EXCEEDED' } : null
        if (scenario === 'moved') doc.path = 'moved.canvas'
        else if (scenario !== 'disk full' && scenario !== 'cancelled') {
          doc = { ...doc, content: external, hash, revision: 2 }
          if (scenario === 'replaced' || scenario === 'foreign ID') doc.file_id = 'replacement'
        }
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (r.kind === 'draft_status') {
        const view = snapshot()
        if (scenario === 'replaced') { view.current = null; view.current_error = 'FILE_NOT_FOUND' }
        if (scenario === 'new session') view.draft.edit_session = 'other'
        if (scenario === 'changed base') view.draft.base_hash = hash
        if (scenario === 'bad hash') view.current!.hash = original.base_hash
        return view
      }
      if (r.kind === 'observe_save') {
        if (scenario === 'lost observation') throw Error('MOBILE_HOST_INTERRUPTED')
        if (scenario === 'cancelled' || scenario === 'committed' || scenario === 'prepared') {
          return { ...frozen, state: scenario, error: null }
        }
        if (scenario === 'wrong receipt') return { ...frozen, state: 'rejected', error: 'REVISION_CONFLICT', file_id: 'other' }
        if (scenario === 'disk rejection') return { ...frozen, state: 'rejected', error: 'QUOTA_EXCEEDED' }
        const changed = scenario === 'moved' || scenario === 'replaced'
        return { ...frozen, state: 'rejected', error: changed ? 'FILE_IDENTITY_CHANGED' : 'REVISION_CONFLICT' }
      }
      return api(r)
    })
    const app = await start()
    await openBoard()
    host.mobileRequest.mockClear()
    await button('Save').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_HOST_INTERRUPTED'))
    const disk = clone(doc)
    await (await selectBoardText()).setValue('later')
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')) }
    finally { visibility.mockRestore() }
    await vi.waitFor(() => expect(draft.generation).toBe(4))
    await button('Check original result').trigger('click')
    const resolved = ['external edit', 'moved', 'replaced', 'cancelled'].includes(scenario)
    if (resolved) {
      await vi.waitFor(() => expect(app.text()).not.toContain('Check original result'))
      if (scenario === 'external edit') {
        expect(app.get('details.feedback pre').text()).toBe(external)
        expect(app.text()).not.toContain('Your save was confirmed')
        expect(app.text()).toContain('At the last check, the file differed from the version this draft was based on.')
      }
      if (scenario === 'moved' || scenario === 'replaced') {
        expect(app.find('.save-target-feedback').exists()).toBe(true)
        expect(button('Save').attributes('disabled')).toBeDefined()
      }
    } else {
      await vi.waitFor(() => expect(button('Check original result').attributes('disabled')).toBeUndefined())
      if (scenario === 'disk full') expect(app.text()).toContain('QUOTA_EXCEEDED')
      else expect(button('Retry original content').attributes('disabled')).toBeDefined()
      expect(app.find('details.feedback pre').exists()).toBe(false)
    }
    const expected = JSON.parse(original.content)
    expected.nodes[0].text = 'later'
    expect(JSON.parse(draft.content)).toEqual(expected)
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
    expect(draft).toMatchObject({ saved_generation: 2, file_id: original.file_id, base_hash: original.base_hash })
    expect(doc).toEqual(disk)
    if (scenario === 'external edit') {
      await (await selectBoardText()).setValue('another edit')
      expect(app.text()).not.toContain('REVISION_CONFLICT')
      expect(app.get('details.feedback pre').text()).toBe(external)
      expect(JSON.parse(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).nodes[0].text).toBe('another edit')
      expect(doc).toEqual(disk)
    }
    const observe = !['disk full', 'new session', 'foreign ID', 'bad hash', 'changed base'].includes(scenario)
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))).toEqual([
      { kind: 'prepare_save', draft_id: original.id, edit_session: original.edit_session, generation: 3 },
      { kind: 'apply_save', operation_id: 'original-native-save' },
      ...(observe ? [{ kind: 'observe_save', operation_id: 'original-native-save' }] : []),
    ])
  },
)

it.each(['changed base', 'false saved version', 'committed click'])(
  'checks the bound Canvas draft on background after a lost save (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    draft.content = board('clicked')
    draft.generation = 3
    draft.saved_generation = 2
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'apply_save') {
        if (scenario === 'committed click') await api(r)
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (r.kind === 'persist_draft' && r.generation === 4) {
        await api(r)
        if (scenario === 'changed base') return { ...draft, base_hash: 'f'.repeat(64) }
        if (scenario === 'false saved version') return { ...draft, saved_generation: 4 }
        return clone(draft)
      }
      return api(r)
    })
    const app = await start()
    await openBoard()
    await button('Save').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_HOST_INTERRUPTED'))
    const disk = clone(doc)
    host.mobileRequest.mockClear()
    await (await selectBoardText()).setValue('later')
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')) }
    finally { visibility.mockRestore() }
    await vi.waitFor(() => expect(button('Cancel original intent').attributes('disabled')).toBeDefined())
    expect(button('Retry original content').attributes('disabled')).toBeDefined()
    if (scenario !== 'committed click') expect(app.text()).toContain('MOBILE_EDITOR_CONTENT_CHANGED')
    await button('Check original result').trigger('click')
    if (scenario === 'committed click') await vi.waitFor(() => expect(app.text()).not.toContain('Check original result'))
    else await vi.waitFor(() => expect(button('Retry original content').attributes('disabled')).toBeUndefined())
    expect(JSON.parse(draft.content).nodes[0].text).toBe('later')
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
    expect(doc).toEqual(disk)
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind.endsWith('_save'))).toEqual([])
  },
)

it.each(['Retry original content', 'Cancel original intent'])(
  'guards manual Canvas recovery after an invalid result from %s', async label => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('original')
    addLaterBoardInput()
    const before = clone(draft), disk = clone(doc)
    const invalid = label === 'Retry original content' ? 'observe_save' : 'cancel_save'
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === invalid) return { ...pending, state: 'rejected', error: 'PRIVATE_DETAIL' }
      return api(r)
    })
    const app = await start()
    await openBoard()
    host.mobileRequest.mockClear()
    await button(label).trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_SAVE_NOT_CONFIRMED'))
    expect(app.text()).not.toContain('PRIVATE_DETAIL')
    expect(button('Retry original content').attributes('disabled')).toBeDefined()
    expect(button('Cancel original intent').attributes('disabled')).toBeDefined()
    await button('Check original result').trigger('click')
    await vi.waitFor(() => expect(button('Retry original content').attributes('disabled')).toBeUndefined())
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(before.content)
    expect(draft).toEqual(before)
    expect(doc).toEqual(disk)
    expect(host.mobileRequest.mock.calls.map(([r]) => r.kind).filter(k => k.endsWith('_save') || k === 'draft_status'))
      .toEqual(['observe_save', ...(invalid === 'cancel_save' ? [invalid] : []), 'draft_status'])
  },
)

it.each(['QUOTA_EXCEEDED', 'FILESYSTEM_ERROR', 'different error'])(
  'checks a missing existing Canvas save after a lost cancellation with %s', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    const disk = clone(doc)
    prepareBoardSave('out-of-space')
    const error = scenario === 'different error' ? 'QUOTA_EXCEEDED' : scenario
    pending = { ...pending!, error }
    const original = clone(pending)
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'cancel_save') {
        pending = null
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (r.kind === 'observe_save' && !pending) {
        return { ...original, state: 'cancelled', error: scenario === 'different error' ? 'FILESYSTEM_ERROR' : error }
      }
      return api(r)
    })
    const app = await start()
    await openBoard()
    host.mobileRequest.mockClear()
    await button('Cancel original intent').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_HOST_INTERRUPTED'))
    await button('Check original result').trigger('click')
    if (scenario === 'different error') {
      await vi.waitFor(() => expect(app.text()).toContain('MOBILE_SAVE_NOT_CONFIRMED'))
      expect(button('Cancel original intent').attributes('disabled')).toBeDefined()
    } else {
      await vi.waitFor(() => expect(app.text()).not.toContain('Check original result'))
      expect(button('Save').attributes('disabled')).toBeUndefined()
    }
    expect(doc).toEqual(disk)
    expect(draft.saved_generation).toBe(0)
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(original.content)
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save')))
      .toEqual(['observe_save', 'cancel_save', 'observe_save'].map(kind => ({ kind, operation_id: original.operation_id })))
  },
)

it.each(['stale save', 'pending image', 'pending mutation'])(
  'keeps an unfiled Canvas editable after cancellation and a conflicting refresh (%s)', async scenario => {
    draft = { ...draft, path: 'copy.canvas', file_id: null, base_hash: '' }
    prepareBoardSave('old-save')
    const old = clone(pending!)
    addLaterBoardInput()
    const before = clone(draft), disk = clone(doc)
    let reads = 0
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'cancel_save') {
        pending = null
        return { ...old, state: 'cancelled' }
      }
      if (r.kind !== 'draft_status') return api(r)
      if (++reads === 1) throw Error('MOBILE_HOST_INTERRUPTED')
      const view = snapshot()
      if (reads === 2) {
        if (scenario === 'stale save') view.pending_save = old
        if (scenario === 'pending image') view.pending_image = pendingBoardImage('other')
        if (scenario === 'pending mutation') view.pending_mutation = { operation_id: 'other', kind: 'delete',
          file_id: doc.file_id, path: draft.path, expected: doc.hash, destination: '', state: 'prepared', error: null }
      }
      return view
    })
    const app = await start()
    await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
    host.mobileRequest.mockClear()
    await button('Cancel original intent').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_HOST_INTERRUPTED'))
    await button('Refresh note status').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_EDITOR_CONTENT_CHANGED'))
    expect(button('Save').attributes('disabled')).toBeDefined()
    expect(app.text()).not.toContain('Retry original content')
    await button('Refresh note status').trigger('click')
    await vi.waitFor(() => expect(button('Save').attributes('disabled')).toBeUndefined())
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(before.content)
    expect(draft).toEqual(before)
    expect(doc).toEqual(disk)
    expect(reads).toBe(3)
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))).toEqual([
      { kind: 'observe_save', operation_id: old.operation_id }, { kind: 'cancel_save', operation_id: old.operation_id },
    ])
  },
)

it.each(['rejected', 'lost rejection', 'lost commit'])(
  'keeps newer handwriting and images when the first recovered Canvas save is %s', async outcome => {
    const edited = JSON.parse(board('original'))
    const ink = emptyHandwriting()
    ink.strokes.push({ id: 'one', color: '#123456', width: 3, points: [{ x: 9, y: 8, pressure: .7 }] })
    edited.nodes[0].opennexusHandwriting = ink
    draft = { ...draft, path: 'copy.canvas', file_id: null, base_hash: '', generation: 1, content: JSON.stringify(edited) }
    draft.content = pendingBoardImage('import').content_after
    const original = clone(draft)
    const committed = outcome === 'lost commit'
    let rejected: SaveIntent | null = null
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'apply_save') {
        if (committed) {
          await api(r)
          draft.base_hash = doc.hash = await contentHash(original.content)
        } else {
          doc = { ...doc, path: original.path, content: board('external') }
          rejected = { ...pending!, state: 'rejected', error: 'REVISION_CONFLICT' }
          pending = null
        }
        throw Error(outcome === 'rejected' ? 'REVISION_CONFLICT' : 'MOBILE_HOST_INTERRUPTED')
      }
      if (r.kind === 'observe_save') return clone(rejected)
      return api(r)
    })
    const app = await start()
    await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
    host.mobileRequest.mockClear()
    await button('Save').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain(outcome === 'rejected' ? 'REVISION_CONFLICT' : 'MOBILE_HOST_INTERRUPTED'))
    const disk = clone(doc)
    await (await selectBoardText()).setValue('later')
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')) }
    finally { visibility.mockRestore() }
    await vi.waitFor(() => expect(draft.generation).toBe(2))
    if (outcome !== 'rejected') await button('Check original result').trigger('click')
    await vi.waitFor(() => expect(app.text()).not.toContain('Check original result'))
    if (!committed) expect(app.text()).toContain('REVISION_CONFLICT')
    const expected = JSON.parse(original.content)
    expected.nodes[0].text = 'later'
    expect(JSON.parse(draft.content)).toEqual(expected)
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
    expect(draft.saved_generation).toBe(committed ? 1 : 0)
    expect(draft.file_id).toBe(committed ? doc.file_id : null)
    expect(doc).toEqual(disk)
    expect(doc.content).toBe(committed ? original.content : board('external'))
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))).toEqual([
      { kind: 'prepare_save', draft_id: original.id, edit_session: original.edit_session, generation: 1 },
      { kind: 'apply_save', operation_id: 'original-native-save' },
      ...(outcome === 'lost rejection' ? [{ kind: 'observe_save', operation_id: 'original-native-save' }] : []),
    ])
    if (!committed) {
      const conflict = app.get('.feedback[role="alert"]')
      expect(conflict.text()).toContain('Choose a different name')
      await conflict.get('button').trigger('click')
      await app.get('.mobile-dialog input').setValue('Different')
      await app.get('.mobile-dialog form').trigger('submit'); await flushPromises()
      expect(app.get('.titlebar .file-name').text()).toBe('Different.canvas')
      expect(JSON.parse(draft.content)).toEqual(expected)
      expect(app.text()).not.toContain('REVISION_CONFLICT')
      expect(doc).toEqual(disk)
      expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'apply_save')).toHaveLength(1)
    }
  },
)

it.each(['too long', 'committed invalid', 'unchanged', 'at limit'])(
  'checks a reopened Canvas image against the editor before reporting success (%s)', async variant => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('keep')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    const before = clone(draft)
    const id = 'a'.repeat(variant === 'at limit' ? 122 : 123)
    image = pendingBoardImage(id)
    const committed = variant === 'committed invalid' || variant === 'unchanged'
    if (variant === 'unchanged') image.content_after = image.content_before
    const original = clone(image)
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgoA' }
      if (request.kind === 'observe_image' && committed) return { ...original, state: 'committed' }
      return api(request)
    })
    await start(); await openBoard()
    const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
    host.mobileRequest.mockClear()
    const writes = () => host.mobileRequest.mock.calls.map(([r]) => r).filter(r => /^(apply|cancel|persist|prepare)_/.test(r.kind))
    await button('Retry original content').trigger('click'); await flushPromises()
    if (variant === 'at limit') {
      expect(writes()).toEqual([{ kind: 'apply_image', operation_id: id }])
      expect(canvas.props('modelValue')).toBe(original.content_after)
      expect(canvas.emitted('update:modelValue')).toHaveLength(1)
      await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
    } else {
      expect(writes()).toEqual([])
      expect(wrapper!.text()).not.toContain('Image imported')
      expect(wrapper!.text()).toContain('MOBILE_IMAGE_NOT_CONFIRMED')
      expect(canvas.props('readOnly')).toBe(true)
      if (committed) {
        expect(wrapper!.text()).not.toContain('Retry original content')
        expect(wrapper!.text()).not.toContain('Cancel original intent')
        await switchCanvasLanguage('zh-CN')
        expect(wrapper!.text()).not.toContain('图片已导入')
        await switchCanvasLanguage('en')
        await button('Check original result').trigger('click'); await flushPromises()
        expect(writes()).toEqual([])
      } else {
        await button('Cancel original intent').trigger('click'); await flushPromises()
        expect(writes()).toEqual([{ kind: 'cancel_image', operation_id: id }])
        await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
      }
      expect(canvas.props('modelValue')).toBe(before.content)
      expect(canvas.emitted('update:modelValue')).toBeUndefined()
      expect(draft).toEqual(before)
    }
    expect(doc.content).toBe(before.content)
  },
)

it('applies one reviewed Canvas image after reopening with no unfinished fields', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = '{"nodes":[],"edges":[]}'
  doc.hash = draft.base_hash = await contentHash(doc.content)
  const after = JSON.stringify({
    nodes: [{ id: 'image-ready', type: 'file', file: imagePath, x: 10, y: 20, width: 320, height: 240 }],
    edges: [],
  })
  image = {
    operation_id: 'ready', draft_id: draft.id, path: draft.path, generation: draft.generation,
    asset_path: imagePath, reference: imagePath, hash: imageHash, size: 9, state: 'prepared', error: null,
    content_before: draft.content, content_after: after,
  }
  await start()
  await wrapper!.get('.tree-node[aria-label="board.canvas"]').trigger('click'); await flushPromises()
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  expect(canvas.props('readOnly')).toBe(true)
  await button('Retry original content').trigger('click'); await flushPromises()
  await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
  expect(canvas.props('modelValue')).toBe(after)
  expect(draft.content).toBe(after)
  expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind === 'apply_image'))
    .toEqual([{ kind: 'apply_image', operation_id: 'ready' }])
})

it.each(['before return', 'after return', 'cancel picker', 'replace draft', 'reading', 'prepared', 'lost prepare', 'sent'])(
  'keeps the initial Canvas import tied to the foreground draft (%s)', async stage => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    const edited = JSON.parse(board('edited'))
    const ink = emptyHandwriting()
    ink.strokes.push({ id: 'original', color: '#123456', width: 3, points: [{ x: 9, y: 8, pressure: .7 }] })
    edited.nodes[0].opennexusHandwriting = ink
    draft.content = JSON.stringify(edited)
    draft.generation = 1
    const before = clone(draft)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'prepare_canvas_image') {
        image = pendingBoardImage('picked')
        const after = JSON.parse(image.content_after)
        Object.assign(after.nodes.at(-1), { x: request.x, y: request.y })
        image.content_after = JSON.stringify(after)
        const reply = clone(image)
        if (stage === 'prepared' || stage === 'lost prepare') await gate
        if (stage === 'lost prepare') throw Error('MOBILE_HOST_INTERRUPTED')
        return reply
      }
      if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      const result = await api(request)
      if (request.kind === 'apply_image' && stage === 'sent') await gate
      return result
    })
    const app = await start()
    await openBoard()
    const canvas = app.getComponent({ name: 'MobileCanvas' })
    canvas.vm.$emit('image'); await flushPromises()
    const picker = app.get('input[type="file"]')
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 112])
    const file = new File([bytes], 'selected.png', { type: 'image/png' })
    const read = vi.spyOn(file, 'arrayBuffer').mockImplementation(async () => {
      if (stage === 'reading') await gate
      return bytes.buffer
    })
    Object.defineProperty(picker.element, 'files', { value: [file], configurable: true })
    host.mobileRequest.mockClear()
    const calls = () => host.mobileRequest.mock.calls.map(([r]) => r)
    const writes = () => calls().filter(r => /^(prepare|apply|cancel|persist)_/.test(r.kind))
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const show = async (value: 'visible' | 'hidden') => {
      visibility.mockReturnValue(value)
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
    }
    try {
      await show('hidden')
      if (['before return', 'replace draft', 'cancel picker'].includes(stage)) {
        await picker.trigger(stage === 'cancel picker' ? 'cancel' : 'change'); await flushPromises()
        expect(read).not.toHaveBeenCalled()
        if (stage === 'replace draft') await openBoard()
        await show('visible')
        await show('visible')
      } else {
        await show('visible')
        await picker.trigger('change'); await flushPromises()
        if (stage !== 'after return') {
          if (stage === 'reading') expect(read).toHaveBeenCalledOnce()
          else await vi.waitFor(() => expect(writes().at(-1)?.kind).toBe(stage === 'sent' ? 'apply_image' : 'prepare_canvas_image'))
          await show('hidden')
          await show('visible')
        }
      }
    } finally { release(); visibility.mockRestore() }
    await flushPromises()
    if (stage === 'replace draft' || stage === 'cancel picker' || stage === 'reading') {
      expect(read).toHaveBeenCalledTimes(stage === 'reading' ? 1 : 0)
      expect(writes()).toEqual([])
      expect(draft).toEqual(before)
      expect(app.getComponent({ name: 'MobileCanvas' }).props('readOnly')).toBe(false)
      if (stage === 'reading') expect(app.text()).toContain('Select the image again')
      return
    }
    if (stage === 'prepared' || stage === 'lost prepare') {
      expect(writes().map(r => r.kind)).toEqual(['prepare_canvas_image'])
      expect(draft).toEqual(before)
      expect(canvas.props('readOnly')).toBe(true)
      if (stage === 'prepared') expect(app.text()).toContain('The image is ready to insert')
      if (stage === 'lost prepare') {
        await button('Check original result').trigger('click'); await flushPromises()
        expect(writes()).toHaveLength(1)
      }
      expect(app.text()).toContain('picked')
      await button('Retry original content').trigger('click'); await flushPromises()
    }
    await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
    expect(read).toHaveBeenCalledOnce()
    expect(writes().map(r => r.kind)).toEqual(['prepare_canvas_image', 'apply_image'])
    expect(writes()[1]).toEqual({ kind: 'apply_image', operation_id: 'picked' })
    expect(JSON.parse(draft.content).nodes).toEqual([...edited.nodes, expect.objectContaining({ id: 'image-picked', file: imagePath })])
    expect(canvas.props('modelValue')).toBe(draft.content)
    expect(doc.content).toBe(board('saved'))
  },
)

it('keeps a recovered Canvas edit through image import and late property input', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = board('saved')
  doc.hash = draft.base_hash = await contentHash(doc.content)
  draft.content = board('recovered')
  draft.generation = 1
  const before = clone(draft)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'prepare_canvas_image') {
      image = pendingBoardImage('selected')
      const after = JSON.parse(image.content_after)
      Object.assign(after.nodes.at(-1), { x: request.x, y: request.y })
      image.content_after = JSON.stringify(after)
      return clone(image)
    }
    if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
    const result = await api(request)
    if (request.kind === 'apply_image') await gate
    return result
  })
  const app = await start()
  await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
  await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
  const canvas = app.getComponent({ name: 'MobileCanvas' })
  const old = await selectBoardText()
  canvas.vm.$emit('image'); await flushPromises()
  const picker = app.get('input[type="file"]')
  const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 112])
  const file = new File([bytes], 'selected.png', { type: 'image/png' })
  vi.spyOn(file, 'arrayBuffer').mockResolvedValue(bytes.buffer)
  Object.defineProperty(picker.element, 'files', { value: [file], configurable: true })
  host.mobileRequest.mockClear()
  const writes = () => host.mobileRequest.mock.calls.map(([r]) => r.kind).filter(kind => /^(prepare|apply|cancel|persist)_/.test(kind))
  try {
    await picker.trigger('change')
    await vi.waitFor(() => expect(writes()).toEqual(['prepare_canvas_image', 'apply_image']))
    expect(canvas.props('readOnly')).toBe(true)
    await old.setValue('late while waiting')
    expect(canvas.props('modelValue')).toBe(before.content)
  } finally { release() }
  await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
  const imported = draft.content
  expect(JSON.parse(imported).nodes).toEqual([...JSON.parse(before.content).nodes, expect.objectContaining({ id: 'image-selected' })])
  await old.setValue('late after import')
  expect(canvas.emitted('update:modelValue')).toEqual([[imported]])
  expect(draft).toEqual({ ...before, generation: 2, content: imported })
  await button('Undo').trigger('click')
  expect(canvas.props('modelValue')).toBe(before.content)
  await button('Redo').trigger('click')
  expect(canvas.props('modelValue')).toBe(imported)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
  finally { visibility.mockRestore() }
  expect(draft).toEqual({ ...before, generation: 4, content: imported })
  expect(writes()).toEqual(['prepare_canvas_image', 'apply_image', 'persist_draft'])
  expect(doc.content).toBe(board('saved'))
})

it.each([
  ['undo', 'storage full'], ['redo', 'storage full'],
  ['undo', 'interrupted before write'], ['redo', 'interrupted before write'],
  ['undo', 'lost receipt'], ['redo', 'lost receipt'],
])('recovers a background draft failure after Canvas image %s (%s)', async (action, failure) => {
  doc.path = draft.path = 'board.canvas'
  doc.content = board('saved')
  doc.hash = draft.base_hash = await contentHash(doc.content)
  const disk = clone(doc)
  draft.content = board('recovered') + '\r\n'
  draft.generation = 1
  image = pendingBoardImage('reviewed')
  const { content_before: before, content_after: after } = image
  const writes: MobileRequest[] = []
  const code = failure === 'storage full' ? 'QUOTA_EXCEEDED' : 'MOBILE_HOST_INTERRUPTED'
  let failed = false, updates = 0
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
    if (/^(apply|prepare|cancel|persist|discard)_/.test(request.kind)) writes.push(request)
    if (request.kind === 'persist_draft') {
      // The host returns the existing draft for the same generation and bytes.
      if (request.generation === draft.generation && request.content === draft.content) return clone(draft)
      if (!failed) {
        failed = true
        if (failure === 'lost receipt') { await api(request); updates++ }
        throw Error(code)
      }
      updates++
    }
    if (request.kind === 'open_note' && failed) draft = { ...draft, edit_session: 'reopened' }
    return api(request)
  })
  const app = await start()
  await openBoard()
  const canvas = () => app.getComponent({ name: 'MobileCanvas' })
  await button('Retry original content').trigger('click')
  await vi.waitFor(() => expect(canvas().props('readOnly')).toBe(false))
  const inserted = clone(draft)
  expect(inserted).toMatchObject({ generation: 2, content: after })
  await app.get('[data-node="image-reviewed"]').trigger('keydown', { key: 'Enter' })
  expect(app.get('[data-node="image-reviewed"]').classes()).toContain('selected')
  await button('Undo').trigger('click')
  expect(canvas().props('modelValue')).toBe(before)
  if (action === 'redo') await button('Redo').trigger('click')
  const content = action === 'undo' ? before : after
  const generation = action === 'undo' ? 3 : 4
  const latest = { ...inserted, content, generation }
  const apply = { kind: 'apply_image', operation_id: 'reviewed' }
  const persist = { kind: 'persist_draft', draft_id: inserted.id, edit_session: inserted.edit_session, content, generation }
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try {
    document.dispatchEvent(new Event('visibilitychange'))
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    visibility.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(writes).toEqual([apply, persist])
    expect(canvas().props('modelValue')).toBe(content)
    expect(app.find('.canvas-node.selected').exists()).toBe(false)
    expect(draft).toEqual(failure === 'lost receipt' ? latest : inserted)
    expect(app.get('.save-status').text()).toBe('Changes not yet kept')
    expect(app.text()).toContain(code)
    expect(app.text()).toContain(failure === 'storage full'
      ? 'Storage is full. Free space and try again.' : 'Could not confirm the draft on this device.')
    await button('Keep draft again').trigger('click'); await flushPromises()
    expect(draft).toEqual(latest)
    expect(app.get('.save-status').text()).toBe('Draft kept on this device')
    expect(app.text()).not.toContain(code)
    await openBoard()
    expect(updates).toBe(1)
    expect(draft).toEqual({ ...latest, edit_session: 'reopened' })
    expect(canvas().props('modelValue')).toBe(content)
    expect(writes).toEqual([apply, persist, persist])
    expect(doc).toEqual(disk)
  } finally { visibility.mockRestore() }
})

it.each(['rotated session', 'late success', 'foreign receipt', 'changed file'])(
  'rescues newer Canvas input when image undo is still being kept (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    draft.content = board('recovered') + '\r\n'
    draft.generation = 1
    image = pendingBoardImage('reviewed')
    const before = clone(draft)
    const external = board('external'), hash = await contentHash(external)
    const changed = scenario === 'changed file'
    let retained: Draft | undefined
    const writes: MobileRequest[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (/^(apply|prepare|cancel|persist|discard|create)_/.test(request.kind)) writes.push(request)
      if (request.kind === 'persist_draft') {
        if (request.edit_session !== draft.edit_session) throw Error('DRAFT_SESSION_CHANGED')
        if (request.generation === 3) {
          const receipt = scenario === 'rotated session' ? null : await api(request)
          if (changed) doc = { ...doc, content: external, hash, revision: 2 }
          else draft = { ...draft, edit_session: 'other-session', generation: 4, content: external }
          await gate
          if (!receipt) throw Error('DRAFT_SESSION_CHANGED')
          return scenario === 'foreign receipt' ? clone(draft) : receipt
        }
      }
      if (request.kind === 'apply_save') { pending = null; throw Error('REVISION_CONFLICT') }
      if (request.kind === 'create_draft') retained = draft
      return api(request)
    })
    const app = await start()
    await openBoard()
    const canvas = () => app.getComponent({ name: 'MobileCanvas' })
    await button('Retry original content').trigger('click')
    await vi.waitFor(() => expect(canvas().props('readOnly')).toBe(false))
    await button('Undo').trigger('click')
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    const show = async (value: 'visible' | 'hidden') => {
      visibility.mockReturnValue(value)
      document.dispatchEvent(new Event('visibilitychange'))
      await flushPromises()
    }
    const owner = { draft_id: before.id, edit_session: before.edit_session }
    const initial = [
      { kind: 'apply_image', operation_id: 'reviewed' },
      { kind: 'persist_draft', ...owner, generation: 3, content: before.content },
    ]
    try {
      await show('hidden')
      expect(writes).toEqual(initial)
      const other = clone(draft), disk = clone(doc)
      await show('visible')
      const field = await selectBoardText()
      await field.setValue('latest edit')
      const latest = String(canvas().props('modelValue'))
      expect(JSON.parse(latest).nodes).toEqual([{ ...JSON.parse(before.content).nodes[0], text: 'latest edit' }])
      release(); await flushPromises()
      expect(canvas().props('modelValue')).toBe(latest)
      expect(app.get('.save-status').text()).toBe('Changes not yet kept')
      if (scenario === 'foreign receipt') expect(app.text()).toContain('MOBILE_EDITOR_CONTENT_CHANGED')
      const write = { kind: 'persist_draft', ...owner, generation: 4, content: latest }
      if (changed) {
        await button('Save').trigger('click')
        await vi.waitFor(() => expect(app.text()).toContain('REVISION_CONFLICT'))
        expect(app.get('details.feedback pre').text()).toBe(external)
      }
      await app.get('.file-actions summary').trigger('click')
      await button('Keep as a new note').trigger('click')
      await app.get('.mobile-dialog input').setValue('Rescued')
      await app.get('.mobile-dialog form').trigger('submit'); await flushPromises()
      expect(draft).toMatchObject({ path: 'Rescued.canvas', content: latest, file_id: null, generation: 1 })
      expect(canvas().props('modelValue')).toBe(latest)
      await (await selectBoardText()).setValue('copy only')
      const copied = String(canvas().props('modelValue'))
      expect(JSON.parse(copied).nodes[0].text).toBe('copy only')
      await field.setValue('late old editor input')
      await show('hidden')
      expect(canvas().props('modelValue')).toBe(copied)
      expect(draft).toMatchObject({ path: 'Rescued.canvas', content: copied, generation: 2 })
      expect(retained).toEqual(changed ? { ...other, generation: 4, content: latest } : other)
      expect(writes).toEqual([...initial, write, ...(changed ? [
        { kind: 'prepare_save', ...owner, generation: 4 },
        { kind: 'apply_save', operation_id: 'original-native-save' },
      ] : []), { kind: 'create_draft', path: 'Rescued.canvas', content: latest },
      { kind: 'persist_draft', draft_id: 'new-draft', edit_session: 'new-lease', generation: 2, content: copied }])
      expect(doc).toEqual(disk)
    } finally { release(); visibility.mockRestore() }
  },
)

it.each(['width', 'composition'])('keeps unfinished %s input if a Canvas picker returns late', async kind => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = JSON.stringify({
    nodes: [{ id: 'a', type: 'text', x: 0, y: 0, width: 150, height: 100, text: 'original' }], edges: [],
  })
  const before = clone(draft)
  await start()
  await wrapper!.get('.tree-node[aria-label="board.canvas"]').trigger('click'); await flushPromises()
  await wrapper!.get('[data-node-id="a"]').trigger('keydown', { key: 'Enter' })
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  canvas.vm.$emit('image')
  const field = wrapper!.get<HTMLInputElement | HTMLTextAreaElement>(
    kind === 'width' ? 'input[aria-label="width"]' : '.canvas-properties textarea',
  )
  if (kind === 'composition') await field.trigger('compositionstart')
  const raw = kind === 'width' ? '' : '输入中'
  await field.setValue(raw)
  const file = new File([new Uint8Array([1])], 'new.png', { type: 'image/png' })
  const read = vi.spyOn(file, 'arrayBuffer')
  const input = wrapper!.get('input[type="file"]')
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true })
  await input.trigger('change'); await flushPromises()
  expect(read).not.toHaveBeenCalled()
  expect(field.element.value).toBe(raw)
  expect(wrapper!.get('[data-node-id="a"]').classes()).toContain('selected')
  expect(canvas.props('modelValue')).toBe(before.content)
  expect(draft).toEqual(before)
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'prepare_canvas_image')).toBe(false)
  if (kind === 'composition') {
    expect(canvas.emitted('compositionEnd')).toBeUndefined()
    field.element.value = '已确认'
    await field.trigger('compositionend')
    expect(canvas.emitted('compositionEnd')).toHaveLength(1)
    expect(JSON.parse(String(canvas.props('modelValue'))).nodes[0].text).toBe('已确认')
    expect(canvas.emitted('update:modelValue')).toHaveLength(1)
  }
})

it.each(['valid', 'stale', 'foreign mutation'])(
  'guards a first Canvas file assignment during background recovery (%s)', async scenario => {
    draft = { ...draft, file_id: null, path: 'board.canvas', base_hash: '', generation: 1, saved_generation: 0,
      content: board('first') }
    let frozen: SaveIntent
    let reads = 0
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'apply_save') {
        frozen = clone(pending!)
        await api(r)
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (r.kind === 'draft_status' && ++reads === 1) {
        const view = snapshot()
        if (scenario === 'stale') {
          Object.assign(view.draft, { file_id: null, base_hash: '', saved_generation: 0 })
          view.current = null
          view.pending_save = frozen
        }
        if (scenario === 'foreign mutation') Object.assign(view, { pending_mutation: { operation_id: 'other' } })
        return view
      }
      return api(r)
    })
    const app = await start()
    await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
    await button('Save').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_HOST_INTERRUPTED'))
    const disk = clone(doc)
    host.mobileRequest.mockClear()
    await (await selectBoardText()).setValue('later')
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')) }
    finally { visibility.mockRestore() }
    await vi.waitFor(() => expect(button('Retry original content').attributes('disabled')).toBeDefined())
    expect(button('Cancel original intent').attributes('disabled')).toBeDefined()
    await button('Check original result').trigger('click')
    if (scenario !== 'valid') {
      await vi.waitFor(() => expect(app.text()).toContain('MOBILE_EDITOR_CONTENT_CHANGED'))
      expect(button('Retry original content').attributes('disabled')).toBeDefined()
      await button('Check original result').trigger('click')
    }
    await vi.waitFor(() => expect(app.text()).not.toContain('Check original result'))
    expect(JSON.parse(draft.content).nodes[0].text).toBe('later')
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
    expect(doc).toEqual(disk)
    expect(draft.saved_generation).toBe(1)
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind.endsWith('_save'))).toEqual([])
  },
)

it.each(['pointerup', 'pointercancel', 'lostpointercapture', 'back', 'switch', 'background'])(
  'preserves pen input across a late first save status and %s', async action => {
    const first = board('first')
    draft = { ...draft, file_id: null, path: 'board.canvas', base_hash: '', generation: 1, content: first }
    const other = { ...doc, file_id: 'file-b', path: 'other.canvas', content: board('other') }
    const lost = action === 'pointerup' || action === 'back' || action === 'switch'
    let release!: () => void
    const reading = new Promise<void>(resolve => { release = resolve })
    let reads = 0
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_notes') return { items: [other], directories: [], total: 1, unsearched_large_notes: 0 }
      if (request.kind === 'open_note') return { ...snapshot(), current: other,
        draft: { ...draft, id: 'other', file_id: other.file_id, edit_session: 'other-lease', path: other.path,
          base_hash: other.hash, content: other.content, generation: 0, saved_generation: 0 } }
      if (request.kind === 'apply_save') {
        const applied = await api(request)
        draft.base_hash = doc.hash = 'fd312ecf9311a5ec8cf369fbf1152636daeda6e11023f0f1453f5da602008ac9'
        if (lost) throw Error('MOBILE_HOST_INTERRUPTED')
        return applied
      }
      if (request.kind === 'draft_status') {
        if (++reads === 1 && !lost) throw Error('MOBILE_HOST_INTERRUPTED')
        const result = snapshot()
        await reading
        return result
      }
      return api(request)
    })
    await start()
    await wrapper!.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    await wrapper!.get('.notes-page .note-row').trigger('click'); await flushPromises()
    await button('Save').trigger('click'); await flushPromises()
    await button(lost ? 'Check original result' : 'Refresh note status').trigger('click'); await flushPromises()
    expect(reads).toBe(lost ? 1 : 2)
    const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
    await button('Handwriting').trigger('click')
    const surface = canvas.get<HTMLElement>('.ink-surface').element
    vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 480, 320))
    function pointer(type: string, id: number, x: number) {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.assign(event, { button: 0, pointerId: id, pointerType: id === 1 ? 'pen' : 'touch',
        pressure: .6, clientX: x, clientY: 30, isPrimary: true })
      surface.dispatchEvent(event)
    }
    const switchFile = () => wrapper!.get('.tree-node[aria-label="other.canvas"]').trigger('click')
    pointer('pointerdown', 1, 20)
    pointer('pointermove', 1, 30)
    if (action === 'background') {
      pointer('pointerup', 1, 40)
      pointer('pointerdown', 1, 80)
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      try {
        document.dispatchEvent(new Event('visibilitychange'))
        pointer('pointerup', 1, 100)
        pointer('pointerdown', 1, 110)
        pointer('pointerup', 1, 120)
      } finally { visibility.mockRestore() }
      pointer('pointerdown', 1, 30)
    } else if (action === 'back') (canvas.vm as unknown as { handleBack(): boolean }).handleBack()
    else if (action !== 'switch') {
      pointer('pointerdown', 2, 150)
      pointer(action, 2, 160)
    }
    await switchFile()
    if (action !== 'switch') {
      release()
      await vi.waitFor(() => expect(wrapper!.text()).not.toContain(lost ? 'Check original result' : 'Refresh note status'))
    }
    expect(canvas.find('.ink-dialog').exists()).toBe(true)
    expect((button('Save handwriting node').element as HTMLButtonElement).disabled).toBe(true)
    expect(wrapper!.get('.save-status').text()).not.toBe('Saved')
    pointer('pointerup', 1, 40)
    await flushPromises()
    await button('Save handwriting node').trigger('click')
    const updated = String(canvas.props('modelValue'))
    const nodes = JSON.parse(updated).nodes
    expect(nodes[0]).toEqual(JSON.parse(first).nodes[0])
    const strokes = nodes[1].opennexusHandwriting.strokes
    expect(strokes).toHaveLength(action === 'background' ? 2 : 1)
    expect(strokes[0].points).toEqual([
      { x: 20, y: 20, pressure: .6 }, { x: 40, y: 20, pressure: .6 }, { x: 60, y: 20, pressure: .6 },
    ])
    if (action === 'background') expect(strokes[1].points).toEqual([
      { x: 40, y: 20, pressure: .6 }, { x: 60, y: 20, pressure: .6 },
    ])
    await switchFile()
    if (action === 'switch') {
      await flushPromises()
      expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'open_note')).toBe(false)
      release()
    }
    await vi.waitFor(() => expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(other.content))
    expect(draft).toMatchObject({ file_id: 'file-a', content: updated, generation: 2, saved_generation: 1 })
    expect(doc.content).toBe(first)
    const calls = host.mobileRequest.mock.calls.map(([r]) => r)
    expect(calls.filter(r => r.kind.endsWith('_save')).map(r => r.kind)).toEqual(['prepare_save', 'apply_save'])
    expect(calls.filter(r => r.kind === 'open_note')).toEqual([{ kind: 'open_note', file_id: 'file-b' }])
  },
)

async function recoverInkBoard(existing?: Handwriting) {
  doc.path = draft.path = 'board.canvas'
  doc.content = board('saved')
  doc.hash = draft.base_hash = createHash('sha256').update(doc.content).digest('hex')
  const recovered = JSON.parse(board('recovered'))
  if (existing) recovered.nodes[0].opennexusHandwriting = existing
  recovered.nodes.push({ id: 'b', type: 'file', file: 'linked.md', x: 180, y: 0, width: 120, height: 100 })
  draft.content = JSON.stringify(recovered) + '\r\n'
  draft.generation = 2
  const before = clone(draft)
  await start()
  await wrapper!.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
  await wrapper!.get('.notes-page .note-row').trigger('click'); await flushPromises()
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  const select = (id: string) => wrapper!.get('[data-node="' + id + '"]').trigger('keydown', { key: 'Enter' })
  const ink = () => canvas.get('.canvas-toolbar').findAll('button').find(item => item.text() === 'Handwriting')!.trigger('click')
  const back = () => (canvas.vm as unknown as { handleBack(): boolean }).handleBack()
  return { before, canvas, select, ink, back }
}

it.each(['back', 'reselect', 'undo', 'older read', 'late error', 'wrong path', 'deleted', 'current', 'retry'])(
  'checks handwriting reference ownership on recovered Canvas (%s)', async action => {
    const { before, canvas, select, ink, back } = await recoverInkBoard()
    let finish!: () => void, reads = 0
    const gate = new Promise<void>(resolve => { finish = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind !== 'read_path') return api(request)
      const first = ++reads === 1
      if (first) await gate
      if (first && action === 'late error') throw Error('FILE_NOT_FOUND')
      return { ...doc, file_id: 'linked', path: action === 'wrong path' || (first && action === 'retry') ? 'other.md' : 'linked.md',
        deleted: action === 'deleted', content: first ? 'first' : 'second' }
    })
    await select('b')
    await ink()
    expect(reads).toBe(1)
    if (action === 'back' || action === 'late error') expect(back()).toBe(true)
    if (action === 'reselect') { await select('a'); await select('b') }
    if (action === 'undo') {
      await select('a')
      await wrapper!.get('.canvas-properties textarea').setValue('temporary')
      await button('Undo').trigger('click')
      await select('b')
    }
    if (action === 'older read') { await ink(); await flushPromises(); await button('Close').trigger('click') }
    finish(); await flushPromises()
    if (action === 'retry') {
      expect(canvas.find('[role="alert"]').exists()).toBe(true)
      await ink()
      await flushPromises()
    }
    if (action === 'current' || action === 'retry') {
      expect(canvas.get('.ink-dialog textarea').element).toHaveProperty('value', action === 'retry' ? 'second' : 'first')
      expect(back()).toBe(true)
      await flushPromises()
    }
    expect(canvas.find('.ink-dialog').exists()).toBe(false)
    expect(canvas.find('[role="alert"]').exists()).toBe(['wrong path', 'deleted'].includes(action))
    expect(canvas.props('modelValue')).toBe(before.content)
    expect(canvas.emitted('update:modelValue') ?? []).toHaveLength(action === 'undo' ? 2 : 0)
    expect(doc.content).toBe(board('saved'))
  },
)

it.each(['retry', 'cancel and undo', 'composing path', 'unchanged composition', 'late events'])(
  'protects recovered Canvas handwriting during Markdown conversion (%s)', async scenario => {
    const { before, canvas, select, ink } = await recoverInkBoard()
    let fail = scenario === 'retry'
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (fail && request.kind === 'persist_draft') throw Error('DRAFT_SESSION_CHANGED')
      return api(request)
    })
    const creates = () => host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind === 'create_draft')
    const convert = async (text: string) => {
      await select('a')
      await ink()
      await canvas.get('.ink-dialog textarea').setValue(text)
      await button('Save as Markdown').trigger('click'); await flushPromises()
      const input = wrapper!.get<HTMLInputElement>('.mobile-dialog input')
      await input.setValue('Notes/First')
      return { input, form: wrapper!.get('.mobile-dialog form'), cancel: button('Cancel') }
    }
    const { input, form, cancel } = await convert('reviewed')
    const original = String(canvas.props('modelValue'))
    expect(JSON.parse(original).nodes[0]).toMatchObject({ id: 'a', text: 'reviewed', vendor: { label: 'recovered' } })
    expect(JSON.parse(original).nodes[1]).toEqual(JSON.parse(before.content).nodes[1])
    if (scenario === 'retry') {
      await form.trigger('submit'); await flushPromises()
      expect(wrapper!.get('.mobile-dialog [role="alert"]').text()).not.toBe('')
      expect(input.element.value).toBe('Notes/First')
      expect(canvas.props('modelValue')).toBe(original)
      expect(draft).toEqual(before)
      fail = false
    } else if (scenario === 'composing path' || scenario === 'unchanged composition') {
      await input.trigger('compositionstart')
      if (scenario === 'composing path') input.element.value = 'Notes/Final'
      await input.trigger('input')
      await form.trigger('submit'); await flushPromises()
      expect(creates()).toEqual([])
      await input.trigger('compositionend')
      if (scenario === 'unchanged composition') await input.setValue('Notes/Final')
    } else {
      await cancel.trigger('click'); await flushPromises()
      await button('Undo').trigger('click')
      expect(canvas.props('modelValue')).toBe(before.content)
      if (scenario === 'late events') {
        const next = await convert('new review')
        await next.input.setValue('Notes/Final')
        await input.trigger('compositionstart')
        await input.setValue('stale')
        await form.trigger('submit'); await cancel.trigger('click'); await flushPromises()
        expect(next.input.element.value).toBe('Notes/Final')
      }
    }
    expect(creates()).toEqual([])
    if (scenario !== 'cancel and undo') {
      const source = String(canvas.props('modelValue'))
      await button('Create and edit').trigger('click'); await flushPromises()
      expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft').at(-1)?.[0]).toMatchObject({
        draft_id: before.id, edit_session: before.edit_session, content: source,
        generation: before.generation + (scenario === 'late events' ? 3 : 1),
      })
      expect(creates()).toEqual([{ kind: 'create_draft', path: scenario === 'retry' ? 'Notes/First.md' : 'Notes/Final.md',
        content: scenario === 'late events' ? 'new review' : 'reviewed' }])
      expect(draft.id).toBe('new-draft')
      expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
    }
    expect(doc.content).toBe(board('saved'))
    expect(pending).toBeNull()
  },
)

it.each(['Back', 'Save handwriting node', 'Add text node', 'Text to handwriting', 'Save as Markdown'])(
  'preserves pending handwriting IME input on a recovered Canvas during %s', async action => {
    const { before, canvas, select, ink, back } = await recoverInkBoard()
    await select('a')
    await ink()
    const field = canvas.get<HTMLTextAreaElement>('.ink-dialog textarea')
    await field.trigger('compositionstart')
    field.element.value = 'recovered中文'
    await field.trigger('input')
    if (action === 'Back') expect(back()).toBe(true)
    else await button(action).trigger('click')
    await flushPromises()
    expect(canvas.find('.ink-dialog').exists()).toBe(true)
    expect(canvas.emitted('update:modelValue')).toBeUndefined()
    expect(canvas.emitted('markdown')).toBeUndefined()
    expect(draft).toEqual(before)
    await field.trigger('compositionend')
    if (action === 'Back') await button('Keep editing').trigger('click')
    await button(action === 'Back' ? 'Save handwriting node' : action).trigger('click')
    await flushPromises()
    const nodes = JSON.parse(String(canvas.props('modelValue'))).nodes
    expect(nodes[0]).toMatchObject({ id: 'a', text: 'recovered中文' })
    expect(nodes[1]).toEqual(JSON.parse(before.content).nodes[1])
    if (action === 'Add text node' || action === 'Text to handwriting') expect(nodes[2].text).toBe('recovered中文')
    if (action === 'Save as Markdown') {
      expect(canvas.emitted('markdown')).toEqual([['recovered中文']])
      await button('Cancel').trigger('click')
    }
    expect(canvas.emitted('update:modelValue')).toHaveLength(1)
    await button('Undo').trigger('click')
    expect(canvas.props('modelValue')).toBe(before.content)
    expect(doc.content).toBe(board('saved'))
  },
)

async function switchCanvasLanguage(language: 'en' | 'zh-CN') {
  const settings = language === 'en' ? '设置' : 'Settings'
  await wrapper!.get(`.titlebar button[aria-label="${settings}"]`).trigger('click')
  await wrapper!.get('.mobile-dialog select').setValue(language)
  await wrapper!.get('.preferences-title button').trigger('click')
  await flushPromises()
  expect(document.documentElement.lang).toBe(language)
}

it.each(['text', 'label'])('keeps recovered Canvas %s composition through a language change', async key => {
  const { before, canvas, select } = await recoverInkBoard()
  await select('a')
  const selector = key === 'text' ? '.canvas-properties textarea' : '.canvas-properties input[aria-label="Label"]'
  const field = canvas.get<HTMLInputElement | HTMLTextAreaElement>(selector)
  await field.trigger('compositionstart')
  field.element.value = '输入中'
  await field.trigger('input')
  await switchCanvasLanguage('zh-CN')
  expect(field.element.isConnected).toBe(true)
  expect(field.element.value).toBe('输入中')
  expect(canvas.emitted('update:modelValue')).toBeUndefined()
  expect(draft).toEqual(before)
  field.element.value = '输入完成'
  await field.trigger('compositionend')
  await switchCanvasLanguage('en')
  expect(canvas.emitted('update:modelValue')).toHaveLength(1)
  const expected = JSON.parse(before.content)
  expected.nodes[0][key] = '输入完成'
  expect(JSON.parse(String(canvas.props('modelValue')))).toEqual(expected)
  await button('Undo').trigger('click')
  expect(canvas.props('modelValue')).toBe(before.content)
})

it('preserves a reviewed handwriting preview on language change until explicit application', async () => {
  const analyze = vi.spyOn(handwritingAi, 'analyzeHandwriting').mockResolvedValue('suggestion')
  try {
    const { before, canvas, select, ink } = await recoverInkBoard()
    await select('a')
    await ink()
    await button('Generate preview').trigger('click')
    await flushPromises()
    const field = canvas.get<HTMLTextAreaElement>('.ink-preview textarea')
    await field.setValue('校对结果')
    await switchCanvasLanguage('zh-CN')
    expect(canvas.get('.ink-preview textarea').element).toBe(field.element)
    expect(field.element.value).toBe('校对结果')
    expect(canvas.emitted('update:modelValue')).toBeUndefined()
    expect(draft).toEqual(before)
    await canvas.get('.ink-preview').findAll('button').find(b => b.text() === '加入文字节点')!.trigger('click')
    const nodes = JSON.parse(String(canvas.props('modelValue'))).nodes
    expect(nodes[0].text).toBe('recovered')
    expect(nodes[1]).toEqual(JSON.parse(before.content).nodes[1])
    expect(nodes[2].text).toBe('校对结果')
    expect(analyze).toHaveBeenCalledTimes(1)
  } finally { analyze.mockRestore() }
})

it.each(['untouched', 'endpoint', 'composition', 'import', 'saved', 'save failed'])(
  'keeps the right handwriting connection across a language change and late profile read (%s)', async scenario => {
    let finish!: (state: handwritingAi.AiState) => void
    const gate = new Promise<handwritingAi.AiState>(resolve => { finish = resolve })
    const saved: handwritingAi.AiState = {
      profile: { endpoint: 'https://saved.example/v1', model: 'saved', protocol: 'openai_chat', vision: true },
      credential_configured: true, native: true, tasks: [],
    }
    const editing = { endpoint: 'https://editing.example/v1', model: 'editing', protocol: 'openai_chat', vision: true } as const
    const read = vi.spyOn(handwritingAi, 'mobileAi').mockRejectedValue(Error('Unexpected AI request')).mockResolvedValueOnce(gate)
    if (scenario === 'untouched') read.mockResolvedValueOnce({ ...saved, profile: null, credential_configured: false })
    if (scenario === 'saved') read.mockResolvedValueOnce({ ...saved, profile: editing, credential_configured: false })
    if (scenario === 'save failed') read.mockRejectedValueOnce(Error('AI_PROFILE_INVALID'))
    try {
      const { before, canvas, select, ink } = await recoverInkBoard()
      await select('a')
      await ink()
      const form = canvas.get('.native-ai-fields')
      const endpoint = form.get<HTMLInputElement>('input[type="url"]')
      const model = form.get<HTMLInputElement>('input[maxlength="256"]')
      if (scenario === 'composition') {
        await model.trigger('compositionstart')
        model.element.value = '输入中'
        await model.trigger('input')
      } else if (scenario === 'endpoint') await endpoint.setValue(editing.endpoint)
      else if (scenario !== 'untouched') {
        await form.get('textarea').setValue(JSON.stringify({ schema: 1, profile: editing }))
        await button('Import profile').trigger('click')
      }
      await switchCanvasLanguage('zh-CN')
      const submit = scenario === 'saved' || scenario === 'save failed'
      if (submit) {
        await button('保存到本设备').trigger('click')
        await flushPromises()
      }
      finish(saved)
      await flushPromises()
      expect(endpoint.element.value).toBe(scenario === 'untouched' ? saved.profile!.endpoint
        : scenario === 'composition' ? '' : editing.endpoint)
      expect(model.element.value).toBe(scenario === 'untouched' ? 'saved'
        : scenario === 'composition' ? '输入中' : scenario === 'endpoint' ? '' : 'editing')
      if (scenario === 'composition') await model.trigger('compositionend')
      expect(Boolean(form.get('input[type="password"]').attributes('placeholder'))).toBe(scenario === 'untouched')
      if (scenario === 'save failed') expect(canvas.text()).toContain('连接配置无效')
      expect(canvas.emitted('update:modelValue')).toBeUndefined()
      expect(draft).toEqual(before)
      const expected = [[{ action: 'current' }]]
      if (scenario === 'untouched') {
        await endpoint.setValue(editing.endpoint)
        expect(form.get('input[type="password"]').attributes('placeholder')).toBe('')
        await button('删除本设备连接').trigger('click')
        await flushPromises()
        expect(button('删除本设备连接').attributes('disabled')).toBeDefined()
        expect(endpoint.element.value).toBe(editing.endpoint)
        expected.push([{ action: 'remove' }])
      }
      expect(read.mock.calls).toEqual(submit
        ? [[{ action: 'current' }], [{ action: 'configure', profile: editing, secret: null }]]
        : expected)
    } finally { read.mockRestore() }
  },
)

it('keeps the pending save on a foreign status reply after a Canvas language change', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('saved')
  doc.hash = draft.base_hash = await contentHash(doc.content)
  prepareBoardSave('original-save')
  const before = clone(draft)
  await start(); await openBoard()
  let finish!: (view: DraftView) => void
  const gate = new Promise<DraftView>(resolve => { finish = resolve })
  host.mobileRequest.mockImplementation(request => request.kind === 'draft_status' ? gate : api(request))
  await button('Check original result').trigger('click')
  await flushPromises()
  const field = await selectBoardText()
  await field.setValue('later edit')
  await switchCanvasLanguage('zh-CN')
  const foreign = snapshot()
  foreign.draft.file_id = 'file-b'
  foreign.draft.path = 'other.canvas'
  foreign.pending_save = null
  finish(foreign)
  await flushPromises()
  expect(field.element.value).toBe('later edit')
  expect(wrapper!.get('.titlebar .file-name').text()).toBe('board.canvas')
  expect(wrapper!.text()).toContain('original-save')
  expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save') || r.kind === 'draft_status'))
    .toEqual([{ kind: 'draft_status', draft_id: before.id }])
  expect(doc.content).toBe(board('saved'))
})

it.each(['import', 'configure', 'remove', 'invalid import', 'edit', 'configure failure'])(
  'rechecks an edited handwriting preview on connection change (%s)', async action => {
    const state: handwritingAi.AiState = {
      profile: { endpoint: 'https://saved.example/v1', model: 'saved', protocol: 'openai_chat', vision: true },
      credential_configured: false, native: true, tasks: [],
    }
    const native = vi.spyOn(handwritingAi, 'mobileAi').mockResolvedValueOnce(state)
      .mockRejectedValue(Error('AI_PROFILE_INVALID'))
    if (action === 'configure') native.mockResolvedValueOnce(state)
    if (action === 'remove') native.mockResolvedValueOnce({ ...state, profile: null })
    const analyze = vi.spyOn(handwritingAi, 'analyzeHandwriting').mockResolvedValue('suggestion')
    try {
      const { canvas, before, select, ink, back } = await recoverInkBoard()
      await select('a')
      await ink()
      await flushPromises()
      const form = canvas.get('.native-ai-fields')
      // The user can paste a profile, generate a preview, then import the pasted text.
      if (action.endsWith('import')) await form.get('textarea').setValue(action === 'import'
        ? JSON.stringify({ schema: 1, profile: { ...state.profile, model: 'new' } }) : '{}')
      await button('Generate preview').trigger('click')
      await flushPromises()
      const field = canvas.get<HTMLTextAreaElement>('.ink-preview textarea')
      await field.setValue('校对内容')
      if (action.endsWith('import')) await button('Import profile').trigger('click')
      else if (action === 'edit') await form.get('input[type="url"]').setValue('https://changed.example/v1')
      else await button(action === 'remove' ? 'Remove device connection' : 'Save on this device').trigger('click')
      await flushPromises()
      const add = () => canvas.get('.ink-preview').findAll('button').find(b => b.text() === 'Add text node')!
      if (action !== 'invalid import') {
        expect(add().attributes('disabled')).toBeDefined()
        expect(back()).toBe(true)
        await flushPromises()
        await button('Keep editing').trigger('click')
        await button('I reviewed the changes').trigger('click')
      }
      expect(field.element.value).toBe('校对内容')
      expect(draft).toEqual(before)
      expect(canvas.emitted('update:modelValue')).toBeUndefined()
      await add().trigger('click')
      const nodes = JSON.parse(String(canvas.props('modelValue'))).nodes
      expect(nodes[0].text).toBe('recovered')
      expect(nodes[2].text).toBe('校对内容')
      expect(analyze).toHaveBeenCalledTimes(1)
      expect(native.mock.calls.map(([r]) => r.action)).toEqual(action.startsWith('configure')
        ? ['current', 'configure'] : action === 'remove' ? ['current', 'remove'] : ['current'])
    } finally { native.mockRestore(); analyze.mockRestore() }
  },
)

it.each(['configure', 'remove'])('prevents a stale handwriting preview during a pending connection change (%s)', async action => {
  const state: handwritingAi.AiState = {
    profile: { endpoint: 'https://saved.example/v1', model: 'saved', protocol: 'openai_chat', vision: true },
    credential_configured: false, native: true, tasks: [],
  }
  let finish!: (result: handwritingAi.AiState) => void
  const gate = new Promise<handwritingAi.AiState>(resolve => { finish = resolve })
  const native = vi.spyOn(handwritingAi, 'mobileAi').mockResolvedValueOnce(state).mockResolvedValue(gate)
  const analyze = vi.spyOn(handwritingAi, 'analyzeHandwriting').mockResolvedValue('original preview')
  try {
    const { canvas, before, select, ink } = await recoverInkBoard()
    await select('a')
    await ink()
    await flushPromises()
    await button('Generate preview').trigger('click')
    await flushPromises()
    expect(canvas.find('.ink-preview').exists()).toBe(true)
    const write = button(action === 'remove' ? 'Remove device connection' : 'Save on this device')
    const generate = button('Generate preview')
    for (const control of [write, generate, write]) control.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(analyze).toHaveBeenCalledTimes(1)
    expect(canvas.find('.ink-preview').exists()).toBe(false)
    expect(generate.attributes('disabled')).toBeDefined()
    finish(action === 'remove' ? { ...state, profile: null } : state)
    await flushPromises()
    expect(generate.attributes('disabled')).toBeUndefined()
    expect(canvas.find('.ink-preview').exists()).toBe(false)
    expect(native.mock.calls.map(([r]) => r.action)).toEqual(['current', action])
    expect(draft).toEqual(before)
  } finally { native.mockRestore(); analyze.mockRestore() }
})

it('keeps preview edits but rejects an old review during a pending connection change', async () => {
  const state = { profile: null, credential_configured: false, native: true, tasks: [] }
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  const native = vi.spyOn(handwritingAi, 'mobileAi').mockResolvedValueOnce(state).mockResolvedValue(gate.then(() => state))
  const analyze = vi.spyOn(handwritingAi, 'analyzeHandwriting').mockResolvedValue('original')
  try {
    const { canvas, before, select, ink } = await recoverInkBoard()
    await select('a')
    await ink()
    await button('Generate preview').trigger('click')
    await flushPromises()
    const field = canvas.get<HTMLTextAreaElement>('.ink-preview textarea')
    await field.setValue('first edit')
    await canvas.get('.native-ai-fields input[type="url"]').setValue('https://changed.example/v1')
    const old = button('I reviewed the changes')
    await button('Save on this device').trigger('click')
    expect(button('I reviewed the changes').attributes('disabled')).toBeDefined()
    await field.setValue('second edit')
    finish()
    await flushPromises()
    old.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(field.element.value).toBe('second edit')
    expect(canvas.get('.ink-preview button[data-review]').attributes('disabled')).toBeUndefined()
    expect(canvas.get('.ink-preview .ink-actions button').attributes('disabled')).toBeDefined()
    expect(canvas.emitted('update:modelValue')).toBeUndefined()
    expect(draft).toEqual(before)
    expect(analyze).toHaveBeenCalledTimes(1)
  } finally { native.mockRestore(); analyze.mockRestore() }
})

it('drops a late handwriting preview after reopening for a connection change', async () => {
  let finish!: (text: string) => void
  const gate = new Promise<string>(resolve => { finish = resolve })
  const analyze = vi.spyOn(handwritingAi, 'analyzeHandwriting')
    .mockImplementationOnce(() => gate)
    .mockResolvedValue('new preview')
  const native = vi.spyOn(handwritingAi, 'mobileAi').mockRejectedValue(Error('AI_PLATFORM_UNAVAILABLE'))
  try {
    const { canvas, before, select, ink, back } = await recoverInkBoard()
    await select('a')
    await ink()
    await button('Generate preview').trigger('click')
    await flushPromises()
    expect(back()).toBe(true)
    expect(analyze.mock.calls[0]![1].aborted).toBe(true)
    expect(back()).toBe(true)
    await flushPromises()
    await ink()
    await canvas.get('.native-ai-fields input[type="url"]').setValue('https://changed.example/v1')
    await button('Generate preview').trigger('click')
    await flushPromises()
    const field = canvas.get<HTMLTextAreaElement>('.ink-preview textarea')
    await field.setValue('edited new preview')
    finish('late preview')
    await flushPromises()
    expect(field.element.value).toBe('edited new preview')
    expect(canvas.emitted('update:modelValue')).toBeUndefined()
    expect(analyze).toHaveBeenCalledTimes(2)
    expect(draft).toEqual(before)
  } finally { native.mockRestore(); analyze.mockRestore() }
})

it('lets a recovered Canvas keep the source while rewriting an empty handwriting preview', async () => {
  const analyze = vi.spyOn(handwritingAi, 'analyzeHandwriting').mockResolvedValue('suggestion')
  try {
    const { before, canvas, select, ink } = await recoverInkBoard()
    await select('a')
    await ink()
    await button('Generate preview').trigger('click')
    await flushPromises()
    const field = canvas.get<HTMLTextAreaElement>('.ink-dialog textarea[rows="7"]')
    await field.setValue('')
    expect(canvas.find('textarea[rows="7"]').exists()).toBe(true)
    await field.setValue('   ')
    const save = () => canvas.findAll('.ink-ai button').find(item => item.text() === 'Save as Markdown')!
    await save().trigger('click')
    expect(canvas.emitted('markdown')).toBeUndefined()
    await field.setValue('校对后的正文')
    await save().trigger('click')
    await flushPromises()
    expect(canvas.emitted('markdown')).toEqual([['校对后的正文']])
    expect(analyze).toHaveBeenCalledTimes(1)
    const source = JSON.parse(String(canvas.props('modelValue')))
    expect(source.nodes[0]).toMatchObject({ id: 'a', text: 'recovered' })
    expect(source.nodes[1]).toEqual(JSON.parse(before.content).nodes[1])
    await wrapper!.get('.mobile-dialog input').setValue('Summary')
    await button('Create and edit').trigger('click')
    await flushPromises()
    expect(draft).toMatchObject({ id: 'new-draft', path: 'Summary.md', content: '校对后的正文' })
    expect(doc.content).toBe(board('saved'))
  } finally { analyze.mockRestore() }
})

async function applyReviewedInk(withStrokes = false) {
  const analyze = vi.spyOn(handwritingAi, 'analyzeHandwriting').mockResolvedValue('suggestion')
  try {
    const existing = emptyHandwriting()
    existing.strokes.push({ id: 'ink-a', color: '#123456', width: 3, points: [{ x: 20, y: 40, pressure: .5 }] })
    const { before, canvas, select, ink } = await recoverInkBoard(withStrokes ? existing : undefined)
    await select('a')
    await ink()
    if (withStrokes) await canvas.get('.ink-ai select[aria-label="Action"]').setValue('generate')
    await button('Generate preview').trigger('click')
    await flushPromises()
    await canvas.get('textarea[rows="7"]').setValue('校对结果')
    await canvas.findAll('.ink-ai button').find(item => item.text() === 'Add text node')!.trigger('click')
    const content = String(canvas.props('modelValue'))
    const nodes = JSON.parse(content).nodes
    expect(nodes).toHaveLength(3)
    expect(nodes[0]).toMatchObject({ id: 'a', text: 'recovered' })
    expect(nodes[1]).toEqual(JSON.parse(before.content).nodes[1])
    expect(nodes[2]).toMatchObject({ type: 'text', text: '校对结果' })
    expect(analyze).toHaveBeenCalledTimes(1)
    return { before, canvas, content }
  } finally { analyze.mockRestore() }
}

it.each(['older draft', 'other content', 'other draft', 'other path', 'other base', 'unconfirmed save', 'matching', 'disk full'])(
  'checks the reopened handwriting draft after preview undo and redo (%s)', async scenario => {
    const { before, canvas, content } = await applyReviewedInk(true)
    await button('Undo').trigger('click')
    expect(canvas.props('modelValue')).toBe(before.content)
    await button('Redo').trigger('click')
    expect(canvas.props('modelValue')).toBe(content)
    const writes: MobileRequest[] = []
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'persist_draft') {
        writes.push(request)
        if (scenario === 'disk full' && writes.length === 1) throw Error('DISK_FULL')
      }
      if (request.kind !== 'open_note') return api(request)
      const view = snapshot()
      if (scenario === 'older draft') view.draft = clone(before)
      if (scenario === 'other content') view.draft.content = before.content
      if (scenario === 'other draft') view.draft.id = 'different-draft'
      if (scenario === 'other path') view.draft.path = 'different.canvas'
      if (scenario === 'other base') view.draft.base_hash = 'c'.repeat(64)
      if (scenario === 'unconfirmed save') view.draft.saved_generation = view.draft.generation
      view.draft.edit_session = 'next-session'
      return view
    })
    await openBoard()
    if (scenario === 'disk full') {
      expect(canvas.props('modelValue')).toBe(content)
      expect(wrapper!.text()).toContain('DISK_FULL')
      expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'open_note')).toBe(false)
      await button('Keep draft again').trigger('click')
      await flushPromises()
      await openBoard()
    }
    const reopened = wrapper!.getComponent({ name: 'MobileCanvas' })
    expect(reopened.props('modelValue')).toBe(content)
    expect(JSON.parse(content).nodes[0].opennexusHandwriting).toEqual(JSON.parse(before.content).nodes[0].opennexusHandwriting)
    if (scenario === 'matching' || scenario === 'disk full') {
      expect(reopened.element === canvas.element).toBe(false)
      expect(reopened.find('.canvas-properties').exists()).toBe(false)
    } else {
      expect(reopened.element === canvas.element).toBe(true)
      expect(wrapper!.text()).toContain('MOBILE_EDITOR_CONTENT_CHANGED')
      await button('Undo').trigger('click')
      expect(canvas.props('modelValue')).toBe(before.content)
    }
    const write = { kind: 'persist_draft', draft_id: before.id, edit_session: before.edit_session, generation: 5, content }
    expect(writes).toEqual(scenario === 'disk full' ? [write, write] : [write])
    expect(doc.content).toBe(board('saved'))
    expect(pending).toBeNull()
  },
)

it.each(['wrong operation', 'missing operation', 'prepared', 'committed', 'late commit', 'wrong saved base', 'new external version'])(
  'tracks the original save when reopening a handwriting draft after preview insertion (%s)', async scenario => {
    const { before, canvas, content } = await applyReviewedInk(true)
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'apply_save') {
        await gate
        if (scenario === 'late commit') return api(request)
        if (scenario === 'committed' || scenario === 'wrong saved base' || scenario === 'new external version') {
          await api(request)
          if (scenario !== 'committed') {
            const external = board('external')
            doc = { ...doc, content: external, hash: createHash('sha256').update(external).digest('hex'), revision: 3 }
          }
        }
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      if (request.kind !== 'open_note') return api(request)
      const view = snapshot()
      view.draft.edit_session = 'reopened-lease'
      if (scenario === 'wrong saved base') view.draft.base_hash = doc.hash
      if (scenario === 'wrong operation') view.pending_save!.operation_id = 'other-save'
      if (scenario === 'missing operation') view.pending_save = null
      return view
    })
    await button('Save').trigger('click')
    await flushPromises()
    expect(pending).toMatchObject({ generation: 3, content, operation_id: 'original-native-save' })
    await button('Undo').trigger('click')
    expect(canvas.props('modelValue')).toBe(before.content)
    finish()
    await flushPromises()
    if (scenario === 'late commit') await vi.waitFor(() => expect(wrapper!.get('.save-status').text()).not.toBe('Saving…'))
    await openBoard()
    const rejected = scenario === 'wrong operation' || scenario === 'missing operation' || scenario === 'wrong saved base'
    if (rejected) {
      const code = scenario === 'wrong saved base' ? 'MOBILE_EDITOR_CONTENT_CHANGED' : 'MOBILE_SAVE_NOT_CONFIRMED'
      await vi.waitFor(() => expect(wrapper!.text()).toContain(code))
    } else {
      // Even a prepared save checks the file digest before mounting the new session.
      await vi.waitFor(() => expect(wrapper!.getComponent({ name: 'MobileCanvas' }).element).not.toBe(canvas.element))
    }
    const reopened = wrapper!.getComponent({ name: 'MobileCanvas' })
    expect(reopened.props('modelValue')).toBe(before.content)
    expect(draft).toMatchObject({ generation: 4, content: before.content, file_id: before.file_id })
    expect(reopened.element === canvas.element).toBe(rejected)
    if (rejected || scenario === 'prepared') {
      expect(button('Retry original content').attributes('disabled') !== undefined).toBe(rejected)
      expect(button('Cancel original intent').attributes('disabled') !== undefined).toBe(rejected)
    }
    if (scenario === 'wrong saved base' || scenario === 'new external version') {
      expect(doc.content).toBe(board('external'))
      expect(draft.base_hash).toBe(await contentHash(content))
      if (scenario === 'new external version') expect(wrapper!.get('details.feedback pre').text()).toBe(doc.content)
      else expect(wrapper!.text()).toContain('original-native-save')
    } else if (scenario === 'committed' || scenario === 'late commit') {
      expect(doc.content).toBe(content)
      expect(wrapper!.get('.save-status').text()).toBe('Draft kept on this device')
    } else {
      expect(doc.content).toBe(board('saved'))
      expect(wrapper!.text()).toContain('original-native-save')
    }
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))).toEqual([
      { kind: 'prepare_save', draft_id: before.id, edit_session: before.edit_session, generation: 3 },
      { kind: 'apply_save', operation_id: 'original-native-save' },
    ])
  },
)

it('checks a local copy using the rebased Markdown bytes even when the original cannot be flushed', async () => {
  const original = '![image](' + imagePath + ')'
  draft = { ...draft, content: original, generation: 1 }
  present = false
  await start()
  await wrapper!.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
  await wrapper!.get('.notes-page .note-row').trigger('click'); await flushPromises()
  const editor = EditorView.findFromDOM(wrapper!.get('.cm-editor').element as HTMLElement)!
  editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' 新输入' } })
  const copied = '![image](../' + imagePath + ') 新输入'
  const expected = await contentHash(copied)
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'persist_draft') throw Error('DRAFT_NOT_FOUND')
    if (request.kind === 'create_draft') throw Error('MOBILE_HOST_INTERRUPTED')
    if (request.kind === 'check_draft_copy') return { source_draft_id: draft.id, path: 'New/Copy.md', matching_hash: expected }
    throw Error('Unexpected ' + request.kind)
  })
  await wrapper!.get('.save-target-feedback button').trigger('click')
  await wrapper!.get('.mobile-dialog input').setValue('New/Copy')
  await button('Create and edit').trigger('click'); await flushPromises()
  const startCheck = host.mobileRequest.mock.calls.length
  await button('Check local copy').trigger('click')
  await vi.waitFor(() => expect(wrapper!.text()).toContain('matching local draft'))
  expect(host.mobileRequest.mock.calls.slice(startCheck).map(([r]) => r)).toEqual([
    { kind: 'check_draft_copy', source_draft_id: draft.id, path: 'New/Copy.md', expected },
  ])
  expect(editor.state.doc.toString()).toBe(original + ' 新输入')
  expect(draft.content).toBe(original)
})

it.each(['match', 'no match', 'wrong digest', 'wrong path', 'wrong source', 'missing reply', 'interrupted', 'late edit', 'late field', 'closed', 'retry'])(
  'checks a local copy in place after losing the handwriting session (%s)', async scenario => {
    const { before, canvas } = await applyReviewedInk(true)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let reads = 0
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'apply_save' || request.kind === 'create_draft') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'persist_draft' && request.generation > 3) throw Error('DRAFT_SESSION_CHANGED')
      if (request.kind !== 'check_draft_copy') return api(request)
      reads++
      await gate
      if (scenario === 'interrupted' || (scenario === 'retry' && reads === 1)) throw Error('MOBILE_HOST_INTERRUPTED')
      if (scenario === 'missing reply') return null
      return {
        path: scenario === 'wrong path' ? 'unrelated.canvas' : request.path,
        source_draft_id: scenario === 'wrong source' ? 'other' : request.source_draft_id,
        matching_hash: scenario === 'wrong digest' ? 'a'.repeat(64) : scenario === 'no match' ? null : request.expected,
      }
    })
    await button('Save').trigger('click'); await flushPromises()
    const original = clone(pending)
    await (await selectBoardText()).setValue('unsaved input')
    const content = String(canvas.props('modelValue'))
    await wrapper!.get('.file-actions summary').trigger('click')
    await button('Keep as a new note').trigger('click')
    await wrapper!.get('.mobile-dialog input').setValue('New//./手写')
    const form = wrapper!.get('.mobile-dialog form')
    await form.trigger('submit'); await flushPromises()
    const start = host.mobileRequest.mock.calls.length
    const check = button('Check local copy')
    await check.trigger('click'); await check.trigger('click')
    await vi.waitFor(() => expect(reads).toBe(1))
    if (scenario === 'closed') {
      await form.get('.button-row button[type="button"]').trigger('click')
      await button('Keep as a new note').trigger('click')
      await wrapper!.get('.mobile-dialog input').setValue('Different')
    }
    if (scenario === 'late edit') canvas.vm.$emit('update:modelValue', content.replace('unsaved input', 'latest input'))
    if (scenario === 'late field') {
      canvas.vm.$emit('validation', true)
      canvas.vm.$emit('validation', false)
    }
    release(); await flushPromises()
    if (scenario === 'retry') {
      expect(wrapper!.text()).toContain('Could not check')
      await check.trigger('click')
      await vi.waitFor(() => expect(reads).toBe(2))
      await flushPromises()
    }
    const matched = scenario === 'match' || scenario === 'retry'
    expect(wrapper!.text().includes('matching local draft')).toBe(matched)
    if (scenario === 'no match') expect(wrapper!.text()).toContain('No identical')
    if (scenario === 'closed') expect(wrapper!.get<HTMLInputElement>('.mobile-dialog input').element.value).toBe('Different')
    else {
      await form.trigger('submit'); await flushPromises()
      expect(button('Create and edit').attributes('disabled')).toBeDefined()
    }
    const expected = await contentHash(content)
    const requests = host.mobileRequest.mock.calls.slice(start).map(([r]) => r)
    expect(requests).toEqual(Array.from({ length: scenario === 'retry' ? 2 : 1 }, () => ({
      kind: 'check_draft_copy', source_draft_id: before.id, path: 'New/手写.canvas', expected,
    })))
    expect(canvas.props('modelValue')).toBe(scenario === 'late edit' ? content.replace('unsaved input', 'latest input') : content)
    expect(wrapper!.text()).toContain('original-native-save')
    expect(pending).toEqual(original)
    expect(draft.content).not.toBe(content)
    expect(doc.content).toBe(board('saved'))
  },
)

it.each(['background', 'late comparison', 'original status', 'committed status', 'failed status', 'back and edit'])(
  'keeps handwriting input across the copy review lifecycle (%s)', async scenario => {
    let back!: () => void
    host.mobileCapabilities.mockResolvedValueOnce({
      protocol: 1, platform: 'android', workspace: true, notes: true, navigation: true, version: '0.1.0-dev1',
    })
    host.mobileOnBack.mockImplementationOnce(async (handler: () => void) => {
      back = handler
      return { unregister: vi.fn() }
    })
    const { before, canvas } = await applyReviewedInk(true)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let reads = 0
    const start = host.mobileRequest.mock.calls.length
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'apply_save' || request.kind === 'create_draft') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'persist_draft' && request.generation > 3) throw Error('DRAFT_SESSION_CHANGED')
      if (request.kind === 'draft_status' && scenario.endsWith('status')) {
        await gate
        if (scenario === 'failed status') throw Error('DRAFT_SESSION_CHANGED')
        if (scenario === 'committed status') {
          // Only the frozen generation reached the file while the reply was lost.
          doc = { ...doc, content: pending!.content, hash: await contentHash(pending!.content), revision: 2 }
          draft = { ...draft, base_hash: doc.hash, saved_generation: pending!.generation }
          pending = null
        }
      }
      if (request.kind === 'check_draft_copy') {
        const read = ++reads
        if (read === 1 && scenario === 'late comparison') await gate
        return { source_draft_id: before.id, path: request.path, matching_hash: read === 1 ? request.expected : null }
      }
      return api(request)
    })
    await button('Save').trigger('click'); await flushPromises()
    const original = clone(pending)
    await (await selectBoardText()).setValue('unsaved input')
    let content = String(canvas.props('modelValue'))
    const show = async () => {
      await button('Keep as a new note').trigger('click')
      return wrapper!.get('.mobile-dialog form')
    }
    const form = await show()
    await form.get('input').setValue('New/手写')
    await form.trigger('submit'); await flushPromises()
    if (scenario.endsWith('status')) {
      back(); await flushPromises()
      await button('Check original result').trigger('click'); await flushPromises()
      await show()
      expect(button('Check local copy').attributes('disabled')).toBeDefined()
      await button('Check local copy').trigger('click')
      expect(reads).toBe(0)
      release(); await flushPromises()
      if (scenario === 'committed status') await vi.waitFor(() => expect(wrapper!.text()).not.toContain('Check original result'))
      await vi.waitFor(() => expect(button('Check local copy').attributes('disabled')).toBeUndefined())
    }
    await button('Check local copy').trigger('click')
    await vi.waitFor(() => expect(reads).toBe(1))
    await flushPromises()
    if (scenario !== 'late comparison') expect(wrapper!.text()).toContain('matching local draft')
    if (scenario === 'back and edit') {
      back(); await flushPromises()
      expect(wrapper!.find('.mobile-dialog form').exists()).toBe(false)
      await (await selectBoardText()).setValue('edited after checking')
      content = String(canvas.props('modelValue'))
      expect(content).toContain('edited after checking')
      await show()
    } else if (!scenario.endsWith('status')) {
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      try {
        document.dispatchEvent(new Event('visibilitychange')); await flushPromises()
        await button('Check local copy').trigger('click'); await flushPromises()
        expect(reads).toBe(1)
        visibility.mockReturnValue('visible')
        document.dispatchEvent(new Event('visibilitychange')); await flushPromises()
      } finally { visibility.mockRestore() }
      expect(wrapper!.text()).toContain('Check the local copy again')
    }
    if (!scenario.endsWith('status')) {
      expect(wrapper!.text()).not.toContain('matching local draft')
      await button('Check local copy').trigger('click')
      await vi.waitFor(() => expect(reads).toBe(2))
      release(); await flushPromises()
      expect(wrapper!.text()).toContain('No identical new draft')
    }
    expect(button('Create and edit').attributes('disabled')).toBeDefined()
    back(); await flushPromises()
    expect(wrapper!.find('.mobile-dialog form').exists()).toBe(false)
    await wrapper!.get('.titlebar button[aria-label="Back"]').trigger('click'); await flushPromises()
    expect(host.mobileBackground).not.toHaveBeenCalled()
    const activeCanvas = wrapper!.getComponent({ name: 'MobileCanvas' })
    expect(activeCanvas.element).toBe(canvas.element)
    expect(activeCanvas.props('modelValue')).toBe(content)
    expect(wrapper!.text()).toContain('DRAFT_SESSION_CHANGED')
    const committed = scenario === 'committed status'
    expect(wrapper!.text().includes('original-native-save')).toBe(!committed)
    expect(pending).toEqual(committed ? null : original)
    expect(doc.content).toBe(committed ? original!.content : board('saved'))
    expect(doc.content).not.toBe(content)
    const requests = host.mobileRequest.mock.calls.slice(start).map(([r]) => r)
    expect(requests.filter(r => r.kind.endsWith('_save') || r.kind === 'create_draft' || r.kind === 'open_draft')
      .map(r => r.kind)).toEqual(['prepare_save', 'apply_save', 'create_draft'])
    expect(requests.filter(r => r.kind === 'check_draft_copy').at(-1)).toEqual({
      kind: 'check_draft_copy', source_draft_id: before.id, path: 'New/手写.canvas', expected: await contentHash(content),
    })
  },
)

it.each(['matched', 'reply during composition', 'reply after cancel', 'change fallback', 'new path'])(
  'invalidates the copy comparison during path composition (%s)', async scenario => {
    const { before, canvas } = await applyReviewedInk(true)
    const path = 'New/手写.canvas'
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let reads = 0
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'apply_save' || request.kind === 'create_draft') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'persist_draft' && request.generation > 3) throw Error('DRAFT_SESSION_CHANGED')
      if (request.kind !== 'check_draft_copy') return api(request)
      const first = ++reads === 1
      if (first) await gate
      return { source_draft_id: before.id, path, matching_hash: first ? request.expected : null }
    })
    await button('Save').trigger('click'); await flushPromises()
    const original = clone(pending)
    await (await selectBoardText()).setValue('unsaved input')
    const content = String(canvas.props('modelValue'))
    await button('Keep as a new note').trigger('click')
    const form = wrapper!.get('.mobile-dialog form')
    const input = form.get<HTMLInputElement>('input')
    expect(form.text()).toContain('write the .canvas file')
    await input.setValue(path)
    await form.trigger('submit'); await flushPromises()
    const start = host.mobileRequest.mock.calls.length
    await button('Check local copy').trigger('click')
    await vi.waitFor(() => expect(reads).toBe(1))
    if (scenario === 'matched') {
      release(); await flushPromises()
      expect(form.text()).toContain('matching local draft')
    }
    await input.trigger('compositionstart')
    input.element.value = 'New/候选'
    await input.trigger('input')
    if (scenario === 'reply during composition') { release(); await flushPromises() }
    expect(form.text()).not.toContain('matching local draft')
    expect(form.text()).not.toContain(path)
    expect(button('Check local copy').attributes('disabled')).toBeDefined()
    await form.trigger('submit')
    expect(button('Create and edit').attributes('disabled')).toBeDefined()
    if (scenario !== 'new path') input.element.value = path
    await input.trigger(scenario === 'change fallback' ? 'change' : 'compositionend')
    if (scenario === 'new path') {
      expect(input.element.value).toBe('New/候选')
      expect(button('Create and edit').attributes('disabled')).toBeUndefined()
      await input.setValue(path)
    }
    expect(reads).toBe(1)
    if (scenario === 'reply after cancel') { release(); await flushPromises() }
    expect(form.text()).not.toContain('matching local draft')
    expect(form.text()).not.toContain('The input changed')
    expect(button('Create and edit').attributes('disabled')).toBeDefined()
    await button('Check local copy').trigger('click')
    await vi.waitFor(() => expect(reads).toBe(2))
    release(); await flushPromises()
    expect(form.text()).toContain('No identical new draft')
    const check = { kind: 'check_draft_copy', source_draft_id: before.id, path, expected: await contentHash(content) }
    expect(host.mobileRequest.mock.calls.slice(start).map(([request]) => request)).toEqual([check, check])
    expect(canvas.props('modelValue')).toBe(content)
    expect(pending).toEqual(original)
    expect(doc.content).toBe(board('saved'))
  },
)

it.each(['old language', 'old composition', 'late match', 'late error'])(
  'isolates a reopened bilingual copy dialog from stale events and replies (%s)', async scenario => {
    const { before, canvas } = await applyReviewedInk(true)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let reads = 0
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'apply_save' || request.kind === 'create_draft') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'persist_draft' && request.generation > 3) throw Error('DRAFT_SESSION_CHANGED')
      if (request.kind !== 'check_draft_copy') return api(request)
      const first = ++reads === 1
      if (first) {
        await gate
        if (scenario === 'late error') throw Error('MOBILE_HOST_INTERRUPTED')
      }
      return { source_draft_id: before.id, path: request.path, matching_hash: first ? request.expected : null }
    })
    await button('Save').trigger('click'); await flushPromises()
    const original = clone(pending)
    const path = 'New/手写.canvas'
    await (await selectBoardText()).setValue('first input')
    const first = String(canvas.props('modelValue'))
    await button('Keep as a new note').trigger('click')
    const old = wrapper!.get('.mobile-dialog')
    const oldInput = old.get<HTMLInputElement>('input')
    const oldLanguage = old.get('.dialog-language select')
    await oldInput.setValue(path)
    await old.get('form').trigger('submit'); await flushPromises()
    await button('Check local copy').trigger('click')
    await vi.waitFor(() => expect(reads).toBe(1))
    await oldLanguage.setValue('zh-CN')
    await old.get('.button-row button[type="button"]').trigger('click')
    await flushPromises()
    await (await selectBoardText()).setValue('latest input')
    const latest = String(canvas.props('modelValue'))
    expect(latest).not.toBe(first)
    await button('保留为新笔记').trigger('click')
    const current = wrapper!.get('.mobile-dialog')
    const field = current.get<HTMLInputElement>('input')
    const language = current.get<HTMLSelectElement>('.dialog-language select')
    expect(field.element.value).toBe(path)
    if (scenario === 'old language') {
      await oldLanguage.setValue('en')
      expect(language.element.value).toBe('zh-CN')
      expect(document.documentElement.lang).toBe('zh-CN')
      expect(localStorage.getItem('opennexus.mobile.language')).toBe('zh-CN')
    }
    if (scenario === 'old composition') {
      await field.trigger('compositionstart')
      field.element.value = '候选'
      await field.trigger('input')
      await language.setValue('en')
      await oldInput.trigger('compositionstart')
      oldInput.element.value = 'wrong'
      await oldInput.trigger('compositionend')
      await oldInput.trigger('change')
      expect(field.element.value).toBe('候选')
      expect(button('Create and edit').attributes('disabled')).toBeDefined()
      await field.trigger('compositionend')
      expect(button('Create and edit').attributes('disabled')).toBeUndefined()
      await field.setValue(path)
      await language.setValue('zh-CN')
    }
    if (scenario === 'late match') {
      release(); await flushPromises()
      expect(current.text()).not.toContain('核对时找到内容相同的本地草稿')
    }
    await button('核对本地副本').trigger('click')
    await vi.waitFor(() => expect(reads).toBe(2))
    await flushPromises()
    expect(current.text()).toContain('未找到完全相同的新草稿')
    release(); await flushPromises()
    await language.setValue('en')
    expect(current.text()).toContain('No identical new draft')
    expect(field.element.value).toBe(path)
    expect(button('Create and edit').attributes('disabled')).toBeDefined()
    expect(canvas.props('modelValue')).toBe(latest)
    expect(pending).toEqual(original)
    expect(doc.content).toBe(board('saved'))
    const requests = host.mobileRequest.mock.calls.map(([r]) => r)
    const check = { kind: 'check_draft_copy', source_draft_id: before.id, path }
    expect(requests.filter(r => r.kind === 'check_draft_copy')).toEqual([
      { ...check, expected: await contentHash(first) },
      { ...check, expected: await contentHash(latest) },
    ])
    expect(requests.filter(r => r.kind === 'create_draft' || r.kind.endsWith('_save')).map(r => r.kind))
      .toEqual(['prepare_save', 'apply_save', 'create_draft'])
  },
)

it.each(['lost', 'occupied', 'new input', 'wrong content', 'late response', 'new path', 'other attempt'])(
  'reopens a copy review without replaying a handwriting rescue (%s)', async scenario => {
    const { before, canvas } = await applyReviewedInk(true)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const path = 'New/手写.canvas'
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'apply_save') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'persist_draft' && request.generation > 3) throw Error('DRAFT_SESSION_CHANGED')
      if (request.kind === 'create_draft') {
        if (request.path === 'Different.canvas' && scenario === 'new path') return {
          ...snapshot(), current: null, pending_save: null, draft: {
            id: 'rescued', edit_session: 'fresh', file_id: null, base_hash: '',
            path: request.path, content: request.content, generation: 1, saved_generation: 0,
          },
        }
        throw Error(scenario === 'occupied' ? 'DRAFT_PATH_IN_USE' : 'MOBILE_HOST_INTERRUPTED')
      }
      if (request.kind === 'check_draft_copy') {
        if (scenario === 'late response') await gate
        return { source_draft_id: before.id, path, matching_hash: scenario === 'wrong content' ? null : request.expected }
      }
      return api(request)
    })
    await button('Save').trigger('click'); await flushPromises()
    const original = clone(pending)
    await (await selectBoardText()).setValue('first rescue')
    const first = String(canvas.props('modelValue'))
    const show = async () => {
      await button('Keep as a new note').trigger('click')
      return wrapper!.get('.mobile-dialog form')
    }
    const close = () => wrapper!.get('.mobile-dialog .button-row button[type="button"]').trigger('click')
    const form = await show()
    await form.get('input').setValue('New//./手写')
    await form.trigger('submit'); await flushPromises()
    if (scenario === 'occupied') expect(form.text()).toContain('already uses this path')
    await close()
    if (scenario === 'new input') await (await selectBoardText()).setValue('later handwriting')
    const latest = String(canvas.props('modelValue'))
    if (scenario === 'other attempt') {
      const other = await show()
      await other.get('input').setValue('Different')
      await other.trigger('submit'); await flushPromises()
      await close()
    }
    const start = host.mobileRequest.mock.calls.length
    const next = await show()
    const input = next.get<HTMLInputElement>('input')
    expect(input.element.value).toBe(scenario === 'other attempt' ? 'Different.canvas' : path)
    await input.setValue(' New//./手写 ')
    await next.trigger('submit'); await flushPromises()
    expect(host.mobileRequest.mock.calls.slice(start)).toEqual([])
    expect(button('Create and edit').attributes('disabled')).toBeDefined()
    await button('Check local copy').trigger('click')
    await vi.waitFor(() => expect(host.mobileRequest.mock.calls.length).toBe(start + 1))
    if (scenario === 'late response') {
      await input.setValue('Different')
      await input.setValue(path)
    }
    release(); await flushPromises()
    expect(host.mobileRequest.mock.calls.slice(start).map(([r]) => r)).toEqual([
      { kind: 'check_draft_copy', source_draft_id: before.id, path, expected: await contentHash(latest) },
    ])
    expect(next.text().includes('matching local draft')).toBe(!['wrong content', 'late response'].includes(scenario))
    if (scenario === 'new input') expect(latest).not.toBe(first)
    expect(canvas.props('modelValue')).toBe(latest)
    expect(wrapper!.text()).toContain('original-native-save')
    if (scenario === 'new path') {
      await input.setValue('Different')
      expect(button('Create and edit').attributes('disabled')).toBeUndefined()
      await next.trigger('submit'); await flushPromises()
      expect(wrapper!.get('.titlebar .file-name').text()).toBe('Different.canvas')
      expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(latest)
    }
    const requests = host.mobileRequest.mock.calls.map(([r]) => r)
    expect(requests.filter(r => r.kind === 'create_draft' && r.path === path)).toHaveLength(1)
    expect(requests.filter(r => r.kind.endsWith('_save')).map(r => r.kind)).toEqual(['prepare_save', 'apply_save'])
    expect(pending).toEqual(original)
    expect(doc.content).toBe(board('saved'))
  },
)

it.each(['original', 'RAM only', 'copy', 'occupied', 'newer', 'swapped ID', 'wrong bytes', 'foreign file',
  'foreign base', 'false save', 'foreign error', 'foreign mutation', 'invalid size', 'zero generation'])(
  'recovers only the selected stored canvas after a lost copy reply (%s)', async scenario => {
    const { canvas } = await applyReviewedInk(true)
    const path = '手写/Copy.canvas'
    let copy: Draft | undefined
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'apply_save') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'persist_draft' && request.generation > 3) throw Error('DRAFT_SESSION_CHANGED')
      if (request.kind !== 'create_draft') return api(request)
      if (scenario !== 'RAM only') {
        copy = { id: 'copy-id', file_id: null, base_hash: '', path: request.path, generation: 1, saved_generation: 0,
          edit_session: 'copy-session', content: scenario === 'occupied' ? board('different') : request.content! }
      }
      throw Error('MOBILE_HOST_INTERRUPTED')
    })
    await button('Save').trigger('click'); await flushPromises()
    const original = snapshot()
    expect(original.pending_save?.operation_id).toBe('original-native-save')
    await (await selectBoardText()).setValue('仅在编辑器中 \u{1f58b}')
    const latest = String(canvas.props('modelValue'))
    expect(latest).not.toBe(original.draft.content)
    await button('Keep as a new note').trigger('click')
    await wrapper!.get('.mobile-dialog input').setValue(path)
    await wrapper!.get('.mobile-dialog form').trigger('submit'); await flushPromises()
    expect(button('Check local copy').attributes('disabled')).toBeUndefined()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'create_draft').map(([r]) => r))
      .toEqual([{ kind: 'create_draft', path, content: latest }])
    wrapper!.unmount(); wrapper = undefined

    // A fresh renderer gets only native list rows and the selected checkout.
    const stored = copy ? [copy, original.draft] : [original.draft]
    const items = stored.map(({ id, file_id, path, generation, saved_generation, content }) =>
      ({ id, file_id, path, generation, saved_generation, bytes: new TextEncoder().encode(content).length }))
    if (scenario === 'invalid size') items[0].bytes = -1
    if (scenario === 'zero generation') items[0].generation = 0
    const startAt = host.mobileRequest.mock.calls.length
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_drafts') return { items, total: items.length }
      if (request.kind !== 'open_draft') return api(request)
      if (request.draft_id === original.draft.id) {
        return { ...original, draft: { ...original.draft, edit_session: 'reopened' } }
      }
      const view: DraftView = { draft: { ...copy!, edit_session: 'fresh' }, current: null, current_error: null,
        pending_save: null, pending_mutation: null, pending_image: null }
      if (scenario === 'swapped ID') view.draft.id = 'replacement'
      if (scenario === 'wrong bytes') view.draft.content = board('shorter')
      if (scenario === 'foreign file') view.current = clone(doc)
      if (scenario === 'foreign error') view.current_error = 'FILE_NOT_FOUND'
      if (scenario === 'foreign mutation') view.pending_mutation = {
        operation_id: 'unrelated', file_id: doc.file_id, kind: 'delete', path: doc.path,
        destination: '', expected: doc.hash, state: 'prepared', error: null,
      }
      if (scenario === 'foreign base') view.draft.base_hash = doc.hash
      if (scenario === 'false save') view.draft.saved_generation = 1
      if (scenario === 'newer') { view.draft.generation++; view.draft.content = board('later edit') }
      return view
    })
    const app = await start()
    await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    const rows = app.findAll('.notes-page .note-row')
    expect(rows.map(row => row.get('strong').text())).toEqual(items.map(item => item.path))
    const source = scenario === 'original' || scenario === 'RAM only'
    const selected = source ? original.draft : copy!
    await rows.find(row => row.get('strong').text() === selected.path)!.trigger('click'); await flushPromises()
    if (!source && !['copy', 'occupied', 'newer'].includes(scenario)) {
      expect(app.find('.editor-page').exists()).toBe(false)
      expect(app.find('.notes-page').exists()).toBe(true)
    } else {
      // Recovery of the original also awaits the file digest before mounting.
      if (source) await vi.waitFor(() => expect(app.findComponent({ name: 'MobileCanvas' }).exists()).toBe(true))
      const content = app.getComponent({ name: 'MobileCanvas' }).props('modelValue')
      expect(content).toBe(scenario === 'newer' ? board('later edit') : selected.content)
      expect(content === latest).toBe(scenario === 'copy')
      expect(app.text().includes('original-native-save')).toBe(source)
    }
    const actions = host.mobileRequest.mock.calls.slice(startAt).map(([r]) => r).filter(r => !r.kind.startsWith('list_'))
    const invalidRow = scenario === 'invalid size' || scenario === 'zero generation'
    expect(actions).toEqual(invalidRow ? [] : [{ kind: 'open_draft', draft_id: selected.id }])
    expect(snapshot()).toEqual(original)
  },
)

it.each(['unknown', 'no response', 'already exists', 'ok'])(
  'keeps a handwriting rescue copy separate from a missing original (%s)', async scenario => {
    present = false
    const { canvas, content } = await applyReviewedInk(true)
    const stored = clone(draft)
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind !== 'create_draft') return api(request)
      if (scenario === 'unknown') throw Error('DATABASE_ERROR')
      if (scenario === 'no response') return undefined
      if (scenario === 'already exists') throw Error('DRAFT_PATH_IN_USE')
      return { ...snapshot(), current_error: null, draft: { id: 'new', edit_session: 'fresh',
        file_id: null, path: request.path, content: request.content, base_hash: '', generation: 1, saved_generation: 0 } }
    })
    await wrapper!.get('.save-target-feedback button').trigger('click')
    await wrapper!.get('.mobile-dialog input').setValue('New')
    const form = wrapper!.get('.mobile-dialog form')
    await form.trigger('submit'); await flushPromises()
    if (scenario === 'ok') {
      expect(wrapper!.get('.titlebar .file-name').text()).toBe('New.canvas')
      expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(content)
    } else {
      if (scenario === 'already exists') {
        expect(button('Create and edit').attributes('disabled')).toBeDefined()
        expect(button('Check local copy').attributes('disabled')).toBeUndefined()
        await form.get('input').setValue('Another')
        expect(button('Create and edit').attributes('disabled')).toBeUndefined()
      } else {
        await form.trigger('submit'); await flushPromises()
        expect(wrapper!.get('.mobile-dialog [role="alert"]').text()).toContain('New.canvas')
      }
      await wrapper!.get('.mobile-dialog .button-row button[type="button"]').trigger('click')
      expect(canvas.props('modelValue')).toBe(content)
      expect(wrapper!.get('.save-target-feedback').text()).toContain('no longer available')
    }
    expect(draft).toMatchObject({ id: stored.id, content, path: stored.path })
    const requests = host.mobileRequest.mock.calls.map(([r]) => r)
    expect(requests.filter(r => r.kind === 'create_draft')).toEqual([{ kind: 'create_draft', path: 'New.canvas', content }])
    expect(requests.some(r => r.kind.endsWith('_save'))).toBe(false)
    expect(doc.content).toBe(board('saved'))
  },
)

it.each(['lost receipt', 'wrong path', 'late field', 'late path', 'during flush', 'late input', 'double submit', 'disk full'])(
  'guards the handwriting rescue copy (%s)', async scenario => {
    const { before, canvas, content } = await applyReviewedInk(true)
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let copying = false
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'apply_save') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'persist_draft' && copying) {
        if (scenario === 'during flush') await gate
        throw Error('DRAFT_SESSION_CHANGED')
      }
      if (request.kind !== 'create_draft') return api(request)
      await gate
      if (scenario === 'lost receipt') throw Error('MOBILE_HOST_INTERRUPTED')
      if (scenario === 'disk full') throw Error('DISK_FULL')
      return { ...snapshot(), current: null, pending_save: null,
        draft: { id: 'rescued', edit_session: 'fresh', file_id: null, base_hash: '',
          path: scenario === 'wrong path' ? 'other.canvas' : request.path,
          content: request.content, generation: 1, saved_generation: 0 } }
    })
    await button('Save').trigger('click'); await flushPromises()
    const original = clone(pending)
    expect(original?.operation_id).toBe('original-native-save')
    copying = true
    await (await selectBoardText()).setValue('edited after save')
    const latest = String(canvas.props('modelValue'))
    expect(JSON.parse(latest).nodes[0].opennexusHandwriting).toEqual(JSON.parse(content).nodes[0].opennexusHandwriting)
    await wrapper!.get('.file-actions summary').trigger('click')
    await button('Keep as a new note').trigger('click')
    const input = wrapper!.get('.mobile-dialog input'), form = wrapper!.get('.mobile-dialog form')
    await input.setValue('Folder//./Recovered')
    await form.trigger('submit'); await flushPromises()
    await form.trigger('submit')
    if (scenario === 'late field' || scenario === 'during flush') canvas.vm.$emit('validation', true)
    if (scenario === 'late path') (input.element as HTMLInputElement).value = 'different'
    const retained = scenario === 'late input' ? latest.replace('edited after save', 'latest text') : latest
    if (scenario === 'late input') canvas.vm.$emit('update:modelValue', retained)
    release(); await flushPromises()
    if (scenario === 'double submit') {
      expect(wrapper!.get('.titlebar .file-name').text()).toContain('Recovered.canvas')
      expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(latest)
    } else {
      expect(wrapper!.get('.titlebar .file-name').text()).toContain(before.path.split('/').at(-1))
      expect(wrapper!.text()).toContain('original-native-save')
      expect(canvas.props('modelValue')).toBe(retained)
      const alert = wrapper!.get('.mobile-dialog [role="alert"]')
      expect(alert.text()).not.toBe('')
      if (scenario === 'lost receipt' || scenario === 'wrong path') {
        await form.trigger('submit'); await flushPromises()
        expect(alert.text()).toContain('Recover drafts')
        expect(alert.text()).toContain('Folder/Recovered.canvas')
        expect(button('Create and edit').attributes('disabled')).toBeDefined()
      }
      if (scenario === 'disk full') expect(button('Create and edit').attributes('disabled')).toBeUndefined()
    }
    const requests = host.mobileRequest.mock.calls.map(([r]) => r)
    expect(requests.filter(r => r.kind === 'create_draft')).toEqual(scenario === 'during flush' ? [] :
      [{ kind: 'create_draft', path: 'Folder/Recovered.canvas', content: latest }])
    expect(requests.filter(r => r.kind.endsWith('_save')).map(r => r.kind)).toEqual(['prepare_save', 'apply_save'])
    expect(pending).toEqual(original)
    expect(doc.content).toBe(board('saved'))
  },
)

it.each(['retry', 'cancel', 'status', 'persist', 'missing', 'verified', 'copy', 'copy failed'])(
  'protects a handwriting save after a disputed checkout (%s)', async scenario => {
    const { before, canvas, content } = await applyReviewedInk(true)
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'apply_save') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind === 'cancel_save') throw Error('Unexpected cancellation')
      if (request.kind === 'open_note' || request.kind === 'draft_status') {
        const view = snapshot()
        if (request.kind === 'draft_status' && scenario === 'verified') return view
        view.draft.edit_session = 'rotated'
        if (request.kind === 'open_note') view.pending_save!.operation_id = 'different-save'
        return view
      }
      if (request.kind === 'persist_draft' && request.generation > 3) {
        throw Error(scenario === 'missing' ? 'DRAFT_NOT_FOUND' : 'DRAFT_SESSION_CHANGED')
      }
      if (request.kind === 'create_draft') {
        if (scenario === 'copy failed') throw Error('DISK_FULL')
        return { ...snapshot(), pending_save: null, current: null,
          draft: { id: 'rescued', edit_session: 'fresh', path: request.path, file_id: null, base_hash: '',
            content: request.content, generation: 1, saved_generation: 0 } }
      }
      return api(request)
    })
    await button('Save').trigger('click')
    await flushPromises()
    const original = clone(pending)
    const saveRequests = () => host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))
    const sent = [
      { kind: 'prepare_save', draft_id: before.id, edit_session: before.edit_session, generation: 3 },
      { kind: 'apply_save', operation_id: 'original-native-save' },
    ]
    expect(saveRequests()).toEqual(sent)
    if (scenario === 'status') {
      await button('Check original result').trigger('click')
      await flushPromises()
    } else if (!['persist', 'missing'].includes(scenario)) await openBoard()
    expect(canvas.props('modelValue')).toBe(content)
    const field = await selectBoardText()
    await field.setValue('more input')
    const latest = String(canvas.props('modelValue'))
    const nodes = JSON.parse(latest).nodes
    expect(nodes[0].text).toBe('more input')
    expect(nodes[0].opennexusHandwriting).toEqual(JSON.parse(content).nodes[0].opennexusHandwriting)
    expect(nodes[2].text).toBe('校对结果')
    if (['persist', 'missing', 'copy', 'copy failed'].includes(scenario)) {
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
      finally { visibility.mockRestore() }
      expect(wrapper!.text()).toContain(scenario === 'missing' ? 'DRAFT_NOT_FOUND' : 'DRAFT_SESSION_CHANGED')
    }
    const action = button(scenario === 'cancel' ? 'Cancel original intent' : 'Retry original content')
    action.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(saveRequests()).toEqual(sent)
    expect(action.attributes('disabled')).toBeDefined()
    expect(wrapper!.text()).toContain('original-native-save')
    expect(button('Check original result').attributes('disabled')).toBeUndefined()
    if (scenario === 'verified') {
      await button('Check original result').trigger('click')
      await vi.waitFor(() => expect(button('Retry original content').attributes('disabled')).toBeUndefined())
      expect(button('Cancel original intent').attributes('disabled')).toBeUndefined()
    }
    if (scenario.startsWith('copy')) {
      await wrapper!.get('.file-actions summary').trigger('click')
      await button('Keep as a new note').trigger('click')
      await wrapper!.get('.mobile-dialog input').setValue('Rescued')
      await wrapper!.get('.mobile-dialog form').trigger('submit')
      await flushPromises()
      expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind === 'create_draft'))
        .toEqual([{ kind: 'create_draft', path: 'Rescued.canvas', content: latest }])
      if (scenario === 'copy') {
        expect(wrapper!.get('.titlebar .file-name').text()).toBe('Rescued.canvas')
        expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(latest)
        expect(wrapper!.text()).not.toContain('original-native-save')
      } else {
        expect(wrapper!.get('.mobile-dialog [role="alert"]').text()).not.toBe('')
        expect(wrapper!.text()).toContain('original-native-save')
        expect(canvas.props('modelValue')).toBe(latest)
      }
    }
    for (const [request] of host.mobileRequest.mock.calls) {
      if (request.kind === 'persist_draft') expect(request.edit_session).toBe(before.edit_session)
    }
    expect(saveRequests()).toEqual(sent)
    expect(pending).toEqual(original)
    expect(doc.content).toBe(board('saved'))
  },
)

it.each(['disk full', 'lost receipt', 'foreign file', 'undo'])(
  'keeps a recovered handwriting draft through a failed switch and explicit retry (%s)', async scenario => {
    const other = { ...doc, file_id: 'file-b', path: 'other.canvas', content: board('second') }
    const writes: MobileRequest[] = []
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_notes') return { items: [clone(doc), other], total: 2, directories: [], unsearched_large_notes: 0 }
      if (request.kind === 'open_note') {
        expect(request.file_id).toBe(other.file_id)
        return { ...snapshot(), current: other, draft: { ...draft, id: 'draft-b', file_id: other.file_id,
          path: other.path, content: other.content, edit_session: 'lease-b', generation: 0, saved_generation: 0 } }
      }
      if (request.kind === 'persist_draft') {
        writes.push(request)
        if (writes.length === 1) {
          if (scenario === 'disk full') throw Error('DISK_FULL')
          if (scenario === 'foreign file') return { ...draft, generation: request.generation, content: request.content, file_id: other.file_id }
          await api(request)
          throw Error('MOBILE_HOST_INTERRUPTED')
        }
      }
      return api(request)
    })
    const { before, canvas, content } = await applyReviewedInk()
    const switchFile = async () => {
      await wrapper!.get('.tree-node[aria-label="other.canvas"]').trigger('click')
      await flushPromises()
    }
    await switchFile()
    expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'open_note')).toBe(false)
    expect(canvas.props('modelValue')).toBe(content)
    const first = { kind: 'persist_draft', draft_id: before.id, edit_session: before.edit_session, generation: 3, content }
    expect(writes).toEqual([first])
    if (scenario === 'undo') await button('Undo').trigger('click')
    else { await button('Keep draft again').trigger('click'); await flushPromises() }
    await switchFile()
    const latest = scenario === 'undo' ? { generation: 4, content: before.content } : { generation: 3, content }
    expect(writes).toEqual([first, { ...first, ...latest }])
    expect(draft).toEqual({ ...before, ...latest })
    expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(other.content)
    expect(doc.content).toBe(board('saved'))
    expect(pending).toBeNull()
  },
)

it.each(['DISK_FULL', 'MOBILE_HOST_INTERRUPTED'])(
  'clears a late handwriting draft failure after the queued undo is kept (%s)', async code => {
    const { before, canvas, content } = await applyReviewedInk()
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const writes: MobileRequest[] = []
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'persist_draft') {
        writes.push(request)
        if (writes.length === 1) {
          if (code === 'MOBILE_HOST_INTERRUPTED') await api(request)
          await gate
          throw Error(code)
        }
      }
      return api(request)
    })
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      document.dispatchEvent(new Event('visibilitychange')); await flushPromises()
      await button('Undo').trigger('click')
      document.dispatchEvent(new Event('visibilitychange')); await flushPromises()
      expect(writes).toHaveLength(1)
    } finally { finish(); visibility.mockRestore() }
    await flushPromises()
    const owner = { kind: 'persist_draft', draft_id: before.id, edit_session: before.edit_session }
    expect(writes).toEqual([{ ...owner, generation: 3, content }, { ...owner, generation: 4, content: before.content }])
    expect(draft).toEqual({ ...before, generation: 4 })
    expect(canvas.props('modelValue')).toBe(before.content)
    expect(wrapper!.text()).not.toContain(code)
    expect(wrapper!.text()).toContain('Draft kept on this device')
  },
)

it.each(['save', 'cancel', 'same tick'])('retires old property inputs at handwriting checkout (%s)', async action => {
  const { canvas, ink, back } = await recoverInkBoard()
  const prior = await selectBoardText()
  await ink()
  if (action === 'cancel') {
    expect(back()).toBe(true)
    await flushPromises()
  } else {
    await canvas.get('.ink-dialog textarea').setValue('reviewed')
    const saving = button('Save handwriting node').trigger('click')
    if (action === 'same tick') await prior.setValue('stale before patch')
    await saving
  }
  await prior.trigger('compositionstart')
  await prior.setValue('stale after patch')
  await prior.trigger('compositionend')
  const expected = action === 'cancel' ? 'recovered' : 'reviewed'
  expect(JSON.parse(String(canvas.props('modelValue'))).nodes[0].text).toBe(expected)
  const live = canvas.get<HTMLTextAreaElement>('.canvas-properties textarea')
  expect(live.element.value).toBe(expected)
  await live.setValue('next edit')
  expect(JSON.parse(String(canvas.props('modelValue'))).nodes[0].text).toBe('next edit')
  await button('Undo').trigger('click')
  expect(JSON.parse(String(canvas.props('modelValue'))).nodes[0].text).toBe(expected)
})

it.each(['save', 'close'])('ignores the previous panel during same-tick handwriting checkout (%s)', async action => {
  const { canvas, select, ink, back } = await recoverInkBoard()
  await select('a')
  await ink()
  const old = action === 'save' ? button('Save handwriting node') : canvas.get('.ink-dialog header button')
  expect(back()).toBe(true)
  const reopening = ink()
  await old.trigger('click')
  await reopening
  expect(canvas.find('.ink-dialog').exists()).toBe(true)
  expect(canvas.emitted('update:modelValue')).toBeUndefined()
  await canvas.get('.ink-dialog textarea').setValue('fresh')
  await button('Save handwriting node').trigger('click')
  expect(JSON.parse(String(canvas.props('modelValue'))).nodes[0].text).toBe('fresh')
})

it.each(['same', 'other'])('preserves a handwriting checkout with reused node IDs after undo and redo (%s)', async target => {
  const other = { ...doc, file_id: 'file-b', path: 'other.canvas', content: board('other') }
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'list_notes') return { items: [clone(doc), other], total: 2, directories: [], unsearched_large_notes: 0 }
    if (request.kind === 'open_note' && request.file_id === other.file_id) {
      return { ...snapshot(), current: other, draft: { ...draft, id: 'other', file_id: other.file_id, path: other.path,
        content: other.content, edit_session: 'other-lease', base_hash: other.hash, generation: 0, saved_generation: 0 } }
    }
    return api(request)
  })
  const existing = emptyHandwriting()
  existing.strokes.push({ id: 'original', color: '#123456', width: 3, points: [{ x: 18, y: 50, pressure: .4 }] })
  const { before, canvas, select, ink } = await recoverInkBoard(existing)
  await select('a')
  await ink()
  const surface = canvas.get<HTMLElement>('.ink-surface').element
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 480, 320))
  for (const type of ['pointerdown', 'pointerup']) {
    const event = new Event(type, { bubbles: true, cancelable: true })
    Object.assign(event, { pointerId: 1, pointerType: 'pen', button: 0, clientX: 30, clientY: 50, pressure: .5 })
    surface.dispatchEvent(event)
  }
  const text = canvas.get('.ink-dialog textarea')
  const save = button('Save handwriting node')
  await text.setValue('reviewed')
  await save.trigger('click')
  const edited = String(canvas.props('modelValue'))
  expect(JSON.parse(edited).nodes[0]).toMatchObject({ id: 'a', text: 'reviewed',
    opennexusHandwriting: { mode: 'ink', strokes: [
      existing.strokes[0], { points: [{ x: 60, y: 100, pressure: .5 }] },
    ] }, vendor: { label: 'recovered' } })
  const prior = canvas.get('.canvas-properties textarea')
  await button('Undo').trigger('click')
  expect(canvas.props('modelValue')).toBe(before.content)
  const undone = await selectBoardText()
  await button('Redo').trigger('click')
  await undone.setValue('obsolete')
  expect(canvas.props('modelValue')).toBe(edited)
  expect(canvas.get('[data-node="a"]').classes()).toContain('selected')
  expect(canvas.get('.canvas-properties textarea').element).toHaveProperty('value', 'reviewed')
  await wrapper!.get('.tree-node[aria-label="' + (target === 'same' ? doc.path : other.path) + '"]').trigger('click')
  await flushPromises()
  expect(draft).toEqual({ ...before, generation: before.generation + 3, content: edited })
  const fresh = wrapper!.getComponent({ name: 'MobileCanvas' })
  expect(fresh.get('[data-node="a"]').classes()).not.toContain('selected')
  expect(fresh.find('.canvas-properties').exists()).toBe(false)
  const current = await selectBoardText()
  await prior.setValue('old control')
  await text.setValue('old handwriting')
  await save.trigger('click')
  expect(current.element.value).toBe(target === 'same' ? 'reviewed' : 'other')
  expect(fresh.props('modelValue')).toBe(target === 'same' ? edited : other.content)
  expect(fresh.emitted('update:modelValue')).toBeUndefined()
  expect(doc.content).toBe(board('saved'))
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.endsWith('_save'))).toBe(false)
})

it('keeps recovered Canvas handwriting separate from background edits and undo', async () => {
  const { before, canvas, select, ink, back } = await recoverInkBoard()
  await select('a')
  const field = wrapper!.get('.canvas-properties textarea')
  await field.setValue('keep this')
  await ink()
  const text = canvas.get('.ink-dialog textarea')
  await text.setValue('reviewed')
  await select('b')
  await field.setValue('stale edit')
  const editor = canvas.vm as unknown as { undo(): void }
  editor.undo()
  await flushPromises()
  expect(canvas.get('[data-node="a"]').classes()).toContain('selected')
  expect(canvas.emitted('update:modelValue')).toHaveLength(1)
  expect(back()).toBe(true)
  await flushPromises()
  await button('Keep editing').trigger('click')
  await button('Save handwriting node').trigger('click')
  expect(canvas.find('.ink-dialog').exists()).toBe(false)
  const result = JSON.parse(String(canvas.props('modelValue')))
  expect(result.nodes[0]).toMatchObject({ id: 'a', text: 'reviewed', vendor: { label: 'recovered' } })
  expect(result.nodes[1]).toEqual(JSON.parse(before.content).nodes[1])
  await canvas.get('[data-node="a"] .node-open').trigger('click')
  expect(canvas.get('.ink-dialog textarea').element).toHaveProperty('value', 'reviewed')
  expect(back()).toBe(true)
  await flushPromises()
  await button('Undo').trigger('click')
  expect(JSON.parse(String(canvas.props('modelValue'))).nodes[0].text).toBe('keep this')
  await button('Undo').trigger('click')
  expect(canvas.props('modelValue')).toBe(before.content)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
  finally { visibility.mockRestore() }
  expect(draft).toEqual({ ...before, generation: before.generation + 4 })
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft').at(-1)?.[0]).toMatchObject({
    draft_id: before.id, edit_session: before.edit_session, generation: before.generation + 4, content: before.content,
  })
  expect(doc.content).toBe(board('saved'))
})

it.each(['drag', 'resize'])('persists a completed %s despite delayed fields on a recovered Canvas draft', async action => {
  doc.path = draft.path = 'board.canvas'
  doc.content = board('saved')
  draft.content = board('recovered') + '\r\n'
  draft.generation = 2
  const before = clone(draft)
  const app = await start()
  await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
  await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
  await selectBoardText()
  const canvas = app.getComponent({ name: 'MobileCanvas' })
  const old = app.get<HTMLInputElement>(action === 'drag' ? 'input[aria-label="x"]' : 'input[aria-label="width"]')
  const touch = { pointerId: 3, button: 0, clientX: 15, clientY: 15 }
  const viewport = app.get('.canvas-viewport')
  host.mobileRequest.mockClear()
  await app.get(action === 'drag' ? '[data-node="a"]' : '[data-resize]').trigger('pointerdown', touch)
  await viewport.trigger('pointermove', { ...touch, clientX: 65 })
  await viewport.trigger('pointerup', { ...touch, clientX: 65 })
  const accepted = String(canvas.props('modelValue'))
  const expected = JSON.parse(before.content)
  expected.nodes[0][action === 'drag' ? 'x' : 'width'] += 50
  expect(JSON.parse(accepted)).toEqual(expected)
  await old.setValue('800')
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
  finally { visibility.mockRestore() }
  expect(canvas.emitted('update:modelValue')).toEqual([[accepted]])
  expect(draft).toEqual({ ...before, generation: 3, content: accepted })
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft')).toHaveLength(1)
  expect(doc.content).toBe(board('saved'))
})

it.each(['edit', 'delete', 'undo', 'duplicate', 'paste'])(
  'ignores a late drag release after %s on a recovered Canvas draft', async action => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    draft.content = board('recovered') + '\r\n'
    draft.generation = 2
    const before = clone(draft)
    await start()
    await wrapper!.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
    await wrapper!.get('.notes-page .note-row').trigger('click'); await flushPromises()
    const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
    const node = () => wrapper!.get('[data-node="a"]')
    const field = () => wrapper!.get('.canvas-properties textarea')
    const more = () => wrapper!.get('button[aria-label="More canvas actions"]').trigger('click')
    await node().trigger('keydown', { key: 'Enter' })
    if (action === 'undo') await field().setValue('temporary')
    if (action === 'paste') {
      await more()
      await button('Copy').trigger('click')
    }
    const touch = { pointerId: 3, button: 0, clientX: 15, clientY: 15 }
    const viewport = wrapper!.get('.canvas-viewport')
    await node().trigger('pointerdown', touch)
    await viewport.trigger('pointermove', { ...touch, clientX: 65 })
    expect(node().attributes('style')).toContain('left: 50px')
    if (action === 'edit') await field().setValue('confirmed')
    else if (action === 'undo') await button('Undo').trigger('click')
    else {
      await more()
      await button(action === 'delete' ? 'Delete selected' : action === 'paste' ? 'Paste' : 'Duplicate').trigger('click')
    }
    const accepted = String(canvas.props('modelValue'))
    const nodes = JSON.parse(accepted).nodes
    if (action === 'delete') expect(nodes).toEqual([])
    else if (action === 'undo') expect(accepted).toBe(before.content)
    else {
      expect(nodes).toHaveLength(action === 'edit' ? 1 : 2)
      expect(nodes[0]).toMatchObject({ id: 'a', x: 0, text: action === 'edit' ? 'confirmed' : 'recovered' })
    }
    await viewport.trigger('pointerup', { ...touch, clientX: 65 })
    expect(canvas.props('modelValue')).toBe(accepted)
    if (action !== 'undo') await button('Undo').trigger('click')
    expect(canvas.props('modelValue')).toBe(before.content)
    expect(canvas.emitted('update:modelValue')).toHaveLength(2)
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
    finally { visibility.mockRestore() }
    expect(draft).toEqual({ ...before, generation: before.generation + 2 })
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft').at(-1)?.[0]).toMatchObject({
      draft_id: before.id, edit_session: before.edit_session, generation: before.generation + 2, content: before.content,
    })
    expect(doc.content).toBe(board('saved'))
    expect(host.mobileRequest.mock.calls.some(([r]) => ['apply_save', 'discard_draft'].includes(r.kind))).toBe(false)
  },
)

it('keeps an unrelated edge when deleting a connection selection from a recovered Canvas draft', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = board('saved')
  const nodes = ['a', 'b', 'c'].map((id, index) => ({
    id, type: 'text', text: id, x: index * 120, y: 0, width: 100, height: 80,
  }))
  const edge = { id: 'ab', fromNode: 'a', toNode: 'b', vendor: { keep: true } }
  const recovered = { nodes, edges: [edge], vendor: ['preserve'] }
  draft.content = JSON.stringify(recovered, null, 2) + '\r\n'
  draft.generation = 2
  const before = clone(draft)
  await start()
  await wrapper!.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
  await wrapper!.get('.notes-page .note-row').trigger('click'); await flushPromises()
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  await wrapper!.get('[data-edge="ab"]').trigger('click')
  await button('Connect nodes').trigger('click')
  const touch = { pointerId: 1, button: 0, clientX: 250, clientY: 15 }
  await wrapper!.get('[data-node="c"]').trigger('pointerdown', touch)
  await wrapper!.get('.canvas-viewport').trigger('pointerup', touch)
  expect(wrapper!.get('[data-node="c"]').classes()).toContain('selected')
  await wrapper!.get('button[aria-label="More canvas actions"]').trigger('click')
  await button('Delete selected').trigger('click')
  expect(JSON.parse(String(canvas.props('modelValue')))).toEqual({ ...recovered, nodes: nodes.slice(0, 2) })
  await button('Undo').trigger('click')
  expect(canvas.props('modelValue')).toBe(before.content)
  expect(canvas.emitted('update:modelValue')).toHaveLength(2)
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  try { document.dispatchEvent(new Event('visibilitychange')); await flushPromises() }
  finally { visibility.mockRestore() }
  expect(draft).toEqual({ ...before, generation: before.generation + 2 })
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'persist_draft').at(-1)?.[0]).toMatchObject({
    draft_id: before.id, edit_session: before.edit_session, generation: before.generation + 2, content: before.content,
  })
  expect(doc.content).toBe(board('saved'))
  expect(host.mobileRequest.mock.calls.some(([r]) => ['apply_save', 'discard_draft'].includes(r.kind))).toBe(false)
})

it('retains the selected node and later Canvas text across cancellation and a status recheck', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = '{"nodes":[],"edges":[]}'
  doc.hash = draft.base_hash = await contentHash(doc.content)
  const node = { id: 'keep', type: 'text', x: 0, y: 0, width: 150, height: 100, text: 'later edit' }
  draft.content = JSON.stringify({ nodes: [node], edges: [] })
  draft.generation = 2
  image = {
    operation_id: 'old', draft_id: draft.id, path: draft.path, generation: 1, asset_path: imagePath,
    reference: imagePath, hash: imageHash, size: 9, state: 'prepared', error: null, content_before: doc.content,
    content_after: JSON.stringify({ nodes: [{ id: 'image-old', type: 'file', file: imagePath, x: 0, y: 0, width: 320, height: 240 }], edges: [] }),
  }
  const before = clone(draft)
  await start()
  await wrapper!.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
  await wrapper!.get('.notes-page .note-row').trigger('click'); await flushPromises()
  const selected = wrapper!.get('[data-node-id="keep"]')
  await selected.trigger('keydown', { key: 'Enter' })
  expect(selected.classes()).toContain('selected')
  const locked = wrapper!.get<HTMLTextAreaElement>('.canvas-properties textarea')
  expect(locked.element.readOnly).toBe(true)
  await locked.setValue('unconfirmed edit')
  expect(locked.element.value).toBe(node.text)
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).emitted('update:modelValue')).toBeUndefined()
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'draft_status') return { ...snapshot(), draft: { ...draft, base_hash: 'wrong' } }
    return api(request)
  })
  await button('Cancel original intent').trigger('click'); await flushPromises()
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('readOnly')).toBe(true)
  expect(wrapper!.get('[data-node-id="keep"]').classes()).toContain('selected')
  host.mobileRequest.mockImplementation(api)
  await button('Check original result').trigger('click'); await flushPromises()
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  await vi.waitFor(() => expect(canvas.props('readOnly')).toBe(false))
  expect(canvas.props('modelValue')).toBe(before.content)
  expect(wrapper!.get('[data-node-id="keep"]').classes()).toContain('selected')
  expect(draft).toEqual(before)
  expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => ['apply_image', 'cancel_image', 'persist_draft'].includes(r.kind)))
    .toEqual([{ kind: 'cancel_image', operation_id: 'old' }])
})

async function canvasDiscardReview() {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = '{"nodes":[],"edges":[]}'
  await start()
  await wrapper!.get('.tree-node[aria-label="board.canvas"]').trigger('click')
  await flushPromises()
  await wrapper!.get('.file-actions summary').trigger('click')
  await button('Discard draft').trigger('click')
  return wrapper!.get('.mobile-dialog .danger')
}

const discardCalls = () => host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'discard_draft')

it.each([
  { id: 'other' }, { edit_session: 'replacement' }, { file_id: 'file-b' }, { path: 'b.canvas' },
  { generation: 1 }, { saved_generation: 1 }, { base_hash: 'other' }, { content: 'different' },
])('blocks Canvas discard when native status differs from review %o', async change => {
  const confirm = await canvasDiscardReview()
  const prior = snapshot()
  host.mobileRequest.mockImplementation(async (r: MobileRequest) => r.kind === 'draft_status'
    ? { ...prior, draft: { ...prior.draft, ...change } } : api(r))
  await confirm.trigger('click'); await flushPromises()
  expect(discardCalls()).toHaveLength(0)
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(prior.draft.content)
  expect(wrapper!.get('.mobile-dialog [role="alert"]').text()).not.toBe('')
})

it.each(['pending_image', 'pending_mutation', 'pending_save'])('blocks Canvas discard when %s appears after review', async field => {
  const confirm = await canvasDiscardReview()
  host.mobileRequest.mockImplementation(async (r: MobileRequest) => r.kind === 'draft_status'
    ? { ...snapshot(), [field]: { operation_id: 'pending' } } : api(r))
  await confirm.trigger('click'); await flushPromises()
  expect(discardCalls()).toHaveLength(0)
  expect(wrapper!.find('.editor-page').exists()).toBe(true)
})

it.each(['draft_status', 'discard_draft'])('keeps later input during a delayed Canvas discard %s', async phase => {
  const confirm = await canvasDiscardReview()
  let complete!: (value: unknown) => void
  const delayed = new Promise<unknown>(resolve => { complete = resolve })
  host.mobileRequest.mockImplementation(async (r: MobileRequest) => r.kind === phase ? delayed : api(r))
  await confirm.trigger('click'); await flushPromises()
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  const latest = draft.content + '\n'
  canvas.vm.$emit('update:modelValue', latest)
  complete(phase === 'draft_status' ? snapshot() : { discarded: true, draft_id: draft.id, edit_session: draft.edit_session, generation: 0 })
  await flushPromises()
  expect(discardCalls()).toHaveLength(phase === 'draft_status' ? 0 : 1)
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(latest)
})

it.each(['validation', 'composition-start'] as const)('blocks Canvas discard during %s', async event => {
  const confirm = await canvasDiscardReview()
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  if (event === 'validation') canvas.vm.$emit('validation', true)
  else canvas.vm.$emit('compositionStart')
  await flushPromises()
  expect(confirm.attributes('disabled')).toBeDefined()
  await confirm.trigger('click'); await flushPromises()
  expect(discardCalls()).toHaveLength(0)
  expect(wrapper!.find('.editor-page').exists()).toBe(true)
})

it('keeps the editor on missing Canvas discard status', async () => {
  const confirm = await canvasDiscardReview()
  host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
    if (r.kind === 'draft_status') throw Error('DRAFT_NOT_FOUND')
    return api(r)
  })
  await confirm.trigger('click'); await flushPromises()
  expect(discardCalls()).toHaveLength(0)
  expect(wrapper!.find('.editor-page').exists()).toBe(true)
})

it.each([{ discarded: false }, { discarded: true, generation: 1 }, { discarded: true, draft_id: 'other' }])(
  'keeps the editor on an unconfirmed Canvas discard reply %o', async change => {
    const confirm = await canvasDiscardReview()
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => r.kind === 'discard_draft'
      ? { draft_id: draft.id, edit_session: draft.edit_session, generation: 0, ...change } : api(r))
    await confirm.trigger('click'); await flushPromises()
    expect(wrapper!.find('.editor-page').exists()).toBe(true)
    expect(confirm.attributes('disabled')).toBeDefined()
    expect(discardCalls()).toHaveLength(1)
  },
)

it('sends one Canvas discard for exactly the reviewed revision', async () => {
  const confirm = await canvasDiscardReview()
  await Promise.all([confirm.trigger('click'), confirm.trigger('click')]); await flushPromises()
  expect(discardCalls().map(([r]) => r)).toEqual([{
    kind: 'discard_draft', draft_id: draft.id, edit_session: draft.edit_session, generation: 0,
    saved_generation: 0, file_id: draft.file_id, path: draft.path, base_hash: draft.base_hash,
  }])
  expect(wrapper!.find('.editor-page').exists()).toBe(false)
})

it('wires real editor bytes through draft persistence and the original frozen save', async () => {
  await start(); await open()
  const view = EditorView.findFromDOM(wrapper!.get('.cm-editor').element as HTMLElement)!
  view.dispatch({ changes: { from: view.state.doc.length, insert: '\nmore' } }); await flushPromises()
  await button('Save').trigger('click'); await flushPromises()
  await vi.waitFor(() => expect(wrapper!.get('.save-status').text()).toBe('Saved'))
  expect(doc.content).toBe('original\r\n中文 😀\r\nmore')
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'apply_save').map(([r]) => r)).toEqual([{ kind: 'apply_save', operation_id: 'original-native-save' }])
})

it.each(['missing', 'moved', 'replaced'])('offers a new note when the original save target is %s', async (target) => {
  draft = { ...draft, content: 'retained draft', generation: 1 }
  if (target === 'missing') present = false
  if (target === 'moved') doc = { ...doc, path: 'moved.md' }
  if (target === 'replaced') doc = { ...doc, file_id: 'file-b' }
  const original = clone(doc)
  await start()
  await wrapper!.get('button[title="Recover drafts"]').trigger('click')
  await flushPromises()
  await wrapper!.get('.notes-page .note-row').trigger('click')
  await flushPromises()

  const feedback = wrapper!.get('.save-target-feedback')
  expect(feedback.text()).toContain('no longer available')
  expect((button('Save').element as HTMLButtonElement).disabled).toBe(true)
  await button('Save').trigger('click')
  expect(host.mobileRequest.mock.calls.some(([request]) => request.kind === 'prepare_save' || request.kind === 'apply_save')).toBe(false)

  const view = EditorView.findFromDOM(wrapper!.get('.cm-editor').element as HTMLElement)!
  view.dispatch({ changes: { from: view.state.doc.length, insert: ' with new edits' } })
  await feedback.get('button').trigger('click')
  await wrapper!.get('.mobile-dialog input').setValue('Recovered')
  await button('Create and edit').trigger('click')
  await flushPromises()
  expect(host.mobileRequest.mock.calls.filter(([request]) => request.kind === 'create_draft').map(([request]) => request)).toEqual([
    { kind: 'create_draft', path: 'Recovered.md', content: 'retained draft with new edits' },
  ])
  expect(doc).toEqual(original)
  expect(wrapper!.find('.save-target-feedback').exists()).toBe(false)
})

it.each(['Recovered/Recovered', 'Recovered//./Recovered'])('preserves an imported image when recovering a Markdown draft to %s', async (destination) => {
  const asset = `attachments/ab/ab${'c'.repeat(62)}.png`
  const originalAttachment = `![imported](${asset})`
  const literal = '`' + `![literal](${asset})` + '`'
  const original = [originalAttachment, literal, '[ordinary link](other.md)'].join('\n\n')
  draft = { ...draft, content: original, generation: 1 }
  present = false
  await start()
  await wrapper!.get('button[title="Recover drafts"]').trigger('click')
  await flushPromises()
  await wrapper!.get('.notes-page .note-row').trigger('click')
  await flushPromises()

  const view = EditorView.findFromDOM(wrapper!.get('.cm-editor').element as HTMLElement)!
  view.dispatch({ changes: { from: view.state.doc.length, insert: '\n\nLatest edit' } })
  await wrapper!.get('.save-target-feedback button').trigger('click')
  await wrapper!.get('.mobile-dialog input').setValue(destination)
  await button('Create and edit').trigger('click')
  await flushPromises()

  const latest = original + '\n\nLatest edit'
  expect(host.mobileRequest.mock.calls.filter(([request]) => request.kind === 'persist_draft').at(-1)?.[0]).toMatchObject({
    draft_id: 'draft-a', content: latest,
  })
  expect(host.mobileRequest.mock.calls.filter(([request]) => request.kind === 'create_draft').map(([request]) => request)).toEqual([
    { kind: 'create_draft', path: 'Recovered/Recovered.md', content: latest.replace(originalAttachment, `![imported](../${asset})`) },
  ])
  expect(host.mobileRequest.mock.calls.some(([request]) => request.kind === 'apply_save')).toBe(false)
})

async function reviewBoardDelete() {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('saved')
  await start(); await openBoard()
  await button('Delete').trigger('click'); await flushPromises()
}

function mutationCalls() {
  return host.mobileRequest.mock.calls.map(([request]) => request).filter(r => r.kind.endsWith('_mutation'))
}

it.each([
  { operation_id: ' ' }, { kind: 'rename' }, { path: 'other.canvas' }, { file_id: 'other' },
  { destination: 'other.canvas' }, { expected: 'b'.repeat(64) }, { replacement_hash: 'b'.repeat(64) }, { state: 'committed' },
])('rejects a mismatched Canvas prepare mutation receipt %o', async change => {
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    const result = await api(request)
    return request.kind === 'prepare_mutation' ? { ...mutation!, ...change } : result
  })
  await reviewBoardDelete()
  expect(wrapper!.text()).toContain('MOBILE_MUTATION_NOT_CONFIRMED')
  expect(wrapper!.text()).not.toContain('Apply reviewed action')
  expect(mutationCalls()).toHaveLength(1)
})

it.each(['Check original result', 'Apply reviewed action', 'Cancel'])(
  'retains the reviewed mutation receipt on a different observed operation during %s', async label => {
    await reviewBoardDelete()
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => request.kind === 'observe_mutation'
      ? { ...mutation!, operation_id: 'foreign-id' } : api(request))
    await button(label).trigger('click'); await flushPromises()
    expect(mutationCalls().slice(1)).toEqual([{ kind: 'observe_mutation', operation_id: 'original-native-file-action' }])
    expect(wrapper!.get('.mobile-dialog').text()).toContain('MOBILE_MUTATION_NOT_CONFIRMED')
    expect(wrapper!.get('.mobile-dialog').text()).toContain('original-native-file-action')
    expect(wrapper!.text()).not.toContain('foreign-id')
  },
)

it.each(['cancelled', 'rejected'])('does not apply a %s mutation receipt', async state => {
  await reviewBoardDelete()
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => request.kind === 'observe_mutation'
    ? { ...mutation!, state } : api(request))
  await button('Apply reviewed action').trigger('click'); await flushPromises()
  expect(wrapper!.text()).not.toContain('Apply reviewed action')
  await wrapper!.get('.mobile-dialog .button-row button').trigger('click'); await flushPromises()
  expect(mutationCalls().map(r => r.kind)).toEqual(['prepare_mutation', 'observe_mutation'])
  expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('saved'))
})

it.each(['apply_mutation', 'cancel_mutation'])('preserves Canvas after a mismatched %s mutation receipt', async kind => {
  await reviewBoardDelete()
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => request.kind === kind
    ? { ...mutation!, expected: 'b'.repeat(64), state: kind === 'apply_mutation' ? 'committed' : 'cancelled' } : api(request))
  await button(kind === 'apply_mutation' ? 'Apply reviewed action' : 'Cancel').trigger('click'); await flushPromises()
  expect(wrapper!.get('.mobile-dialog').text()).toContain('MOBILE_MUTATION_NOT_CONFIRMED')
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('saved'))
  expect(mutationCalls().map(r => r.kind)).toEqual(['prepare_mutation', 'observe_mutation', kind])
})

it.each(['observe_mutation', 'apply_mutation'])('keeps late Canvas edits during a delayed %s mutation receipt', async kind => {
  await reviewBoardDelete()
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === kind) await gate
    return api(request)
  })
  await button('Apply reviewed action').trigger('click'); await flushPromises()
  expect(mutationCalls().at(-1)?.kind).toBe(kind)
  wrapper!.getComponent({ name: 'MobileCanvas' }).vm.$emit('update:modelValue', board('late'))
  finish(); await flushPromises()
  expect(mutationCalls().filter(r => r.kind === 'apply_mutation')).toHaveLength(kind === 'apply_mutation' ? 1 : 0)
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('late'))
  expect(wrapper!.text()).toContain('MOBILE_EDITOR_CONTENT_CHANGED')
  expect(button('Save').attributes('disabled')).toBeDefined()
  await recoveryListButton().trigger('click'); await flushPromises()
  expect(draft.content).toBe(board('late'))
  await button('Check original result').trigger('click'); await flushPromises()
  expect(mutationCalls().at(-1)).toEqual({ kind: 'observe_mutation', operation_id: 'original-native-file-action' })
  expect(mutationCalls().filter(r => r.kind === 'apply_mutation')).toHaveLength(kind === 'apply_mutation' ? 1 : 0)
})

it('rejects a recovered mutation receipt that differs from the selected pending row', async () => {
  const row = { kind: 'delete', path: 'board.canvas', destination: '', state: 'prepared', operation_id: 'selected', draft_id: null, error: null }
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'list_pending') return { items: [row], total: 1 }
    if (request.kind === 'observe_mutation') return { ...row, path: 'different.canvas', file_id: doc.file_id, expected: doc.hash }
    return api(request)
  })
  await start()
  await wrapper!.get('button[title="Check operations"]').trigger('click'); await flushPromises()
  await wrapper!.get('.notes-page .note-row').trigger('click'); await flushPromises()
  expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'read_note')).toBe(false)
  expect(wrapper!.text()).toContain('Could not confirm this file action')
})

async function openPendingBoards() {
  const rows = ['first', 'second'].map(id => ({
    operation_id: id, kind: 'delete', path: id + '.canvas', destination: '', state: 'prepared', draft_id: null, error: null,
  }))
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('saved')
  const observe = async (request: MobileRequest) => {
    if (request.kind === 'list_pending') return { items: clone(rows), total: rows.length }
    if (request.kind === 'observe_mutation') return {
      ...rows.find(row => row.operation_id === request.operation_id), file_id: request.operation_id, expected: doc.hash,
    }
    if (request.kind === 'read_note') return { ...doc, file_id: request.file_id, path: request.file_id + '.canvas' }
    return api(request)
  }
  host.mobileRequest.mockImplementation(observe)
  await start()
  await wrapper!.get('button[title="Check operations"]').trigger('click'); await flushPromises()
  return { rows, observe }
}

const pendingButtons = () => wrapper!.findAll('.notes-page .note-row')
it.each(['committed', 'replaced', 'missing', 'changed base', 'commit during checkout', 'failed refresh',
  'double click', 'late observation', 'unfiled current', 'foreign mutation', 'later save'])('pending first save recovery (%s)', async scenario => {
  const path = 'New/手写.canvas', saved = board('first'), later = board('later input')
  doc = { ...doc, file_id: 'first-file', path, content: saved, hash: await contentHash(saved) }
  draft = { ...draft, file_id: null, path, base_hash: '', generation: 2, saved_generation: 0, content: later }
  pending = { operation_id: 'first-save', draft_id: draft.id, file_id: null, path, expected: '',
    generation: 1, content: saved, state: 'prepared', error: null }
  const frozen = clone(pending)
  const crossover = scenario === 'commit during checkout' || scenario === 'failed refresh'
  const unfiled = scenario === 'unfiled current'
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let checkouts = 0, failed = false
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'list_pending' && pending) return { items: [{ operation_id: frozen.operation_id,
      draft_id: draft.id, kind: 'save', path, destination: '', state: 'prepared', error: null }], total: 1 }
    if (request.kind === 'list_pending' && scenario === 'failed refresh' && !failed) {
      failed = true
      throw Error('DATABASE_ERROR')
    }
    if (request.kind === 'observe_save') {
      await gate
      return { ...frozen, state: crossover || unfiled ? 'prepared' : 'committed' }
    }
    if (request.kind !== 'open_draft') return api(request)
    checkouts++
    if (!unfiled) {
      draft = { ...draft, file_id: doc.file_id, base_hash: doc.hash, edit_session: 'checkout-' + checkouts, saved_generation: 1 }
      pending = null
    }
    if (scenario === 'missing') present = false
    const view = snapshot()
    if (scenario === 'replaced' || unfiled) view.current = { ...doc, file_id: 'same-path-other-file' }
    if (scenario === 'changed base') view.draft.base_hash = 'f'.repeat(64)
    if (scenario === 'foreign mutation') view.pending_mutation = { operation_id: 'foreign', file_id: 'other',
      kind: 'delete', path, destination: '', expected: doc.hash, state: 'prepared', error: null }
    if (scenario === 'later save') {
      view.draft.generation = 3
      view.draft.saved_generation = 2
      view.draft.base_hash = await contentHash(board('second'))
    }
    return view
  })
  const app = await start()
  await app.get('button[title="Check operations"]').trigger('click'); await flushPromises()
  host.mobileRequest.mockClear()
  const old = pendingButtons()[0]
  const refresh = async () => { await button('Refresh').trigger('click'); await flushPromises() }
  await old.trigger('click')
  if (scenario === 'double click') await old.trigger('click')
  if (scenario === 'late observation') await refresh()
  release(); await flushPromises()
  if (scenario === 'late observation') {
    expect(app.find('.editor-page').exists()).toBe(false)
    expect(checkouts).toBe(0)
  } else if (crossover || unfiled || scenario === 'changed base' || scenario === 'foreign mutation') {
    await vi.waitFor(() => expect(app.get('.notes-page [role="alert"]').text()).toContain('Refresh'))
    expect(app.find('.editor-page').exists()).toBe(false)
    expect(pendingButtons()).toHaveLength(0)
    await old.trigger('click'); await flushPromises()
    expect(checkouts).toBe(1)
    if (crossover) {
      if (scenario === 'commit during checkout') {
        await switchCanvasLanguage('zh-CN')
        expect(app.get('.notes-page [role="alert"]').text()).toContain('恢复草稿')
        await switchCanvasLanguage('en')
      }
      await refresh()
      if (scenario === 'failed refresh') {
        expect(failed).toBe(true)
        expect(pendingButtons()).toHaveLength(0)
        await refresh()
      }
      await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
      await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
      expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(later)
    }
  } else {
    await vi.waitFor(() => expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(later))
    expect(button('Save').attributes('disabled') !== undefined).toBe(scenario === 'missing' || scenario === 'replaced')
  }
  const actions = host.mobileRequest.mock.calls.map(([r]) => r).filter(r => !r.kind.startsWith('list_'))
  expect(actions).toEqual([{ kind: 'observe_save', operation_id: frozen.operation_id },
    ...Array.from({ length: scenario === 'late observation' ? 0 : crossover ? 2 : 1 },
      () => ({ kind: 'open_draft', draft_id: draft.id }))])
  expect(doc.content).toBe(saved)
  expect(draft.content).toBe(later)
})

it.each(['commit during checkout', 'failed refresh', 'later ink', 'later removal', 'same asset', 'existing image ID',
  'cancelled mismatch', 'cancelled unchanged', 'cancelled later', 'foreign mutation', 'unfiled current'])(
  'checks a listed Canvas import against the recovered draft (%s)', async scenario => {
    doc.path = draft.path = 'folder/board.canvas'
    const original = JSON.parse(board('saved'))
    if (scenario === 'existing image ID' || scenario === 'same asset') {
      original.nodes.push({ id: scenario === 'same asset' ? 'older' : 'image-selected',
        type: 'file', file: imagePath, x: 10, y: 20, width: 320, height: 240 })
    }
    doc.content = draft.content = JSON.stringify(original)
    if (scenario === 'unfiled current') draft = { ...draft, file_id: null, generation: 1, base_hash: '' }
    image = pendingBoardImage('selected')
    const receipt = clone(image)
    const row = { operation_id: receipt.operation_id, kind: 'image', draft_id: draft.id, path: draft.path,
      destination: imagePath, state: 'prepared', error: null }
    const crossover = scenario === 'commit during checkout' || scenario === 'failed refresh'
    const cancelled = scenario.startsWith('cancelled')
    const after = JSON.parse(cancelled ? receipt.content_before : receipt.content_after)
    if (scenario === 'later removal') after.nodes.pop()
    const later = crossover || scenario.startsWith('later') || scenario === 'cancelled later'
    if (later || scenario === 'cancelled mismatch') {
      const ink = emptyHandwriting()
      ink.strokes.push({ id: 'new', color: '#123456', width: 3, points: [{ x: 7, y: 9, pressure: .5 }] })
      after.nodes[0].opennexusHandwriting = ink
    }
    const recovered = JSON.stringify(after)
    let failed = false
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_pending') {
        if (!image && scenario === 'failed refresh' && !failed) { failed = true; throw Error('DATABASE_ERROR') }
        return { items: image ? [clone(row)] : [], total: image ? 1 : 0 }
      }
      if (request.kind === 'read_image') return { content_base64: 'iVBORw0KGgoA' }
      if (request.kind === 'observe_image') return { ...receipt, state: crossover ? 'prepared' : cancelled ? 'cancelled' : 'committed' }
      if (request.kind !== 'open_draft') return api(request)
      if (image) {
        draft = { ...draft, generation: receipt.generation + (cancelled ? 0 : 1) + (later ? 1 : 0), content: recovered }
        image = null
      }
      const view = snapshot()
      if (scenario === 'foreign mutation') view.pending_mutation = { operation_id: 'wrong', kind: 'delete',
        file_id: 'other', expected: doc.hash, path: draft.path, destination: '', state: 'prepared', error: null }
      if (scenario === 'unfiled current') view.current = clone(doc)
      return view
    })
    const app = await start()
    await app.get('button[title="Check operations"]').trigger('click'); await flushPromises()
    host.mobileRequest.mockClear()
    const stale = pendingButtons()[0]
    await stale.trigger('click'); await flushPromises()
    const invalid = ['existing image ID', 'cancelled mismatch', 'foreign mutation', 'unfiled current'].includes(scenario)
    if (invalid || crossover) {
      expect(app.find('.editor-page').exists()).toBe(false)
      expect(pendingButtons()).toHaveLength(0)
      expect(app.get('.notes-page [role="alert"]').text()).toContain('Refresh')
      await stale.trigger('click'); await flushPromises()
    }
    if (crossover) {
      await switchCanvasLanguage('zh-CN')
      expect(app.get('.notes-page [role="alert"]').text()).toContain('恢复草稿')
      await switchCanvasLanguage('en')
      await button('Refresh').trigger('click'); await flushPromises()
      expect(failed).toBe(scenario === 'failed refresh')
      expect(pendingButtons()).toHaveLength(0)
      await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
      await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
    }
    if (!invalid) {
      expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(recovered)
      expect(app.text()).not.toContain('Retry original content')
    }
    const actions = host.mobileRequest.mock.calls.map(([r]) => r).filter(r => !r.kind.startsWith('list_'))
    expect(actions).toEqual([{ kind: 'observe_image', operation_id: receipt.operation_id },
      ...Array.from({ length: crossover ? 2 : 1 }, () => ({ kind: 'open_draft', draft_id: draft.id })),
      ...(!invalid && !cancelled && scenario !== 'later removal' ? [{ kind: 'read_image', path: imagePath }] : [])])
    expect(doc.content).toBe(receipt.content_before)
    expect(draft.content).toBe(recovered)
  },
)

function addLaterBoardInput() {
  const edited = JSON.parse(board('later'))
  const ink = emptyHandwriting()
  ink.strokes.push({ id: 'keep', color: '#123456', width: 3, points: [{ x: 9, y: 8, pressure: .7 }] })
  edited.nodes[0].opennexusHandwriting = ink
  draft.content = JSON.stringify(edited)
  draft.content = pendingBoardImage('later').content_after
  draft.generation++
}

for (const state of ['prepared', 'committed'] as const) {
  it.each(['matching', 'moved', 'deleted', 'external', 'replacement', 'bad digest', 'missing status',
    'unknown image', 'pending mutation', 'wrong base', ...(state === 'prepared'
      ? ['changed error', 'missing row'] : ['later save', 'clean later save', 'false clean save'])])(
    `verifies a listed ${state} Canvas file on checkout (%s)`, async scenario => {
      doc.path = draft.path = 'board.canvas'
      doc.content = board('disk')
      doc.hash = draft.base_hash = await contentHash(doc.content)
      prepareBoardSave('selected')
      const original = clone(pending!)
      const committed = state === 'committed'
      if (committed) {
        pending = null
        draft.saved_generation = original.generation
        doc.content = original.content
        doc.hash = draft.base_hash = await contentHash(original.content)
      }
      addLaterBoardInput()
      if (['later save', 'clean later save', 'false clean save'].includes(scenario)) {
        draft.saved_generation = draft.generation
        doc.content = draft.content
        draft.base_hash = doc.hash = await contentHash(doc.content)
        if (scenario === 'later save') { draft.generation++; draft.content += ' ' }
      }
      if (scenario === 'moved') doc.path = 'moved.canvas'
      if (scenario === 'deleted') present = false
      if (scenario === 'external') {
        doc.content = board('external')
        doc.hash = await contentHash(doc.content)
      }
      const before = clone(draft)
      const row = { operation_id: original.operation_id, kind: 'save', draft_id: draft.id, path: draft.path,
        destination: '', state: 'prepared', error: null }
      host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
        if (r.kind === 'list_pending') return { items: [row], total: 1 }
        if (r.kind === 'observe_save') return { ...original, state }
        if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
        if (r.kind !== 'open_draft') return api(r)
        const view = snapshot()
        if (scenario === 'replacement') view.current!.file_id = 'foreign'
        if (scenario === 'bad digest') view.current!.content = board('unverified')
        if (scenario === 'missing status') view.current = null
        if (scenario === 'unknown image') delete view.pending_image
        if (scenario === 'pending mutation') view.pending_mutation = { operation_id: 'other', kind: 'delete',
          file_id: doc.file_id, path: draft.path, expected: doc.hash, destination: '', state: 'prepared', error: null }
        if (scenario === 'wrong base') view.draft.base_hash = 'f'.repeat(64)
        if (scenario === 'changed error') view.pending_save!.error = 'FILESYSTEM_ERROR'
        if (scenario === 'missing row') view.pending_save = null
        if (scenario === 'false clean save') view.draft.content = board('substitute')
        return view
      })
      const app = await start()
      await app.get('button[title="Check operations"]').trigger('click'); await flushPromises()
      host.mobileRequest.mockClear()
      await pendingButtons()[0].trigger('click')
      await vi.waitFor(() => expect(app.find('.editor-page').exists() || app.text().includes('Could not confirm')).toBe(true))
      const blocked = scenario === 'deleted' || scenario === 'moved'
      if (blocked || ['matching', 'external', 'later save', 'clean later save'].includes(scenario)) {
        expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(before.content)
        expect(app.find('.save-target-feedback').exists()).toBe(blocked)
        if (!committed) {
          expect(button('Retry original content').attributes('disabled') !== undefined).toBe(blocked)
          expect(button('Cancel original intent').attributes('disabled')).toBeUndefined()
          expect(app.get('details.feedback, .feedback details').text()).toContain('selected')
        } else if (scenario === 'external') expect(app.get('details.feedback pre').text()).toBe(doc.content)
      } else {
        expect(app.find('.editor-page').exists()).toBe(false)
        expect(app.text()).toContain('Could not confirm')
        expect(app.text()).not.toContain('Completed')
      }
      expect(draft).toEqual(before)
      expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save') || r.kind === 'persist_draft'))
        .toEqual([{ kind: 'observe_save', operation_id: original.operation_id }])
    },
  )
}

it.each(['conflict', 'cancelled', 'stored error', 'external', 'moved', 'deleted', 'identity change',
  'replacement', 'wrong draft file', 'different base', 'saved click', 'bad digest', 'missing current',
  'read error', 'both versions', 'unknown image', 'bad cancellation', 'quota rejection', 'missing reason'])(
  'checks a listed existing Canvas save after %s', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('disk')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('original')
    const original = clone(pending!)
    pending = null
    addLaterBoardInput()
    const later = clone(draft)
    const row = { operation_id: original.operation_id, kind: 'save', draft_id: draft.id, path: draft.path,
      destination: '', state: 'prepared', error: scenario === 'stored error' ? 'FILESYSTEM_ERROR' : null }
    const cancelled = ['cancelled', 'stored error', 'bad cancellation', 'external'].includes(scenario)
    const error = cancelled ? scenario === 'stored error' || scenario === 'bad cancellation' ? 'FILESYSTEM_ERROR' : null
      : scenario === 'quota rejection' ? 'QUOTA_EXCEEDED' : scenario === 'missing reason' ? null
        : scenario === 'identity change' ? 'FILE_IDENTITY_CHANGED' : 'REVISION_CONFLICT'
    if (scenario === 'moved') doc.path = 'elsewhere.canvas'
    if (scenario === 'external') {
      doc.content = board('changed on disk')
      doc.hash = await contentHash(doc.content)
    }
    if (scenario === 'deleted') present = false
    const disk = clone(doc)
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'list_pending') return { items: [row], total: 1 }
      if (r.kind === 'observe_save') return { ...original, state: cancelled ? 'cancelled' : 'rejected', error }
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind !== 'open_draft') return api(r)
      const view = snapshot()
      if (scenario === 'replacement') view.current!.file_id = 'same-name'
      if (scenario === 'wrong draft file') view.draft.file_id = 'other'
      if (scenario === 'different base') view.draft.base_hash = 'f'.repeat(64)
      if (scenario === 'saved click') view.draft.saved_generation = original.generation
      if (scenario === 'bad digest') view.current!.content = board('unverified')
      if (scenario === 'missing current') view.current = null
      if (scenario === 'read error') { view.current = null; view.current_error = 'FILESYSTEM_ERROR' }
      if (scenario === 'both versions') view.current_error = 'FILE_NOT_FOUND'
      if (scenario === 'unknown image') delete view.pending_image
      return view
    })
    const app = await start()
    await app.get('button[title="Check operations"]').trigger('click'); await flushPromises()
    host.mobileRequest.mockClear()
    await pendingButtons()[0].trigger('click'); await flushPromises()
    const blocked = ['moved', 'deleted', 'identity change'].includes(scenario)
    if (blocked || ['conflict', 'cancelled', 'stored error', 'external'].includes(scenario)) {
      await vi.waitFor(() => expect(app.find('.editor-page').exists()).toBe(true))
      expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(later.content)
      expect(app.find('.save-target-feedback').exists()).toBe(blocked)
      expect(button('Save').attributes('disabled') !== undefined).toBe(blocked)
      if (scenario === 'conflict') expect(app.text()).toContain('REVISION_CONFLICT')
      if (scenario === 'external') expect(app.get('details.feedback pre').text()).toBe(disk.content)
      if (cancelled) expect(app.text()).not.toContain('FILESYSTEM_ERROR')
    } else {
      await vi.waitFor(() => expect(app.text()).toContain('Could not confirm'))
      expect(app.find('.editor-page').exists()).toBe(false)
    }
    expect(draft).toEqual(later)
    expect(doc).toEqual(disk)
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save') || r.kind === 'persist_draft'))
      .toEqual([{ kind: 'observe_save', operation_id: original.operation_id }])
  },
)

it.each(['conflict', 'unsafe', 'cancelled', 'stored error', 'foreign file', 'bad cancellation', 'disk rejection', 'no reason',
  'old payload', 'other pending', 'unknown image', 'missing file id'])(
  'settles an unfiled Canvas on checkout from a pending row (%s)', async scenario => {
    draft = { ...draft, path: 'new.canvas', file_id: null, base_hash: '' }
    prepareBoardSave('first-save')
    const original = clone(pending!)
    pending = null
    addLaterBoardInput()
    const row = { operation_id: original.operation_id, kind: 'save', draft_id: draft.id, path: draft.path,
      destination: '', state: 'prepared', error: scenario === 'stored error' ? 'QUOTA_EXCEEDED' : null }
    const cancelled = ['cancelled', 'stored error', 'bad cancellation'].includes(scenario)
    const error = cancelled ? scenario === 'cancelled' ? null : 'QUOTA_EXCEEDED'
      : scenario === 'disk rejection' ? 'FILESYSTEM_ERROR' : scenario === 'unsafe' ? 'UNSAFE_PATH'
        : scenario === 'no reason' ? null : 'REVISION_CONFLICT'
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'list_pending') return { items: [row], total: 1 }
      if (r.kind === 'observe_save') return { ...original, state: cancelled ? 'cancelled' : 'rejected', error }
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'open_draft' && scenario === 'old payload') {
        const view = snapshot()
        view.draft.generation = original.generation
        return view
      }
      if (r.kind === 'open_draft' && scenario === 'other pending') return { ...snapshot(), pending_save: original }
      if (r.kind === 'open_draft' && scenario === 'unknown image') return { ...snapshot(), pending_image: undefined }
      if (r.kind === 'open_draft' && scenario === 'missing file id') return { ...snapshot(), draft: { ...draft, file_id: undefined } }
      if (r.kind === 'open_draft' && scenario === 'foreign file') {
        const view = snapshot()
        view.draft.file_id = doc.file_id
        view.draft.base_hash = doc.hash
        view.current = { ...doc, path: draft.path }
        return view
      }
      return api(r)
    })
    const app = await start()
    await app.get('button[title="Check operations"]').trigger('click'); await flushPromises()
    host.mobileRequest.mockClear()
    await pendingButtons()[0].trigger('click'); await flushPromises()
    if (['conflict', 'unsafe', 'cancelled', 'stored error'].includes(scenario)) {
      expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
      expect(app.text()).not.toContain('Check original result')
      if (scenario === 'conflict') expect(app.text()).toContain('Choose a different name')
      if (scenario === 'unsafe') expect(app.text()).toContain('UNSAFE_PATH')
      if (cancelled) expect(app.text()).not.toContain('REVISION_CONFLICT')
    } else {
      expect(app.find('.editor-page').exists()).toBe(false)
      expect(app.text()).toContain('Could not confirm')
    }
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save') || r.kind === 'persist_draft'))
      .toEqual([{ kind: 'observe_save', operation_id: original.operation_id }])
  },
)

async function openPendingDraft(kind: 'save' | 'image', scenario: string) {
  doc.path = draft.path = 'board.canvas'
  draft.content = doc.content = board('saved')
  if (kind === 'save') {
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('selected')
  } else image = pendingBoardImage('selected')
  const row = { operation_id: 'selected', kind, draft_id: draft.id, path: draft.path,
    destination: kind === 'image' ? imagePath : '', state: 'prepared', error: null }
  const original = clone((kind === 'save' ? pending : image)!)
  if (scenario === 'later edits') { draft.generation++; draft.content = board('later') }
  if (scenario === 'wrong destination') row.destination = 'other'
  if (scenario === 'invalid draft') row.draft_id = ' '
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'list_pending') return { items: [clone(row)], total: 1 }
    if (request.kind === 'observe_save' || request.kind === 'observe_image') {
      if (scenario === 'late observation') await gate
      if (scenario === 'foreign operation') return { ...original, operation_id: 'other', state: 'committed' }
      if (scenario === 'foreign draft') return { ...original, draft_id: 'other' }
      if (scenario === 'wrong path') return { ...original, path: 'other.canvas' }
      if (scenario === 'unknown') return { ...original, state: 'unknown' }
      if (scenario === 'false success') return { ...original, state: 'committed', error: 'DISK_FULL' }
      if (scenario === 'committed' || scenario === 'unconfirmed commit') return { ...original, state: 'committed' }
      if (scenario === 'wrong payload') return { ...original, expected: 'invalid', hash: 'invalid' }
      return original
    }
    if (request.kind === 'open_draft') {
      if (scenario === 'late checkout') await gate
      if (scenario === 'committed') {
        if (kind === 'save') {
          draft.saved_generation = draft.generation
          doc.content = draft.content
          doc.hash = draft.base_hash = await contentHash(doc.content)
          pending = null
        }
        else { draft.generation++; draft.content = image!.content_after; image = null }
      }
      const view = snapshot()
      if (scenario === 'wrong checkout') view.draft.id = 'other'
      if (scenario === 'same file deletion') view.pending_mutation = boardDeletion()
      if (scenario === 'changed receipt') {
        if (view.pending_save) view.pending_save.content = board('unreviewed')
        if (view.pending_image) view.pending_image.content_after = board('unreviewed')
      }
      if (scenario === 'mutated ID') {
        original.operation_id = 'other'
        if (view.pending_save) view.pending_save.operation_id = 'other'
        if (view.pending_image) view.pending_image.operation_id = 'other'
      }
      return view
    }
    return api(request)
  })
  await start()
  await wrapper!.get('button[title="Check operations"]').trigger('click'); await flushPromises()
  host.mobileRequest.mockClear()
  await pendingButtons()[0].trigger('click'); await flushPromises()
  if (kind === 'save' && ['committed', 'prepared', 'later edits', 'unconfirmed commit'].includes(scenario)) {
    await vi.waitFor(() => expect(wrapper!.find('.editor-page').exists() || wrapper!.text().includes('Could not confirm')).toBe(true))
  }
  return finish
}

for (const kind of ['save', 'image'] as const) {
  it.each(['foreign operation', 'foreign draft', 'wrong path', 'unknown', 'false success', 'invalid draft', 'wrong destination', 'wrong payload'])(
    'rejects the ' + kind + ' pending draft row before checkout (%s)', async scenario => {
      await openPendingDraft(kind, scenario)
      const requests = host.mobileRequest.mock.calls.map(([r]) => r.kind)
      expect(requests).not.toContain('open_draft')
      expect(wrapper!.find('.editor-page').exists()).toBe(false)
      expect(wrapper!.text()).not.toContain('Completed')
      expect(wrapper!.text()).toContain('Could not confirm')
    },
  )

  it.each(['wrong checkout', 'changed receipt', 'mutated ID', 'unconfirmed commit', 'late observation', 'late checkout',
    ...(kind === 'image' ? ['same file deletion'] : [])])(
    'does not replace the list with an unrelated ' + kind + ' pending draft row (%s)', async scenario => {
      const finish = await openPendingDraft(kind, scenario)
      if (scenario.startsWith('late')) { await button('Refresh').trigger('click'); await flushPromises() }
      finish(); await flushPromises()
      expect(wrapper!.find('.notes-page').exists()).toBe(true)
      expect(wrapper!.find('.editor-page').exists()).toBe(false)
      if (!scenario.startsWith('late')) expect(wrapper!.text()).toContain('Could not confirm')
      else expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'list_pending')).toHaveLength(1)
    },
  )

  it.each(['prepared', 'later edits', 'committed'])(
    'opens the matching ' + kind + ' pending draft row without replaying it (%s)', async scenario => {
      await openPendingDraft(kind, scenario)
      expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
      const requests = host.mobileRequest.mock.calls.map(([r]) => r)
      expect(requests.slice(0, 2)).toEqual([{ kind: 'observe_' + kind, operation_id: 'selected' }, { kind: 'open_draft', draft_id: draft.id }])
      expect(requests.some(r => /^(prepare|apply|cancel|persist)_/.test(r.kind))).toBe(false)
      if (scenario !== 'committed') expect(wrapper!.text()).toContain('selected')
    },
  )
}

it.each(['disk full', 'late edit'])('keeps input before leaving for a pending draft row (%s)', async scenario => {
  doc.path = draft.path = 'board.canvas'
  draft.content = doc.content = board('saved')
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'persist_draft') {
      if (scenario === 'disk full') throw Error('DISK_FULL')
      await gate
    }
    return api(request)
  })
  await start(); await openBoard()
  const editor = wrapper!.getComponent({ name: 'MobileCanvas' })
  editor.vm.$emit('update:modelValue', board('first'))
  await flushPromises()
  host.mobileRequest.mockClear()
  await wrapper!.get('button[title="Check operations"]').trigger('click'); await flushPromises()
  if (scenario === 'late edit') editor.vm.$emit('update:modelValue', board('later'))
  finish(); await flushPromises()
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board(scenario === 'late edit' ? 'later' : 'first'))
  expect(host.mobileRequest.mock.calls.map(([r]) => r.kind)).toEqual(['persist_draft'])
  expect(doc.content).toBe(board('saved'))
  if (scenario === 'disk full') expect(wrapper!.text()).toContain('DISK_FULL')
})

async function pausePendingBoard(index: number) {
  await pendingButtons()[index].trigger('click'); await flushPromises()
  host.mobileRequest.mockRejectedValueOnce(Error('MOBILE_HOST_INTERRUPTED'))
  await button('Apply reviewed action').trigger('click'); await flushPromises()
  await wrapper!.get('.mobile-dialog .button-row button').trigger('click'); await flushPromises()
}

it.each(['return to first', 'refresh', 'late failure'])(
  'keeps interleaved pending save checks bound to the latest selection (%s)', async mode => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('selected')
    const later = JSON.parse(board('later text'))
    const ink = emptyHandwriting()
    ink.strokes.push({ id: 'ink-a', color: '#123456', width: 3, points: [{ x: 20, y: 40, pressure: .5 }] })
    later.nodes[0].opennexusHandwriting = ink
    draft.generation++
    draft.content = JSON.stringify(later)
    const before = clone(draft)
    const rows = ['other', 'selected'].map(id => ({ operation_id: id, kind: 'save',
      draft_id: id === 'selected' ? draft.id : 'other-draft', path: id === 'selected' ? draft.path : 'other.canvas',
      destination: '', state: 'prepared', error: null }))
    let releaseOther!: () => void, releaseSelected!: () => void
    const other = new Promise<void>(resolve => { releaseOther = resolve })
    const selected = new Promise<void>(resolve => { releaseSelected = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_pending') return { items: clone(rows), total: 2 }
      if (request.kind === 'observe_save') {
        if (request.operation_id === 'other') {
          await other
          if (mode === 'late failure') throw Error('DATABASE_ERROR')
          return { ...pending, operation_id: 'other', draft_id: 'other-draft', path: 'other.canvas' }
        }
        await selected
        return clone(pending)
      }
      return api(request)
    })
    const app = await start()
    await app.get('button[title="Check operations"]').trigger('click'); await flushPromises()
    host.mobileRequest.mockClear()
    await pendingButtons()[0].trigger('click')
    if (mode === 'refresh') {
      await button('Refresh').trigger('click'); await flushPromises()
      await pendingButtons()[0].trigger('click')
    }
    await pendingButtons()[1].trigger('click')
    if (mode === 'return to first') await pendingButtons()[0].trigger('click')
    releaseSelected(); await flushPromises()
    releaseOther(); await flushPromises()
    await vi.waitFor(() => expect(app.find('.editor-page').exists()).toBe(true))
    const actions = host.mobileRequest.mock.calls.map(([r]) => r).filter(r => !r.kind.startsWith('list_'))
    expect(actions).toEqual([{ kind: 'observe_save', operation_id: 'other' },
      { kind: 'observe_save', operation_id: 'selected' }, { kind: 'open_draft', draft_id: draft.id }])
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(before.content)
    expect(app.text()).not.toContain('DATABASE_ERROR')
    expect(draft).toEqual(before)
  },
)

it.each(['listed', 'unlisted', 'empty error', 'double click'])(
  'keeps interleaved pending file checks available without reviving stale rows (%s)', async mode => {
    const { rows, observe } = await openPendingBoards()
    const original = { ...rows[0], file_id: 'first', expected: doc.hash, state: 'committed' }
    await pausePendingBoard(0)
    const refresh = async () => { await button('Refresh').trigger('click'); await flushPromises() }
    if (mode !== 'listed') { rows.shift(); await refresh() }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let fail = true
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_pending' && fail) throw Error(mode === 'empty error' ? '' : 'DATABASE_ERROR')
      if (request.kind === 'observe_mutation') { await gate; return clone(original) }
      return observe(request)
    })
    host.mobileRequest.mockClear()
    await refresh()
    expect(pendingButtons()).toHaveLength(0)
    const check = button('Check original result')
    await check.trigger('click')
    if (mode === 'double click') await check.trigger('click')
    expect(pendingButtons()).toHaveLength(0)
    release(); await flushPromises()
    expect(mutationCalls()).toEqual([{ kind: 'observe_mutation', operation_id: 'first' }])
    expect(wrapper!.get('.mobile-dialog').text()).toContain('Completed')
    await wrapper!.get('.mobile-dialog .button-row button').trigger('click'); await flushPromises()
    expect(pendingButtons()).toHaveLength(0)
    expect(wrapper!.find('.notes-page [role="alert"]').exists()).toBe(true)
    if (mode === 'listed') rows.shift()
    fail = false
    await refresh()
    expect(pendingButtons().map(row => row.get('code').text())).toEqual(['second'])
    expect(wrapper!.find('.notes-page [role="alert"]').exists()).toBe(false)
    expect(mutationCalls()).toHaveLength(1)
  },
)

it('keeps two interrupted pending file reviews independent even after their rows disappear', async () => {
  const { rows, observe } = await openPendingBoards()
  await pausePendingBoard(0)
  await pausePendingBoard(1)
  rows.length = 0
  await button('Refresh').trigger('click'); await flushPromises()
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => request.kind === 'observe_mutation'
    ? { operation_id: request.operation_id, file_id: request.operation_id, path: request.operation_id + '.canvas',
      expected: doc.hash, destination: '', kind: 'delete', state: 'committed', error: null } : observe(request))
  for (const id of ['second', 'first']) {
    const panel = wrapper!.findAll('.notes-page .feedback').find(node => node.text().includes(id))!
    await panel.get('button').trigger('click'); await flushPromises()
    expect(wrapper!.get('.mobile-dialog').text()).toContain(id + '.canvas')
    expect(wrapper!.get('.mobile-dialog').text()).toContain('Completed')
    expect(mutationCalls().at(-1)).toEqual({ kind: 'observe_mutation', operation_id: id })
    await wrapper!.get('.mobile-dialog .button-row button').trigger('click'); await flushPromises()
  }
  expect(mutationCalls().every(request => request.kind === 'observe_mutation')).toBe(true)
})

it('matches a paused pending file review by its full receipt after opening another document', async () => {
  const { observe } = await openPendingBoards()
  await pausePendingBoard(0)
  await openBoard()
  await wrapper!.get('button[title="Check operations"]').trigger('click'); await flushPromises()
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => request.kind === 'observe_mutation'
    ? { ...await observe(request) as MutationIntent, file_id: 'other' } : observe(request))
  host.mobileRequest.mockClear()
  await pendingButtons()[0].trigger('click'); await flushPromises()
  expect(wrapper!.text()).toContain('Could not confirm this file action')
  expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
  expect(host.mobileRequest.mock.calls.map(([r]) => r.kind)).toEqual(['observe_mutation'])
})

it.each(['detached', 'refresh', 'reopen'])('ignores a stale pending file review on %s', async mode => {
  const { observe } = await openPendingBoards()
  const old = pendingButtons()[0]
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'observe_mutation') await gate
    return observe(request)
  })
  if (mode !== 'detached') await old.trigger('click')
  if (mode === 'refresh') { await button('Refresh').trigger('click'); await flushPromises() }
  else await openBoard()
  if (mode === 'detached') await old.trigger('click')
  finish(); await flushPromises()
  expect(mutationCalls()).toHaveLength(mode === 'detached' ? 0 : 1)
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'read_note')).toBe(false)
  expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
  if (mode !== 'refresh') expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('saved'))
})

it('retains the pending file review after leaving the editor with a lost commit reply', async () => {
  await reviewBoardDelete()
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    const result = await api(request)
    if (request.kind === 'apply_mutation') throw Error('MOBILE_HOST_INTERRUPTED')
    return result
  })
  await button('Apply reviewed action').trigger('click'); await flushPromises()
  await wrapper!.get('.mobile-dialog .button-row button').trigger('click'); await flushPromises()
  await wrapper!.get('button[title="Check operations"]').trigger('click'); await flushPromises()
  expect(pendingButtons()).toHaveLength(0)
  await button('Check original result').trigger('click'); await flushPromises()
  expect(wrapper!.get('.mobile-dialog').text()).toContain('Completed')
  expect(mutationCalls().map(r => r.kind)).toEqual(['prepare_mutation', 'observe_mutation', 'apply_mutation', 'observe_mutation'])
})

it('discards a pending file review preview when a different row wins', async () => {
  const { observe } = await openPendingBoards()
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'read_note' && request.file_id === 'first') await gate
    return observe(request)
  })
  await pendingButtons()[0].trigger('click'); await flushPromises()
  await pendingButtons()[1].trigger('click'); await flushPromises()
  finish(); await flushPromises()
  expect(wrapper!.get('.mobile-dialog').text()).toContain('second.canvas')
  expect(wrapper!.get('.mobile-dialog').text()).not.toContain('first.canvas')
  expect(mutationCalls().every(request => request.kind === 'observe_mutation')).toBe(true)
})

it('rejects a pending file review from a detached row even when the refreshed ID is identical', async () => {
  await openPendingBoards()
  const stale = pendingButtons()[0]
  await button('Refresh').trigger('click'); await flushPromises()
  await stale.trigger('click'); await flushPromises()
  expect(mutationCalls()).toEqual([])
  expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
})

function recoveryListButton() {
  const target = wrapper!.findAll('.editor-page .feedback button').find(node => node.text() === 'Check operations')
  expect(target).toBeDefined()
  return target!
}

async function openWithPendingFile(change: Partial<MutationIntent> = {}) {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('saved')
  mutation = { operation_id: 'cold-id', kind: 'rename', file_id: doc.file_id, path: doc.path,
    expected: doc.hash, destination: 'moved.canvas', state: 'prepared', error: null, ...change }
  await start(); await openBoard()
}

it.each(['unchanged', 'lost row', 'swapped'])('cold file recovery checks the original operation after restart (%s)', async mode => {
  await openWithPendingFile()
  expect(button('Rename').attributes('disabled')).toBeDefined()
  expect(button('Delete').attributes('disabled')).toBeDefined()
  expect(mutationCalls()).toEqual([])
  if (mode === 'swapped') mutation!.expected = 'b'.repeat(64)
  if (mode === 'lost row') mutation!.state = 'committed'
  await recoveryListButton().trigger('click'); await flushPromises()
  expect(mutationCalls()).toEqual([])
  await button('Check original result').trigger('click'); await flushPromises()
  expect(mutationCalls()).toEqual([{ kind: 'observe_mutation', operation_id: 'cold-id' }])
  if (mode === 'swapped') {
    expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
    expect(wrapper!.text()).toContain('Could not confirm this file action')
  } else {
    const modal = wrapper!.get('.mobile-dialog').text()
    expect(modal).toContain('moved.canvas')
    expect(modal).toContain(mode === 'lost row' ? 'Completed' : 'Awaiting confirmation')
  }
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'read_note')).toHaveLength(mode === 'unchanged' ? 1 : 0)
})

it.each([{ file_id: 'other' }, { expected: 'b'.repeat(64) }, { path: 'other.canvas' }, { operation_id: ' ' }])(
  'cold file recovery blocks duplicate prepares without adopting an inconsistent receipt %o', async change => {
    await openWithPendingFile(change)
    expect(button('Delete').attributes('disabled')).toBeDefined()
    await recoveryListButton().trigger('click'); await flushPromises()
    expect(wrapper!.find('.notes-page').exists()).toBe(true)
    expect(wrapper!.text()).not.toContain('Check original result')
    expect(mutationCalls()).toEqual([])
  },
)

it.each(['same', 'different'])('cold file recovery uses one native row and checks the %s saved hash', async mode => {
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'list_pending') {
      const { operation_id, kind, path, destination, state, error } = mutation!
      return { items: [{ operation_id, kind, path, destination, state, error, draft_id: null }], total: 1 }
    }
    return api(request)
  })
  await openWithPendingFile()
  if (mode === 'different') mutation!.expected = 'b'.repeat(64)
  await recoveryListButton().trigger('click'); await flushPromises()
  expect(pendingButtons()).toHaveLength(1)
  expect(wrapper!.findAll('.notes-page code').map(node => node.text())).toEqual(['cold-id'])
  await pendingButtons()[0].trigger('click'); await flushPromises()
  expect(mutationCalls()).toEqual([{ kind: 'observe_mutation', operation_id: 'cold-id' }])
  expect(wrapper!.find('.mobile-dialog').exists()).toBe(mode === 'same')
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'read_note')).toBe(mode === 'same')
})

it('cold file recovery keeps edited Canvas text in the draft before leaving for the list', async () => {
  await openWithPendingFile()
  const editor = wrapper!.getComponent({ name: 'MobileCanvas' })
  editor.vm.$emit('update:modelValue', board('later'))
  await flushPromises()
  await recoveryListButton().trigger('click'); await flushPromises()
  expect(draft.content).toBe(board('later'))
  expect(doc.content).toBe(board('saved'))
  expect(mutationCalls()).toEqual([])
  expect(wrapper!.find('.notes-page').exists()).toBe(true)
})

it('cold file recovery ignores the previous checkout’s navigation button', async () => {
  await openWithPendingFile()
  const stale = recoveryListButton()
  await openBoard()
  host.mobileRequest.mockClear()
  await stale.trigger('click'); await flushPromises()
  expect(host.mobileRequest).not.toHaveBeenCalled()
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('saved'))
})

it.each(['moved', 'changed', 'missing', 'read error', 'later error'])(
  'cold file recovery reconciles interrupted prepare without displacing editor state (%s)', async mode => {
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      const reply = await api(request)
      if (request.kind === 'prepare_mutation') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind !== 'draft_status') return reply
      const status = reply as DraftView
      if (mode === 'moved') status.current!.path = 'changed.canvas'
      if (mode === 'changed') status.current!.content = board('different')
      if (mode === 'missing') status.current = null
      if (mode === 'read error') status.current_error = 'FILE_NOT_FOUND'
      await gate
      return status
    })
    await reviewBoardDelete()
    await button('Check original result').trigger('click')
    const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
    if (mode === 'later error') canvas.vm.$emit('error', 'NEWER_CANVAS_ERROR')
    finish(); await flushPromises()
    expect(mutationCalls().map(r => r.kind)).toEqual(['prepare_mutation'])
    expect(canvas.props('modelValue')).toBe(board('saved'))
    if (mode === 'later error') {
      expect(wrapper!.text()).toContain('NEWER_CANVAS_ERROR')
    } else {
      expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
      expect(button('Delete').attributes('disabled')).toBeDefined()
      await recoveryListButton().trigger('click'); await flushPromises()
      expect(wrapper!.find('.notes-page').exists()).toBe(true)
      expect(mutationCalls()).toHaveLength(1)
    }
  },
)

it.each(['delete', 'rename'])('protects later input after a lost Canvas %s preparation', async action => {
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'list_pending' && mutation) {
      const { operation_id, kind, path, destination, state, error } = mutation
      return { items: [{ operation_id, kind, path, destination, state, error, draft_id: null }], total: 1 }
    }
    const reply = await api(request)
    if (request.kind === 'prepare_mutation') throw Error('MOBILE_HOST_INTERRUPTED')
    return reply
  })
  if (action === 'rename') {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('saved')
    await start(); await openBoard()
    await button('Rename').trigger('click'); await flushPromises()
    await wrapper!.get('.mobile-dialog input').setValue('moved')
    await button('Review action').trigger('click'); await flushPromises()
    await button('Cancel').trigger('click'); await flushPromises()
  } else await reviewBoardDelete()
  await (await selectBoardText()).setValue('kept locally')
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  wrapper!.getComponent({ name: 'EditorToolbar' }).vm.$emit('save')
  canvas.vm.$emit('image')
  await flushPromises()
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.endsWith('_save'))).toBe(false)
  expect(button('Save').attributes('disabled')).toBeDefined()
  expect(canvas.props('imageImportBlocked')).toBe(true)
  expect(wrapper!.find('input[type="file"]').exists()).toBe(false)
  await recoveryListButton().trigger('click'); await flushPromises()
  expect(JSON.parse(draft.content).nodes[0].text).toBe('kept locally')
  expect(doc.content).toBe(board('saved'))
  await pendingButtons()[0].trigger('click'); await flushPromises()
  expect(mutationCalls().map(r => r.kind)).toEqual(['prepare_mutation', 'observe_mutation'])
  expect(mutationCalls()[1]).toEqual({ kind: 'observe_mutation', operation_id: 'original-native-file-action' })
})

it('retires the Canvas picker during file preparation without blocking a new selection after cancellation', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('saved')
  await start(); await openBoard()
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  canvas.vm.$emit('image'); await flushPromises()
  const old = wrapper!.get('input[type="file"]')
  await button('Delete').trigger('click'); await flushPromises()
  expect(canvas.props('imageImportBlocked')).toBe(true)
  expect(wrapper!.find('input[type="file"]').exists()).toBe(false)
  await button('Cancel').trigger('click'); await flushPromises()
  expect(canvas.props('imageImportBlocked')).toBe(false)
  canvas.vm.$emit('image'); await flushPromises()
  const fresh = wrapper!.get('input[type="file"]')
  expect(fresh.element).not.toBe(old.element)
  await old.trigger('cancel'); await flushPromises()
  expect(wrapper!.get('input[type="file"]').element).toBe(fresh.element)
  await fresh.trigger('cancel'); await flushPromises()
  await (await selectBoardText()).setValue('next')
  expect(button('Save').attributes('disabled')).toBeUndefined()
  expect(mutationCalls().map(r => r.kind)).toEqual(['prepare_mutation', 'observe_mutation', 'cancel_mutation'])
})

it('keeps Canvas writes blocked until an interrupted preparation is explicitly absent', async () => {
  let incomplete = true
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'prepare_mutation') throw Error('MOBILE_HOST_INTERRUPTED')
    const reply = await api(request)
    if (request.kind === 'draft_status' && incomplete) delete (reply as DraftView).pending_image
    return reply
  })
  await reviewBoardDelete()
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  await button('Check original result').trigger('click'); await flushPromises()
  expect(button('Delete').attributes('disabled')).toBeDefined()
  expect(canvas.props('imageImportBlocked')).toBe(true)
  incomplete = false
  await button('Check original result').trigger('click'); await flushPromises()
  expect(canvas.props('imageImportBlocked')).toBe(false)
  await (await selectBoardText()).setValue('next')
  expect(button('Save').attributes('disabled')).toBeUndefined()
  expect(mutationCalls().map(r => r.kind)).toEqual(['prepare_mutation'])
})

it.each(['delete', 'rename', 'wrong receipt', 'changed lease', 'reopened', 'missing'])(
  'checks an interrupted file prepare without repeating the write (%s)', async mode => {
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      const reply = await api(request)
      if (request.kind === 'prepare_mutation') throw Error('MOBILE_HOST_INTERRUPTED')
      if (request.kind !== 'draft_status') return reply
      if (mode === 'reopened') await gate
      const status = reply as DraftView
      if (mode === 'wrong receipt') status.pending_mutation!.expected = 'b'.repeat(64)
      if (mode === 'changed lease') status.draft.edit_session = 'other'
      if (mode === 'missing') status.pending_mutation = null
      return status
    })
    if (mode === 'rename') {
      doc.path = draft.path = 'board.canvas'
      doc.content = draft.content = board('saved')
      await start(); await openBoard()
      await button('Rename').trigger('click'); await flushPromises()
      await wrapper!.get('.mobile-dialog input').setValue('new-name')
      await button('Review action').trigger('click'); await flushPromises()
      expect(button('Review action').attributes('disabled')).toBeDefined()
      await button('Cancel').trigger('click'); await flushPromises()
    } else await reviewBoardDelete()
    expect(button('Delete').attributes('disabled')).toBeDefined()
    expect(button('Rename').attributes('disabled')).toBeDefined()
    await button('Check original result').trigger('click')
    if (mode === 'reopened') await openBoard()
    finish(); await flushPromises()
    expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'draft_status')).toHaveLength(1)
    expect(mutationCalls().map(r => r.kind)).toEqual(['prepare_mutation'])
    if (mode === 'delete' || mode === 'rename') {
      expect(wrapper!.get('.mobile-dialog').text()).toContain('original-native-file-action')
      expect(wrapper!.get('.mobile-dialog').text()).toContain('Awaiting confirmation')
      if (mode === 'rename') expect(wrapper!.get('.mobile-dialog').text()).toContain('new-name.canvas')
    } else expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
    expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('saved'))
  },
)

it.each(['same', 'changed'])('checks the reviewed Canvas rename destination on the %s mutation receipt', async mode => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('saved')
  await start(); await openBoard()
  await button('Rename').trigger('click'); await flushPromises()
  await wrapper!.get('.mobile-dialog input').setValue('next')
  await button('Review action').trigger('click'); await flushPromises()
  expect(mutation?.destination).toBe('next.canvas')
  if (mode === 'changed') mutation!.destination = 'wrong.canvas'
  await button('Apply reviewed action').trigger('click'); await flushPromises()
  if (mode === 'changed') {
    expect(mutationCalls().at(-1)?.kind).toBe('observe_mutation')
    expect(wrapper!.get('.mobile-dialog').text()).toContain('next.canvas')
    expect(wrapper!.get('.mobile-dialog').text()).toContain('MOBILE_MUTATION_NOT_CONFIRMED')
  } else {
    expect(mutationCalls().at(-1)).toEqual({ kind: 'apply_mutation', operation_id: 'original-native-file-action' })
    expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
  }
})

it('accepts a matching cancellation mutation receipt without closing the Canvas', async () => {
  await reviewBoardDelete()
  await button('Cancel').trigger('click'); await flushPromises()
  expect(mutationCalls().slice(1)).toEqual([
    { kind: 'observe_mutation', operation_id: 'original-native-file-action' },
    { kind: 'cancel_mutation', operation_id: 'original-native-file-action' },
  ])
  expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('saved'))
})

it.each(['exact', 'omitted', 'changed'])('checks the %s Markdown image replacement hash in the mutation receipt', async mode => {
  draft.content = doc.content = '![example](' + imagePath + ')'
  const moved = '![example](../' + imagePath + ')'
  const bytes = new TextEncoder().encode(moved)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    const reply = await api(request)
    if (request.kind !== 'prepare_mutation' || mode === 'omitted') return reply
    mutation!.replacement_hash = mode === 'exact' ? hash : 'b'.repeat(64)
    return clone(mutation)
  })
  await start(); await open()
  await button('Rename').trigger('click'); await flushPromises()
  await wrapper!.get('.mobile-dialog input').setValue('notes/moved')
  await button('Review action').trigger('click')
  await vi.waitFor(() => expect(mutationCalls()).toHaveLength(1))
  await flushPromises()
  expect(mutationCalls()[0]).toMatchObject({ destination: 'notes/moved.md', replacement: moved })
  if (mode === 'exact') {
    expect(wrapper!.get('.mobile-dialog').text()).toContain('Apply reviewed action')
    await button('Apply reviewed action').trigger('click'); await flushPromises()
    expect(mutationCalls().at(-1)?.kind).toBe('apply_mutation')
  } else {
    expect(wrapper!.get('.mobile-dialog').text()).toContain('Could not confirm this file action')
    expect(wrapper!.text()).not.toContain('Apply reviewed action')
  }
})

it.each(['before submit', 'during prepare'])('retires the rename file dialog on identical Canvas checkout %s', async when => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('first')
  let finish!: () => void
  const gate = new Promise<void>(resolve => { finish = resolve })
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'prepare_mutation') await gate
    return api(request)
  })
  await start(); await openBoard()
  await button('Rename').trigger('click'); await flushPromises()
  await wrapper!.get('.mobile-dialog input').setValue('moved')
  const form = wrapper!.get('.mobile-dialog form')
  if (when === 'during prepare') { await form.trigger('submit'); await flushPromises() }
  await openBoard()
  if (when === 'before submit') await form.trigger('submit')
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  const blocked = canvas.props('imageImportBlocked')
  finish(); await flushPromises()
  expect(blocked).toBe(when === 'during prepare')
  expect(canvas.props('imageImportBlocked')).toBe(when === 'during prepare')
  expect(button('Delete').attributes('disabled') !== undefined).toBe(when === 'during prepare')
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'open_note')).toHaveLength(2)
  expect(mutationCalls()).toHaveLength(when === 'during prepare' ? 1 : 0)
  expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('first'))
})

it.each(['Apply reviewed action', 'Cancel', 'Check original result'])(
  'ignores detached file dialog controls even for a repeated operation ID (%s)', async label => {
    await reviewBoardDelete()
    const prior = button(label)
    await button('Cancel').trigger('click'); await flushPromises()
    await button('Delete').trigger('click'); await flushPromises()
    const count = mutationCalls().length
    prior.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(mutationCalls()).toHaveLength(count)
    expect(wrapper!.get('.mobile-dialog').text()).toContain('Apply reviewed action')
  },
)

it('ignores input, submit and cancel events from an old rename file dialog', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('first')
  await start(); await openBoard()
  await button('Rename').trigger('click'); await flushPromises()
  const oldInput = wrapper!.get('.mobile-dialog input'), oldForm = wrapper!.get('.mobile-dialog form')
  const oldCancel = button('Cancel')
  await oldCancel.trigger('click'); await flushPromises()
  await button('Rename').trigger('click'); await flushPromises()
  await wrapper!.get('.mobile-dialog input').setValue('second')
  await oldInput.setValue('wrong')
  await oldForm.trigger('submit'); await flushPromises()
  await oldCancel.trigger('click'); await flushPromises()
  expect(mutationCalls()).toEqual([])
  expect(wrapper!.get<HTMLInputElement>('.mobile-dialog input').element.value).toBe('second')
  await button('Review action').trigger('click'); await flushPromises()
  expect(mutation?.destination).toBe('second.canvas')
})

it.each(['observe_mutation', 'apply_mutation', 'cancel_mutation'])(
  'lets a failed file dialog close locally then checks the original ID after a lost %s response', async lost => {
    await reviewBoardDelete()
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      const reply = await api(request)
      if (request.kind === lost) throw Error('MOBILE_HOST_INTERRUPTED')
      return reply
    })
    await button(lost === 'cancel_mutation' ? 'Cancel' : 'Apply reviewed action').trigger('click'); await flushPromises()
    expect(wrapper!.get('.mobile-dialog').text()).toContain('MOBILE_HOST_INTERRUPTED')
    const sent = mutationCalls()
    await wrapper!.get('.mobile-dialog .button-row button').trigger('click'); await flushPromises()
    expect(mutationCalls()).toEqual(sent)
    expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
    expect(wrapper!.text()).toContain('original-native-file-action')
    host.mobileRequest.mockImplementation(api)
    await button('Check original result').trigger('click'); await flushPromises()
    expect(mutationCalls().slice(sent.length)).toEqual([{ kind: 'observe_mutation', operation_id: 'original-native-file-action' }])
    const message = lost === 'observe_mutation' ? 'Awaiting confirmation' : lost === 'apply_mutation' ? 'Completed' : 'Cancelled'
    expect(wrapper!.get('.mobile-dialog').text()).toContain(message)
    expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('saved'))
  },
)

it.each(['prepared', 'committed'])('shows a read-only %s file dialog if input changed after a missing reply', async outcome => {
  await reviewBoardDelete()
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'observe_mutation') throw Error('MOBILE_HOST_INTERRUPTED')
    return api(request)
  })
  await button('Check original result').trigger('click'); await flushPromises()
  await wrapper!.get('.mobile-dialog .button-row button').trigger('click'); await flushPromises()
  const field = await selectBoardText()
  await field.setValue('retained edit')
  expect(button('Save').attributes('disabled')).toBeDefined()
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('imageImportBlocked')).toBe(true)
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => request.kind === 'observe_mutation'
    ? { ...mutation!, state: outcome } : api(request))
  await button('Check original result').trigger('click'); await flushPromises()
  const panel = wrapper!.get('.mobile-dialog')
  expect(panel.text()).toContain(outcome === 'committed' ? 'Completed' : 'Awaiting confirmation')
  expect(panel.text()).not.toContain('Apply reviewed action')
  await panel.get('.button-row button').trigger('click'); await flushPromises()
  expect(wrapper!.find('.mobile-dialog').exists()).toBe(false)
  expect(wrapper!.get<HTMLTextAreaElement>('.canvas-properties textarea').element.value).toBe('retained edit')
  expect(mutationCalls().map(r => r.kind)).toEqual(['prepare_mutation', 'observe_mutation', 'observe_mutation'])
})

it('preserves a frozen deletion across an accessible dialog language switch', async () => {
  await start(); await open(); await wrapper!.get('.file-actions summary').trigger('click')
  await button('Delete').trigger('click'); await flushPromises()
  expect(wrapper!.get('dialog').text()).toContain('original-native-file-action')
  expect(wrapper!.get('dialog').text()).toContain('original.md')
  const count = host.mobileRequest.mock.calls.length, frozen = clone(mutation)
  await wrapper!.get('.mobile-dialog select').setValue('zh-CN'); await flushPromises()
  expect(host.mobileRequest).toHaveBeenCalledTimes(count); expect(mutation).toEqual(frozen)
  expect(wrapper!.get('dialog').text()).toContain('审阅删除')
  await button('执行已审阅的操作').trigger('click'); await flushPromises()
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'apply_mutation').map(([r]) => r)).toEqual([{ kind: 'apply_mutation', operation_id: 'original-native-file-action' }])
})

it.each(['moved', 'deleted', 'external'])(
  'refreshes a cancelled Canvas save without adopting a replacement file (%s)', async scenario => {
    doc.path = draft.path = 'board.canvas'
    doc.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('save-a')
    addLaterBoardInput()
    const before = clone(draft)
    let reads = 0
    host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
      if (r.kind === 'read_image') return { content_base64: 'iVBORw0KGgpw' }
      if (r.kind === 'cancel_save') {
        const cancelled = { ...pending!, state: 'cancelled' }
        pending = null
        return cancelled
      }
      if (r.kind !== 'draft_status') return api(r)
      if (++reads === 1) throw Error('MOBILE_HOST_INTERRUPTED')
      const view = snapshot()
      if (reads === 2) view.current!.file_id = 'other'
      else if (scenario === 'moved') view.current!.path = 'moved.canvas'
      else if (scenario === 'deleted') { view.current = null; view.current_error = 'FILE_NOT_FOUND' }
      else view.current = { ...doc, revision: 2, content: board('newer'), hash: await contentHash(board('newer')) }
      return view
    })
    const app = await start()
    await openBoard()
    host.mobileRequest.mockClear()
    await button('Cancel original intent').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_HOST_INTERRUPTED'))
    await button('Refresh note status').trigger('click')
    await vi.waitFor(() => expect(app.text()).toContain('MOBILE_EDITOR_CONTENT_CHANGED'))
    expect(app.text()).not.toContain('Retry original content')
    expect(button('Save').attributes('disabled')).toBeDefined()
    await button('Refresh note status').trigger('click')
    await vi.waitFor(() => expect(app.text()).not.toContain('Refresh note status'))
    if (scenario === 'external') expect(app.get('details.feedback pre').text()).toBe(board('newer'))
    else expect(app.get('.save-target-feedback button').attributes('disabled')).toBeUndefined()
    expect(button('Save').attributes('disabled') !== undefined).toBe(scenario !== 'external')
    expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(before.content)
    expect(draft).toEqual(before)
    expect(reads).toBe(3)
    expect(host.mobileRequest.mock.calls.map(([r]) => r).filter(r => r.kind.endsWith('_save'))).toEqual([
      { kind: 'observe_save', operation_id: 'save-a' }, { kind: 'cancel_save', operation_id: 'save-a' },
    ])
  },
)

it.each(['committed', 'rejected', 'cancelled', 'interrupted'])(
  'keeps Canvas receipt refresh read-only after %s and preserves later typing', async outcome => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('saved')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    prepareBoardSave('review-save')
    await start(); await openBoard()
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    let reads = 0
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'observe_save' && (outcome === 'rejected' || outcome === 'cancelled')) {
        const result = { ...pending!, state: outcome, error: outcome === 'rejected' ? 'REVISION_CONFLICT' : null }
        pending = null
        return result
      }
      if (request.kind === 'apply_save' && outcome === 'interrupted') {
        pending = null
        throw Error('REVISION_CONFLICT')
      }
      if (request.kind === 'draft_status' && ++reads === 1) {
        await gate
        throw Error('MOBILE_HOST_INTERRUPTED')
      }
      return api(request)
    })
    await button('Retry original content').trigger('click'); await flushPromises()
    const conflict = outcome === 'rejected' || outcome === 'interrupted'
    if (conflict) doc = { ...doc, content: board('external'), revision: 2, hash: await contentHash(board('external')) }
    const field = await selectBoardText()
    await field.setValue('during read')
    finish(); await flushPromises()
    await field.setValue('later edit')
    expect(wrapper!.text()).toContain('MOBILE_HOST_INTERRUPTED')
    expect(wrapper!.text().includes('The note was saved')).toBe(outcome === 'committed')
    if (outcome === 'cancelled') expect(wrapper!.text()).toContain('The save was cancelled')
    if (conflict) expect(wrapper!.text()).toContain('REVISION_CONFLICT')
    expect(wrapper!.find('details.feedback pre').exists()).toBe(false)
    expect(wrapper!.text()).not.toContain('File content at the last check')
    expect(wrapper!.text()).not.toContain('Retry original content')
    for (const label of ['Save', 'Discard draft']) expect(button(label).attributes('disabled')).toBeDefined()
    await button('Refresh note status').trigger('click'); await flushPromises()
    await vi.waitFor(() => expect(wrapper!.text()).not.toContain('MOBILE_HOST_INTERRUPTED'))
    if (conflict) {
      expect(wrapper!.get('details.feedback pre').text()).toBe(board('external'))
      expect(wrapper!.text()).not.toContain('Your save was confirmed')
    }
    expect(button('Save').attributes('disabled')).toBeUndefined()
    expect(wrapper!.get<HTMLTextAreaElement>('.canvas-properties textarea').element.value).toBe('later edit')
    expect(doc.content).toBe(board(conflict ? 'external' : outcome === 'committed' ? 'review-save' : 'saved'))
    expect(reads).toBe(2)
    expect(host.mobileRequest.mock.calls.map(([r]) => r.kind).filter(k => k.endsWith('_save') || k === 'discard_draft'))
      .toEqual(outcome === 'committed' || outcome === 'interrupted' ? ['observe_save', 'apply_save'] : ['observe_save'])
  },
)

it('guards the Canvas save boundary until refresh without locking typing or accepting late images', async () => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('original')
  await start(); await openBoard()
  const field = await selectBoardText()
  await field.setValue('reviewed')
  const canvas = wrapper!.getComponent({ name: 'MobileCanvas' })
  canvas.vm.$emit('image'); await flushPromises()
  const picker = wrapper!.get('input[type="file"]')
  const file = new File([new Uint8Array([1])], 'late.png', { type: 'image/png' })
  const read = vi.spyOn(file, 'arrayBuffer')
  Object.defineProperty(picker.element, 'files', { value: [file], configurable: true })
  let fail = true
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'draft_status' && fail) throw Error('STATUS_INTERRUPTED')
    return api(request)
  })
  await button('Save').trigger('click'); await flushPromises()
  expect(wrapper!.text()).toContain('STATUS_INTERRUPTED')
  await picker.trigger('change'); await flushPromises()
  expect(read).not.toHaveBeenCalled()
  canvas.vm.$emit('image'); await flushPromises()
  expect(wrapper!.find('input[type="file"]').exists()).toBe(false)
  for (const label of ['Rename', 'Delete']) {
    expect(button(label).attributes('disabled')).toBeDefined()
    button(label).element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
  }
  expect(host.mobileRequest.mock.calls.some(([r]) => ['read_note', 'prepare_mutation', 'prepare_canvas_image'].includes(r.kind))).toBe(false)
  expect(button('Keep as a new note').attributes('disabled')).toBeUndefined()
  fail = false
  await button('Refresh note status').trigger('click')
  await vi.waitFor(() => expect(button('Rename').attributes('disabled')).toBeUndefined())
  expect(button('Delete').attributes('disabled')).toBeUndefined()
  await field.setValue('new input')
  expect(field.element.value).toBe('new input')
  canvas.vm.$emit('image'); await flushPromises()
  expect(wrapper!.find('input[type="file"]').exists()).toBe(true)
})

it.each(['file_id', 'path', 'hash'])('checks the Canvas save boundary before reviewing deletion after a changed %s', async field => {
  doc.path = draft.path = 'board.canvas'
  doc.content = draft.content = board('saved')
  await start(); await openBoard()
  doc = { ...doc, [field]: field === 'path' ? 'other.canvas' : 'b'.repeat(64) }
  await button('Delete').trigger('click'); await flushPromises()
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'prepare_mutation')).toBe(false)
  expect(wrapper!.text()).toContain('MOBILE_EDITOR_CONTENT_CHANGED')
  expect(wrapper!.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(board('saved'))
})

it('keeps the first save confirmed when reading back the new note fails', async () => {
  let failedRead = false
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'draft_status' && !failedRead) {
      draft.base_hash = doc.hash = '28951dc958555a232bf6cecbc44a351bce728be4ece38a98d8481c74ca169bda'
      failedRead = true
      throw Error('MOBILE_HOST_INTERRUPTED')
    }
    return api(request)
  })
  await start(); await button('New note').trigger('click')
  await wrapper!.get('.mobile-dialog input').setValue('New original')
  await button('Create and edit').trigger('click'); await flushPromises()
  const editor = EditorView.findFromDOM(wrapper!.get('.cm-editor').element as HTMLElement)!
  editor.dispatch({ changes: { from: 0, insert: 'Saved 中文 😀' } }); await flushPromises()
  await button('Save').trigger('click'); await flushPromises()

  expect(doc.content).toBe('Saved 中文 😀')
  expect(wrapper!.get('.save-status').text()).toBe('Saved')
  expect(wrapper!.text()).toContain('The note was saved, but its status could not be refreshed.')
  expect((button('Save').element as HTMLButtonElement).disabled).toBe(true)

  editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' later edit' } }); await flushPromises()
  expect((button('Save').element as HTMLButtonElement).disabled).toBe(true)
  await button('Refresh note status').trigger('click'); await flushPromises()
  expect(editor.state.doc.toString()).toBe('Saved 中文 😀 later edit')
  expect(doc.content).toBe('Saved 中文 😀')
  expect(wrapper!.get('.save-status').text()).not.toBe('Saved')
  await vi.waitFor(() => expect((button('Save').element as HTMLButtonElement).disabled).toBe(false))
  expect(wrapper!.text()).not.toContain('The note was saved, but its status could not be refreshed.')
  const requests = host.mobileRequest.mock.calls.map(([request]) => request)
  expect(requests.filter(request => request.kind === 'prepare_save')).toHaveLength(1)
  expect(requests.filter(request => request.kind === 'apply_save')).toHaveLength(1)
  expect(requests.filter(request => request.kind === 'draft_status')).toHaveLength(2)
})

it('creates a recoverable draft without claiming the Markdown file is saved', async () => {
  await start(); await button('New note').trigger('click')
  await wrapper!.get('.mobile-dialog input').setValue('新笔记')
  await button('Create and edit').trigger('click'); await flushPromises()
  expect(draft.path).toBe('新笔记.md'); expect(draft.file_id).toBeNull()
  expect(wrapper!.get('.save-status').text()).toBe('Draft kept on this device')
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind === 'apply_save')).toBe(false)
})

it('shows the directory of each same-name search result and opens the selected file ID', async () => {
  const hits = [
    { ...doc, file_id: 'file-a', path: 'First/shared.md', content: '# Shared\r\nFirst original' },
    { ...doc, file_id: 'file-b', path: 'Second/shared.md', content: '# Shared\r\nSecond original' },
  ]
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'list_notes' && request.query === 'shared') {
      return { items: hits, total: hits.length, directories: [], unsearched_large_notes: 0 }
    }
    if (request.kind === 'open_note') {
      const selected = hits.find(hit => hit.file_id === request.file_id)
      if (!selected) throw Error('Unexpected requested file')
      doc = clone(selected)
      draft = { ...draft, file_id: doc.file_id, path: doc.path, content: doc.content }
      return snapshot()
    }
    return api(request)
  })
  await start()
  await wrapper!.get('.file-search input').setValue('shared')
  await wrapper!.get('.file-search').trigger('submit')
  await flushPromises()
  expect(wrapper!.get('.tree-node[aria-label="First/shared.md"]').text()).toContain('First/shared.md')
  const second = wrapper!.get('.tree-node[aria-label="Second/shared.md"]')
  expect(second.text()).toContain('Second/shared.md')
  await second.trigger('click'); await flushPromises()
  expect(host.mobileRequest.mock.calls.filter(([request]) => request.kind === 'open_note')).toEqual([[{ kind: 'open_note', file_id: 'file-b' }]])
  expect(wrapper!.get('.cm-editor').text()).toContain('Second original')
})

it.each(['en', 'zh-CN'])('offers fresh draft recovery for a replacement path conflict (%s)', async language => {
  localStorage.setItem('opennexus.mobile.language', language)
  doc.path = draft.path = 'board.canvas'
  draft.content = board('old canvas')
  draft.base_hash = await contentHash(draft.content)
  doc.file_id = 'replacement'
  doc.content = board('different canvas')
  doc.hash = await contentHash(doc.content)
  let listed = false
  host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
    if (r.kind === 'open_note') {
      listed = true
      throw Error('DRAFT_PATH_IN_USE')
    }
    if (r.kind === 'list_drafts' && listed) {
      const { id, file_id, path, generation, saved_generation, content } = draft
      return { items: [{ id, file_id, path, generation, saved_generation,
        bytes: new TextEncoder().encode(content).length }], total: 1 }
    }
    if (r.kind === 'open_draft') {
      draft.edit_session = 'rescue-lease'
      return { ...snapshot(), current: null, current_error: 'FILE_NOT_FOUND' }
    }
    return api(r)
  })
  const app = await start()
  await app.get('.note-shortcuts button').trigger('click'); await flushPromises()
  const landing = app.get('.empty-workspace')
  const label = language === 'en' ? 'Recover drafts' : '恢复草稿'
  expect(landing.get('[role="alert"]').text()).toContain(label)
  expect(landing.text()).not.toContain('DRAFT_PATH_IN_USE')
  host.mobileRequest.mockClear()
  const recover = landing.findAll('button').find(b => b.text() === label)!
  await recover.trigger('click'); await flushPromises()
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'list_drafts')).toHaveLength(1)
  expect(host.mobileRequest.mock.calls.some(([r]) => r.kind.startsWith('open_'))).toBe(false)
  await app.get('.notes-page .note-row').trigger('click'); await flushPromises()
  expect(app.getComponent({ name: 'MobileCanvas' }).props('modelValue')).toBe(draft.content)
  expect(app.find('.save-target-feedback').exists()).toBe(true)
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind.startsWith('open_')))
    .toEqual([[{ kind: 'open_draft', draft_id: draft.id }]])
})

it.each(['active', 'stale'])('keeps edits during a replacement path conflict in the file tree (%s)', async mode => {
  let reject!: (reason: Error) => void
  const pendingOpen = new Promise<never>((_, fail) => { reject = fail })
  host.mobileRequest.mockImplementation(async (r: MobileRequest) => {
    if (r.kind === 'list_notes') return { items: [clone(doc), { ...doc, file_id: 'new', path: 'board.canvas' }],
      total: 2, directories: [], unsearched_large_notes: 0 }
    if (r.kind === 'open_note' && r.file_id === 'new') return pendingOpen
    return api(r)
  })
  const app = await start()
  await open()
  const editor = EditorView.findFromDOM(app.get('.cm-editor').element as HTMLElement)!
  editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' keep this' } })
  await flushPromises()
  const sidebar = app.get('.mobile-files')
  await sidebar.get('.tree-node[aria-label="board.canvas"]').trigger('click')
  await vi.waitFor(() => expect(host.mobileRequest).toHaveBeenCalledWith({ kind: 'open_note', file_id: 'new' }))
  if (mode === 'stale') {
    await sidebar.get('.file-search input').setValue('next')
    await sidebar.get('.file-search').trigger('submit'); await flushPromises()
  }
  host.mobileRequest.mockClear()
  reject(Error('DRAFT_PATH_IN_USE')); await flushPromises()
  expect(app.get('.cm-editor').text()).toContain('keep this')
  expect(draft.content).toContain('keep this')
  expect(host.mobileRequest).not.toHaveBeenCalled()
  if (mode === 'stale') expect(app.text()).not.toContain('A local draft already uses this path')
  else {
    const feedback = sidebar.get('[role="alert"]')
    expect(feedback.text()).toContain('Recover drafts')
    await feedback.get('button').trigger('click'); await flushPromises()
    expect(app.get('.notes-page .note-row').text()).toContain('original.md')
    expect(draft.content).toContain('keep this')
    expect(host.mobileRequest.mock.calls.every(([r]) => r.kind.startsWith('list_'))).toBe(true)
  }
})

it.each(['Back', 'Recover drafts', 'expired session'])(
  'keeps late Canvas input when another file is selected during a slow exit (%s)', async mode => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('first')
    const other = { ...doc, file_id: 'file-b', path: 'other.canvas' }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_notes') return { items: [clone(doc), other], total: 2, directories: [], unsearched_large_notes: 0 }
      if (request.kind === 'persist_draft') {
        await gate
        if (mode === 'expired session') throw Error('DRAFT_SESSION_CHANGED')
      }
      if (request.kind === 'open_note' && request.file_id === other.file_id) throw Error('FILE_NOT_FOUND')
      return api(request)
    })
    const app = await start()
    await openBoard()
    const field = await selectBoardText()
    const canvas = app.getComponent({ name: 'MobileCanvas' })
    const tree = app.get('.tree-node[aria-label="other.canvas"]')
    host.mobileRequest.mockClear()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await field.setValue('leaving')
      const leaving = canvas.props('modelValue')
      const exit = mode === 'Back' ? '.titlebar button[aria-label="Back"]' : 'button[title="Recover drafts"]'
      const closing = app.get(exit).trigger('click')
      // A final input event can arrive before the read-only prop takes effect.
      await field.setValue('late input')
      await closing
      await flushPromises()
      const latest = canvas.props('modelValue')
      expect(JSON.parse(latest).nodes[0].text).toBe('late input')
      expect(canvas.props('readOnly')).toBe(true)
      await tree.trigger('click')
      release()
      await flushPromises()
      expect(host.mobileRequest.mock.calls.map(([r]) => r.kind)).toEqual(['persist_draft'])
      expect(draft.content).toBe(mode === 'expired session' ? board('first') : leaving)
      expect(canvas.props('modelValue')).toBe(latest)
      expect(field.element.value).toBe('late input')
      expect(canvas.props('readOnly')).toBe(false)
      if (mode === 'expired session') expect(app.text()).toContain('DRAFT_SESSION_CHANGED')
      else {
        await vi.advanceTimersByTimeAsync(350)
        expect(draft.content).toBe(latest)
        expect(host.mobileRequest.mock.calls.map(([r]) => r.kind)).toEqual(['persist_draft', 'persist_draft'])
        await tree.trigger('click')
        await flushPromises()
        expect(host.mobileRequest.mock.calls.at(-1)?.[0]).toMatchObject({ kind: 'open_note', file_id: other.file_id })
      }
    } finally { vi.useRealTimers() }
  },
)

it.each(['newer section', 'failed list', 'language', 'composition', 'pending image', 'failed write'])(
  'protects the Canvas recovery destination and input during %s', async mode => {
    doc.path = draft.path = 'board.canvas'
    doc.content = draft.content = board('first')
    doc.hash = draft.base_hash = await contentHash(doc.content)
    if (mode === 'pending image') image = pendingBoardImage('first-image')
    const other = { ...doc, file_id: 'new-owner', path: 'other.canvas' }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let recovering = false, reads = 0
    host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
      if (request.kind === 'list_notes') return { items: [clone(doc), other], total: 2, directories: [], unsearched_large_notes: 0 }
      if (request.kind === 'open_note' && request.file_id === other.file_id) throw Error('DRAFT_PATH_IN_USE')
      if (request.kind === 'persist_draft' && mode === 'failed write') throw Error('DISK_FULL')
      if (request.kind === 'list_drafts' && recovering && ++reads === 1) {
        if (mode === 'newer section') await gate
        if (mode === 'failed list') throw Error('DATABASE_ERROR')
      }
      return api(request)
    })
    const app = await start()
    await openBoard()
    await app.get('.tree-node[aria-label="other.canvas"]').trigger('click'); await flushPromises()
    const recover = app.get('.mobile-files [role="alert"] button')
    const canvas = app.getComponent({ name: 'MobileCanvas' })
    const before = clone(draft)
    host.mobileRequest.mockClear()
    recovering = true
    if (mode === 'newer section' || mode === 'failed list') {
      await recover.trigger('click'); await flushPromises()
      if (mode === 'newer section') {
        await app.get('button[title="Check operations"]').trigger('click'); await flushPromises()
        release(); await flushPromises()
        expect(app.get('.library-tabs [aria-pressed="true"]').text()).toContain('Check operations')
        expect(reads).toBe(2)
      } else {
        expect(reads).toBe(1)
        expect(app.find('.notes-page [role="alert"]').exists()).toBe(true)
        expect(app.find('.notes-page .note-row').exists()).toBe(false)
      }
      expect(host.mobileRequest.mock.calls.every(([r]) => r.kind.startsWith('list_'))).toBe(true)
      return
    }
    if (mode === 'failed write') {
      const input = board('later edit')
      canvas.vm.$emit('update:modelValue', input)
      await app.vm.$nextTick()
      await recover.trigger('click')
      await app.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
      expect(host.mobileRequest.mock.calls.map(([r]) => r.kind)).toEqual(['persist_draft'])
      expect(canvas.props('modelValue')).toBe(input)
    } else {
      if (mode === 'composition') {
        canvas.vm.$emit('compositionStart')
        await app.vm.$nextTick()
      }
      if (mode === 'language') await switchCanvasLanguage('zh-CN')
      else expect(recover.attributes('disabled')).toBeDefined()
      await recover.trigger('click'); await flushPromises()
      expect(host.mobileRequest).not.toHaveBeenCalled()
      expect(canvas.props('modelValue')).toBe(before.content)
    }
    expect(app.findComponent({ name: 'MobileCanvas' }).exists()).toBe(true)
    expect(draft).toEqual(before)
  },
)

it('shows a failed sidebar search without leaving stale results openable', async () => {
  let rejectSearch!: (reason: Error) => void
  const pendingSearch = new Promise<unknown>((_, reject) => { rejectSearch = reject })
  let recover = false
  host.mobileRequest.mockImplementation((request: MobileRequest) => {
    if (request.kind === 'list_notes' && request.query === 'new query') {
      if (!recover) return pendingSearch
      return Promise.resolve({ items: [{ ...doc, path: 'New/result.md' }], total: 1, directories: [], unsearched_large_notes: 1 })
    }
    return api(request)
  })
  await start(); await open()
  await wrapper!.get('button[aria-label="Files"]').trigger('click')
  const sidebar = wrapper!.get('.mobile-files')
  expect(sidebar.find('.tree-node').exists()).toBe(true)
  await sidebar.get('.file-search input').setValue('new query')
  await sidebar.get('.file-search').trigger('submit')
  expect(sidebar.find('.tree-node').exists()).toBe(false)
  rejectSearch(Error('MOBILE_OPERATION_FAILED'))
  await flushPromises()
  expect(sidebar.find('[role="alert"]').exists()).toBe(true)
  expect(sidebar.find('.tree-node').exists()).toBe(false)
  expect(wrapper!.get('.cm-editor').text()).toContain('original')

  recover = true
  await sidebar.get('.file-search').trigger('submit'); await flushPromises()
  expect(sidebar.find('[role="alert"]').exists()).toBe(false)
  expect(sidebar.get('.tree-node[aria-label="New/result.md"]').text()).toContain('New/result.md')
  expect(sidebar.text()).toContain('Large notes were searched by name only.')
  expect(host.mobileRequest.mock.calls.filter(([request]) => request.kind === 'open_note')).toHaveLength(1)
})

it('returns to the first search page when a refresh removes the final page', async () => {
  const hits = Array.from({ length: 21 }, (_, i) => ({
    ...doc, file_id: `match-${i}`, path: `Match-${String(i).padStart(2, '0')}.md`,
  }))
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'list_notes' && request.query === 'Match') {
      return { items: hits.slice(request.offset, request.offset + request.limit), total: hits.length, directories: [], unsearched_large_notes: 0 }
    }
    return api(request)
  })
  await start()
  await wrapper!.get('.file-search input').setValue('Match')
  await wrapper!.get('.file-search').trigger('submit'); await flushPromises()
  const sidebar = wrapper!.get('.mobile-files')
  await sidebar.get('.pagination button:last-child').trigger('click'); await flushPromises()
  expect(sidebar.findAll('.tree-node')).toHaveLength(1)
  expect(sidebar.get('.tree-node').text()).toContain('Match-20.md')

  hits.pop()
  await button('Refresh').trigger('click'); await flushPromises()
  expect(sidebar.findAll('.tree-node')).toHaveLength(20)
  expect(sidebar.text()).not.toContain('Match-20.md')
  expect(wrapper!.findAll('[data-note-row]')).toHaveLength(20)
  expect(wrapper!.find('.notes-page .pagination').exists()).toBe(false)
  const offsets = host.mobileRequest.mock.calls.flatMap(([request]) => request.kind === 'list_notes' && request.query === 'Match' ? [request.offset] : [])
  expect(offsets).toEqual([0, 20, 20, 0])
})

it('pages the file sidebar independently of the recovery draft list', async () => {
  const notes = Array.from({ length: 21 }, (_, i) => ({ ...doc, file_id: `note-${i}`, path: `Note-${i}.md` }))
  const drafts = Array.from({ length: 21 }, (_, i) => ({ ...draft, id: `draft-${i}`, path: `Draft-${i}.md`, bytes: 12 }))
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'list_notes') {
      return { items: notes.slice(request.offset, request.offset + request.limit), total: notes.length, directories: [], unsearched_large_notes: 0 }
    }
    if (request.kind === 'list_drafts') {
      return { items: drafts.slice(request.offset, request.offset + request.limit), total: drafts.length }
    }
    return api(request)
  })
  await start()
  await wrapper!.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
  await wrapper!.get('button[aria-label="Files"]').trigger('click')
  const sidebar = wrapper!.get('.mobile-files')
  const library = wrapper!.get('.notes-page')
  expect(sidebar.findAll('.tree-node')).toHaveLength(20)
  expect(library.findAll('.note-row')).toHaveLength(20)

  await sidebar.get('.pagination button:last-child').trigger('click'); await flushPromises()
  expect(sidebar.findAll('.tree-node')).toHaveLength(1)
  expect(sidebar.get('.tree-node').text()).toContain('Note-20.md')
  expect(library.findAll('.note-row')).toHaveLength(20)

  await library.get('.pagination button:last-child').trigger('click'); await flushPromises()
  expect(library.findAll('.note-row')).toHaveLength(1)
  expect(library.get('.note-row').text()).toContain('Draft-20.md')
  expect(sidebar.get('.tree-node').text()).toContain('Note-20.md')
})

it('does not let an earlier failed search overwrite the current results', async () => {
  let rejectOld!: (reason: Error) => void
  const old = new Promise<unknown>((_, reject) => { rejectOld = reject })
  host.mobileRequest.mockImplementation((request: MobileRequest) => {
    if (request.kind === 'list_notes' && request.query === 'old') return old
    if (request.kind === 'list_notes' && request.query === 'latest') return Promise.resolve({ items: [{ ...doc, path: 'latest.md' }], total: 1, directories: [], unsearched_large_notes: 0 })
    return api(request)
  })
  await start(); await wrapper!.get('.file-search input').setValue('old'); await wrapper!.get('.file-search').trigger('submit'); await flushPromises()
  await wrapper!.get('.file-search input').setValue('latest'); await wrapper!.get('.file-search').trigger('submit'); await flushPromises()
  rejectOld(Error('earlier request failed')); await flushPromises()
  expect(wrapper!.get('.tree-node[aria-label="latest.md"]').text()).toContain('latest.md')
  expect(wrapper!.find('[role="alert"]').exists()).toBe(false)
})

it('keeps a draft until a lost save preparation is found and resolved', async () => {
  doc.hash = draft.base_hash = await contentHash(doc.content)
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'prepare_save') {
      await api(request)
      throw Error('MOBILE_HOST_INTERRUPTED')
    }
    if (request.kind === 'cancel_save') {
      const cancelled = { ...pending!, state: 'cancelled' }
      pending = null
      return cancelled
    }
    return api(request)
  })
  await start(); await open()
  const editor = EditorView.findFromDOM(wrapper!.get('.cm-editor').element as HTMLElement)!
  editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' changed' } }); await flushPromises()
  await button('Save').trigger('click'); await flushPromises()
  expect(wrapper!.get('.save-status').text()).toBe('Save result needs checking')
  expect(wrapper!.text()).not.toContain('original-native-save')
  expect((button('Save').element as HTMLButtonElement).disabled).toBe(true)
  expect((button('Discard draft').element as HTMLButtonElement).disabled).toBe(true)

  await button('Check original result').trigger('click')
  await vi.waitFor(() => expect(button('Check original result').attributes('disabled')).toBeUndefined())
  expect(wrapper!.text()).toContain('original-native-save')
  expect((button('Discard draft').element as HTMLButtonElement).disabled).toBe(true)
  await button('Cancel original intent').trigger('click'); await flushPromises()
  await vi.waitFor(() => expect((button('Discard draft').element as HTMLButtonElement).disabled).toBe(false))
  const calls = host.mobileRequest.mock.calls.map(([request]) => request)
  expect(calls.filter(request => request.kind === 'prepare_save')).toHaveLength(1)
  expect(calls.filter(request => request.kind === 'cancel_save')).toEqual([
    { kind: 'cancel_save', operation_id: 'original-native-save' },
  ])
  expect(calls.some(request => request.kind === 'apply_save' || request.kind === 'discard_draft')).toBe(false)
  expect(editor.state.doc.toString()).toContain('changed')
})

it('shows the persisted failure when reopening and checking the original save', async () => {
  doc.hash = draft.base_hash = await contentHash(doc.content)
  draft = { ...draft, generation: 1, content: 'edited text' }
  pending = {
    operation_id: 'original-native-save', draft_id: draft.id, file_id: draft.file_id,
    generation: draft.generation, path: draft.path, expected: draft.base_hash,
    content: draft.content, state: 'prepared', error: 'FILESYSTEM_ERROR',
  }
  await start()
  await wrapper!.get('button[title="Recover drafts"]').trigger('click'); await flushPromises()
  await wrapper!.get('.notes-page .note-row').trigger('click'); await flushPromises()
  const assertFailure = () => {
    expect(wrapper!.get('.save-status').text()).toBe('Save result needs checking')
    const alert = wrapper!.get('[role="alert"]').text()
    expect(alert).toContain('Could not read or write a local file.')
    expect(alert).toContain('FILESYSTEM_ERROR')
    expect(wrapper!.text()).toContain('original-native-save')
  }
  await vi.waitFor(assertFailure)
  await button('Check original result').trigger('click')
  await vi.waitFor(() => expect(button('Check original result').attributes('disabled')).toBeUndefined())
  assertFailure()
  expect(host.mobileRequest.mock.calls.filter(([request]) => request.kind === 'draft_status')).toHaveLength(1)
  expect(host.mobileRequest.mock.calls.some(([request]) => ['prepare_save', 'apply_save'].includes(request.kind))).toBe(false)
  expect(doc.content).toBe('original\r\n中文 😀')
})

it('checks read-only before an explicit retry of the same original save', async () => {
  doc.hash = draft.base_hash = await contentHash(doc.content)
  let dropped = false
  host.mobileRequest.mockImplementation(async (request: MobileRequest) => {
    if (request.kind === 'apply_save' && !dropped) { dropped = true; throw Error('MOBILE_HOST_INTERRUPTED') }
    return api(request)
  })
  await start(); await open()
  const view = EditorView.findFromDOM(wrapper!.get('.cm-editor').element as HTMLElement)!
  view.dispatch({ changes: { from: view.state.doc.length, insert: ' changed' } }); await flushPromises()
  await button('Save').trigger('click'); await flushPromises()
  expect(wrapper!.get('.save-status').text()).toBe('Save result needs checking')
  await button('Check original result').trigger('click')
  await vi.waitFor(() => expect(button('Check original result').attributes('disabled')).toBeUndefined())
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'apply_save')).toHaveLength(1)
  await button('Retry original content').trigger('click'); await flushPromises()
  expect(host.mobileRequest.mock.calls.filter(([r]) => r.kind === 'apply_save').map(([r]) => r)).toEqual([
    { kind: 'apply_save', operation_id: 'original-native-save' }, { kind: 'apply_save', operation_id: 'original-native-save' },
  ])
  await vi.waitFor(() => expect(wrapper!.get('.save-status').text()).toBe('Saved'))
})
