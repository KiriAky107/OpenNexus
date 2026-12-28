// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import MobileCanvas from './MobileCanvas.vue'

const document = {
  nodes: [
    { id: 'group', type: 'group', x: 500, y: 0, width: 240, height: 160, label: 'Properties group before', background: 'assets/before.png', vendor: { opaque: ['组', false] } },
    { id: 'text', type: 'text', x: 0, y: 0, width: 160, height: 120, text: 'Properties node before', label: 'Original node label', color: '1', vendor: { opaque: ['正文', true, null] } },
    { id: 'file', type: 'file', x: 220, y: 0, width: 180, height: 120, file: 'reference-before.md', subpath: '#before', vendor: { keep: 17 } },
    { id: 'link', type: 'link', x: 0, y: 180, width: 160, height: 120, url: 'https://example.invalid/before', vendor: { keep: '<script>literal</script>' } },
  ],
  edges: [{ id: 'edge', fromNode: 'text', toNode: 'file', label: 'Properties edge original', fromSide: 'right', toSide: 'left', fromEnd: 'none', toEnd: 'arrow', color: '2', vendor: { opaque: ['连接', 19] } }],
  'vendor-root': { original: ['原始扩展', true, null] },
}
const original = JSON.stringify(document, null, 2).replace(/\n/g, '\r\n') + '\r\n'
type Field = { name: string; key: string; value: string; select?: boolean }
const cases: { target: string; edge?: boolean; fields: Field[] }[] = [
  { target: 'text', fields: [
    { name: 'Label', key: 'label', value: 'Node label updated 😀' },
    { name: 'Node color', key: 'color', value: '4', select: true },
  ] },
  { target: 'group', fields: [
    { name: 'Node content', key: 'label', value: 'Group label updated 中文' },
    { name: 'Background image path', key: 'background', value: 'assets/background-updated.png' },
  ] },
  { target: 'link', fields: [
    { name: 'Node content', key: 'url', value: 'https://example.invalid/updated?q=%25_%E4%B8%AD' },
  ] },
  { target: 'file', fields: [
    { name: 'Node content', key: 'file', value: 'references/updated-中文.md' },
    { name: 'Heading or block subpath', key: 'subpath', value: '#Heading' },
  ] },
  { target: 'edge', edge: true, fields: [
    { name: 'Source node', key: 'fromNode', value: 'group', select: true },
    { name: 'Destination node', key: 'toNode', value: 'link', select: true },
    { name: 'From side', key: 'fromSide', value: 'bottom', select: true },
    { name: 'To side', key: 'toSide', value: 'top', select: true },
    { name: 'From arrow', key: 'fromEnd', value: 'arrow', select: true },
    { name: 'To arrow', key: 'toEnd', value: 'none', select: true },
    { name: 'Color', key: 'color', value: '6', select: true },
  ] },
]

it.each([
  { name: 'node content', label: 'Node content', stale: 'stale.md', fresh: 'current.md', key: 'file', edge: false },
  { name: 'node label', label: 'Label', stale: 'stale label', fresh: 'current label', key: 'label', edge: false },
  { name: 'connection label', label: 'Connection label', stale: 'stale label', fresh: 'current label', key: 'label', edge: true },
  { name: 'connection endpoint', label: 'Source node', stale: 'group', fresh: 'file', key: 'fromNode', edge: true },
])('ignores late $name events after selecting another item', async ({ label, stale, fresh, key, edge }) => {
  const data = JSON.parse(original)
  data.edges.push({ id: 'other', fromNode: 'text', toNode: 'link', label: 'Second connection' })
  const source = JSON.stringify(data)
  const wrapper = mount(MobileCanvas, { props: { modelValue: source, language: 'en' } })
  const field = () => wrapper.get<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`.canvas-property-fields [aria-label="${label}"]`)
  const chooseEdge = (name: string) => wrapper.findAll('.canvas-node-list button').find(item => item.text() === name)!.trigger('click')
  try {
    await wrapper.get('[data-node="text"]').trigger('keydown.enter')
    if (edge) await chooseEdge('Properties edge original')
    const old = field()
    if (edge) await chooseEdge('Second connection')
    else await wrapper.get('[data-list-node-id="file"]').trigger('click')
    await old.setValue(stale)
    expect(wrapper.vm.source()).toBe(source)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await field().setValue(fresh)
    const target = edge ? data.edges[1] : data.nodes[2]
    target[key] = fresh
    expect(JSON.parse(wrapper.vm.source())).toEqual(data)
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
    wrapper.vm.undo()
    expect(wrapper.vm.source()).toBe(source)
  } finally { wrapper.unmount() }
})

it.each(['width', 'Source node', 'Label'])('rejects delayed %s events from a suspended property form', async name => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' } })
  const page = globalThis.document
  const visibility = vi.spyOn(page, 'visibilityState', 'get').mockReturnValue('visible')
  const field = () => wrapper.get<HTMLInputElement | HTMLSelectElement>(`.canvas-property-fields [aria-label="${name}"]`)
  try {
    await wrapper.get('[data-node="text"]').trigger('keydown.enter')
    if (name === 'Source node') await wrapper.findAll('.canvas-node-list button').find(item => item.text() === 'Properties edge original')!.trigger('click')
    const old = field()
    if (name === 'width') await old.setValue('')
    const confirmed = old.element.value
    visibility.mockReturnValue('hidden')
    page.dispatchEvent(new Event('visibilitychange'))
    await wrapper.vm.$nextTick()
    visibility.mockReturnValue('visible')
    page.dispatchEvent(new Event('visibilitychange'))
    await old.setValue(name === 'width' ? '330' : 'group')
    expect(field().element.value).toBe(confirmed)
    expect(wrapper.vm.source()).toBe(original)
    expect(wrapper.vm.canInsertImage()).toBe(name !== 'width')
    await field().setValue(name === 'width' ? '270' : 'group')
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  } finally { visibility.mockRestore(); wrapper.unmount() }
})

it('ignores late node input before the selection has rendered', async () => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' } })
  try {
    await wrapper.get('[data-node="text"]').trigger('keydown.enter')
    const old = wrapper.get<HTMLInputElement>('input[aria-label="Label"]')
    const render = wrapper.get('[data-list-node-id="file"]').trigger('click')
    old.element.value = 'stale'
    old.element.dispatchEvent(new Event('input', { bubbles: true }))
    await render
    expect(wrapper.vm.source()).toBe(original)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  } finally { wrapper.unmount() }
})

const multiline = '第一行 😀\r\n第二行\n第三行\r末行'
function multilineCanvas(type: string) {
  const key = type === 'text' ? 'text' : 'label'
  const node = { id: 'a', type, x: 0, y: 0, width: 260, height: 180, [key]: multiline, vendor: { keep: true } }
  const source = JSON.stringify({ nodes: [node], edges: [] }, null, 2) + '\n'
  const wrapper = mount(MobileCanvas, { props: { modelValue: source, language: 'en' } })
  const open = () => wrapper.get('[data-node="a"]').trigger('keydown.enter')
  const field = () => wrapper.get<HTMLTextAreaElement>('.node-properties textarea')
  return { key, node, source, wrapper, open, field }
}

it.each(['Back', 'collapse', 'undo', 'selection round trip', 'redo', 'discard', 'unlock'])(
  'retires the property form across %s before accepting more input', async mode => {
    const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' } })
    const open = () => wrapper.get('[data-node="text"]').trigger('keydown.enter')
    const label = () => wrapper.get<HTMLInputElement>('input[aria-label="Label"]')
    try {
      await open()
      if (mode === 'undo' || mode === 'redo') await label().setValue('accepted')
      if (mode === 'redo') {
        wrapper.vm.undo()
        await wrapper.vm.$nextTick()
        await open()
      }
      const stale = label()
      if (mode === 'unlock') {
        await stale.trigger('compositionstart')
        await stale.setValue('unfinished')
        await wrapper.setProps({ readOnly: true })
        await wrapper.setProps({ readOnly: false })
      } else if (mode === 'discard') {
        await wrapper.get('input[aria-label="width"]').setValue('')
        wrapper.vm.undo()
      } else if (mode === 'redo') wrapper.vm.redo()
      else {
        if (mode === 'Back') expect(wrapper.vm.handleBack()).toBe(true)
        if (mode === 'collapse') wrapper.get<HTMLButtonElement>('button[aria-label="Collapse right sidebar"]').element.click()
        if (mode === 'undo') wrapper.vm.undo()
        if (mode === 'selection round trip') wrapper.get<HTMLButtonElement>('[data-list-node-id="file"]').element.click()
        void open()
      }
      const expected = wrapper.vm.source()
      const edits = wrapper.emitted('update:modelValue')?.length ?? 0
      stale.element.value = 'late event before patch'
      stale.element.dispatchEvent(new Event('input', { bubbles: true }))
      await wrapper.vm.$nextTick()
      expect(wrapper.vm.source()).toBe(expected)
      const current = label()
      expect(current.element).not.toBe(stale.element)
      expect(current.element.value).toBe(mode === 'redo' ? 'accepted' : 'Original node label')
      await current.trigger('compositionstart')
      await current.setValue('fresh')
      await stale.trigger('blur')
      await stale.trigger('compositionend')
      await stale.setValue('late event after patch')
      expect(wrapper.vm.source()).toBe(expected)
      expect(current.element.value).toBe('fresh')
      expect(wrapper.emitted('update:modelValue')?.length ?? 0).toBe(edits)
      await current.trigger('compositionend')
      expect(JSON.parse(wrapper.vm.source()).nodes[1].label).toBe('fresh')
      wrapper.vm.undo()
      expect(wrapper.vm.source()).toBe(expected)
    } finally { wrapper.unmount() }
  },
)

it.each(['before render', 'after render', 'same value again', 'composition', 'two fields'])(
  'keeps newer invalid Canvas input when a stale discard arrives (%s)', async stage => {
    const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' } })
    const url = () => wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea')
    const discard = () => wrapper.get<HTMLButtonElement>('[role="alert"] button')
    try {
      await wrapper.get('[data-node="link"]').trigger('keydown.enter')
      await url().setValue('h')
      if (stage === 'two fields') await wrapper.get('input[aria-label="width"]').setValue('')
      const old = discard()
      const field = url()
      if (stage === 'composition') await field.trigger('compositionstart')
      field.element.value = 'ht'
      field.element.dispatchEvent(new Event('input', { bubbles: true }))
      if (stage === 'composition') await field.trigger('compositionend')
      if (stage === 'same value again') await field.setValue('h')
      if (stage !== 'before render') await wrapper.vm.$nextTick()
      old.element.click()
      await wrapper.vm.$nextTick()
      expect(url().element.value).toBe(stage === 'same value again' ? 'h' : 'ht')
      expect(wrapper.vm.canInsertImage()).toBe(false)
      expect(wrapper.emitted('validation')!.at(-1)).toEqual([true])
      if (stage === 'two fields') expect(wrapper.get<HTMLInputElement>('input[aria-label="width"]').element.value).toBe('')
      await wrapper.get('[data-list-node-id="text"]').trigger('click')
      await wrapper.get('button[aria-label="Collapse right sidebar"]').trigger('click')
      expect(url().element).toBe(field.element)
      await discard().trigger('click')
      expect(url().element.value).toBe('https://example.invalid/before')
      expect(wrapper.vm.canInsertImage()).toBe(true)
      expect(wrapper.vm.source()).toBe(original)
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    } finally { wrapper.unmount() }
  },
)

it('keeps the current discard action for duplicate input and cancelled composition', async () => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' } })
  try {
    await wrapper.get('[data-node="link"]').trigger('keydown.enter')
    const url = wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea')
    await url.setValue('h')
    const discard = wrapper.get<HTMLButtonElement>('[role="alert"] button')
    await url.trigger('input')
    await url.trigger('compositionstart')
    await url.setValue('ht')
    await url.setValue('h')
    await url.trigger('compositionend')
    expect(wrapper.get('[role="alert"] button').element).toBe(discard.element)
    await discard.trigger('click')
    expect(wrapper.vm.source()).toBe(original)
    expect(wrapper.vm.canInsertImage()).toBe(true)
  } finally { wrapper.unmount() }
})

it('retires the property form discard button when the invalid input is resolved', async () => {
  const { wrapper, open, source } = multilineCanvas('text')
  const width = () => wrapper.get<HTMLInputElement>('input[aria-label="width"]')
  const discard = () => wrapper.get<HTMLButtonElement>('[role="alert"] button')
  try {
    await open()
    await width().setValue('')
    const old = discard()
    await width().setValue('260')
    await width().setValue('')
    await old.trigger('click')
    expect(width().element.value).toBe('')
    expect(wrapper.vm.canInsertImage()).toBe(false)
    await discard().trigger('click')
    expect(width().element.value).toBe('260')
    expect(wrapper.vm.canInsertImage()).toBe(true)
    expect(wrapper.vm.source()).toBe(source)
  } finally { wrapper.unmount() }
})

it.each(['text', 'group'])('keeps multiline node %s unchanged on cancelled composition', async type => {
  const { wrapper, open, field, source } = multilineCanvas(type)
  try {
    await open()
    const control = field()
    const before = control.element.value
    await control.trigger('compositionstart')
    await control.setValue(before + '拼')
    await wrapper.setProps({ language: 'zh-CN' })
    control.element.value = before
    await control.trigger('compositionend')
    await control.trigger('input')
    expect(wrapper.vm.source()).toBe(source)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it.each(['text', 'group'])('restores multiline node %s when composition ends under a read-only lock', async type => {
  const { wrapper, open, field, source } = multilineCanvas(type)
  try {
    await open()
    const control = field()
    const before = control.element.value
    await control.trigger('compositionstart')
    await control.setValue(before + '未确认')
    await wrapper.setProps({ readOnly: true })
    await control.trigger('compositionend')
    await wrapper.setProps({ readOnly: false })
    expect(control.element.value).toBe(before)
    expect(field().element.value).toBe(before)
    expect(wrapper.vm.source()).toBe(source)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it.each(['text', 'group'])('keeps multiline node %s endings through local edits, undo and redo', async type => {
  const { wrapper, open, field, source, node, key } = multilineCanvas(type)
  try {
    await open()
    const control = field()
    const edited = multiline.replace('第二行', '第二行改')
    control.element.value = edited
    const caret = control.element.value.indexOf('改') + 1
    control.element.setSelectionRange(caret, caret)
    await control.trigger('input')
    expect(control.element.selectionStart).toBe(caret)
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toEqual({ ...node, [key]: edited })
    const final = edited.replace('末行', '末行\r\n新增')
    await control.setValue(final)
    const changed = wrapper.vm.source()
    expect(JSON.parse(changed).nodes[0][key]).toBe(final)
    expect(changed).not.toContain('\r')
    wrapper.vm.undo()
    await wrapper.vm.$nextTick()
    expect(wrapper.vm.source()).toBe(source)
    wrapper.vm.redo()
    await open()
    expect(wrapper.vm.source()).toBe(changed)
    expect(field().element.value).toBe(final.replace(/\r\n?/g, '\n'))
    expect(wrapper.emitted('update:modelValue')).toHaveLength(4)
  } finally { wrapper.unmount() }
})

it.each(['text', 'file'])('keeps a pending %s edit when a different field sends a late end', async type => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' } })
  try {
    await wrapper.get('[data-node="text"]').trigger('keydown.enter')
    if (type === 'file') await wrapper.get('[data-list-node-id="file"]').trigger('click')
    const other = wrapper.get<HTMLTextAreaElement>('.node-properties textarea')
    const before = other.element.value
    const field = wrapper.get<HTMLInputElement>(type === 'text' ? 'input[aria-label="Label"]' : 'input[placeholder="#heading"]')
    await field.trigger('compositionstart')
    await field.setValue('#中文')
    other.element.value = 'stale.md'
    await other.trigger('compositionend')
    expect(other.element.value).toBe(before)
    expect(wrapper.emitted('compositionEnd')).toBeUndefined()
    expect(wrapper.vm.source()).toBe(original)
    await field.trigger('compositionend')
    expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
    const data = JSON.parse(original)
    if (type === 'text') data.nodes[1].label = '#中文'
    else data.nodes[2].subpath = '#中文'
    expect(JSON.parse(wrapper.vm.source())).toEqual(data)
  } finally { wrapper.unmount() }
})

it('keeps the panel mounted if close arrives before composition has rendered', async () => {
  const { wrapper, open, field, source } = multilineCanvas('text')
  try {
    await open()
    const content = field()
    const close = wrapper.get<HTMLButtonElement>('button[aria-label="Collapse right sidebar"]')
    const started = content.trigger('compositionstart')
    close.element.click()
    await started
    expect(field().element).toBe(content.element)
    await content.setValue('输入中')
    expect(wrapper.vm.source()).toBe(source)
    await content.trigger('compositionend')
    expect(JSON.parse(wrapper.vm.source()).nodes[0].text).toBe('输入中')
    await close.trigger('click')
    expect(wrapper.find('.canvas-properties').exists()).toBe(false)
  } finally { wrapper.unmount() }
})

it('retains an independent label edit while node content is composing', async () => {
  const { wrapper, open, field, node, source } = multilineCanvas('text')
  try {
    await open()
    const content = field()
    const label = wrapper.get<HTMLInputElement>('input[aria-label="Label"]')
    await content.trigger('compositionstart')
    await content.setValue('待确认')
    await content.trigger('blur')
    await label.trigger('focus')
    await label.setValue('Label B')
    await wrapper.setProps({ language: 'zh-CN' })
    expect(content.element.value).toBe('待确认')
    expect(label.element.value).toBe('Label B')
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toEqual({ ...node, label: 'Label B' })
    await content.trigger('compositionend')
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toEqual({ ...node, label: 'Label B', text: '待确认' })
    wrapper.vm.undo()
    expect(wrapper.vm.source()).toBe(source)
  } finally { wrapper.unmount() }
})

it.each(['content', 'label', 'neither'])('keeps suspended Canvas fields when %s finished before hiding', async finished => {
  const { wrapper, open, field, node } = multilineCanvas('text')
  const page = globalThis.document
  const visibility = vi.spyOn(page, 'visibilityState', 'get').mockReturnValue('visible')
  try {
    await open()
    const content = field()
    const label = wrapper.get<HTMLInputElement>('input[aria-label="Label"]')
    const width = () => wrapper.get<HTMLInputElement>('input[aria-label="width"]')
    await width().setValue('')
    await content.trigger('compositionstart')
    await content.setValue('正文')
    await content.trigger('blur')
    await label.trigger('compositionstart')
    await label.setValue('标签')
    if (finished === 'content') await content.trigger('compositionend')
    if (finished === 'label') await label.trigger('compositionend')
    const expected = { ...node, text: finished === 'content' ? '正文' : multiline, label: finished === 'label' ? '标签' : undefined }
    expect(wrapper.emitted('compositionEnd')).toBeUndefined()
    visibility.mockReturnValue('hidden')
    page.dispatchEvent(new Event('visibilitychange'))
    page.dispatchEvent(new Event('visibilitychange'))
    await wrapper.vm.$nextTick()
    visibility.mockReturnValue('visible')
    await wrapper.setProps({ language: 'zh-CN' })
    await wrapper.setProps({ language: 'en' })
    for (const stale of [content, label]) {
      await stale.trigger('compositionend')
      await stale.setValue('late')
    }
    expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toEqual(expected)
    expect(width().element.value).toBe('')
    expect(wrapper.vm.canInsertImage()).toBe(false)
    await width().setValue('270')
    expect(wrapper.vm.canInsertImage()).toBe(true)
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toEqual({ ...expected, width: 270 })
    wrapper.vm.undo()
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toEqual(expected)
  } finally { visibility.mockRestore(); wrapper.unmount() }
})

it('drops pending previews across a lock without losing committed or invalid fields', async () => {
  const { wrapper, open, field, node } = multilineCanvas('text')
  try {
    await open()
    const content = field()
    const label = wrapper.get<HTMLInputElement>('input[aria-label="Label"]')
    const width = wrapper.get<HTMLInputElement>('input[aria-label="width"]')
    await label.setValue('accepted')
    await width.setValue('')
    await label.trigger('compositionstart')
    await label.setValue('未确认')
    await content.trigger('compositionstart')
    await content.setValue('未完成')
    await wrapper.setProps({ readOnly: true })
    await wrapper.setProps({ readOnly: false })
    const liveLabel = wrapper.get<HTMLInputElement>('input[aria-label="Label"]')
    expect(liveLabel.element).not.toBe(label.element)
    for (const input of [label, liveLabel]) {
      input.element.value = 'late label'
      input.element.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }))
      expect(liveLabel.element.value).toBe('accepted')
      await input.trigger('compositionend')
    }
    content.element.value = 'late text'
    await content.trigger('compositionend')
    expect(liveLabel.element.value).toBe('accepted')
    expect(field().element.value).toBe(multiline.replace(/\r\n?/g, '\n'))
    expect(wrapper.get<HTMLInputElement>('input[aria-label="width"]').element.value).toBe('')
    expect(wrapper.vm.canInsertImage()).toBe(false)
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toEqual({ ...node, label: 'accepted' })
    expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it('ignores late composition events from a previous selection during Chinese input', async () => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' } })
  try {
    await wrapper.get('[data-node="text"]').trigger('keydown.enter')
    const old = wrapper.get<HTMLInputElement>('input[aria-label="Label"]')
    await wrapper.get('[data-list-node-id="file"]').trigger('click')
    const current = wrapper.get<HTMLInputElement>('input[aria-label="Label"]')
    await current.trigger('compositionstart')
    current.element.value = '中文'
    await current.trigger('input')
    old.element.value = 'old'
    await old.trigger('compositionend')
    expect(wrapper.emitted('compositionEnd')).toBeUndefined()
    expect(wrapper.vm.source()).toBe(original)
    await current.trigger('compositionend')
    expect(JSON.parse(wrapper.vm.source()).nodes[2].label).toBe('中文')
    expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it('ignores an old label after reopening the same node and keeps the live field across languages', async () => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' } })
  try {
    const open = () => wrapper.get('[data-node="text"]').trigger('keydown.enter')
    await open()
    const old = wrapper.get<HTMLInputElement>('input[aria-label="Label"]')
    await wrapper.get('button[aria-label="Collapse right sidebar"]').trigger('click')
    await open()
    const current = wrapper.get<HTMLInputElement>('input[aria-label="Label"]')
    await old.trigger('compositionstart')
    await old.setValue('stale')
    expect(wrapper.emitted('compositionStart')).toBeUndefined()
    expect(wrapper.vm.source()).toBe(original)
    await current.trigger('compositionstart')
    current.element.value = '当前标签'
    await current.trigger('input')
    await wrapper.setProps({ language: 'zh-CN' })
    expect(wrapper.get('input[aria-label="标签"]').element).toBe(current.element)
    await current.trigger('compositionend')
    expect(JSON.parse(wrapper.vm.source()).nodes[1].label).toBe('当前标签')
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it.each(cases)('edits only the reviewed $target properties through the shared form and undoes the whole form', async ({ target, edge, fields }) => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' } })
  const button = (label: string) => {
    const found = wrapper.findAll('button').find(item => item.text() === label)
    if (!found) throw Error(`Missing button ${label}`)
    return found
  }
  try {
    await wrapper.get('[data-node="text"]').trigger('keydown.enter')
    if (edge) await button('Properties edge original').trigger('click')
    else await wrapper.get(`[data-list-node-id="${target}"]`).trigger('click')
    expect(wrapper.vm.source()).toBe(original)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()

    const expected = JSON.parse(original)
    const edited = (edge ? expected.edges : expected.nodes).find((item: { id: string }) => item.id === target)
    for (const [index, field] of fields.entries()) {
      const control = wrapper.get<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`.canvas-property-fields [aria-label="${field.name}"]`)
      expect(control.element.tagName).toBe(field.select ? 'SELECT' : field.name === 'Node content' ? 'TEXTAREA' : 'INPUT')
      await control.setValue(field.value)
      edited[field.key] = field.value
      expect(JSON.parse(wrapper.vm.source())).toEqual(expected)
      expect(wrapper.emitted('update:modelValue')).toHaveLength(index + 1)
      expect(wrapper.find('script').exists()).toBe(false)
      expect(wrapper.vm.source().replace(/\r\n/g, '')).not.toContain('\n')
    }

    const after = wrapper.vm.source(), changes = wrapper.emitted('update:modelValue')!.length
    await wrapper.setProps({ language: 'zh-CN' })
    expect(wrapper.vm.source()).toBe(after)
    expect(wrapper.emitted('update:modelValue')).toHaveLength(changes)
    await wrapper.setProps({ language: 'en' })
    await button('Canvas tools').trigger('click')
    await button('Undo').trigger('click')
    expect(wrapper.vm.source()).toBe(original)
    await button('Canvas tools').trigger('click')
    await button('Redo').trigger('click')
    expect(wrapper.vm.source()).toBe(after)
  } finally { wrapper.unmount() }
})
