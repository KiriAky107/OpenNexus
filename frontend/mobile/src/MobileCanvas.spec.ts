// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import MobileCanvas from './MobileCanvas.vue'
import { nextTick } from 'vue'

const original = '{\r\n"nodes":[{"id":"a","type":"text","x":20,"y":30,"width":300,"height":180,"text":"原文 <script>bad()</script> 😀","custom":{"keep":true}}],"edges":[],"extension":[1,2]}\r\n'
const button = (wrapper: ReturnType<typeof mount>, label: string) => { const found = wrapper.findAll('button').find(item => item.text() === label); if (!found) throw Error(`Missing button ${label}`); return found }
const setup = () => mount(MobileCanvas, { props: { modelValue: original, language: 'en' } })
async function pointer(wrapper: ReturnType<typeof mount>, selector: string, type: string, values: Record<string, number>) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  for (const [key, value] of Object.entries(values)) Object.defineProperty(event, key, { value })
  wrapper.get(selector).element.dispatchEvent(event); await nextTick()
}
async function select(wrapper: ReturnType<typeof mount>) {
  await pointer(wrapper, '[data-node="a"]', 'pointerdown', { pointerId: 1, button: 0, clientX: 25, clientY: 35 })
  await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
}
const linked = JSON.stringify({
  nodes: [
    { id: 'a', type: 'text', x: 20, y: 30, width: 100, height: 80, text: 'First' },
    { id: 'b', type: 'text', x: 220, y: 30, width: 100, height: 80, text: 'Second' },
  ],
  edges: [{ id: 'ab', fromNode: 'a', toNode: 'b' }],
})
const linkedCanvas = () => mount(MobileCanvas, { props: { modelValue: linked, language: 'en' } })
const more = (wrapper: ReturnType<typeof mount>) => wrapper.get('button[aria-label="More canvas actions"]').trigger('click')
async function deleteSelected(wrapper: ReturnType<typeof mount>) {
  await more(wrapper)
  await button(wrapper, 'Delete selected').trigger('click')
}

it.each(['node', 'edge'])('history deletion clears a reselected %s on redo', async (kind) => {
  const wrapper = linkedCanvas()
  const choose = () => kind === 'node' ? select(wrapper) : wrapper.get('[data-edge="ab"]').trigger('click')
  try {
    await choose()
    await deleteSelected(wrapper)
    const deleted = wrapper.vm.source()
    expect(deleted).not.toBe(linked)
    await button(wrapper, 'Undo').trigger('click')
    expect(wrapper.vm.source()).toBe(linked)
    await choose()
    await button(wrapper, 'Properties').trigger('click')
    expect(wrapper.find('.canvas-properties').exists()).toBe(true)
    await button(wrapper, 'Redo').trigger('click')
    expect(wrapper.vm.source()).toBe(deleted)
    await more(wrapper)
    for (const label of ['Delete selected', 'Properties', 'Copy', 'Duplicate']) {
      expect(button(wrapper, label).element).toHaveProperty('disabled', true)
    }
    expect(wrapper.find('.canvas-properties').exists()).toBe(false)
    await button(wrapper, 'Undo').trigger('click')
    expect(button(wrapper, 'Properties').element).toHaveProperty('disabled', true)
    expect(wrapper.emitted('update:modelValue')).toHaveLength(4)
  } finally { wrapper.unmount() }
})

it.each(['node key', 'node list', 'edge click', 'edge key', 'edge list', 'edge pointer', 'node pointer'])(
  'ignores a stale selection from a deleted item before render (%s)', async mode => {
    const wrapper = linkedCanvas()
    try {
      const node = wrapper.get('[data-node="a"]')
      const edge = wrapper.get('[data-edge="ab"]')
      await node.trigger('keydown.enter')
      const nodeRow = wrapper.get('[data-list-node-id="a"]')
      const edgeRow = wrapper.findAll('.canvas-node-list').at(-1)!.get('button')
      wrapper.getComponent({ name: 'CanvasToolbar' }).vm.$emit('remove')
      const deleted = wrapper.vm.source()
      expect(JSON.parse(deleted).nodes.map((item: { id: string }) => item.id)).toEqual(['b'])
      if (mode === 'node key') await node.trigger('keydown.enter')
      if (mode === 'node list') await nodeRow.trigger('click')
      if (mode === 'edge click') await edge.trigger('click')
      if (mode === 'edge key') await edge.trigger('keydown.enter')
      if (mode === 'edge list') await edgeRow.trigger('click')
      if (mode.endsWith('pointer')) {
        await pointer(wrapper, mode === 'node pointer' ? '[data-node="a"]' : '[data-edge="ab"]',
          'pointerdown', { pointerId: 1, button: 0, clientX: 25, clientY: 35 })
      }
      expect(wrapper.find('.canvas-properties').exists()).toBe(false)
      expect(wrapper.getComponent({ name: 'CanvasToolbar' }).props()).toMatchObject({ selectionCount: 0, edgeSelected: false })
      expect(wrapper.vm.source()).toBe(deleted)
      if (mode === 'node pointer') {
        // A rejected press must not turn the next real drag into a pinch.
        await pointer(wrapper, '[data-node="b"]', 'pointerdown', { pointerId: 2, button: 0, clientX: 230, clientY: 40 })
        await pointer(wrapper, '.canvas-viewport', 'pointermove', { pointerId: 2, clientX: 280, clientY: 40 })
        await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 2 })
        expect(JSON.parse(wrapper.vm.source()).nodes[0].x).toBe(270)
        wrapper.vm.undo()
      }
      wrapper.vm.undo()
      await nextTick()
      expect(wrapper.vm.source()).toBe(linked)
      expect(wrapper.get('[data-node="a"]').classes()).not.toContain('selected')
      // A real drag selected the surviving node, which must remain selected.
      expect(wrapper.get('[data-node="b"]').classes().includes('selected')).toBe(mode === 'node pointer')
      expect(button(wrapper, 'Properties').element).toHaveProperty('disabled', mode !== 'node pointer')
    } finally { wrapper.unmount() }
  },
)

it.each(['node', 'edge', 'pointer', 'filtered list'])(
  'ignores a stale selection even after the same ID returns (%s)', async mode => {
    const wrapper = linkedCanvas()
    try {
      await wrapper.get('[data-node="a"]').trigger('keydown.enter')
      const selector = mode === 'filtered list' ? '[data-list-node-id="a"]' : mode === 'edge' ? '[data-edge="ab"]' : '[data-node="a"]'
      const old = wrapper.get(selector)
      if (mode === 'filtered list') {
        const filter = wrapper.get('.canvas-inspector > input')
        await filter.setValue('Second')
        await filter.setValue('')
        await wrapper.get('[data-list-node-id="b"]').trigger('click')
      } else {
        await deleteSelected(wrapper)
        wrapper.vm.undo()
        await nextTick()
        await wrapper.get('[data-node="b"]').trigger('keydown.enter')
      }
      expect(wrapper.get(selector).element).not.toBe(old.element)
      if (mode === 'pointer') {
        const event = new Event('pointerdown', { bubbles: true })
        Object.defineProperties(event, { pointerId: { value: 1 }, clientX: { value: 25 }, clientY: { value: 35 } })
        old.element.dispatchEvent(event)
        await pointer(wrapper, '.canvas-viewport', 'pointermove', { pointerId: 1, clientX: 75, clientY: 35 })
        await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
      } else await old.trigger(mode === 'node' ? 'keydown.enter' : 'click')
      expect(wrapper.get('.canvas-properties textarea').element).toHaveProperty('value', 'Second')
      expect(wrapper.vm.source()).toBe(linked)
      await wrapper.get(selector).trigger(mode === 'filtered list' || mode === 'edge' ? 'click' : 'keydown.enter')
      if (mode === 'edge') expect(wrapper.getComponent({ name: 'CanvasToolbar' }).props('edgeSelected')).toBe(true)
      else expect(wrapper.get('.canvas-properties textarea').element).toHaveProperty('value', 'First')
    } finally { wrapper.unmount() }
  },
)

it('history deletion keeps only surviving nodes in a multi-selection', async () => {
  const wrapper = linkedCanvas()
  try {
    await select(wrapper)
    await deleteSelected(wrapper)
    await button(wrapper, 'Undo').trigger('click')
    await button(wrapper, 'Select several').trigger('click')
    await select(wrapper)
    await pointer(wrapper, '[data-node="b"]', 'pointerdown', { pointerId: 2, button: 0, clientX: 230, clientY: 40 })
    const connect = wrapper.get('button[aria-label="Connect selected nodes"]')
    expect(connect.element).toHaveProperty('disabled', false)
    await button(wrapper, 'Redo').trigger('click')
    expect(connect.element).toHaveProperty('disabled', true)
    await button(wrapper, 'Properties').trigger('click')
    expect(wrapper.get('.canvas-properties textarea').element).toHaveProperty('value', 'Second')
  } finally { wrapper.unmount() }
})

it.each(['direct', 'redo', 'late release'])('history deletion drops a removed connection source (%s)', async (mode) => {
  const wrapper = linkedCanvas()
  const release = (clientX: number) => pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1, clientX, clientY: 35 })
  try {
    if (mode !== 'direct') {
      await select(wrapper)
      await deleteSelected(wrapper)
      await button(wrapper, 'Undo').trigger('click')
    }
    await button(wrapper, 'Connect nodes').trigger('click')
    await pointer(wrapper, '[data-node="a"]', 'pointerdown', { pointerId: 1, button: 0, clientX: 25, clientY: 35 })
    if (mode !== 'late release') await release(25)
    if (mode === 'direct') await deleteSelected(wrapper)
    else await button(wrapper, 'Redo').trigger('click')
    if (mode === 'late release') await release(25)
    const deleted = wrapper.vm.source()
    expect(JSON.parse(deleted).nodes).toHaveLength(1)
    await pointer(wrapper, '[data-node="b"]', 'pointerdown', { pointerId: 1, button: 0, clientX: 225, clientY: 35 })
    await release(225)
    expect(wrapper.vm.source()).toBe(deleted)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(button(wrapper, 'Connect nodes').attributes('aria-pressed')).toBe('true')
    await button(wrapper, 'Properties').trigger('click')
    expect(wrapper.get('.canvas-properties textarea').element).toHaveProperty('value', 'Second')
  } finally { wrapper.unmount() }
})

it.each(['edge click', 'edge press', 'keyboard', 'blank', 'pending endpoint', 'multi'])(
  'resets the connection selection after an intervening %s', async mode => {
    const wrapper = linkedCanvas()
    const press = (selector: string) => pointer(wrapper, selector, 'pointerdown', {
      pointerId: 1, button: 0, clientX: 25, clientY: 35,
    })
    const release = () => pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1, clientX: 25, clientY: 35 })
    const tap = async (id: string) => { await press('[data-node="' + id + '"]'); await release() }
    try {
      await button(wrapper, 'Connect nodes').trigger('click')
      await tap('a')
      if (mode === 'pending endpoint') await press('[data-node="b"]')
      if (mode === 'edge click' || mode === 'pending endpoint') await wrapper.get('[data-edge="ab"]').trigger('click')
      if (mode === 'pending endpoint') await release()
      if (mode === 'edge press') { await press('[data-edge="ab"]'); await release() }
      if (mode === 'keyboard') await wrapper.get('[data-node="b"]').trigger('keydown.enter')
      if (mode === 'blank') { await press('.canvas-viewport'); await release() }
      if (mode === 'multi') {
        await button(wrapper, 'Select several').trigger('click')
        await tap('b')
        expect(wrapper.getComponent({ name: 'CanvasToolbar' }).props('selectionCount')).toBe(2)
        await button(wrapper, 'Connect nodes').trigger('click')
      }
      await tap('b')
      expect(wrapper.vm.source()).toBe(linked)
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
      expect(wrapper.getComponent({ name: 'CanvasToolbar' }).props()).toMatchObject({ selectionCount: 1, edgeSelected: false })
      expect(wrapper.get('[data-node="b"]').classes()).toContain('selected')
      await tap('a')
      expect(JSON.parse(wrapper.vm.source()).edges).toMatchObject([
        { id: 'ab', fromNode: 'a', toNode: 'b' }, { fromNode: 'b', toNode: 'a' },
      ])
      expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
      wrapper.vm.undo()
      expect(wrapper.vm.source()).toBe(linked)
    } finally { wrapper.unmount() }
  },
)

it('keeps exact source and plain node text while language changes without document edits', async () => {
  const wrapper = setup()
  expect(wrapper.text()).toContain('<script>bad()</script>'); expect(wrapper.find('script').exists()).toBe(false)
  await wrapper.setProps({ language: 'zh-CN' })
  expect(wrapper.get('.canvas-toolbar').text()).toContain('文字')
  expect(wrapper.emitted('update:modelValue')).toBeUndefined(); expect(wrapper.vm.source()).toBe(original)
  wrapper.unmount()
})
it('names the mobile property fields in both languages without editing the original Canvas', async () => {
  const wrapper = setup()
  await select(wrapper); await button(wrapper, 'Properties').trigger('click')
  expect(wrapper.get('input[aria-label="Label"]').element).toHaveProperty('value', '')
  expect(wrapper.get('select[aria-label="Node color"]').element).toHaveProperty('value', '')
  await wrapper.setProps({ language: 'zh-CN' })
  expect(wrapper.get('input[aria-label="标签"]').element).toHaveProperty('value', '')
  expect(wrapper.get('select[aria-label="节点颜色"]').element).toHaveProperty('value', '')
  expect(wrapper.vm.source()).toBe(original)
  expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  wrapper.unmount()
})
it('starts narrow canvas tools collapsed without hiding the canvas or changing original JSON', async () => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' }, attachTo: document.body })
  expect(wrapper.get('.canvas-toolbar').isVisible()).toBe(false)
  expect(wrapper.get('.canvas-viewport').isVisible()).toBe(true)
  const trigger = wrapper.get('button[aria-label="Canvas tools"]')
  expect(trigger.attributes('aria-expanded')).toBe('false')
  await trigger.trigger('click')
  expect(wrapper.get('.canvas-toolbar').isVisible()).toBe(true)
  expect(trigger.attributes('aria-expanded')).toBe('true')
  expect(wrapper.vm.handleBack()).toBe(true)
  await nextTick()
  expect(wrapper.get('.canvas-toolbar').isVisible()).toBe(false)
  expect(wrapper.vm.source()).toBe(original)
  expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  wrapper.unmount()
})
function observeViewport() {
  let resize!: ResizeObserverCallback
  const observe = vi.fn<(target: Element) => void>(), disconnect = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: ResizeObserverCallback) { resize = callback }
    observe = observe
    disconnect = disconnect
  })
  const width = async (value: number, target: Element | undefined = observe.mock.lastCall?.[0]) => {
    if (!target) return
    resize([{ target, contentRect: { width: value, height: 600 } } as ResizeObserverEntry], {} as ResizeObserver)
    await nextTick()
  }
  return { observe, disconnect, width }
}

it('shows tools inline at tablet width and returns to a collapsed phone panel without editing the document', async () => {
  const { width } = observeViewport()
  const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' }, attachTo: document.body })
  try {
    await wrapper.get('button[aria-label="Canvas tools"]').trigger('click')
    await width(800)
    expect(wrapper.find('button[aria-label="Canvas tools"]').exists()).toBe(false)
    expect(wrapper.get('.canvas-toolbar').isVisible()).toBe(true)
    expect(wrapper.find('.floating-canvas-tools').exists()).toBe(false)
    await width(390)
    expect(wrapper.get('button[aria-label="Canvas tools"]').attributes('aria-expanded')).toBe('false')
    expect(wrapper.get('.canvas-toolbar').isVisible()).toBe(false)
    expect(wrapper.vm.source()).toBe(original)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  } finally { wrapper.unmount(); vi.unstubAllGlobals() }
})
it('dismisses narrow tools on an outside press or Escape and closes after one actual add', async () => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: original, language: 'en' }, attachTo: document.body })
  const trigger = wrapper.get('button[aria-label="Canvas tools"]')
  await trigger.trigger('click')
  document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); await nextTick()
  expect(wrapper.get('.canvas-toolbar').isVisible()).toBe(false)
  await trigger.trigger('click'); await wrapper.get('.canvas-tools-area').trigger('keydown', { key: 'Escape' })
  expect(wrapper.get('.canvas-toolbar').isVisible()).toBe(false)
  expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  await trigger.trigger('click'); await button(wrapper, 'Text').trigger('click')
  expect(wrapper.get('.canvas-toolbar').isVisible()).toBe(false)
  expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  wrapper.unmount()
})
it.each(['drag', 'resize'])('drops a pending node preview (%s) when an edge takes selection', async action => {
  const wrapper = linkedCanvas()
  try {
    await select(wrapper)
    await previewGesture(wrapper, action === 'drag' ? '[data-node="a"]' : '[data-resize]')
    await wrapper.get('[data-edge="ab"]').trigger('click')
    await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.get('[data-node="a"]').classes()).not.toContain('selected')
    await deleteSelected(wrapper)
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
    expect(JSON.parse(wrapper.emitted('update:modelValue')![0]![0] as string)).toEqual({ ...JSON.parse(linked), edges: [] })
  } finally { wrapper.unmount() }
})

it.each(['undo', 'redo', 'delete and restore', 'edge', 'back'])(
  'keeps the current Canvas pointer after retiring a drag via %s', async action => {
    const wrapper = linkedCanvas()
    const viewport = '.canvas-viewport'
    try {
      if (action === 'undo' || action === 'redo') {
        await previewGesture(wrapper, '[data-node="b"]')
        await pointer(wrapper, viewport, 'pointerup', { pointerId: 1 })
        if (action === 'redo') wrapper.vm.undo()
      }
      await previewGesture(wrapper, '[data-node="a"]')
      if (action === 'undo') wrapper.vm.undo()
      if (action === 'redo') wrapper.vm.redo()
      if (action === 'delete and restore') {
        await deleteSelected(wrapper)
        wrapper.vm.undo()
      }
      if (action === 'edge') await wrapper.get('[data-edge="ab"]').trigger('click')
      if (action === 'back') expect(wrapper.vm.handleBack()).toBe(true)
      await nextTick()
      const source = wrapper.vm.source()
      const before = wrapper.emitted('update:modelValue')?.length ?? 0
      await pointer(wrapper, '[data-node="a"]', 'pointerdown', { pointerId: 2, button: 0, clientX: 25, clientY: 35 })
      await pointer(wrapper, viewport, 'pointermove', { pointerId: 2, clientX: 75, clientY: 35 })
      await wrapper.setProps({ language: 'zh-CN' })
      for (const event of ['pointercancel', 'lostpointercapture', 'pointerup']) {
        await pointer(wrapper, viewport, event, { pointerId: 1 })
      }
      expect(wrapper.vm.source()).toBe(source)
      await pointer(wrapper, viewport, 'pointerup', { pointerId: 2 })
      const expected = JSON.parse(source)
      expected.nodes[0].x += 50
      expect(JSON.parse(wrapper.vm.source())).toEqual(expected)
      expect(wrapper.emitted('update:modelValue')).toHaveLength(before + 1)
      wrapper.vm.undo()
      expect(wrapper.vm.source()).toBe(source)
    } finally { wrapper.unmount() }
  },
)

it.each(['transfer', 'lost', 'cancel', 'foreign cancel'])(
  'checks the current Canvas pointer during resize (%s)', async action => {
    const wrapper = setup()
    try {
      await select(wrapper)
      const viewport = wrapper.get('.canvas-viewport').element
      Object.assign(viewport, { hasPointerCapture: (id: number) => id === 1 && action !== 'lost' })
      await previewGesture(wrapper, '[data-resize]')
      if (action === 'transfer' || action === 'lost') {
        await pointer(wrapper, action === 'transfer' ? '[data-resize]' : '.canvas-viewport', 'lostpointercapture', { pointerId: 1 })
      } else await pointer(wrapper, '.canvas-viewport', 'pointercancel', { pointerId: action === 'cancel' ? 1 : 2 })
      await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
      if (action === 'transfer' || action === 'foreign cancel') {
        expect(JSON.parse(wrapper.vm.source()).nodes[0]).toMatchObject({ width: 350, height: 240 })
        expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
      } else {
        expect(wrapper.vm.source()).toBe(original)
        expect(wrapper.emitted('update:modelValue')).toBeUndefined()
      }
    } finally { wrapper.unmount() }
  },
)

function captureCanvas() {
  const errors: unknown[] = []
  const wrapper = mount(MobileCanvas, {
    props: { modelValue: linked, language: 'en' },
    global: { config: { errorHandler: error => { errors.push(error) } } },
  })
  return { wrapper, errors }
}

it.each(['throw', 'denied', 'second finger', 'lost query', 'pinch cancel'])(
  'recovers from pointer capture failure without waiting for a late release (%s)', async failure => {
    const { wrapper, errors } = captureCanvas()
    const viewport = '.canvas-viewport'
    const node = '[data-node="a"]'
    let lost = false
    Object.assign(wrapper.get(viewport).element, {
      setPointerCapture(id: number) {
        if ((failure === 'throw' && id === 1) || (failure === 'second finger' && id === 2)) {
          throw new DOMException('Pointer ended', 'NotFoundError')
        }
      },
      hasPointerCapture(id: number) {
        if (lost && id === 1) throw new DOMException('Detached', 'InvalidStateError')
        return failure !== 'denied' || id !== 1
      },
    })
    try {
      await previewGesture(wrapper, node)
      if (failure === 'second finger' || failure === 'pinch cancel') {
        await pointer(wrapper, viewport, 'pointerdown', { pointerId: 2, button: 0, clientX: 180, clientY: 35 })
        if (failure === 'pinch cancel') await pointer(wrapper, viewport, 'pointercancel', { pointerId: 2 })
      }
      if (failure === 'lost query') {
        lost = true
        await pointer(wrapper, viewport, 'lostpointercapture', { pointerId: 1 })
      }
      expect(wrapper.get(node).attributes('style')).toContain('left: 20px')
      await pointer(wrapper, node, 'pointerdown', { pointerId: 3, button: 0, clientX: 25, clientY: 35 })
      await pointer(wrapper, viewport, 'pointermove', { pointerId: 3, clientX: 55, clientY: 35 })
      for (const pointerId of [1, 2]) await pointer(wrapper, viewport, 'pointerup', { pointerId })
      expect(wrapper.vm.source()).toBe(linked)
      await pointer(wrapper, viewport, 'pointerup', { pointerId: 3 })
      expect(JSON.parse(wrapper.vm.source()).nodes[0]).toMatchObject({ x: 50, y: 30 })
      expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
      wrapper.vm.undo()
      expect(wrapper.vm.source()).toBe(linked)
      expect(errors).toEqual([])
    } finally { wrapper.unmount() }
  },
)

it('keeps a finished drag and connection when pointer capture release throws', async () => {
  const { wrapper, errors } = captureCanvas()
  const viewport = '.canvas-viewport'
  Object.assign(wrapper.get(viewport).element, {
    setPointerCapture() {},
    releasePointerCapture() { throw new DOMException('Already released', 'NotFoundError') },
  })
  try {
    await previewGesture(wrapper, '[data-node="a"]')
    await pointer(wrapper, viewport, 'pointerup', { pointerId: 1 })
    const moved = wrapper.vm.source()
    expect(JSON.parse(moved).nodes[0]).toMatchObject({ x: 70, y: 90 })
    await button(wrapper, 'Connect nodes').trigger('click')
    for (const [id, clientX, clientY] of [['b', 225, 35], ['a', 75, 95]] as const) {
      const tap = { pointerId: 2, button: 0, clientX, clientY }
      await pointer(wrapper, `[data-node="${id}"]`, 'pointerdown', tap)
      await pointer(wrapper, viewport, 'pointerup', tap)
      await pointer(wrapper, viewport, 'pointerup', tap)
    }
    expect(JSON.parse(wrapper.vm.source()).edges[1]).toMatchObject({ fromNode: 'b', toNode: 'a' })
    expect(wrapper.emitted('update:modelValue')).toHaveLength(2)
    wrapper.vm.undo()
    expect(wrapper.vm.source()).toBe(moved)
    wrapper.vm.undo()
    expect(wrapper.vm.source()).toBe(linked)
    expect(errors).toEqual([])
  } finally { wrapper.unmount() }
})

it('previews a drag, then emits one document update only when the finger finishes', async () => {
  const wrapper = setup()
  await pointer(wrapper, '[data-node="a"]', 'pointerdown', { pointerId: 1, button: 0, clientX: 25, clientY: 35 })
  await pointer(wrapper, '.canvas-viewport', 'pointermove', { pointerId: 1, clientX: 75, clientY: 95 })
  expect(wrapper.emitted('update:modelValue')).toBeUndefined(); expect(wrapper.get('[data-node="a"]').attributes('style')).toContain('left: 70px')
  await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
  const result = wrapper.emitted('update:modelValue')!
  expect(result).toHaveLength(1); expect(JSON.parse(result[0]![0] as string).nodes[0]).toMatchObject({ x: 70, y: 90, custom: { keep: true } })
  wrapper.vm.undo(); expect(wrapper.emitted('update:modelValue')!.at(-1)![0]).toBe(original)
  wrapper.unmount()
})
it('cancels a drag when read-only ownership changes and cannot commit a late pointer-up', async () => {
  const wrapper = setup()
  await pointer(wrapper, '[data-node="a"]', 'pointerdown', { pointerId: 1, button: 0, clientX: 25, clientY: 35 })
  await pointer(wrapper, '.canvas-viewport', 'pointermove', { pointerId: 1, clientX: 100, clientY: 95 })
  await wrapper.setProps({ readOnly: true })
  await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
  expect(wrapper.emitted('update:modelValue')).toBeUndefined(); expect(wrapper.vm.source()).toBe(original)
  wrapper.unmount()
})
it('a second finger on another node owns zoom and cancels the pending node mutation', async () => {
  const wrapper = setup()
  await pointer(wrapper, '[data-node="a"]', 'pointerdown', { pointerId: 1, button: 0, clientX: 25, clientY: 35 })
  await pointer(wrapper, '.canvas-viewport', 'pointermove', { pointerId: 1, clientX: 80, clientY: 95 })
  await pointer(wrapper, '[data-node="a"]', 'pointerdown', { pointerId: 2, button: 0, clientX: 160, clientY: 95 })
  await pointer(wrapper, '.canvas-viewport', 'pointermove', { pointerId: 2, clientX: 220, clientY: 95 })
  await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 2 })
  await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
  expect(wrapper.emitted('update:modelValue')).toBeUndefined(); expect(wrapper.vm.source()).toBe(original)
  wrapper.unmount()
})
it.each(['completed', 'pointercancel', 'lostpointercapture', 'pinch', 'background', 'moved', 'foreign cancel'] as const)(
  'only connects after an uninterrupted endpoint tap (%s)', async (outcome) => {
    const contents = JSON.parse(original)
    contents.nodes.push({ id: 'b', type: 'text', x: 290, y: 170, width: 100, height: 80, text: 'Destination' })
    const source = JSON.stringify(contents)
    const wrapper = mount(MobileCanvas, { props: { modelValue: source, language: 'en' } })
    const viewport = '.canvas-viewport'
    const press = (id: string, x: number, y: number, pointerId = 1) =>
      pointer(wrapper, `[data-node="${id}"]`, 'pointerdown', { pointerId, button: 0, clientX: x, clientY: y })
    const release = (clientX: number, clientY: number, pointerId = 1) =>
      pointer(wrapper, viewport, 'pointerup', { pointerId, clientX, clientY })
    try {
      await button(wrapper, 'Connect nodes').trigger('click')
      await press('a', 25, 35)
      await release(25, 35)
      await press('b', 300, 180)
      expect(wrapper.vm.source()).toBe(source)
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()

      if (outcome === 'foreign cancel') {
        await pointer(wrapper, viewport, 'pointercancel', { pointerId: 2 })
      } else if (outcome === 'pointercancel' || outcome === 'lostpointercapture') {
        await pointer(wrapper, viewport, outcome, { pointerId: 1 })
      } else if (outcome === 'pinch') {
        const view = wrapper.get('.canvas-world').attributes('style')
        await press('a', 240, 180, 2)
        await pointer(wrapper, viewport, 'pointermove', { pointerId: 2, clientX: 210, clientY: 180 })
        expect(wrapper.get('.canvas-world').attributes('style')).not.toBe(view)
        await release(210, 180, 2)
      } else if (outcome === 'background') {
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        try { document.dispatchEvent(new Event('visibilitychange')) }
        finally { visibility.mockRestore() }
      } else if (outcome === 'moved') {
        await pointer(wrapper, viewport, 'pointermove', { pointerId: 1, clientX: 330, clientY: 180 })
        await pointer(wrapper, viewport, 'pointermove', { pointerId: 1, clientX: 300, clientY: 180 })
      }
      await release(300, 180)
      if (outcome !== 'completed' && outcome !== 'foreign cancel') {
        expect(wrapper.vm.source()).toBe(source)
        expect(wrapper.emitted('update:modelValue')).toBeUndefined()
        await press('b', 300, 180)
        await release(300, 180)
      }

      const updates = wrapper.emitted('update:modelValue')!
      expect(updates).toHaveLength(1)
      const changed = JSON.parse(updates[0]![0] as string)
      expect(changed.nodes).toEqual(contents.nodes)
      expect(changed.edges).toMatchObject([{ fromNode: 'a', toNode: 'b' }])
    } finally { wrapper.unmount() }
  },
)
it('keeps composition input local until completion and coalesces later field input into one undo', async () => {
  const wrapper = setup(); await select(wrapper); await button(wrapper, 'Properties').trigger('click')
  const textarea = wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea')
  await textarea.trigger('compositionstart'); textarea.element.value = '中文组合 😀'; await textarea.trigger('input')
  expect(wrapper.emitted('update:modelValue')).toBeUndefined(); expect(wrapper.emitted('compositionStart')).toHaveLength(1)
  await textarea.trigger('compositionend'); await flushPromises()
  expect(JSON.parse(wrapper.emitted('update:modelValue')!.at(-1)![0] as string).nodes[0].text).toBe('中文组合 😀')
  await textarea.setValue('中文组合 😀 more'); wrapper.vm.undo()
  expect(wrapper.emitted('update:modelValue')!.at(-1)![0]).toBe(original)
  wrapper.unmount()
})
it('adds a real editable node, keeps exporter fields, and preserves its content when the language switches', async () => {
  const wrapper = setup(); await button(wrapper, 'Text').trigger('click')
  expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  const after = JSON.parse(wrapper.emitted('update:modelValue')![0]![0] as string)
  expect(after.nodes).toHaveLength(2); expect(after.nodes[1].type).toBe('text'); expect(after.extension).toEqual([1, 2])
  const source = wrapper.vm.source(); await wrapper.setProps({ language: 'zh-CN' }); expect(wrapper.vm.source()).toBe(source)
  wrapper.unmount()
})
it('keeps a Canvas reference across Back, language changes and repeated toolbar actions', async () => {
  const wrapper = setup()
  try {
    await button(wrapper, 'URL').trigger('click')
    const value = 'https://example.org/未完成'
    await wrapper.get('.canvas-dialog input').setValue(value)
    await wrapper.setProps({ language: 'zh-CN' })
    expect(wrapper.get<HTMLInputElement>('.canvas-dialog input').element.value).toBe(value)
    expect(wrapper.vm.handleBack()).toBe(true)
    await nextTick()
    expect(wrapper.get<HTMLInputElement>('.canvas-dialog input').element.value).toBe(value)
    await wrapper.setProps({ language: 'en' })
    await button(wrapper, 'Note / image').trigger('click')
    expect(wrapper.get<HTMLInputElement>('.canvas-dialog input').element.value).toBe(value)
    expect(wrapper.emitted('validation')!.at(-1)).toEqual([true])
    await wrapper.get('.canvas-dialog form').trigger('submit')
    expect(wrapper.emitted('validation')!.at(-1)).toEqual([false])
    expect(JSON.parse(wrapper.vm.source()).nodes.at(-1)).toMatchObject({ type: 'link', url: value })
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it.each(['input', 'submit', 'cancel', 'compositionend'])('ignores stale Canvas reference %s after reopening', async action => {
  const wrapper = setup()
  try {
    await button(wrapper, 'URL').trigger('click')
    const oldForm = wrapper.get('.canvas-dialog form')
    const oldInput = wrapper.get<HTMLInputElement>('.canvas-dialog input')
    const oldCancel = wrapper.get('.canvas-dialog button[type="button"]')
    await oldInput.setValue('https://example.org/old')
    await oldCancel.trigger('click')
    await button(wrapper, 'URL').trigger('click')
    const input = wrapper.get<HTMLInputElement>('.canvas-dialog input')
    const value = 'https://example.org/new'
    await input.setValue(value)
    if (action === 'input') await oldInput.setValue('https://example.org/foreign')
    if (action === 'submit') await oldForm.trigger('submit')
    if (action === 'cancel') await oldCancel.trigger('click')
    if (action === 'compositionend') {
      await input.trigger('compositionstart')
      await oldInput.trigger('compositionend')
      expect(wrapper.emitted('compositionEnd')).toBeUndefined()
      await input.trigger('compositionend')
    }
    expect(wrapper.get<HTMLInputElement>('.canvas-dialog input').element.value).toBe(value)
    expect(wrapper.vm.source()).toBe(original)
    await wrapper.get('.canvas-dialog form').trigger('submit')
    expect(JSON.parse(wrapper.vm.source()).nodes.at(-1).url).toBe(value)
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it.each(['locked', 'hidden', 'locked while composing', 'hidden while composing'])(
  'keeps a pending Canvas reference and rejects delayed form events when %s', async mode => {
    const wrapper = setup()
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    try {
      await button(wrapper, 'Note / image').trigger('click')
      const form = wrapper.get('.canvas-dialog form')
      const field = () => wrapper.get<HTMLInputElement>('.canvas-dialog input')
      const old = field()
      await old.setValue('Notes/first.md')
      const composing = mode.endsWith('composing')
      if (composing) {
        await old.trigger('compositionstart')
        old.element.value = 'Notes/preview.md'
        await old.trigger('input')
      }
      if (mode.startsWith('locked')) {
        await wrapper.setProps({ readOnly: true })
        await wrapper.setProps({ readOnly: false })
      } else {
        for (const state of ['hidden', 'visible'] as const) {
          visibility.mockReturnValue(state)
          document.dispatchEvent(new Event('visibilitychange'))
          await nextTick()
        }
      }
      const ends = composing ? 1 : 0
      expect(wrapper.emitted('compositionEnd') ?? []).toHaveLength(ends)
      expect(field().element.value).toBe('Notes/first.md')
      await form.trigger('submit')
      expect(wrapper.vm.source()).toBe(original)
      const current = field()
      await current.trigger('compositionstart')
      current.element.value = 'Notes/新.md'
      await current.trigger('input')
      old.element.value = 'Notes/late.md'
      for (const event of ['compositionend', 'change', 'input']) await old.trigger(event)
      expect(wrapper.emitted('compositionEnd') ?? []).toHaveLength(ends)
      await current.trigger('compositionend')
      await form.get('button[type="button"]').trigger('click')
      expect(field().element.value).toBe('Notes/新.md')
      expect(wrapper.emitted('validation')!.at(-1)).toEqual([true])
      await wrapper.get('.canvas-dialog form').trigger('submit')
      expect(JSON.parse(wrapper.vm.source()).nodes.at(-1)).toMatchObject({ type: 'file', file: 'Notes/新.md' })
      expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
      await button(wrapper, 'Undo').trigger('click')
      expect(wrapper.vm.source()).toBe(original)
    } finally { visibility.mockRestore(); wrapper.unmount() }
  },
)

it.each(['change', 'blur', 'compositionend'])(
  'settles a pending Canvas reference once on %s and ignores obsolete events', async first => {
    const wrapper = setup()
    try {
      await button(wrapper, 'Note / image').trigger('click')
      const input = () => wrapper.get<HTMLInputElement>('.canvas-dialog input')
      const old = input()
      await old.setValue('first.md')
      await old.trigger('compositionstart')
      await old.trigger('compositionstart')
      expect(wrapper.emitted('compositionStart')).toHaveLength(1)
      old.element.value = '新文件.md'
      await old.trigger('input')
      await wrapper.get('.canvas-dialog form').trigger('submit')
      expect(wrapper.vm.source()).toBe(original)
      await old.trigger(first)
      expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
      const confirmed = first === 'blur' ? 'first.md' : '新文件.md'
      expect(input().element.value).toBe(confirmed)
      for (const event of ['change', 'compositionend', 'blur']) await old.trigger(event)
      expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
      const current = input()
      await current.trigger('compositionstart')
      current.element.value = '再编辑.md'
      await current.trigger('input')
      if (first !== 'compositionend') {
        old.element.value = 'late.md'
        for (const event of ['compositionend', 'change', 'input', 'blur']) await old.trigger(event)
      }
      expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
      expect(wrapper.get('.canvas-dialog button[type="button"]').attributes('disabled')).toBeDefined()
      await current.trigger('compositionend')
      expect(wrapper.emitted('compositionEnd')).toHaveLength(2)
      expect(wrapper.vm.source()).toBe(original)
      await wrapper.get('.canvas-dialog form').trigger('submit')
      expect(JSON.parse(wrapper.vm.source()).nodes.at(-1).file).toBe('再编辑.md')
    } finally { wrapper.unmount() }
  },
)

it('ignores unmatched Canvas reference composition events without losing the confirmed path', async () => {
  const wrapper = setup()
  try {
    await button(wrapper, 'Note / image').trigger('click')
    const input = wrapper.get<HTMLInputElement>('.canvas-dialog input')
    await input.setValue('confirmed.md')
    input.element.value = 'preview.md'
    input.element.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }))
    await input.trigger('compositionend')
    expect(input.element.value).toBe('confirmed.md')
    expect(wrapper.emitted('compositionEnd')).toBeUndefined()
    await wrapper.get('.canvas-dialog form').trigger('submit')
    expect(JSON.parse(wrapper.vm.source()).nodes.at(-1).file).toBe('confirmed.md')
  } finally { wrapper.unmount() }
})

it('clears an invalid Canvas reference warning only on explicit cancellation', async () => {
  const wrapper = setup()
  try {
    await button(wrapper, 'Note / image').trigger('click')
    await wrapper.get('.canvas-dialog input').setValue('../private')
    await wrapper.get('.canvas-dialog form').trigger('submit')
    expect(wrapper.find('.canvas-dialog [role=alert]').exists()).toBe(true)
    await wrapper.get('.canvas-dialog button[type="button"]').trigger('click')
    expect(wrapper.find('.canvas-editor [role=alert]').exists()).toBe(false)
    expect(wrapper.vm.source()).toBe(original)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  } finally { wrapper.unmount() }
})

it('rejects an unsafe file reference without changing the current document or closing its review', async () => {
  const wrapper = setup(); await button(wrapper, 'Note / image').trigger('click')
  await wrapper.get('.canvas-dialog input').setValue('../private')
  await wrapper.get('.canvas-dialog form').trigger('submit')
  expect(wrapper.find('.canvas-dialog').exists()).toBe(true); expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  expect(wrapper.vm.source()).toBe(original)
  await wrapper.setProps({ language: 'zh-CN' }); expect(wrapper.get('.canvas-dialog [role=alert]').text()).toContain('不符合画布格式')
  wrapper.unmount()
})
it('does not replace a current document with a foreign acknowledgement', async () => {
  const wrapper = setup(); await wrapper.setProps({ modelValue: '{"nodes":[],"edges":[]}' })
  expect(wrapper.emitted('error')![0]).toEqual(['CANVAS_EDITOR_CONTENT_CHANGED']); expect(wrapper.vm.source()).toBe(original)
  expect(wrapper.emitted('update:modelValue')).toBeUndefined(); wrapper.unmount()
})

it.each(['width', 'composition', 'reference'])('rejects a late Canvas image while editing %s', async kind => {
  const wrapper = setup()
  try {
    await select(wrapper)
    await button(wrapper, 'Properties').trigger('click')
    expect(wrapper.vm.imagePosition()).not.toBeNull()
    if (kind === 'reference') {
      await button(wrapper, 'URL').trigger('click')
      await wrapper.get('.canvas-dialog input').setValue('https://part')
    } else if (kind === 'width') {
      await wrapper.get('input[aria-label="width"]').setValue('')
    } else {
      const field = wrapper.get('.canvas-properties textarea')
      await field.trigger('compositionstart')
      await field.setValue('中文')
    }
    const after = JSON.parse(original)
    after.nodes.push({ id: 'image-old', type: 'file', file: 'attachments/photo.png', x: 10, y: 20, width: 320, height: 240 })
    expect(wrapper.vm.acceptImage(original, JSON.stringify(after))).toBe(false)
    expect(wrapper.vm.imagePosition()).toBeNull()
    expect(wrapper.vm.source()).toBe(original)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.get('[data-node="a"]').classes()).toContain('selected')
    const selector = kind === 'width' ? 'input[aria-label="width"]'
      : kind === 'composition' ? '.canvas-properties textarea' : '.canvas-dialog input'
    expect(wrapper.get<HTMLInputElement>(selector).element.value).toBe(
      kind === 'width' ? '' : kind === 'composition' ? '中文' : 'https://part',
    )
  } finally { wrapper.unmount() }
})

it.each(['unchanged', 'malformed', 'stale owner', 'unmounted'])(
  'rejects a Canvas image acknowledgement without retiring newer input (%s)', async reason => {
    const wrapper = setup()
    const result = JSON.parse(original)
    result.nodes.push({ id: 'image-1', type: 'file', file: 'attachments/photo.png', x: 10, y: 20, width: 320, height: 240 })
    const after = reason === 'unchanged' ? original : reason === 'malformed' ? '{' : JSON.stringify(result)
    const editor = wrapper.vm
    if (reason === 'unmounted') wrapper.unmount()
    try {
      if (reason === 'stale owner') await wrapper.setProps({ modelValue: linked })
      if (reason === 'unchanged' || reason === 'malformed') await previewGesture(wrapper, '[data-node="a"]')
      expect(editor.acceptImage(original, after)).toBe(false)
      expect(editor.source()).toBe(original)
      expect(wrapper.emitted('update:modelValue')).toBeUndefined()
      if (reason === 'unchanged' || reason === 'malformed') {
        await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
        expect(JSON.parse(editor.source()).nodes[0]).toMatchObject({ x: 70, y: 90 })
        expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
        editor.undo()
        expect(editor.source()).toBe(original)
      }
    } finally { if (reason !== 'unmounted') wrapper.unmount() }
  },
)

it.each(['before render', 'after render'])('protects an accepted Canvas image from old property input %s', async timing => {
  const wrapper = setup()
  try {
    await select(wrapper)
    await button(wrapper, 'Properties').trigger('click')
    const text = () => wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea')
    const old = text()
    await old.setValue('confirmed\nline')
    const before = wrapper.vm.source()
    await wrapper.setProps({ modelValue: before })
    const result = JSON.parse(before)
    result.nodes.push({ id: 'image-1', type: 'file', file: 'attachments/photo.png', x: 10, y: 20, width: 320, height: 240 })
    const after = JSON.stringify(result)
    await previewGesture(wrapper, '[data-resize]')
    expect(wrapper.vm.acceptImage(before, after)).toBe(true)
    if (timing === 'after render') await nextTick()
    old.element.value = 'late input'
    old.element.dispatchEvent(new Event('input', { bubbles: true }))
    await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    expect(wrapper.vm.source()).toBe(after)
    expect(wrapper.emitted('update:modelValue')).toEqual([[before], [after]])
    expect(text().element.value).toBe('confirmed\nline')
    await text().setValue('fresh input')
    const edited = wrapper.vm.source()
    expect(JSON.parse(edited).nodes[0].text).toBe('fresh input')
    for (const source of [after, before, original]) {
      wrapper.vm.undo()
      expect(wrapper.vm.source()).toBe(source)
    }
    for (const source of [before, after, edited]) {
      wrapper.vm.redo()
      expect(wrapper.vm.source()).toBe(source)
    }
  } finally { wrapper.unmount() }
})

it('keeps the active Canvas property and undo group after a rejected image', async () => {
  const wrapper = setup()
  try {
    await select(wrapper)
    await button(wrapper, 'Properties').trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea')
    await field.setValue('first')
    const before = wrapper.vm.source()
    await wrapper.setProps({ modelValue: before })
    expect(wrapper.vm.acceptImage(before, '{')).toBe(false)
    await nextTick()
    expect(wrapper.get('.canvas-properties textarea').element).toBe(field.element)
    await field.setValue('second')
    expect(JSON.parse(wrapper.vm.source()).nodes[0].text).toBe('second')
    wrapper.vm.undo()
    expect(wrapper.vm.source()).toBe(original)
  } finally { wrapper.unmount() }
})

it('accepts only the frozen original image result and keeps one undo back to exact original JSON', async () => {
  const wrapper = setup(), document = JSON.parse(original)
  document.nodes.push({ id: 'original-image-node', type: 'file', x: 0, y: 0, width: 320, height: 240, file: 'attachments/original.png' })
  const after = JSON.stringify(document, null, 2) + '\n'
  expect(wrapper.vm.acceptImage('foreign', after)).toBe(false)
  expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  expect(wrapper.vm.acceptImage(original, after)).toBe(true)
  expect(wrapper.emitted('update:modelValue')!.at(-1)![0]).toBe(after)
  wrapper.vm.undo(); expect(wrapper.emitted('update:modelValue')!.at(-1)![0]).toBe(original)
  wrapper.unmount()
})

it('keeps a partially typed URL visible, blocks completion and cannot clear its warning by editing another field', async () => {
  const wrapper = setup(); await button(wrapper, 'URL').trigger('click')
  await wrapper.get('.canvas-dialog input').setValue('https://example.org/'); await wrapper.get('.canvas-dialog form').trigger('submit')
  const url=wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea'),label=wrapper.get<HTMLInputElement>('.canvas-properties input:not([type=number])')
  await url.setValue('h')
  expect(url.element.value).toBe('h')
  await label.setValue('kept label')
  expect(wrapper.find('[role=alert]').exists()).toBe(true)
  expect(wrapper.emitted('validation')!.at(-1)).toEqual([true])
  await url.setValue('https://new.example/path')
  expect(wrapper.emitted('validation')!.at(-1)).toEqual([false])
  expect(JSON.parse(wrapper.vm.source()).nodes.at(-1).url).toBe('https://new.example/path')
  wrapper.unmount()
})

it('keeps an unapplied URL when keyboard selection targets another node', async () => {
  const wrapper = setup(); await button(wrapper, 'URL').trigger('click')
  await wrapper.get('.canvas-dialog input').setValue('https://example.org/'); await wrapper.get('.canvas-dialog form').trigger('submit')
  const url = wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea'); await url.setValue('h')
  await wrapper.get('[data-node="a"]').trigger('keydown.enter')
  expect(wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea').element.value).toBe('h')
  expect(wrapper.emitted('validation')!.at(-1)).toEqual([true])
  expect(wrapper.get('.canvas-properties').text()).toContain('URL')
  wrapper.unmount()
})

async function previewGesture(wrapper: ReturnType<typeof mount>, target: string) {
  await pointer(wrapper, target, 'pointerdown', { pointerId: 1, button: 0, clientX: 25, clientY: 35 })
  await pointer(wrapper, '.canvas-viewport', 'pointermove', { pointerId: 1, clientX: 75, clientY: 95 })
}

it.each([
  ['drag', '[data-node="a"]', 'x', '70', 'y', '90'],
  ['resize', '[data-resize]', 'width', '350', 'height', '240'],
])('protects a completed %s from stale property events before and after rendering', async (_, target, first, x, second, y) => {
  const wrapper = setup()
  try {
    await select(wrapper)
    await button(wrapper, 'Properties').trigger('click')
    const field = (name: string) => wrapper.get<HTMLInputElement>(`input[aria-label="${name}"]`)
    const old = field(first), other = field(second)
    await previewGesture(wrapper, target)
    const render = pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    old.element.value = '555'
    old.element.dispatchEvent(new Event('input', { bubbles: true }))
    await render
    await other.setValue('666')
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
    expect(field(first).element.value).toBe(x)
    expect(field(second).element.value).toBe(y)
    const moved = wrapper.vm.source()
    expect(JSON.parse(moved).nodes[0]).toEqual({ ...JSON.parse(original).nodes[0], [first]: Number(x), [second]: Number(y) })
    await field(first).setValue('400')
    const edited = wrapper.vm.source()
    expect(JSON.parse(edited).nodes[0][first]).toBe(400)
    wrapper.vm.undo()
    expect(wrapper.vm.source()).toBe(moved)
    wrapper.vm.undo()
    expect(wrapper.vm.source()).toBe(original)
    wrapper.vm.redo()
    expect(wrapper.vm.source()).toBe(moved)
    wrapper.vm.redo()
    expect(wrapper.vm.source()).toBe(edited)
  } finally { wrapper.unmount() }
})

it.each(['cancel', 'tap', 'pinch'])('keeps the focused Canvas field through a %s without a node edit', async action => {
  const wrapper = mount(MobileCanvas, { attachTo: document.body, props: { modelValue: original, language: 'en' } })
  try {
    await select(wrapper)
    await button(wrapper, 'Properties').trigger('click')
    const width = wrapper.get<HTMLInputElement>('input[aria-label="width"]')
    width.element.focus()
    if (action === 'tap') await select(wrapper)
    else {
      await previewGesture(wrapper, '[data-resize]')
      if (action === 'pinch') {
        await pointer(wrapper, '.canvas-viewport', 'pointerdown', { pointerId: 2, button: 0, clientX: 5, clientY: 10 })
        await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 2 })
      } else await pointer(wrapper, '.canvas-viewport', 'pointercancel', { pointerId: 1 })
      await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    }
    expect(document.activeElement).toBe(width.element)
    expect(wrapper.vm.source()).toBe(original)
    await width.setValue('432')
    expect(JSON.parse(wrapper.vm.source()).nodes[0].width).toBe(432)
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it.each(['drag', 'resize'])('drops a pending %s when an incomplete width takes over', async action => {
  const wrapper = setup()
  try {
    await select(wrapper)
    await button(wrapper, 'Properties').trigger('click')
    const width = wrapper.get<HTMLInputElement>('input[aria-label="width"]')
    await previewGesture(wrapper, action === 'drag' ? '[data-node="a"]' : '[data-resize]')
    await width.setValue('')
    await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    expect(wrapper.vm.source()).toBe(original)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.emitted('validation')!.at(-1)).toEqual([true])
    expect(width.element.value).toBe('')
    await width.setValue('360')
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toMatchObject({ x: 20, y: 30, width: 360, height: 180 })
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
    wrapper.vm.undo()
    expect(wrapper.vm.source()).toBe(original)
  } finally { wrapper.unmount() }
})

it('drops a pending resize even when a valid width commits before release', async () => {
  const wrapper = setup()
  try {
    await select(wrapper)
    await button(wrapper, 'Properties').trigger('click')
    await previewGesture(wrapper, '[data-resize]')
    await wrapper.get('input[aria-label="width"]').setValue('400')
    await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toMatchObject({ width: 400, height: 180 })
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it('drops a pending drag as soon as Chinese composition starts', async () => {
  const wrapper = setup()
  try {
    await select(wrapper)
    await button(wrapper, 'Properties').trigger('click')
    const text = wrapper.get<HTMLTextAreaElement>('.canvas-properties textarea')
    await previewGesture(wrapper, '[data-node="a"]')
    await text.trigger('compositionstart')
    await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    expect(wrapper.vm.source()).toBe(original)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    text.element.value = '输入中'
    await text.trigger('input')
    await text.trigger('compositionend')
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toMatchObject({ text: '输入中', x: 20, y: 30 })
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it.each(['width', 'composition'])('protects pending %s input from blank taps, node drags and multi-select', async kind => {
  const wrapper = linkedCanvas()
  try {
    await select(wrapper)
    await button(wrapper, 'Properties').trigger('click')
    const field = wrapper.get<HTMLInputElement | HTMLTextAreaElement>(kind === 'width' ? 'input[aria-label="width"]' : '.canvas-properties textarea')
    if (kind === 'composition') await field.trigger('compositionstart')
    const pending = kind === 'width' ? '' : '中文'
    await field.setValue(pending)
    for (const target of ['.canvas-viewport', '[data-node="a"]', '[data-node="b"]']) {
      await previewGesture(wrapper, target)
      await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    }
    const multi = button(wrapper, 'Select several')
    await multi.trigger('click')
    expect(multi.attributes('aria-pressed')).toBe('false')
    expect(button(wrapper, 'Connect nodes').element).toHaveProperty('disabled', true)
    expect(wrapper.get('[data-list-node-id="a"]').attributes('aria-pressed')).toBe('true')
    expect(field.element.value).toBe(pending)
    expect(wrapper.vm.source()).toBe(linked)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    if (kind === 'composition') await field.trigger('compositionend')
    else await field.setValue('180')
    await multi.trigger('click')
    expect(multi.attributes('aria-pressed')).toBe('true')
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  } finally { wrapper.unmount() }
})

it('shows the committed drag position after a numeric property was edited', async () => {
  const wrapper = setup(); await select(wrapper); await button(wrapper, 'Properties').trigger('click')
  await wrapper.get<HTMLInputElement>('.numeric-fields input').setValue('80')
  await pointer(wrapper, '[data-node="a"]', 'pointerdown', { pointerId: 1, button: 0, clientX: 25, clientY: 35 })
  await pointer(wrapper, '.canvas-viewport', 'pointermove', { pointerId: 1, clientX: 75, clientY: 35 })
  await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
  expect(JSON.parse(wrapper.vm.source()).nodes[0].x).toBe(130)
  expect(wrapper.get<HTMLInputElement>('.numeric-fields input').element.value).toBe('130')
  wrapper.unmount()
})

it('ignores stale scene and detached property controls in a reference review', async () => {
  const nodes = ['a', 'b'].map((id, i) => ({ id, type: 'file', file: id + '.md', x: 160 * i, y: 0, width: 150, height: 100 }))
  const wrapper = mount(MobileCanvas, { props: { modelValue: JSON.stringify({ nodes, edges: [] }), language: 'en' } })
  try {
    await wrapper.get('[data-node-id="a"]').trigger('keydown', { key: 'Enter' })
    const stale = button(wrapper, 'Review file or link')
    await wrapper.get('[data-node-id="b"]').trigger('keydown', { key: 'Enter' })
    await stale.trigger('click')
    const scene = wrapper.getComponent({ name: 'CanvasScene' })
    scene.vm.$emit('open', { ...nodes[0], file: 'changed.md' })
    scene.vm.$emit('open', { ...nodes[0], id: 'gone' })
    scene.vm.$emit('open', { ...nodes[0], type: 'link', url: 'https://example.invalid' })
    expect(wrapper.emitted('link')).toBeUndefined()
    await button(wrapper, 'Review file or link').trigger('click')
    await wrapper.get('[data-node-id="a"] .node-open').trigger('click')
    expect(wrapper.emitted('link')).toEqual([['b.md'], ['a.md']])
  } finally { wrapper.unmount() }
})

it('reviews a Canvas file using its original Vault-relative path', async () => {
  const wrapper = setup(); await button(wrapper, 'Note / image').trigger('click')
  await wrapper.get('.canvas-dialog input').setValue('Notes/original.md'); await wrapper.get('.canvas-dialog form').trigger('submit')
  await button(wrapper, 'Review file or link').trigger('click')
  expect(wrapper.emitted('link')!.at(-1)).toEqual(['Notes/original.md'])
  wrapper.unmount()
})

it('cancels a pending touch on Android Back and ignores its later pointer-up', async () => {
  const wrapper = setup()
  await pointer(wrapper, '[data-node="a"]', 'pointerdown', { pointerId: 1, button: 0, clientX: 25, clientY: 35 })
  await pointer(wrapper, '.canvas-viewport', 'pointermove', { pointerId: 1, clientX: 100, clientY: 95 })
  expect(wrapper.vm.handleBack()).toBe(true)
  await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
  expect(wrapper.emitted('update:modelValue')).toBeUndefined(); expect(wrapper.vm.source()).toBe(original)
  wrapper.unmount()
})

const damagedCanvas = () => mount(MobileCanvas, { props: { modelValue: '{broken', language: 'en' } })
const review = 'Review original JSON'

async function restoreScene(wrapper: ReturnType<typeof damagedCanvas>) {
  await button(wrapper, review).trigger('click')
  await wrapper.get('.repair textarea').setValue(original)
  await wrapper.get('.repair button').trigger('click')
  await nextTick()
}

it('binds the repaired viewport once and positions new content using its actual size', async () => {
  const { observe, disconnect, width } = observeViewport()
  const wrapper = damagedCanvas()
  try {
    expect(observe).not.toHaveBeenCalled()
    await restoreScene(wrapper)
    expect(observe).toHaveBeenCalledWith(wrapper.get('.canvas-viewport').element)
    await width(900)
    expect(wrapper.find('button[aria-label="Canvas tools"]').exists()).toBe(false)
    expect(wrapper.vm.imagePosition()).toEqual({ x: 350, y: 220 })
    await button(wrapper, 'Text').trigger('click')
    expect(JSON.parse(wrapper.vm.source()).nodes.at(-1)).toMatchObject({ x: 350, y: 240 })
    expect(observe).toHaveBeenCalledTimes(1)
  } finally { wrapper.unmount(); vi.unstubAllGlobals() }
  expect(disconnect).toHaveBeenCalledTimes(1)
})

it.each(['drag', 'resize'])('cancels a %s when the repaired viewport changes size', async action => {
  const { width } = observeViewport()
  const wrapper = damagedCanvas()
  try {
    await restoreScene(wrapper)
    await width(900)
    await select(wrapper)
    await previewGesture(wrapper, action === 'drag' ? '[data-node="a"]' : '[data-resize]')
    await width(390)
    await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
    expect(wrapper.vm.source()).toBe(original.replaceAll('\r\n', '\n'))
    expect(wrapper.vm.imagePosition()).toEqual({ x: 95, y: 220 })
    await previewGesture(wrapper, '[data-node="a"]')
    await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    expect(wrapper.emitted('update:modelValue')).toHaveLength(2)
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toMatchObject({ x: 70, y: 90 })
  } finally { wrapper.unmount(); vi.unstubAllGlobals() }
})

it('ignores resize notifications for a foreign element during a repaired viewport drag', async () => {
  const { width } = observeViewport()
  const wrapper = damagedCanvas()
  try {
    await restoreScene(wrapper)
    await width(900)
    await previewGesture(wrapper, '[data-node="a"]')
    await width(390, document.createElement('div'))
    await pointer(wrapper, '.canvas-viewport', 'pointerup', { pointerId: 1 })
    expect(JSON.parse(wrapper.vm.source()).nodes[0]).toMatchObject({ x: 70, y: 90 })
    expect(wrapper.vm.imagePosition()).toEqual({ x: 350, y: 220 })
  } finally { wrapper.unmount(); vi.unstubAllGlobals() }
})

const brokenLines = '{\r\n  "nodes":[],\n  "extra":"中文 😀",\r  "edges":BROKEN\r\n}\n'
const displayLines = (value: string) => value.replace(/\r\n?/g, '\n')

it('keeps repair line endings when composition is cancelled or input is unchanged', async () => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: brokenLines, language: 'en' } })
  try {
    await button(wrapper, review).trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    await field.trigger('compositionstart')
    await field.setValue(displayLines(brokenLines) + '拼')
    field.element.value = displayLines(brokenLines)
    await field.trigger('compositionend')
    await field.trigger('input')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    expect(wrapper.vm.source()).toBe(brokenLines)
  } finally { wrapper.unmount() }
})

it('preserves mixed repair line endings and caret through editing, Back and apply', async () => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: brokenLines, language: 'en' } })
  try {
    await button(wrapper, review).trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    const edited = brokenLines.replace('中文', '中文修改')
    field.element.value = displayLines(edited)
    const caret = field.element.value.indexOf(' 😀')
    field.element.setSelectionRange(caret, caret)
    await field.trigger('input')
    expect(field.element.selectionStart).toBe(caret)
    expect(wrapper.emitted('update:modelValue')).toEqual([[edited]])
    expect(wrapper.vm.handleBack()).toBe(true)
    await nextTick()
    await button(wrapper, review).trigger('click')
    const repaired = edited.replace('BROKEN', '[]')
    await wrapper.get('.repair textarea').setValue(displayLines(repaired))
    await wrapper.get('.repair button').trigger('click')
    expect(wrapper.vm.source()).toBe(repaired)
    expect(wrapper.emitted('update:modelValue')).toEqual([[edited], [repaired]])
  } finally { wrapper.unmount() }
})

it.each<[string, string, string, number, string]>([
  ['insert', 'a\r\nb\nc', 'a\nb\n\nc', 4, 'a\r\nb\r\n\nc'],
  ['delete', 'a\r\n\nb', 'a\nb', 1, 'a\nb'],
  ['join', 'a\rb\nc', 'a\n\nc', 2, 'a\r\r\nc'],
  ['paste', 'a\rb\r\nc', 'a\n甲\n乙\nc', 5, 'a\r甲\r乙\r\nc'],
])('maps repair line endings around a local %s', async (_, raw, next, caret, expected) => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: raw, language: 'en' } })
  try {
    await button(wrapper, review).trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    field.element.value = next
    field.element.setSelectionRange(caret, caret)
    await field.trigger('input')
    expect(wrapper.emitted('update:modelValue')).toEqual([[expected]])
    expect(field.element.value).toBe(next)
  } finally { wrapper.unmount() }
})

it('keeps Canvas repair open during composition and submits only the committed text', async () => {
  const wrapper = damagedCanvas()
  try {
    await button(wrapper, review).trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    await field.trigger('compositionstart')
    field.element.value = '{中文 😀'
    await field.trigger('input')
    await button(wrapper, review).trigger('click')
    expect(wrapper.vm.handleBack()).toBe(true)
    await wrapper.setProps({ language: 'zh-CN' })
    expect(wrapper.get<HTMLTextAreaElement>('.repair textarea').element.value).toBe('{中文 😀')
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    await field.trigger('compositionend')
    expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
    expect(wrapper.emitted('update:modelValue')).toEqual([['{中文 😀']])
  } finally { wrapper.unmount() }
})

it.each(['input', 'compositionstart', 'compositionend', 'apply'])('isolates a stale Canvas repair %s after reopening', async action => {
  const wrapper = damagedCanvas()
  try {
    await button(wrapper, review).trigger('click')
    const old = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    const apply = wrapper.get('.repair button')
    expect(wrapper.vm.handleBack()).toBe(true)
    await nextTick()
    await button(wrapper, review).trigger('click')
    const current = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    const value = '{"nodes":[],"edges":[],"extra":"最新"}'
    await current.setValue(value)
    if (action === 'apply') await apply.trigger('click')
    if (action === 'input') await old.setValue('{older')
    if (action === 'compositionstart') await old.trigger('compositionstart')
    if (action === 'compositionend') {
      await current.trigger('compositionstart')
      await old.trigger('compositionend')
      expect(wrapper.emitted('compositionEnd')).toBeUndefined()
      await current.trigger('compositionend')
    }
    expect(wrapper.emitted('compositionStart')?.length ?? 0).toBe(action === 'compositionend' ? 1 : 0)
    expect(wrapper.get<HTMLTextAreaElement>('.repair textarea').element.value).toBe(value)
    expect(wrapper.emitted('update:modelValue')).toEqual([[value]])
    await wrapper.get('.repair button').trigger('click')
    expect(wrapper.vm.source()).toBe(value)
    expect(wrapper.find('.repair').exists()).toBe(false)
  } finally { wrapper.unmount() }
})

it('rejects Canvas repair events between a same-tick reopen and the DOM patch', async () => {
  const wrapper = damagedCanvas()
  try {
    await button(wrapper, review).trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    await field.setValue('{保留')
    expect(wrapper.vm.handleBack()).toBe(true)
    button(wrapper, review).element.click()
    field.element.value = '{旧'
    field.element.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(wrapper.get<HTMLTextAreaElement>('.repair textarea').element.value).toBe('{保留')
    expect(wrapper.emitted('update:modelValue')).toEqual([['{保留']])
  } finally { wrapper.unmount() }
})

it.each(['lock', 'background', 'external repair', 'external damage'])(
  'retires interrupted Canvas repair controls before a late IME commit (%s)', async interruption => {
    const wrapper = damagedCanvas()
    try {
      await button(wrapper, review).trigger('click')
      const old = wrapper.get<HTMLTextAreaElement>('.repair textarea')
      const apply = wrapper.get('.repair button')
      await old.setValue('{confirmed')
      await wrapper.setProps({ modelValue: '{confirmed' })
      await old.trigger('compositionstart')
      await old.setValue('{preview')
      if (interruption === 'lock') {
        await wrapper.setProps({ readOnly: true })
        await wrapper.setProps({ readOnly: false })
      } else if (interruption === 'background') {
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        try { document.dispatchEvent(new Event('visibilitychange')) }
        finally { visibility.mockRestore() }
        await nextTick()
      } else await wrapper.setProps({ modelValue: interruption === 'external repair' ? original : '{replacement' })
      expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
      const restored = interruption === 'external repair'
      if (!restored) {
        const current = wrapper.get<HTMLTextAreaElement>('.repair textarea')
        expect(current.element).not.toBe(old.element)
        expect(current.element.value).toBe(interruption === 'external damage' ? '{replacement' : '{confirmed')
        await current.trigger('compositionstart')
        await current.setValue('{new')
      }
      old.element.value = linked
      for (const type of ['compositionend', 'input']) old.element.dispatchEvent(new Event(type, { bubbles: true }))
      await apply.trigger('click')
      expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
      expect(wrapper.emitted('update:modelValue')).toEqual([['{confirmed']])
      if (restored) {
        expect(wrapper.vm.source()).toBe(original)
        expect(wrapper.find('.canvas-viewport').exists()).toBe(true)
      } else {
        const current = wrapper.get<HTMLTextAreaElement>('.repair textarea')
        expect(current.element.value).toBe('{new')
        await current.trigger('compositionend')
        expect(wrapper.emitted('update:modelValue')).toEqual([['{confirmed'], ['{new']])
      }
    } finally { wrapper.unmount() }
  },
)

it('ends Canvas repair composition without keeping partial input when locked', async () => {
  const wrapper = damagedCanvas()
  try {
    await button(wrapper, review).trigger('click')
    const field = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    await field.setValue('{保留')
    await field.trigger('compositionstart')
    field.element.value = '{保留未确认'
    await field.trigger('input')
    await wrapper.setProps({ readOnly: true })
    field.element.dispatchEvent(new Event('compositionend', { bubbles: true }))
    await wrapper.setProps({ readOnly: false })
    expect(wrapper.emitted('compositionEnd')).toHaveLength(1)
    expect(wrapper.emitted('update:modelValue')).toEqual([['{保留']])
    expect(field.element.value).toBe('{保留')
    const current = wrapper.get<HTMLTextAreaElement>('.repair textarea')
    expect(current.element.value).toBe('{保留')
    await current.setValue('{继续')
    expect(wrapper.emitted('update:modelValue')!.at(-1)).toEqual(['{继续'])
  } finally { wrapper.unmount() }
})

it('ignores late Canvas repair input and apply after returning to the scene', async () => {
  const wrapper = damagedCanvas()
  try {
    await button(wrapper, review).trigger('click')
    const field = wrapper.get('.repair textarea'), apply = wrapper.get('.repair button')
    const value = '{"nodes":[],"edges":[]}'
    await field.setValue(value)
    await apply.trigger('click')
    const count = wrapper.emitted('update:modelValue')!.length
    await field.setValue('{stale')
    await apply.trigger('click')
    expect(wrapper.emitted('update:modelValue')).toHaveLength(count)
    expect(wrapper.vm.source()).toBe(value)
    expect(wrapper.find('.canvas-viewport').exists()).toBe(true)
  } finally { wrapper.unmount() }
})

it('sends invalid JSON repair input to the recoverable draft boundary before leaving its panel', async () => {
  const wrapper = mount(MobileCanvas, { props: { modelValue: '{broken original', language: 'en' } })
  await button(wrapper, 'Review original JSON').trigger('click')
  await wrapper.get('.repair textarea').setValue('{still invalid 中文')
  expect(wrapper.emitted('update:modelValue')!.at(-1)).toEqual(['{still invalid 中文'])
  expect(wrapper.vm.handleBack()).toBe(true)
  await flushPromises(); expect(wrapper.find('.repair').exists()).toBe(false)
  wrapper.unmount()
})
