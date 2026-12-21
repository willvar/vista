<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { inlineMessageBytes } from '@vista/client'
import { quoteHintBytes, type QuoteHint, type QuotedText } from './state/quotedReply'

const props = defineProps<{ root: HTMLElement | null; sessionId: string; disabled: boolean }>()
const emit = defineEmits<{ quote: [quote: QuotedText] }>()
const { t } = useI18n({ useScope: 'global' })
const selection = ref<{ quote: QuotedText; source: HTMLElement; sessionId: string; left: number; top: number; frame?: true } | null>(null)
const popover = ref<HTMLElement>()
let timer = 0
let pendingUpdate: (() => void) | undefined
let selecting = false
let selectionChanged = false

function selectedSource(node: Node | null) {
  return (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-quote-role]')
}
function adjacentHint(source: HTMLElement, range: Range, side: QuoteHint['side']): QuoteHint | undefined {
  const before = side === 'before'
  const point = before ? range.startContainer : range.endContainer
  const offset = before ? range.startOffset : range.endOffset
  if (!source.contains(point)) return
  const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT)
  const limit = quoteHintBytes + 2 // Keep enough code units for a clipped Unicode character.
  let cursor: Node = point
  let text = ''
  const bodyText = (node: Text) => !node.parentElement?.closest('button,[hidden],[aria-hidden="true"],[inert],.message-file')
  if (point instanceof Text) {
    if (bodyText(point)) text = before ? point.data.slice(Math.max(0, offset - limit), offset) : point.data.slice(offset, offset + limit)
  } else if (before && offset < point.childNodes.length) {
    cursor = point.childNodes[offset]!
  } else if (before || offset > 0) {
    // Place the walker just after the element contents preceding the boundary.
    cursor = before ? point : point.childNodes[offset - 1]!
    while (cursor.lastChild) cursor = cursor.lastChild
    if (before && cursor instanceof Text && bodyText(cursor)) text = cursor.data.slice(-limit)
  }
  walker.currentNode = cursor
  // The renderer does not accept raw HTML. Walk only the nearby body text,
  // excluding generated controls, rather than copying or searching the reply.
  for (let i = 0; i < 64 && text.length < limit; i++) {
    const node = (before ? walker.previousNode() : walker.nextNode()) as Text | null
    if (!node) break
    if (!bodyText(node)) continue
    const room = limit - text.length
    text = before ? node.data.slice(-room) + text : text + node.data.slice(0, room)
  }
  const lines = text.trim().split(/\r\n?|\n/)
  const line = (before ? lines.at(-1)! : lines[0]!).trim().replace(/^\p{Surrogate}|\p{Surrogate}$/gu, '')
  if (!line) return
  const chars = [...line]
  if (before) chars.reverse()
  const encoder = new TextEncoder()
  let bytes = 0
  let cue = ''
  for (const char of chars) {
    bytes += encoder.encode(char).length
    if (bytes > quoteHintBytes) break
    cue = before ? char + cue : cue + char
  }
  return cue.trim() ? { side, text: cue.trim() } : undefined
}

function messageQuote(source: HTMLElement, role: QuotedText['role'], text: string): QuotedText {
  const row = source.closest<HTMLElement>('[data-display-key]')
  const key = row?.dataset.displayKey
  const sequence = Number(row?.dataset.timelineSequence)
  const createdAt = row?.querySelector('time')?.dateTime
  return { text, role,
    ...(key && sequence > 0 && createdAt ? { source: { key, sequence, createdAt: new Date(createdAt).toISOString() } } : {}) }
}
function readSelection(): { selected: Selection; source: HTMLElement; quote: QuotedText } | null {
  const selected = window.getSelection()
  const source = selectedSource(selected?.anchorNode || null)
  if (props.disabled || !props.root || !selected || selected.isCollapsed || selected.rangeCount !== 1
    || !source || !props.root.contains(source) || source !== selectedSource(selected.focusNode)) return null
  const role = source.dataset.quoteRole
  const text = selected.toString()
  if (!text.trim() || role !== 'user' && role !== 'assistant') return null
  return { selected, source, quote: messageQuote(source, role, text) }
}
function updateSelection() {
  const current = readSelection()
  if (!current || !props.root || selecting) return
  const { selected, source, quote } = current
  const viewport = window.visualViewport
  const top = viewport?.offsetTop || 0
  const bottom = top + (viewport?.height || window.innerHeight)
  const bounds = props.root.getBoundingClientRect()
  const range = selected.getRangeAt(0)
  const rect = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0
    && rect.bottom > Math.max(top, bounds.top) && rect.top < Math.min(bottom, bounds.bottom)).at(-1)
  if (!rect) { selection.value = null; return }
  const below = window.matchMedia('(pointer: coarse)').matches || rect.top - 44 < Math.max(top, bounds.top)
  const hint = adjacentHint(source, range, 'before') ?? adjacentHint(source, range, 'after')
  selection.value = {
    quote: hint ? { ...quote, hint } : quote, source, sessionId: props.sessionId,
    left: Math.max(8, Math.min(rect.left, document.documentElement.clientWidth - 160)),
    top: Math.max(top + 8, Math.min(below ? rect.bottom + 8 : rect.top - 44, bottom - 44)),
  }
}
function hideAction() {
  window.clearTimeout(timer)
  timer = 0
  pendingUpdate = undefined
  selection.value = null
}
function delayAction(update: () => void) {
  window.clearTimeout(timer)
  pendingUpdate = update
  timer = window.setTimeout(() => {
    timer = 0
    pendingUpdate = undefined
    update()
  }, 350)
}
function scheduleUpdate() {
  hideAction()
  if (selecting) { selectionChanged = true; return }
  if (readSelection()) delayAction(updateSelection)
}
type FrameRect = [number, number, number, number]
function readFrameRect(value: unknown): FrameRect | undefined {
  if (!Array.isArray(value) || value.length !== 4) return
  const [left, top, right, bottom] = value
  if ([left, top, right, bottom].every(Number.isFinite) && right > left && bottom > top) {
    return [left, top, right, bottom]
  }
}
function receiveFrameSelection(event: MessageEvent) {
  if (event.origin !== 'null' || event.data?.kind !== 'vista-html-reply-selection' || props.disabled) return
  const frame = document.activeElement
  if (!(frame instanceof HTMLIFrameElement) || !frame.matches('iframe.message-html-frame[data-quote-ready]')
      || !props.root?.contains(frame) || event.source !== frame.contentWindow) return
  hideAction()
  const text = event.data.text
  if (typeof text !== 'string' || text.length > inlineMessageBytes || !text.trim()
      || new TextEncoder().encode(text).byteLength > inlineMessageBytes) return
  const rect = readFrameRect(event.data.rect)
  const extent = readFrameRect(event.data.extent)
  if (!rect) return
  const quote = messageQuote(frame, 'assistant', text)
  if (!quote.source) return
  const sessionId = props.sessionId
  // The iframe supplies only candidate text and frame-local coordinates.
  // Vista owns the source, viewport bounds and draft confirmation.
  delayAction(() => {
    if (props.disabled || props.sessionId !== sessionId || document.activeElement !== frame || !props.root?.contains(frame)) return
    if (!frame.clientWidth || !frame.clientHeight) return
    const viewport = window.visualViewport
    const bounds = props.root.getBoundingClientRect()
    const left = viewport?.offsetLeft || 0
    const top = viewport?.offsetTop || 0
    const right = left + (viewport?.width || document.documentElement.clientWidth)
    const bottom = top + (viewport?.height || window.innerHeight)
    const frameRect = frame.getBoundingClientRect()
    const scaleX = frameRect.width / frame.clientWidth, scaleY = frameRect.height / frame.clientHeight
    // The selection must touch the visible message list; the quote action
    // itself can use the surrounding visible viewport.
    const clip = ([x1, y1, x2, y2]: FrameRect) => {
      const x = Math.max(left, bounds.left, frameRect.left + Math.max(0, x1) * scaleX)
      const y = Math.max(top, bounds.top, frameRect.top + Math.max(0, y1) * scaleY)
      const endX = Math.min(right, bounds.right, frameRect.left + Math.min(frame.clientWidth, x2) * scaleX)
      const endY = Math.min(bottom, bounds.bottom, frameRect.top + Math.min(frame.clientHeight, y2) * scaleY)
      if (endX > x && endY > y) return { left: x, top: y, right: endX, bottom: endY }
    }
    const endpoint = clip(rect)
    const visible = endpoint ?? (extent && clip(extent))
    if (!visible) return
    // A long selection can end off-screen. Use the nearest visible edge
    // without discarding its text or using a point outside the iframe.
    const anchorLeft = endpoint?.left ?? Math.max(visible.left, Math.min(frameRect.left + rect[0] * scaleX, visible.right))
    const anchorTop = endpoint?.top ?? Math.max(visible.top, Math.min(frameRect.top + rect[1] * scaleY, visible.bottom))
    const anchorBottom = endpoint?.bottom ?? anchorTop
    selection.value = { quote, source: frame, sessionId, frame: true, left: anchorLeft, top: anchorBottom + 8 }
    const pending = selection.value
    void nextTick(() => {
      if (selection.value !== pending || !popover.value) return
      const { offsetWidth: width, offsetHeight: height } = popover.value
      if (width + 16 > right - left || height + 16 > bottom - top) { hideAction(); return }
      const above = anchorTop - 8 - height, below = anchorBottom + 8
      const fitsAbove = above >= top + 8, fitsBelow = below + height <= bottom - 8
      const placeBelow = fitsBelow ? !fitsAbove || window.matchMedia('(pointer: coarse)').matches
        : !fitsAbove && bottom - anchorBottom >= anchorTop - top
      pending.left = Math.max(left + 8, Math.min(anchorLeft, right - width - 8))
      pending.top = Math.max(top + 8, Math.min(placeBelow ? below : above, bottom - height - 8))
    })
  })
}
function scrollSelection() {
  // Selecting text can scroll it into view before the action is ready.
  if (pendingUpdate) delayAction(pendingUpdate)
  else hideAction()
}
function startSelection() {
  selecting = true
  selectionChanged = false
  hideAction()
}
function finishSelection() {
  selecting = false
  if (selectionChanged) scheduleUpdate()
  selectionChanged = false
}
function resetSelection() {
  selecting = false
  selectionChanged = false
  hideAction()
}
function quoteSelection(event: MouseEvent) {
  const current = selection.value
  if (!current || props.disabled || current.sessionId !== props.sessionId || !props.root?.contains(current.source)
      || (current.frame && !event.isTrusted)) return
  emit('quote', current.quote)
  hideAction()
  window.getSelection()?.removeAllRanges()
  if (current.frame && current.source instanceof HTMLIFrameElement) {
    // The opaque document owns its selection. This command carries no text.
    current.source.contentWindow?.postMessage({ kind: 'vista-html-reply-clear-selection' }, '*')
    current.source.blur()
  }
}
function dismiss(event: KeyboardEvent) {
  if (event.key !== 'Escape' || !selection.value && !timer) return
  event.preventDefault()
  event.stopImmediatePropagation()
  resetSelection()
  window.getSelection()?.removeAllRanges()
}
watch(() => [props.root, props.sessionId, props.disabled], resetSelection)
onMounted(() => {
  document.addEventListener('selectionchange', scheduleUpdate)
  document.addEventListener('pointerdown', startSelection)
  document.addEventListener('pointerup', finishSelection)
  document.addEventListener('pointercancel', finishSelection)
  document.addEventListener('copy', hideAction)
  document.addEventListener('wheel', hideAction, { capture: true, passive: true })
  document.addEventListener('touchmove', hideAction, { capture: true, passive: true })
  document.addEventListener('scroll', scrollSelection, true)
  document.addEventListener('keydown', dismiss, true)
  window.addEventListener('blur', resetSelection)
  window.addEventListener('message', receiveFrameSelection)
  window.addEventListener('resize', hideAction)
  window.visualViewport?.addEventListener('resize', hideAction)
  window.visualViewport?.addEventListener('scroll', hideAction)
})
onUnmounted(() => {
  hideAction()
  document.removeEventListener('selectionchange', scheduleUpdate)
  document.removeEventListener('pointerdown', startSelection)
  document.removeEventListener('pointerup', finishSelection)
  document.removeEventListener('pointercancel', finishSelection)
  document.removeEventListener('copy', hideAction)
  document.removeEventListener('wheel', hideAction, true)
  document.removeEventListener('touchmove', hideAction, true)
  document.removeEventListener('scroll', scrollSelection, true)
  document.removeEventListener('keydown', dismiss, true)
  window.removeEventListener('blur', resetSelection)
  window.removeEventListener('message', receiveFrameSelection)
  window.removeEventListener('resize', hideAction)
  window.visualViewport?.removeEventListener('resize', hideAction)
  window.visualViewport?.removeEventListener('scroll', hideAction)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="quote-action">
      <div v-if="selection" ref="popover" class="message-quote-popover"
        :style="{ left: `${selection.left}px`, top: `${selection.top}px` }" @pointerdown.stop @pointerup.stop>
        <button type="button" class="message-quote-action" @pointerdown.stop.prevent @pointerup.stop @click="quoteSelection">
          <span class="quote-mark" aria-hidden="true">“</span>{{ t('quoteSelection') }}
        </button>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.message-quote-popover{position:fixed;z-index:900}
.message-quote-action{display:flex;align-items:center;gap:7px;height:36px;padding:0 12px;border:1px solid var(--accent);border-radius:9px;background:var(--accent);color:var(--accent-text);box-shadow:0 4px 16px #0002;font:inherit;font-size:14px;white-space:nowrap;cursor:pointer;touch-action:manipulation}
.message-quote-action:hover{filter:brightness(1.08)}
.message-quote-action:focus-visible{outline:var(--focus-outline, 2px solid var(--accent));outline-offset:3px}
.quote-mark{height:24px;font-family:Georgia,serif;font-size:32px;line-height:1}
@media(prefers-reduced-motion:no-preference){
  .quote-action-enter-active{transition:opacity .14s ease-out,transform .14s ease-out}
  .quote-action-enter-from{opacity:0;transform:translateY(4px)}
}
</style>
