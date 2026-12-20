// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils'
import { expect, it, vi } from 'vitest'
import HandwritingPanel from './HandwritingPanel.vue'
import { emptyHandwriting } from './handwriting'
const button=(wrapper:ReturnType<typeof mount>,text:string)=>wrapper.findAll('button').find(b=>b.text()===text)!
it('keeps model output as a preview until the user chooses a result',async()=>{
  const analyze=vi.fn().mockResolvedValue('# Organized notes')
  const wrapper=mount(HandwritingPanel,{props:{ink:emptyHandwriting('text'),text:'原文',language:'en',analyze}})
  await button(wrapper,'Generate preview').trigger('click');await flushPromises()
  expect(analyze).toHaveBeenCalledTimes(1);expect(wrapper.emitted('apply')).toBeUndefined()
  expect(wrapper.findAll('textarea').some(t=>t.element.value==='# Organized notes')).toBe(true)
  await button(wrapper,'Add handwriting node').trigger('click')
  const proposal=wrapper.emitted('apply')![0]![0] as any
  expect(proposal.original.text).toBe('原文');expect(proposal.output.text).toBe('# Organized notes');expect(proposal.output.ink.mode).toBe('text')
  wrapper.unmount()
})
it('cancels late results and never applies them after a close/unmount',async()=>{
  let finish:(value:string)=>void=()=>{}
  const analyze=vi.fn((_request,signal:AbortSignal)=>new Promise<string>(resolve=>{finish=resolve;signal.addEventListener('abort',()=>{})}))
  const wrapper=mount(HandwritingPanel,{props:{ink:emptyHandwriting('text'),text:'original',language:'en',analyze}})
  await button(wrapper,'Generate preview').trigger('click');await flushPromises()
  await button(wrapper,'Cancel request').trigger('click');finish('late result');await flushPromises()
  expect(wrapper.text()).not.toContain('late result');expect(wrapper.emitted('apply')).toBeUndefined()
  wrapper.unmount()
})
it('waits for handwriting IME input in instructions and the editable preview', async () => {
  const analyze = vi.fn().mockResolvedValue('preview')
  const wrapper = mount(HandwritingPanel, { props: { ink: emptyHandwriting('text'), text: 'source', language: 'en', analyze } })
  try {
    const instructions = wrapper.get<HTMLTextAreaElement>('textarea[rows="2"]')
    await instructions.trigger('compositionstart')
    instructions.element.value = '生成摘要'
    await instructions.trigger('input')
    await button(wrapper, 'Generate preview').trigger('click')
    expect(analyze).not.toHaveBeenCalled()
    await instructions.trigger('compositionend')
    await button(wrapper, 'Generate preview').trigger('click')
    await flushPromises()
    expect(analyze).toHaveBeenCalledTimes(1)
    expect(analyze.mock.calls[0]![0].instruction).toBe('生成摘要')
    const preview = wrapper.get<HTMLTextAreaElement>('textarea[rows="7"]')
    await preview.trigger('compositionstart')
    preview.element.value = '校对结果'
    await preview.trigger('input')
    await instructions.trigger('compositionstart')
    await instructions.trigger('compositionend')
    await button(wrapper, 'Add handwriting node').trigger('click')
    expect(wrapper.emitted('apply')).toBeUndefined()
    await preview.trigger('change')
    await button(wrapper, 'Add handwriting node').trigger('click')
    expect(wrapper.emitted('apply')).toEqual([[expect.objectContaining({
      kind: 'handwrite', output: expect.objectContaining({ text: '校对结果' }),
    })]])
  } finally { wrapper.unmount() }
})

it('retains handwriting IME edits when closing immediately after preview composition', async () => {
  const wrapper = mount(HandwritingPanel, { props: {
    ink: emptyHandwriting('text'), text: 'source', language: 'en', analyze: async () => 'preview',
  } })
  try {
    await button(wrapper, 'Generate preview').trigger('click')
    await flushPromises()
    const preview = wrapper.get<HTMLTextAreaElement>('textarea[rows="7"]')
    await preview.trigger('compositionstart')
    preview.element.value = '新内容'
    await preview.trigger('input')
    await preview.trigger('compositionend')
    await button(wrapper, 'Close').trigger('click')
    expect(wrapper.emitted('close')).toBeUndefined()
    await button(wrapper, 'Keep editing').trigger('click')
    expect(preview.element.value).toBe('新内容')
  } finally { wrapper.unmount() }
})

it('releases only the removed preview field after overlapping handwriting IME edits', async () => {
  const wrapper = mount(HandwritingPanel, { props: {
    ink: emptyHandwriting('text'), text: 'source', language: 'en', analyze: async () => 'preview',
  } })
  try {
    await button(wrapper, 'Generate preview').trigger('click')
    await flushPromises()
    const preview = wrapper.get<HTMLTextAreaElement>('textarea[rows="7"]')
    const source = wrapper.get<HTMLTextAreaElement>('textarea[rows="6"]')
    await preview.trigger('compositionstart')
    await source.trigger('compositionstart')
    source.element.value = '修订原文'
    await source.trigger('compositionend')
    expect(wrapper.find('textarea[rows="7"]').exists()).toBe(false)
    await preview.trigger('compositionstart')
    await button(wrapper, 'Save handwriting node').trigger('click')
    expect(wrapper.emitted('apply')).toEqual([[expect.objectContaining({
      kind: 'save', original: expect.objectContaining({ text: '修订原文' }),
    })]])
  } finally { wrapper.unmount() }
})

function previewPanel(analyze: () => Promise<string>) {
  return mount(HandwritingPanel, { props: { ink: emptyHandwriting('text'), text: 'original', language: 'en', analyze } })
}

it('keeps an edited handwriting preview for review when the source changes', async () => {
  const wrapper = previewPanel(async () => 'preview')
  try {
    await button(wrapper, 'Generate preview').trigger('click')
    await flushPromises()
    const field = wrapper.get<HTMLTextAreaElement>('textarea[rows="7"]')
    await field.setValue('my edits')
    await wrapper.get('textarea[rows="6"]').setValue('changed')
    expect(wrapper.get<HTMLTextAreaElement>('textarea[rows="7"]').element.value).toBe('my edits')
    await button(wrapper, 'Add handwriting node').trigger('click')
    expect(wrapper.emitted('apply')).toBeUndefined()
    await button(wrapper, 'I reviewed the changes').trigger('click')
    await button(wrapper, 'Add handwriting node').trigger('click')
    expect(wrapper.emitted('apply')).toEqual([[expect.objectContaining({
      original: expect.objectContaining({ text: 'changed' }), output: expect.objectContaining({ text: 'my edits' }),
    })]])
  } finally { wrapper.unmount() }
})

it.each(['input', 'click'])('ignores detached handwriting preview %s after replacement', async event => {
  const wrapper = previewPanel(vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second'))
  try {
    await button(wrapper, 'Generate preview').trigger('click')
    await flushPromises()
    const oldField = wrapper.get('textarea[rows="7"]')
    const oldButton = button(wrapper, 'Add handwriting node')
    await wrapper.get('textarea[rows="6"]').setValue('new source')
    expect(wrapper.find('textarea[rows="7"]').exists()).toBe(false)
    await button(wrapper, 'Generate preview').trigger('click')
    await flushPromises()
    const field = wrapper.get<HTMLTextAreaElement>('textarea[rows="7"]')
    await field.setValue('new edits')
    if (event === 'input') await oldField.setValue('stale')
    else await oldButton.trigger('click')
    expect(wrapper.emitted('apply')).toBeUndefined()
    expect(field.element.value).toBe('new edits')
    await button(wrapper, 'Add handwriting node').trigger('click')
    expect(wrapper.emitted('apply')).toEqual([[expect.objectContaining({
      output: expect.objectContaining({ text: 'new edits' }),
    })]])
  } finally { wrapper.unmount() }
})

it.each(['cancel', 'fail'])('keeps an edited handwriting preview when regeneration ends in %s', async ending => {
  let finish!: (value: string) => void
  const wrapper = previewPanel(vi.fn().mockResolvedValueOnce('first').mockImplementationOnce(() =>
    new Promise<string>(resolve => { finish = resolve })))
  try {
    await button(wrapper, 'Generate preview').trigger('click')
    await flushPromises()
    await wrapper.get('textarea[rows="7"]').setValue('retained')
    await button(wrapper, 'Replace edited preview').trigger('click')
    await flushPromises()
    if (ending === 'cancel') await button(wrapper, 'Cancel request').trigger('click')
    finish(ending === 'cancel' ? 'late reply' : '')
    await flushPromises()
    expect(wrapper.get<HTMLTextAreaElement>('textarea[rows="7"]').element.value).toBe('retained')
    expect(wrapper.emitted('apply')).toBeUndefined()
  } finally { wrapper.unmount() }
})

it('rejects a late handwriting preview confirmation after another input change', async () => {
  const wrapper = previewPanel(async () => 'preview')
  try {
    await button(wrapper, 'Generate preview').trigger('click')
    await flushPromises()
    await wrapper.get('textarea[rows="7"]').setValue('retained')
    const source = wrapper.get('textarea[rows="6"]')
    await source.setValue('first revision')
    const confirmation = button(wrapper, 'I reviewed the changes')
    await confirmation.trigger('click')
    await source.setValue('next revision')
    await confirmation.trigger('click')
    await button(wrapper, 'Add handwriting node').trigger('click')
    expect(wrapper.emitted('apply')).toBeUndefined()
    expect(wrapper.get<HTMLTextAreaElement>('textarea[rows="7"]').element.value).toBe('retained')
  } finally { wrapper.unmount() }
})

it('does not send a handwriting preview request invalidated before analysis starts', async () => {
  const analyze = vi.fn().mockResolvedValue('stale')
  const wrapper = previewPanel(analyze)
  try {
    const source = wrapper.get<HTMLTextAreaElement>('textarea[rows="6"]')
    button(wrapper, 'Generate preview').element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    source.element.value = 'updated'
    source.element.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    expect(analyze).not.toHaveBeenCalled()
    expect(wrapper.find('textarea[rows="7"]').exists()).toBe(false)
  } finally { wrapper.unmount() }
})

it('disables saving into a read-only document',async()=>{
  const wrapper=mount(HandwritingPanel,{props:{ink:emptyHandwriting(),language:'en',readOnly:true}})
  expect(button(wrapper,'Save handwriting node').attributes('disabled')).toBeDefined()
  expect(wrapper.emitted('apply')).toBeUndefined();wrapper.unmount()
})
it('fits a long imported note and rejects oversized conversion without emitting a partial result',async()=>{
  const text='长'.repeat(1200)
  const wrapper=mount(HandwritingPanel,{props:{ink:emptyHandwriting('text'),text,language:'en'}})
  await button(wrapper,'Save handwriting node').trigger('click')
  const saved=wrapper.emitted('apply')![0]![0] as any
  expect(saved.original.text).toBe(text);expect(saved.original.ink.height).toBeGreaterThan(640)
  await wrapper.find('textarea').setValue('长'.repeat(10000))
  await button(wrapper,'Text to handwriting').trigger('click')
  expect(wrapper.emitted('apply')).toHaveLength(1)
  expect(wrapper.text()).toContain('source was not truncated')
  wrapper.unmount()
})
function drawingPanel() {
  const wrapper=mount(HandwritingPanel,{props:{language:'en'}})
  const surface=wrapper.get('.ink-surface').element as HTMLElement
  const bounds = vi.spyOn(surface,'getBoundingClientRect').mockReturnValue({left:10,top:20,width:480,height:320,right:490,bottom:340,x:10,y:20,toJSON:()=>({})})
  const pointer=(type:string,id:number,x:number,y:number)=>{
    const event=new Event(type,{bubbles:true,cancelable:true})
    Object.assign(event,{button:0,pointerId:id,pointerType:'pen',pressure:.6,clientX:x,clientY:y,isPrimary:true})
    surface.dispatchEvent(event)
  }
  return { wrapper, pointer, bounds }
}

it('keeps a stroke layout through initial and duplicate size notifications', async () => {
  let notify!: () => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { notify = callback }
    observe() {}
    disconnect() {}
  })
  try {
    const { wrapper, pointer, bounds } = drawingPanel()
    try {
      pointer('pointerdown', 1, 20, 30)
      notify()
      pointer('pointermove', 1, 40, 50)
      notify()
      await flushPromises()
      expect(button(wrapper, 'Save handwriting node').attributes('disabled')).toBeDefined()
      pointer('pointerup', 1, 50, 60)
      pointer('pointerdown', 2, 70, 80)
      bounds.mockReturnValue(new DOMRect(10, 20, 240, 160))
      notify()
      await flushPromises()
      expect(wrapper.get('[role="alert"]').text()).toContain('redraw the unfinished stroke')
      expect(button(wrapper, 'Save handwriting node').attributes('disabled')).toBeUndefined()
      pointer('pointerup', 2, 90, 100)
      await button(wrapper, 'Save handwriting node').trigger('click')
      expect(wrapper.emitted('apply')![0]![0]).toMatchObject({ original: { ink: { strokes: [
        { points: [{ x: 20, y: 20 }, { x: 60, y: 60 }, { x: 80, y: 80 }] },
      ] } } })
    } finally { wrapper.unmount() }
  } finally { vi.unstubAllGlobals() }
})

it.each(['move', 'resize', 'collapse', 'invalid start'])('never joins samples across a stroke layout change (%s)', async scenario => {
  const { wrapper, pointer, bounds } = drawingPanel()
  try {
    pointer('pointerdown', 1, 20, 30)
    pointer('pointerup', 1, 40, 50)
    const collapsed = new DOMRect(10, 20, 0, 0)
    if (scenario === 'invalid start') bounds.mockReturnValue(collapsed)
    pointer('pointerdown', 2, 10, 20)
    const next = scenario === 'move' ? new DOMRect(15, 40, 480, 320) : new DOMRect(10, 20, 240, 160)
    bounds.mockReturnValue(scenario === 'collapse' ? collapsed : next)
    if (scenario === 'move') pointer('pointermove', 2, 30, 50)
    pointer('pointerup', 2, 50, 60)
    await flushPromises()
    expect(button(wrapper, 'Save handwriting node').attributes('disabled')).toBeUndefined()
    bounds.mockReturnValue(next)
    pointer('pointerdown', 3, next.left + next.width / 2, next.top + next.height / 2)
    pointer('pointerup', 3, next.left + next.width, next.top + next.height)
    await flushPromises()
    await button(wrapper, 'Save handwriting node').trigger('click')
    expect(wrapper.emitted('apply')![0]![0]).toMatchObject({ original: { ink: { strokes: [
      { points: [{ x: 20, y: 20 }, { x: 60, y: 60 }] },
      { points: [{ x: 480, y: 320 }, { x: 960, y: 640 }] },
    ] } } })
  } finally { wrapper.unmount() }
})

it.each(['pointercancel', 'lostpointercapture'])('keeps stroke history until the active pen receives %s', async end => {
  const { wrapper, pointer } = drawingPanel()
  try {
    pointer('pointerdown', 1, 20, 30)
    pointer('pointerup', 1, 40, 50)
    pointer('pointerdown', 2, 40, 50)
    pointer('pointerup', 2, 60, 70)
    await flushPromises()
    await button(wrapper, 'Undo stroke').trigger('click')
    await button(wrapper, 'Close').trigger('click')
    const discard = button(wrapper, 'Discard')
    pointer('pointerdown', 3, 60, 70)
    await discard.trigger('click')
    expect(wrapper.emitted('close')).toBeUndefined()
    expect(wrapper.text()).not.toContain('Discard unsaved changes?')
    for (const name of ['Close', 'Undo stroke', 'Redo', 'Save handwriting node']) {
      expect(button(wrapper, name).attributes('disabled'), name).toBeDefined()
    }
    pointer(end, 3, 70, 80)
    pointer('pointerup', 3, 90, 100)
    await flushPromises()
    for (const name of ['Close', 'Undo stroke', 'Redo', 'Save handwriting node']) {
      expect(button(wrapper, name).attributes('disabled'), name).toBeUndefined()
    }
    await button(wrapper, 'Redo').trigger('click')
    await button(wrapper, 'Save handwriting node').trigger('click')
    const proposal = wrapper.emitted('apply')![0]![0] as { original: { ink: { strokes: unknown[] } } }
    expect(proposal.original.ink.strokes).toHaveLength(2)
  } finally { wrapper.unmount() }
})

it('maps actual pointer coordinates into the page and does not save cancelled ink',async()=>{
  const { wrapper, pointer } = drawingPanel()
  pointer('pointerdown',1,20,30);pointer('pointermove',1,40,50);pointer('pointerup',1,40,50)
  pointer('pointerdown',2,100,100);pointer('pointercancel',2,120,120);pointer('pointerup',2,120,120)
  await button(wrapper,'Save handwriting node').trigger('click')
  const proposal=wrapper.emitted('apply')![0]![0] as any
  expect(proposal.original.ink.strokes).toHaveLength(1)
  expect(proposal.original.ink.strokes[0].points[0]).toEqual({x:20,y:20,pressure:.6})
  wrapper.unmount()
})
