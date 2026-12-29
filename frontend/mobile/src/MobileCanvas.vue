<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { CanvasModel, nodeBounds, type CanvasNode, type CanvasEdge } from '../../src/features/editor/canvasModel'
import { CanvasGeometry, intersects } from '../../src/features/editor/canvasGeometry'
import CanvasScene from '../../src/features/editor/CanvasScene.vue'
import CanvasInspector from '../../src/features/editor/CanvasInspector.vue'
import CanvasProperties from '../../src/features/editor/CanvasProperties.vue'
import CanvasToolbar from '../../src/features/editor/CanvasToolbar.vue'
import { resolveCanvasFile } from '../../src/services/workspaceDocuments'
import { CanvasGestures, type CanvasGestureTarget } from './canvasGestures'
import { canvasText } from './canvasLocale'
import { applyTextareaEdit, textareaDisplay } from './canvasTextarea'
import MobileHandwritingAi from './MobileHandwritingAi.vue'
import { mobileRequest } from './native'
import { requireLinkTarget } from './noteSession'
import type { NoteDocument } from './types'
import { emptyHandwriting, handwritingOf, type Handwriting } from '../../src/features/editor/handwriting'
import { applyHandwritingProposal, type HandwritingProposal } from '../../src/features/editor/handwritingActions'
import { canvasImagePath, createCanvasImages } from './canvasImages'
import type { Language } from './locale'

const props = defineProps<{ modelValue: string; language: Language; readOnly?: boolean; imageImportBlocked?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [source: string]; error: [code: string]; compositionStart: []; compositionEnd: []; link: [href: string]; image: []; markdown: [text:string]; validation: [pending: boolean] }>()
interface HandwritingEdit { id?: string; source: string; ink: Handwriting; text: string }
const handwriting = ref<HandwritingEdit & {
  key: symbol
  events: { close: () => void; apply: (proposal: HandwritingProposal) => void }
}>()
const handwritingPanel = ref<InstanceType<typeof MobileHandwritingAi>>()

function closeHandwriting() {
  // The selected ID can stay the same even when the text and ink change.
  // Retire the old fields before the inspector accepts input again.
  if (panel.value) retireProperties()
  handwriting.value = undefined
}

function showHandwriting(edit: HandwritingEdit) {
  // A close and reopen can share a render. Bind both events to this opening.
  const key = Symbol()
  handwriting.value = {
    ...edit, key,
    events: {
      close() { if (!disposed && handwriting.value?.key === key) closeHandwriting() },
      apply(proposal: HandwritingProposal) { if (!disposed && handwriting.value?.key === key) applyHandwriting(proposal) },
    },
  }
}

let handwritingRead: symbol | undefined
async function openHandwriting(node?: CanvasNode) {
  if (!model || !canInsertImage() || props.readOnly || props.modelValue !== model.source) return
  if (node && geometry?.nodes.get(node.id) !== node) return
  cancel()
  closeToolbar()
  node = node ?? activeNode.value
  const source = model.source
  if (node?.type === 'file' && /\.md$/i.test(node.file ?? '')) {
    // Undo or reselecting the same file can restore identical bytes and IDs.
    // Only the latest uninterrupted request may open the panel or show an error.
    const request = Symbol(), path = node.file!
    handwritingRead = request
    const current = () => handwritingRead === request && canInsertImage() && !props.readOnly
      && model?.source === source && props.modelValue === source && activeNode.value === node
    try {
      const doc = await mobileRequest<NoteDocument>({ kind: 'read_path', path })
      if (!current()) return
      requireLinkTarget(doc, path)
      if (doc.content.length > 32000) throw Error('HANDWRITING_NOTE_TOO_LARGE')
      localError.value = ''
      showHandwriting({ source, ink: emptyHandwriting('text'), text: doc.content })
    } catch {
      if (current()) localError.value = copy.value.invalidValue
    } finally {
      if (handwritingRead === request) handwritingRead = undefined
    }
    return
  }
  const text = node?.type === 'text' ? node.text ?? '' : ''
  showHandwriting({ id: node?.type === 'text' ? node.id : undefined, source, ink: handwritingOf(node) ?? emptyHandwriting(text ? 'text' : 'ink'), text })
}
function applyHandwriting(proposal: HandwritingProposal) {
  const state = handwriting.value
  if (!model || !gestures || !state || props.modelValue !== state.source) return
  let result: ReturnType<typeof applyHandwritingProposal> | undefined
  guarded(() => {
    const point = gestures!.world({ x: dimensions.value.width / 2 - 240, y: dimensions.value.height / 2 - 180 })
    result = applyHandwritingProposal(model!, state.source, state.id, point, proposal)
  }, 'handwriting')
  if (!result) return
  closeHandwriting()
  edgeId.value = ''
  selected.value = result.id ? [result.id] : []
  if (result.markdown) emit('markdown', result.markdown)
}
const scene = ref<InstanceType<typeof CanvasScene>>()
const host = computed(() => scene.value?.element), revision = ref(0), selected = ref<string[]>([]), edgeId = ref('')
const multi = ref(false), connecting = ref(false), connectFrom = ref(''), panel = ref(false), localError = ref('')
const addType = ref<'file' | 'link' | null>(null), addValue = ref(''), clipboard = ref('')
const referenceForm = ref<HTMLFormElement>()
const referenceSequence = ref(0)
const repairOpen = ref(false), repairValue = ref(props.modelValue), invalid = ref(false)
const repairText = computed(() => textareaDisplay(repairValue.value))
const repairPanel = ref<HTMLElement>(), repairComposition = ref<string>()
const repairSequence = ref(0)
const copy = computed(() => canvasText(props.language))
// Focus can move to another field before the first IME sends its final event.
const composingControls = new Set<EventTarget>()
const propertyPreviews = ref(new Map<string, string>())
const rawFields = ref<Record<string, string>>(Object.create(null)), invalidFields = ref(new Set<string>())
const feedback = computed(() => localError.value || invalidFields.value.size ? copy.value.invalidValue : '')
let model: CanvasModel | undefined, gestures: CanvasGestures | undefined, geometry: CanvasGeometry | undefined
const composing = ref(false), toolsMenu = ref<InstanceType<typeof CanvasToolbar>>()
const propertyEditPending = computed(() => composing.value || invalidFields.value.size > 0 || Boolean(handwriting.value))
let batch = '', disposed = false
// Only the single selected node can remain the source of a two-tap connection.
watch(selected, ids => {
  if (ids.length !== 1 || ids[0] !== connectFrom.value) connectFrom.value = ''
}, { flush: 'sync' })
const connectionTapSlop = 8
let connectionTap: { pointerId: number; nodeId: string; clientX: number; clientY: number } | undefined
const dimensions = ref({ width: 390, height: 500 })
const compactTools = computed(() => dimensions.value.width <= 640), toolbarOpen = ref(false)
const toolbarId = `canvas-tools-${crypto.randomUUID()}`
const toolbarArea = ref<HTMLElement>(), toolbarTrigger = ref<HTMLButtonElement>()
function closeToolbar(restoreFocus = false) {
  if (!toolbarOpen.value) return false
  toolsMenu.value?.closeMenu(); toolbarOpen.value = false
  if (restoreFocus) void nextTick(() => toolbarTrigger.value?.focus())
  return true
}
async function toggleToolbar() {
  if (composing.value) return
  if (closeToolbar()) return
  toolbarOpen.value = true
  await nextTick(); toolbarArea.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
}
function toolbarOutside(event: PointerEvent) {
  if (!toolbarArea.value?.contains(event.target as Node) && !toolbarTrigger.value?.contains(event.target as Node)) closeToolbar()
}
function toolbarKeys(event: KeyboardEvent) {
  if (event.key !== 'Escape' || composing.value) return
  event.preventDefault(); event.stopPropagation(); closeToolbar(true)
}
watch(compactTools, () => closeToolbar())
const imageCache = createCanvasImages()
function notify() {
  if (!model) return
  handwritingRead = undefined
  geometry = new CanvasGeometry(model.document)
  revision.value++
  emit('update:modelValue', model.source)
}
function commitGesture() {
  // A move or resize keeps the selection. Retire its old inputs before
  // notifying the parent, while Vue may still be showing the previous geometry.
  if (panel.value) retireProperties()
  rawFields.value = Object.create(null)
  notify()
}
function initialize(source: string) {
  try { model = new CanvasModel(source); gestures = new CanvasGestures(model, commitGesture); geometry = new CanvasGeometry(model.document); invalid.value = false; revision.value++ }
  catch { invalid.value = true; model = undefined; gestures = undefined; geometry = undefined }
}
initialize(props.modelValue)
const nodes = computed(() => { revision.value; return model?.document.nodes ?? [] })
const activeNode = computed(() => selected.value.length === 1 ? nodes.value.find(node => node.id === selected.value[0]) : undefined)
const activeEdge = computed(() => { revision.value; return model?.document.edges.find(edge => edge.id === edgeId.value) })
const propertyForm = ref<InstanceType<typeof CanvasProperties>>()
const propertyOwner = computed(() => JSON.stringify([activeNode.value?.id, activeEdge.value?.id]))
// Vue may batch a close and reopen of the same node into one render. Retire
// its controls synchronously so a queued input cannot start a new edit.
const propertyRevision = ref(0), discardRevision = ref(0)
function retireProperties() {
  propertyRevision.value++
  batch = crypto.randomUUID()
}
watch(propertyOwner, () => {
  handwritingRead = undefined
  retireProperties()
  cancelPropertyCompositions()
  rawFields.value = Object.create(null)
  invalidFields.value.clear()
}, { flush: 'sync' })
watch(panel, open => { if (!open) retireProperties() }, { flush: 'sync' })
watch([propertyRevision, () => invalidFields.value.size], () => { discardRevision.value++ }, { flush: 'sync' })

function guardPropertyEvent(event: Event) {
  // The old form can still be mounted before Vue patches the selection. Detached
  // slot controls can also deliver events after the same item has been reopened.
  const form = event.currentTarget as HTMLElement
  if (disposed || handwriting.value || addType.value || !panel.value || form !== propertyForm.value?.$el
    || form.dataset.propertyRevision !== String(propertyRevision.value)) {
    event.stopPropagation()
    return
  }
  if (event.type === 'compositionstart' && !disposed && !props.readOnly) {
    const target = event.target
    // Only controls with a matching compositionend handler can own a preview.
    if (target instanceof HTMLTextAreaElement || (target instanceof HTMLInputElement && target.type === 'text')) {
      composingControls.add(target)
      if (!composing.value) startComposition()
    }
  }
}
function cancelPropertyCompositions() {
  if (!composingControls.size) return
  composingControls.clear()
  propertyPreviews.value.clear()
  finishComposition()
}
watch(() => invalidFields.value.size > 0 || addType.value !== null || Boolean(handwriting.value),
  pending => emit('validation', pending), { immediate: true, flush: 'sync' })
function fieldKey(key: string, edge = false) { return JSON.stringify([edge ? 'edge' : 'node', edge ? activeEdge.value?.id : activeNode.value?.id, key]) }
function multilineSource(key: string) {
  const node = activeNode.value
  if (key === 'text' && node?.type === 'text') return node.text ?? ''
  if (key === 'label' && node?.type === 'group') return node.label ?? ''
}
function fieldValue(key: string, edge = false) {
  const owner = fieldKey(key, edge)
  const preview = propertyPreviews.value.get(owner)
  if (preview !== undefined) return preview
  const raw = rawFields.value[owner]
  if (raw !== undefined) return raw
  if (edge) return activeEdge.value?.[key] ?? ''
  const source = multilineSource(key)
  return source === undefined ? activeNode.value?.[key] ?? '' : textareaDisplay(source)
}
const nodePropertyValues=computed(()=>Object.fromEntries(['value','label','background','x','y','width','height','color','subpath'].map(key=>[key,fieldValue(key==='value'?activeNode.value?.type==='text'?'text':activeNode.value?.type==='file'?'file':activeNode.value?.type==='link'?'url':'label':key)])))
const edgePropertyValues=computed(()=>Object.fromEntries(['label','fromNode','toNode','fromSide','toSide','fromEnd','toEnd','color'].map(key=>[key,fieldValue(key,true)])))
const nodeFieldKey=(key:string)=>key==='value'?activeNode.value?.type==='text'?'text':activeNode.value?.type==='file'?'file':activeNode.value?.type==='link'?'url':'label':key
function propertyInput(key:string,event:Event,edge=false){field(event,edge?key:nodeFieldKey(key),edge,['x','y','width','height'].includes(key))}
function propertyEnd(key:string,event:CompositionEvent,edge=false){endComposition(event,edge?key:nodeFieldKey(key),edge)}
function locateNode(id: string) {
  const node = keyboardSelect(id)
  if (!node || !gestures) return
  const zoom = Math.min(1.5, view.value.zoom)
  gestures.viewport = {
    zoom, x: dimensions.value.width / 2 - (node.x + node.width / 2) * zoom,
    y: dimensions.value.height / 2 - (node.y + node.height / 2) * zoom,
  }
  revision.value++
}
function discardFields(event?: MouseEvent) {
  if (disposed || props.readOnly || composing.value) return
  if (event && (event.currentTarget as HTMLElement).dataset.review !== String(discardRevision.value)) return
  retireProperties()
  rawFields.value = Object.create(null)
  invalidFields.value.clear()
  localError.value = ''
}
const view = computed(() => { revision.value; return gestures?.viewport ?? { x: 0, y: 0, zoom: 1 } })
const bounds = computed(() => ({ left: -view.value.x / view.value.zoom - 80, top: -view.value.y / view.value.zoom - 80,
  right: (dimensions.value.width - view.value.x) / view.value.zoom + 80, bottom: (dimensions.value.height - view.value.y) / view.value.zoom + 80 }))
const visibleNodes = computed(() => { revision.value; return nodes.value.map(node => gestures?.preview.get(node.id) ?? node)
  .filter(node => intersects({ left: node.x, right: node.x + node.width, top: node.y, bottom: node.y + node.height }, bounds.value)) })
watch(() => visibleNodes.value.flatMap(node => [node.type === 'file' ? node.file ?? '' : '', node.background ?? '']).filter(value => canvasImagePath(value)).sort().join('\n'), value => imageCache.bind(value ? value.split('\n') : []), { immediate: true })
const scenePreviews = computed(() => Object.fromEntries(nodes.value.flatMap(node => [node.file, node.background]).filter((path): path is string => typeof path === 'string').map(path => {
  const key = canvasImagePath(path), image = key ? imageCache.items[key] : undefined
  return [path, { url: image?.url, text: image?.error === 'limit' ? copy.value.imageLimit : image?.url ? undefined : copy.value.imageUnavailable }]
})))
function imageError(path: string) { const key = canvasImagePath(path); if (key) imageCache.failed(key) }
function requestOpen(node: CanvasNode) {
  if (disposed || props.readOnly || propertyEditPending.value || addType.value) return
  const live = nodes.value.find(item => item.id === node.id)
  if (!live || live.type !== node.type) return
  if (live.type === 'link' && live.url && live.url === node.url) emit('link', live.url)
  else if (live.type === 'file' && live.file === node.file && resolveCanvasFile(live.file)) emit('link', live.file!)
}
const sceneOrder = computed(() => new Map(nodes.value.map((node,index) => [node.id,index])))
const sceneNodeLookup = computed(() => { revision.value; return geometry?.nodes })
function selectEdge(id: string) {
  if (disposed || props.readOnly || propertyEditPending.value || addType.value || !geometry?.edges.has(id)) return
  if (gestures?.pointers.size) cancel()
  edgeId.value = id
  selected.value = []
}
const edges = computed(() => { revision.value; return geometry?.project(gestures?.preview ?? new Map()).filter(item => item.geometry && intersects(item.geometry.bounds, bounds.value)) ?? [] })
const hasSelection = computed(() => Boolean(selected.value.length || activeEdge.value))
const title = (node: CanvasNode) => node.type === 'text' ? node.text ?? '' : node.type === 'file' ? node.file ?? '' : node.type === 'link' ? node.url ?? '' : node.label ?? ''
function guarded(action: () => unknown, operation?: 'field' | 'handwriting' | CanvasNode['type']) {
  if (addType.value && addType.value !== operation) return false
  const fieldInput = operation === 'field'
  if (!model || props.readOnly || disposed || (handwriting.value && operation !== 'handwriting')) return false
  if (!fieldInput && (composing.value || invalidFields.value.size)) return false
  // A toolbar edit can replace the selection while the first finger is still down.
  // Never commit that older preview on top of the new edit or its undo history.
  if (gestures?.pointers.size) cancel()
  localError.value = ''
  try { const before = model.source; action(); if (model.source !== before) { if (!fieldInput) rawFields.value = Object.create(null); notify() }; toolsMenu.value?.closeMenu(); closeToolbar(); return true }
  catch { localError.value = copy.value.invalidValue; return false }
}
function point(event: PointerEvent) { const box = host.value!.getBoundingClientRect(); return { x: event.clientX - box.left, y: event.clientY - box.top } }
function capturePointer(event: PointerEvent) {
  event.preventDefault()
  const viewport = host.value
  if (!viewport) return cancel()
  // A pointer may already be gone, or the WebView may silently decline capture.
  // Don't leave a partial pinch or drag waiting for an up that may never arrive.
  try {
    if (typeof viewport.setPointerCapture === 'function') {
      viewport.setPointerCapture(event.pointerId)
      if (viewport.hasPointerCapture?.(event.pointerId) === false) return cancel()
    }
  } catch { return cancel() }
  revision.value++
}
function down(event: PointerEvent) {
  if (disposed || !gestures || !host.value || event.button > 0 || propertyEditPending.value || addType.value) return
  // The scene can still show a deleted item until Vue patches the DOM. A stale
  // press must never acquire a pointer, even as the second finger of a pinch.
  const target = event.target
  if (!(target instanceof Element) || !host.value.contains(target)) return
  const nodeId = target.closest<HTMLElement>('[data-node]')?.dataset.node
  const edge = target.closest<SVGElement>('[data-edge]')?.dataset.edge
  if ((nodeId && !geometry?.nodes.has(nodeId)) || (edge && !geometry?.edges.has(edge))) return
  handwritingRead = undefined
  if (gestures.pointers.size) {
    if (gestures.down(event.pointerId, point(event), { kind: 'pan' })) {
      connectionTap = undefined
      capturePointer(event)
    }
    return
  }
  let action: CanvasGestureTarget = { kind: 'pan' }
  if (!props.readOnly && edge) { selectEdge(edge); panel.value = false; return }
  if (!props.readOnly && nodeId && !connecting.value) {
    if (multi.value) { selected.value = selected.value.includes(nodeId) ? selected.value.filter(id => id !== nodeId) : [...selected.value, nodeId]; edgeId.value = ''; return }
    if (!selected.value.includes(nodeId)) { selected.value = [nodeId]; batch = crypto.randomUUID() }
    edgeId.value = ''
    action = target.closest('[data-resize]') ? { kind: 'resize', id: nodeId } : { kind: 'move', ids: [...selected.value] }
  } else if (!nodeId) { selected.value = []; edgeId.value = ''; panel.value = false }
  if (gestures.down(event.pointerId, point(event), action)) {
    if (!props.readOnly && nodeId && connecting.value) {
      connectionTap = { pointerId: event.pointerId, nodeId, clientX: event.clientX, clientY: event.clientY }
    }
    capturePointer(event)
  }
}
function withinConnectionTap(event: PointerEvent) {
  const tap = connectionTap
  return tap?.pointerId === event.pointerId
    && Math.hypot(event.clientX - tap.clientX, event.clientY - tap.clientY) <= connectionTapSlop
}
function move(event: PointerEvent) {
  if (!gestures?.pointers.has(event.pointerId)) return
  event.preventDefault()
  if (withinConnectionTap(event)) return
  connectionTap = undefined
  gestures.move(event.pointerId, point(event))
  revision.value++
}
function up(event: PointerEvent) {
  if (!gestures?.pointers.has(event.pointerId)) return
  const endpoint = withinConnectionTap(event) ? connectionTap?.nodeId : undefined
  connectionTap = undefined
  try { gestures.up(event.pointerId) } catch { localError.value = copy.value.invalidValue }
  try { host.value?.releasePointerCapture?.(event.pointerId) }
  catch { /* An implicit release must not interrupt a completed edit or endpoint tap. */ }
  revision.value++
  if (endpoint && connecting.value && !props.readOnly && !composing.value && !invalidFields.value.size) {
    if (!connectFrom.value) {
      edgeId.value = ''
      selected.value = [endpoint]
      connectFrom.value = endpoint
    } else {
      guarded(() => model!.connect(connectFrom.value, endpoint))
      connectFrom.value = ''
      connecting.value = false
    }
  }
}
function cancel() {
  handwritingRead = undefined
  connectionTap = undefined
  gestures?.cancel()
  revision.value++
}
function interruptPointer(event: PointerEvent) {
  if (!gestures?.pointers.has(event.pointerId)) return
  // A child losing implicit capture can bubble this event to the viewport
  // just as the viewport takes over the same pointer.
  if (event.type === 'lostpointercapture') {
    try { if (host.value?.hasPointerCapture?.(event.pointerId)) return }
    catch { /* Treat an unavailable capture owner as lost. */ }
  }
  cancel()
}
function fit() {
  if (!gestures) return
  closeToolbar()
  cancel(); const box = nodeBounds(nodes.value), width = dimensions.value.width, height = dimensions.value.height
  const zoom = Math.max(0.15, Math.min(1.5, (width - 48) / Math.max(1, box.width), (height - 48) / Math.max(1, box.height)))
  gestures.viewport = { zoom, x: (width - box.width * zoom) / 2 - box.x * zoom, y: (height - box.height * zoom) / 2 - box.y * zoom }; revision.value++
}
function add(type: CanvasNode['type'], value = '') {
  if (!gestures) return
  const position = gestures.world({ x: dimensions.value.width / 2 - 100, y: dimensions.value.height / 2 - 60 })
  return guarded(() => {
    const id = model!.add(type, position.x, position.y, value)
    selected.value = [id]; edgeId.value = ''; panel.value = true; batch = crypto.randomUUID()
  }, type)
}
function addReference(type: 'file' | 'link') {
  if (disposed || props.readOnly || propertyEditPending.value || addType.value) return
  cancel()
  referenceSequence.value++
  addType.value = type
  localError.value = ''
  toolsMenu.value?.closeMenu()
  closeToolbar()
}
// Stop events from a detached form before v-model or the composition handlers see them.
function guardReferenceEvent(event: Event) {
  if (!disposed && !props.readOnly && addType.value && event.currentTarget === referenceForm.value) {
    if (composing.value || !(event instanceof InputEvent) || !event.isComposing) return
    // An orphaned preview must not reach v-model as an ordinary edit.
    if (event.target instanceof HTMLInputElement) event.target.value = addValue.value
  }
  event.preventDefault()
  event.stopImmediatePropagation()
}
function settleReferenceInput() {
  // Vue commits v-model on change when compositionend is missing. Blur
  // alone leaves the last confirmed value intact. Retire either control
  // so a delayed compositionend cannot finish the next edit.
  if (composing.value) interruptReference()
}
function interruptReference() {
  if (!addType.value) return
  // Keep the confirmed v-model value. Invalidate the old form before the
  // next render so a late IME event or submit can't commit its preview.
  referenceForm.value = undefined
  referenceSequence.value++
  if (composing.value) finishComposition()
}
function closeReference() {
  if (composing.value) return
  referenceForm.value = undefined
  addValue.value = ''
  localError.value = ''
  addType.value = null
}
function confirmReference() {
  if (addType.value && addValue.value && add(addType.value, addValue.value)) closeReference()
}
function property() {
  if (propertyEditPending.value || addType.value) return
  cancel()
  closeToolbar()
  panel.value = !panel.value
  batch = crypto.randomUUID()
}
function closeProperties() {
  if (propertyEditPending.value || addType.value) return
  handwritingRead = undefined
  panel.value = false
}
function keyboardSelect(id: string) {
  const node = geometry?.nodes.get(id)
  // A recovered draft can be inspected while an image receipt still locks edits.
  if (!node || disposed || propertyEditPending.value || addType.value) return
  cancel(); selected.value = [id]; edgeId.value = ''; panel.value = true; batch = crypto.randomUUID()
  return node
}
function nodeField(key: keyof CanvasNode, value: unknown) { const node = activeNode.value; return node ? guarded(() => model!.updateNode(node.id, { [key]: value }, batch), 'field') : false }
function edgeField(key: keyof CanvasEdge, value: unknown) { const edge = activeEdge.value; return edge ? guarded(() => model!.updateEdge(edge.id, { [key]: value }, batch), 'field') : false }
function field(event: Event, key: string, edge = false, numeric = false) {
  const control = event.target as HTMLInputElement | HTMLTextAreaElement
  if (disposed) return
  const previewing = composingControls.has(control)
  if (props.readOnly || (!previewing && event instanceof InputEvent && event.isComposing)) {
    control.value = String(fieldValue(key, edge))
    return
  }
  // A preview started before this edit must not overwrite it on pointer-up.
  if (gestures?.pointers.size || handwritingRead) cancel()
  const raw = control.value, owner = fieldKey(key, edge)
  // Keep the last committed or invalid value available if editing locks during composition.
  if (previewing) { propertyPreviews.value.set(owner, raw); return }
  // Editing an already invalid value can leave the set of invalid fields
  // unchanged. Retire the old discard action before Vue patches the button.
  if (invalidFields.value.has(owner) && rawFields.value[owner] !== raw) discardRevision.value++
  rawFields.value[owner] = raw
  // The textarea shows LF. The model retains the original breaks.
  const source = edge ? undefined : multilineSource(key)
  let value: string | number | undefined = numeric ? Number(raw) : raw || undefined
  if (numeric && (!raw || !Number.isFinite(value))) { invalidFields.value.add(owner); return }
  if (source !== undefined) {
    value = applyTextareaEdit(source, textareaDisplay(source), raw, control.selectionStart ?? raw.length)
    if (value === source) {
      if (invalidFields.value.delete(owner)) localError.value = ''
      return
    }
  } else if (!edge && key === 'label') value = raw
  const accepted = edge ? edgeField(key, value) : nodeField(key, value)
  if (accepted) invalidFields.value.delete(owner); else invalidFields.value.add(owner)
}
function startComposition() {
  if (disposed || props.readOnly) return
  cancel()
  composing.value = true
  emit('compositionStart')
}
function finishComposition() { composing.value = false; emit('compositionEnd') }
function toggleRepair() {
  if (disposed || props.readOnly || composing.value || !invalid.value) return
  // Invalidate the old panel immediately, even if Vue batches close and reopen.
  repairPanel.value = undefined
  if (!repairOpen.value) repairSequence.value++
  repairOpen.value = !repairOpen.value
}
function interruptRepair() {
  if (!repairOpen.value) return
  // A disabled or hidden WebView may never deliver compositionend. Retire its
  // controls synchronously so a delayed final input can't edit the next draft.
  repairPanel.value = undefined
  repairSequence.value++
  repairComposition.value = undefined
  if (composing.value) finishComposition()
}
function guardRepairEvent(event: Event) {
  // A previous textarea can still send input after Back or a successful repair.
  if (!disposed && invalid.value && repairOpen.value && event.currentTarget === repairPanel.value) {
    if (!props.readOnly) return
    if (event.target instanceof HTMLTextAreaElement) event.target.value = repairText.value
  }
  event.preventDefault()
  event.stopPropagation()
}
function repairInput(event: Event) {
  const field = event.target as HTMLTextAreaElement
  if (composing.value) { repairComposition.value = field.value; return }
  const source = applyTextareaEdit(repairValue.value, repairText.value, field.value, field.selectionStart)
  if (source === repairValue.value) return
  repairValue.value = source
  emit('update:modelValue', source)
}
function finishRepairComposition(event: Event) {
  if (!composing.value) return
  repairComposition.value = undefined
  finishComposition()
  repairInput(event)
}
function endComposition(event: CompositionEvent, key: string, edge = false) {
  if (disposed) return
  const control = event.target as HTMLInputElement | HTMLTextAreaElement
  if (!composingControls.delete(control)) {
    control.value = String(fieldValue(key, edge))
    return
  }
  propertyPreviews.value.delete(fieldKey(key, edge))
  field(event, key, edge)
  if (!composingControls.size) finishComposition()
}
function reconcileSelection(canvas: CanvasModel) {
  // A pending pointer-up belongs to the previous document, even if its node survives.
  cancel()
  const ids = new Set(canvas.document.nodes.map(node => node.id))
  selected.value = selected.value.filter(id => ids.has(id))
  if (!ids.has(connectFrom.value)) connectFrom.value = ''
  if (!canvas.document.edges.some(edge => edge.id === edgeId.value)) edgeId.value = ''
  if (!selected.value.length && !edgeId.value) panel.value = false
}
function remove() {
  guarded(() => {
    model!.remove(selected.value, edgeId.value || undefined)
    reconcileSelection(model!)
  })
}
function duplicate() { guarded(() => { selected.value = model!.paste(model!.copy(selected.value)); edgeId.value = '' }) }
function copySelection() { if (model && selected.value.length) clipboard.value = model.copy(selected.value); toolsMenu.value?.closeMenu(); closeToolbar() }
function paste() { if (clipboard.value) guarded(() => { selected.value = model!.paste(clipboard.value); edgeId.value = '' }) }
function undo() {
  if (invalidFields.value.size) { discardFields(); return }
  guarded(() => {
    model!.undo()
    discardFields()
    reconcileSelection(model!)
    panel.value = false
  })
}
function redo() {
  guarded(() => {
    if (model!.redo()) {
      retireProperties()
      reconcileSelection(model!)
    }
  })
}
function openReference() {
  if (activeNode.value) requestOpen(activeNode.value)
}
function applyRepair() {
  if (props.readOnly || composing.value) return
  initialize(repairValue.value)
  if (model) repairOpen.value = false
}
function visibility() {
  if (document.visibilityState !== 'hidden') return
  interruptRepair()
  interruptReference()
  // A final input or change can arrive even after compositionend. Retire
  // the form and its undo batch before flushing, keeping confirmed and invalid fields.
  if (panel.value) retireProperties()
  cancelPropertyCompositions()
  cancel()
  closeToolbar()
}
watch(() => props.readOnly, value => {
  interruptReference()
  if (value) {
    cancel()
    cancelPropertyCompositions()
    if (repairOpen.value && composing.value) {
      repairComposition.value = undefined
      finishComposition()
    }
  } else {
    interruptRepair()
    if (panel.value) retireProperties()
  }
})
watch(() => props.modelValue, source => {
  if (model && source !== model.source) { cancel(); emit('error', 'CANVAS_EDITOR_CONTENT_CHANGED') }
  if (invalid.value && source !== repairValue.value) {
    interruptRepair()
    repairValue.value = source
    initialize(source)
    if (model) repairOpen.value = false
  }
})
// A damaged canvas mounts its viewport only after the user applies a repair.
watch(host, (element, _, onCleanup) => {
  if (!element || typeof ResizeObserver === 'undefined') return
  const observer = new ResizeObserver(entries => {
    if (disposed || element !== host.value) return
    const box = entries.find(entry => entry.target === element)?.contentRect
    if (!box) return
    dimensions.value = { width: box.width, height: box.height }
    cancel()
  })
  observer.observe(element)
  onCleanup(() => observer.disconnect())
}, { flush: 'post' })
onMounted(() => {
  // End interrupted compositions before App flushes the last confirmed text.
  document.addEventListener('visibilitychange', visibility, true)
  window.addEventListener('pointerdown', toolbarOutside)
})
onBeforeUnmount(() => { disposed = true; cancel(); imageCache.dispose(); document.removeEventListener('visibilitychange', visibility, true); window.removeEventListener('pointerdown', toolbarOutside) })

// Recovery locks the canvas. Unfinished fields can still exist outside the draft generation.
function canInsertImage() {
  return Boolean(model && !disposed && !propertyEditPending.value && !addType.value && !repairOpen.value)
}
defineExpose({ undo, redo, cancel, canInsertImage, source: () => model?.source ?? props.modelValue,
  handleBack() {
    if (composing.value || invalidFields.value.size) return true
    if (handwriting.value) { handwritingPanel.value?.close(); return true }
    if (handwritingRead) { handwritingRead = undefined; return true }
    if (gestures?.pointers.size) { cancel(); return true }
    if (addType.value) { if (!addValue.value) closeReference(); return true }
    if (toolsMenu.value?.closeMenu()) return true
    if (closeToolbar(true)) return true
    if (repairOpen.value) { repairOpen.value = false; return true }
    if (panel.value) { panel.value = false; return true }
    if (connecting.value || multi.value) { connecting.value = false; multi.value = false; connectFrom.value = ''; return true }
    return false
  },
  imagePosition() { if (!gestures || props.readOnly || !canInsertImage()) return null; cancel(); const point = gestures.world({ x: dimensions.value.width / 2 - 100, y: dimensions.value.height / 2 - 80 }); return { x: Math.round(point.x), y: Math.round(point.y) } },
  acceptImage(before: string, after: string) {
    if (!model || !canInsertImage() || model.source !== before || props.modelValue !== before) return false
    // A rejected result must leave the active preview and undo history intact.
    try {
      if (!model.acceptSource(after)) return false
    } catch { return false }
    // The same node can stay selected across an insertion. Locked forms
    // already retire on unlock. Editable forms must stop accepting input now.
    if (panel.value && !props.readOnly) retireProperties()
    cancel()
    notify()
    return true
  },
})
</script>

<template>
  <section class="canvas-editor" :aria-label="copy.canvas">
    <template v-if="invalid">
      <p role="alert">{{ copy.invalid }}</p>
      <button class="quiet" :disabled="readOnly || composing" @click="toggleRepair">{{ copy.repair }}</button>
      <div v-if="repairOpen" :key="repairSequence" ref="repairPanel" class="repair"
        @input.capture="guardRepairEvent" @click.capture="guardRepairEvent"
        @compositionstart.capture="guardRepairEvent" @compositionend.capture="guardRepairEvent">
        <textarea :value="repairComposition ?? repairText" :aria-label="copy.repairLabel" :disabled="readOnly"
          @input="repairInput" @compositionstart="startComposition" @compositionend="finishRepairComposition" />
        <button :disabled="readOnly || composing" @click="applyRepair">{{ copy.repairApply }}</button>
      </div>
    </template>
    <template v-else>
      <div v-if="compactTools" :inert="!!handwriting" class="canvas-tools-toggle"><button ref="toolbarTrigger" class="button-secondary" :aria-label="copy.tools" :aria-expanded="toolbarOpen" :aria-controls="toolbarId" :disabled="composing" @click="toggleToolbar">{{ copy.tools }}</button></div>
      <div v-show="!compactTools || toolbarOpen" :id="toolbarId" ref="toolbarArea" :inert="!!handwriting" class="canvas-tools-area" :class="{ 'floating-canvas-tools': compactTools }" role="region" :aria-label="copy.tools" @keydown="toolbarKeys">
      <CanvasToolbar ref="toolsMenu" :language="language" touch :read-only="Boolean(readOnly || composing || addType)" :selection-count="selected.length" :edge-selected="Boolean(edgeId)" :can-undo="Boolean(model?.canUndo)" :can-redo="Boolean(model?.canRedo)" :node-count="nodes.length" :sidebar="panel" :show-inspector="false" :arrange-enabled="false"
        @add-handwriting="openHandwriting()" @add-text="add('text',copy.textName)" @add-file="addReference('file')" @add-link="addReference('link')" @group="add('group',copy.groupName)" @connect="guarded(()=>model!.connect(selected[0]!,selected[1]!))" @undo="undo" @redo="redo" @copy="copySelection" @paste="paste" @remove="remove">
        <template #selection><button class="button-secondary" :disabled="readOnly || propertyEditPending" :aria-pressed="multi" @click="cancel();multi=!multi;connecting=false;connectFrom='';closeToolbar()">{{ copy.select }}</button><button class="button-secondary" :disabled="readOnly || propertyEditPending" :aria-pressed="connecting" @click="cancel();connecting=!connecting;connectFrom='';multi=false;closeToolbar()">{{ copy.connect }}</button><button class="button-secondary" :disabled="!hasSelection || composing" @click="property">{{ copy.properties }}</button><button class="button-secondary" @click="fit">{{ copy.fit }}</button></template>
        <template #tools><button role="menuitem" :disabled="readOnly || imageImportBlocked || !canInsertImage()" @click="cancel();closeToolbar();emit('image')">{{ copy.importImage }}</button><button role="menuitem" :disabled="readOnly || composing || !selected.length" @click="duplicate">{{ copy.duplicate }}</button></template>
      </CanvasToolbar>
      </div>
      <p class="canvas-hint" role="status">{{ connecting ? copy.connectHelp : copy.hint }} <span v-if="hasSelection">{{ copy.selected }}: {{ selected.length || 1 }}</span></p>
      <p v-if="feedback" role="alert">{{ feedback }} <button v-if="invalidFields.size" :key="discardRevision" :data-review="discardRevision" class="quiet" :disabled="readOnly || composing" @click="discardFields">{{ copy.discardFields }}</button></p>
      <CanvasScene ref="scene" :inert="!!handwriting" :nodes="visibleNodes" :node-lookup="sceneNodeLookup" :node-count="nodes.length" :edges="edges" :order="sceneOrder" :pan="{x:view.x,y:view.y}" :zoom="view.zoom" :selected="selected" :selected-edge="edgeId" :previews="scenePreviews" :read-only="Boolean(readOnly)" :label="copy.canvas" :empty-label="copy.empty" touch
        @edit-handwriting="openHandwriting" @pointerdown="down" @pointermove="move" @pointerup="up" @pointercancel="interruptPointer" @lostpointercapture="interruptPointer" @node-pointer="down" @resize-pointer="down" @edge-pointer="down" @locate="keyboardSelect" @open="requestOpen" @select-edge="selectEdge" @image-error="imageError" />
      <MobileHandwritingAi v-if="handwriting" :key="handwriting.key" ref="handwritingPanel" :ink="handwriting.ink" :text="handwriting.text"
        :language="language" :read-only="readOnly || composing" v-on="handwriting.events" />
      <CanvasInspector v-if="panel" :inert="!!handwriting" class="canvas-properties" :nodes="nodes" :edges="model?.document.edges ?? []" :selected="selected" :blocked="propertyEditPending || !!addType" :language="language" touch @close="closeProperties" @locate="locateNode" @select-edge="selectEdge">
        <template #hint>{{ copy.hint }}</template>
        <CanvasProperties ref="propertyForm" :key="propertyRevision" :data-property-revision="propertyRevision"
          @click.capture="guardPropertyEvent" @input.capture="guardPropertyEvent" @change.capture="guardPropertyEvent"
          @compositionstart.capture="guardPropertyEvent" @compositionend.capture="guardPropertyEvent"
          :node="activeNode" :edge="activeEdge" :node-values="nodePropertyValues" :edge-values="edgePropertyValues" :selection-count="selected.length" :read-only="Boolean(readOnly)" :language="language" touch immediate @node-input="propertyInput" @edge-input="(key,event)=>propertyInput(key,event,true)" @node-composition-end="propertyEnd" @edge-composition-end="(key,event)=>propertyEnd(key,event,true)">
          <template #nodeExtra><label v-if="activeNode?.type!=='group'">{{ copy.label }}<input class="input" :aria-label="copy.label" :value="fieldValue('label')" :readonly="readOnly" @input="field($event,'label')" @compositionend="endComposition($event,'label')" /></label><label v-if="activeNode?.type==='group'">{{ copy.background }}<input class="input" :aria-label="copy.background" :value="fieldValue('background')" :readonly="readOnly" @input="field($event,'background')" @compositionend="endComposition($event,'background')" /></label></template>
          <template #nodeActions><button v-if="activeNode?.type==='file'||activeNode?.type==='link'" type="button" class="button-secondary" :disabled="readOnly || composing || Boolean(invalidFields.size)" @click="openReference">{{ copy.openReference }}</button></template>
          <template #edgeExtra><label v-for="key in (['fromNode','toNode'] as const)" :key="key">{{ key==='fromNode'?copy.from:copy.to }}<select class="select" :aria-label="key==='fromNode'?copy.from:copy.to" :value="fieldValue(key,true)" :disabled="readOnly" @change="field($event,key,true)"><option v-for="node in nodes" :key="node.id" :value="node.id">{{ title(node).slice(0,80)||node.id }}</option></select></label></template>
          <template #edgeActions><label>{{ copy.color }}<select class="select" :aria-label="copy.color" :value="fieldValue('color',true)" :disabled="readOnly" @change="field($event,'color',true)"><option value="">{{ copy.noColor }}</option><option v-for="value in ['1','2','3','4','5','6']" :key="value" :value="value">{{ value }}</option><option v-if="activeEdge?.color?.startsWith('#')" :value="activeEdge.color">{{ activeEdge.color }}</option></select></label></template>
        </CanvasProperties>
      </CanvasInspector>
      <div v-if="addType" class="canvas-dialog" role="dialog" aria-modal="true" :aria-label="addType === 'file' ? copy.file : copy.link">
        <form :key="referenceSequence" ref="referenceForm" @submit.prevent="confirmReference"
          @input.capture="guardReferenceEvent" @change.capture="guardReferenceEvent" @blur.capture="guardReferenceEvent"
          @compositionstart.capture="guardReferenceEvent" @compositionend.capture="guardReferenceEvent"
          @click.capture="guardReferenceEvent" @submit.capture="guardReferenceEvent">
          <label>{{ addType === 'file' ? copy.fileValue : copy.urlValue }}
            <input v-model="addValue" autofocus :disabled="readOnly"
              @compositionstart="!composing && startComposition()" @compositionend="composing && finishComposition()"
              @change="settleReferenceInput" @blur="settleReferenceInput" />
          </label>
          <p v-if="addType === 'file'">{{ copy.fileHelp }}</p>
          <p v-if="localError" role="alert">{{ feedback }}</p>
          <div>
            <button type="button" class="quiet" :disabled="readOnly || composing" @click="closeReference">{{ copy.cancel }}</button>
            <button :disabled="readOnly || composing || !addValue">{{ copy.confirm }}</button>
          </div>
        </form>
      </div>
    </template>
  </section>
</template>

<style scoped>
.canvas-tools-toggle{display:flex;justify-content:flex-end;padding:var(--space-xs) var(--space-sm);background:var(--color-surface-primary);border-bottom:1px solid var(--color-border-default)}
.canvas-tools-toggle button{min-width:44px;min-height:44px}
.canvas-tools-area{min-width:0}
.floating-canvas-tools{position:absolute;z-index:13;top:calc(44px + 2 * var(--space-xs));left:4px;right:4px;max-width:640px;max-height:min(60%,420px);overflow:auto;border:1px solid var(--color-border-default);border-radius:var(--radius-md);background:var(--color-surface-primary);box-shadow:var(--shadow-lg)}
.floating-canvas-tools :deep(.canvas-toolbar){border-bottom:0}
.floating-canvas-tools :deep(.canvas-view-tools){width:100%;margin-left:0;justify-content:flex-end}
.floating-canvas-tools :deep(.canvas-tools-menu){width:100%;text-align:right}
.floating-canvas-tools :deep(.canvas-tools-popover){position:static;min-width:0;max-width:100%;width:100%;box-sizing:border-box;text-align:left}
.canvas-editor{position:relative;display:flex;flex:1;min-height:260px;flex-direction:column;overflow:hidden;background:var(--color-background-secondary)}.canvas-menu{position:absolute;z-index:8;top:100%;left:0;display:flex;flex-direction:column;min-width:180px;background:var(--color-surface-primary);border:1px solid var(--color-border-default);border-radius:8px;padding:6px;box-shadow:var(--shadow-md)}.canvas-hint{font-size:12px;padding:4px 10px;margin:0;color:var(--color-text-secondary)}.canvas-connections{position:absolute;width:1px;height:1px;overflow:visible;pointer-events:none}.edge{fill:none;stroke-width:2}.edge.chosen{stroke-width:4}.edge-hit{fill:none;stroke:transparent;pointer-events:stroke}.canvas-connections text{font:14px var(--font-ui-sans);fill:var(--color-text-primary);text-anchor:middle;paint-order:stroke;stroke:var(--color-background-secondary);stroke-width:4px}.resize-handle{position:absolute;right:0;bottom:0;width:30px;height:30px;border:3px solid var(--color-border-focus);border-top:0;border-left:0;border-radius:0 0 8px 0;touch-action:none}.canvas-dialog{position:absolute;inset:0;z-index:15;display:grid;place-items:center;background:var(--color-background-overlay);padding:12px}.canvas-dialog form{width:100%;max-width:420px;box-sizing:border-box;padding:18px;border-radius:10px;background:var(--color-surface-primary)}.canvas-dialog form>div{display:flex;gap:8px;justify-content:flex-end}.repair{display:flex;flex:1;flex-direction:column}.repair textarea{flex:1;min-height:200px;font:14px var(--font-ui-mono);white-space:pre}.canvas-editor>p[role=alert]{padding:6px 12px;color:var(--color-error);font-size:13px;margin:0}
.repair textarea,.canvas-properties input,.canvas-properties select,.canvas-properties textarea,.canvas-dialog input{background:var(--color-surface-primary);color:var(--color-text-primary)}
</style>
