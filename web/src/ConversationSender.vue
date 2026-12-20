<script setup lang="ts">
import { computed, defineAsyncComponent, inject, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { IconPaperclip, IconArrowRight, IconArrowUp } from '@tabler/icons-vue'
import { Button as VButton, Tooltip as VTooltip } from './ui'
import Sender from './ui/Sender.vue'
import type { TextAreaRef as SenderRef } from './ui/types'
import ConversationQuotes from './ConversationQuotes.vue'
import type { QuotedExcerpt } from './state/quotedReply'
import { attachmentSize, nativeAttachmentPath } from './composables/serviceDrafts'
import { useWorkspace } from './composables/useWorkspace'
import { useQuestionComposer } from './composables/useQuestionComposer'
import { useMessageImageRoute } from './composables/useMessageImageRoute'
import { liveEntryTrackerKey, vLiveEnter } from './composables/useLiveEntryMotion'
import type { QuestionAnswer } from '@vista/client'

const QuestionForm = defineAsyncComponent(() => import('./QuestionForm.vue'))
const { t } = useI18n({ useScope: 'global' })
const liveEntry = inject(liveEntryTrackerKey, undefined)
const emit = defineEmits<{ send: []; locateQuote: [quote: QuotedExcerpt] }>()
const { selected, busy, modelsReady, needsProvider, senderDisabled, conversation, route, mobileSessionsOpen, modalQuery, workspacePath, compactHeight } = useWorkspace()
const { draft, quotedTexts, removeQuote, agentWorking, editingMessage, editingHistory, cancelEditMessage, selectedModel,
  addLocalAttachments, attachedImages, attachedPreviewURLs, chooseImages, pasteImages, dropImages, removeImage,
  submitMessage, submitQuestion, cancelExecution, recallLastUserMessage,
  continueAfterCompaction, fillContinueDraft, longMessage, upload, cancelAttachment, draftPhase, retryDraft } = conversation
const sender = ref<SenderRef | null>(null)
const composing = ref(false)
const inputEdited = ref(false)
let finishDraftComposition: (() => void) | undefined
function finishComposition() {
  composing.value = false
  finishDraftComposition?.()
  finishDraftComposition = undefined
}
watch(() => selected.value?.id, () => { finishComposition(); inputEdited.value = false }, { flush: 'sync' })
const questionComposer = useQuestionComposer(() => selected.value, () => {
  const input = sender.value?.input
  return composing.value || !!input && (document.activeElement === input && inputEdited.value
    && !!(draft.value || quotedTexts.value.length || attachedImages.value.length || editingMessage.value)
    || !!input.closest('.sender-card')?.querySelector('.sender-attach')?.contains(document.activeElement))
})
const { pending: pendingQuestion, requestKey: questionKey, answering } = questionComposer
const answerRegion = ref<HTMLElement | null>(null)
const inputViewKey = computed(() => {
  if (senderDisabled.value || mobileSessionsOpen.value) return undefined
  if (route.name === 'home') return 'home'
  if (route.name === 'session' && route.params.id === selected.value?.id) return selected.value?.id
  return undefined
})
const activeInputKey = computed(() => answering.value ? undefined : inputViewKey.value)
let lastInputKey: string | undefined
// History and the model catalog can arrive in either order. Focus when the
// input is actually mounted as well as when the active conversation changes.
watch([activeInputKey, sender, mobileSessionsOpen, workspacePath], async ([id, control, , path], previous) => {
  if (!id || !control) return
  // A dismissal on the same page belongs to the drawer opener. Choosing a
  // different conversation still focuses its composer after it has loaded.
  if (previous[1] === control && (previous[0] === id || previous[2] && previous[3] === path)) return
  await nextTick()
  if (activeInputKey.value === id && sender.value === control && workspacePath.value === path) {
    control.focus({ cursor: lastInputKey === id ? undefined : 'end', preventScroll: true })
    lastInputKey = id
  }
}, { immediate: true, flush: 'post' })
watch([() => selected.value?.id, quotedTexts], async ([id, quotes], previous) => {
  if (!inputViewKey.value || composing.value || previous[0] !== id) return
  const prior = previous[1]
  // Editing text can reformat quote hints without adding or removing a quote.
  if (quotes.length === prior.length && quotes.every((quote, i) => quote.id === prior[i]?.id)) return
  const added = quotes.some(quote => !prior.some(item => item.id === quote.id))
  // Restoring an existing quote draft must not override an explicit answer mode.
  if (added && pendingQuestion.value) questionComposer.showText()
  const inputKey = inputViewKey.value
  await nextTick()
  if (!composing.value && activeInputKey.value === inputKey && quotedTexts.value === quotes) sender.value?.focus({ cursor: 'end', preventScroll: true })
}, { flush: 'post' })
watch(editingMessage, async message => {
  if (!message || !inputViewKey.value) return
  if (pendingQuestion.value) questionComposer.showText()
  const id = inputViewKey.value
  await nextTick()
  if (activeInputKey.value === id) sender.value?.focus({ cursor: 'end', preventScroll: true })
}, { flush: 'post' })
async function showAnswers() {
  if (busy.value || composing.value) return
  const key = questionKey.value, view = inputViewKey.value
  questionComposer.showAnswers()
  await nextTick()
  if (view && view === inputViewKey.value && answering.value && questionKey.value === key) answerRegion.value?.focus({ preventScroll: true })
}
async function answerQuestions(runId: string, answers: QuestionAnswer[], callId?: string) {
  const accepted = await submitQuestion(runId, answers, callId)
  if (accepted) emit('send')
  return accepted
}
const continueCompletion = computed(() => continueAfterCompaction.value && !senderDisabled.value)
const senderPlaceholder = computed(() => t(quotedTexts.value.length ? 'askAboutQuote' : continueCompletion.value ? 'continuePlaceholder' : 'sendMessage'))
const imageInput = ref<HTMLInputElement | null>(null)
const imageInputDisabled = computed(() => busy.value || senderDisabled.value || answering.value)
const imageViewer = useMessageImageRoute()
const imageDropActive = computed(() => !!activeInputKey.value && !!sender.value && !busy.value && imageViewer.current.value === undefined)
const imageDragDepth = ref(0)
const imageDropHint = computed(() => t('dropImagesHere'))
function hasDraggedFiles(event: DragEvent) { return Array.from(event.dataTransfer?.types || []).includes('Files') }
function resetImageDrag() { imageDragDepth.value = 0 }
function enterImageDrag(event: DragEvent) {
  if (!imageDropActive.value || !hasDraggedFiles(event)) return
  event.preventDefault()
  event.stopPropagation()
  imageDragDepth.value++
}
function overImageDrag(event: DragEvent) {
  if (!imageDropActive.value || !hasDraggedFiles(event)) return
  event.preventDefault()
  event.stopPropagation()
  if (event.dataTransfer) event.dataTransfer.dropEffect = imageInputDisabled.value ? 'none' : 'copy'
}
function leaveImageDrag(event: DragEvent) {
  if (hasDraggedFiles(event)) imageDragDepth.value = Math.max(0, imageDragDepth.value - 1)
}
function receiveImageDrop(event: DragEvent) {
  resetImageDrag()
  if (!imageDropActive.value || !hasDraggedFiles(event)) return
  event.preventDefault()
  event.stopPropagation()
  dropImages(event)
}
function receivePathDrop(event: Event) {
  if (!imageDropActive.value || composing.value || !(event instanceof CustomEvent) || !Array.isArray(event.detail)) return
  const paths = event.detail.filter((path: unknown): path is string => typeof path === 'string' && path.startsWith('/'))
  if (!paths.length) return
  addLocalAttachments(paths)
  inputEdited.value = true
}
watch([activeInputKey, imageDropActive], resetImageDrag)
// Both clients render this composer. Listen on its window so sidebar and message
// drops reach it too, without giving settings or hidden composers a drop target.
// Capture handled events before the desktop runtime applies its native drop policy.
const fileDragListeners = { dragenter: enterImageDrag, dragover: overImageDrag,
  dragleave: leaveImageDrag, dragend: resetImageDrag, drop: receiveImageDrop } as const
function pasteMessageImages(event: ClipboardEvent) { if (!answering.value) pasteImages(event) }
function chooseMessageImages(event: Event) {
  const count = attachedImages.value.length
  chooseImages(event)
  if (pendingQuestion.value && attachedImages.value.length > count) questionComposer.showText()
}
const smallViewport = window.matchMedia('(max-width: 830px)')
const touchPointer = window.matchMedia('(pointer: coarse)')
const smallScreen = ref(smallViewport.matches)
const touchFirst = ref(touchPointer.matches)
const senderAutoSize = computed(() => compactHeight.value
  ? { minRows: 1, maxRows: draft.value.trim() ? 4 : 1 }
  : { minRows: 2, maxRows: 8 })
const senderClass = 'composer sender-card'
function updateSenderMedia() {
  smallScreen.value = smallViewport.matches
  touchFirst.value = touchPointer.matches
}
const defaultSendHint = computed(() => editingMessage.value ? t('resendEditedMessage') : agentWorking.value ? t('sendAsSteer') : t('send'))
const sendButtonLabel = computed(() => agentWorking.value && !draft.value.trim() && !attachedImages.value.length ? t('cancelExecution') : t('send'))
const sendButtonText = computed(() => t(agentWorking.value && !draft.value.trim() && !attachedImages.value.length ? 'stopResponse' : busy.value ? 'sendingMessage' : 'send'))
let compositionEndedAt = -Infinity
function trackInput(event: Event) { if (event.target === sender.value?.input) inputEdited.value = true }
function compositionStart(event: CompositionEvent) {
  if (event.target !== sender.value?.input || composing.value) return
  composing.value = true
  finishDraftComposition = conversation.beginDraftComposition()
}
function compositionEnd(event: Event) {
  if (event.target !== sender.value?.input || !composing.value) return
  compositionEndedAt = performance.now()
  finishComposition()
}
function notifySend() {
  if (busy.value || (!draft.value.trim() && !attachedImages.value.length)) return
  emit('send')
}
function sendMessage() {
  if (answering.value || busy.value) return
  inputEdited.value = false
  notifySend()
  submitMessage()
}
async function recallMessage(input: HTMLTextAreaElement) {
  const sessionId = selected.value?.id
  if (!await recallLastUserMessage()) return
  await nextTick()
  if (selected.value?.id === sessionId && input.isConnected && document.activeElement === input) {
    input.setSelectionRange(input.value.length, input.value.length)
  }
}
function senderKeyDown(event: KeyboardEvent) {
  if (answering.value) return false
  if ((event.key === 'ArrowUp' || event.key === 'Tab' && continueCompletion.value)
    && !event.defaultPrevented && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    && !event.isComposing && event.keyCode !== 229 && !composing.value && performance.now() - compositionEndedAt >= 200
    && !draft.value && !quotedTexts.value.length && !attachedImages.value.length && !senderDisabled.value && !busy.value && selected.value
    && event.target instanceof HTMLTextAreaElement && !event.target.value) {
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Tab') fillContinueDraft()
    else void recallMessage(event.target)
    return false
  }
  if (event.key !== 'Enter' || event.shiftKey || event.altKey) return
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || composing.value) return false
  // Use the device's primary pointer, not viewport width or guessed keyboard origin.
  if (touchFirst.value && !event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  event.stopPropagation()
  // Use the same submission guard for text, quotes, and attachment-only drafts.
  if (!event.repeat && !senderDisabled.value) {
    sendMessage()
  }
  return false
}
onMounted(() => {
  smallViewport.addEventListener('change', updateSenderMedia)
  touchPointer.addEventListener('change', updateSenderMedia)
  window.addEventListener('vista:paths-dropped', receivePathDrop)
  for (const [type, listener] of Object.entries(fileDragListeners)) window.addEventListener(type, listener as EventListener, true)
})
onUnmounted(() => {
  finishComposition()
  smallViewport.removeEventListener('change', updateSenderMedia)
  touchPointer.removeEventListener('change', updateSenderMedia)
  window.removeEventListener('vista:paths-dropped', receivePathDrop)
  for (const [type, listener] of Object.entries(fileDragListeners)) window.removeEventListener(type, listener as EventListener, true)
})
</script>

<template>
        <div v-if="needsProvider && !agentWorking && !pendingQuestion" class="composer sender-card">
          <div v-if="$slots.execution" class="sender-status"><slot name="execution" /></div>
          <router-link class="sender-setup" :to="{ name: 'settings', query: modalQuery() }">
            <span>{{ t('configureModelToStart') }}</span><IconArrowRight aria-hidden="true" />
          </router-link>
        </div>
        <Sender v-else-if="modelsReady" ref="sender" v-model:value="draft" :class="[senderClass, { 'sender-card-with-status': !!$slots.execution, 'sender-card-answering': answering }]" :content-active="answering" :data-composer-mode="answering ? 'answers' : pendingQuestion ? 'text' : 'message'" :auto-size="senderAutoSize" :disabled="senderDisabled" :loading="busy || agentWorking && !draft.trim() && !attachedImages.length" :placeholder="senderPlaceholder" :aria-label="t('sendMessage')" :enter-key-hint="touchFirst ? 'enter' : undefined" :on-key-down="senderKeyDown" @input.capture="trackInput" @compositionstart.capture="compositionStart" @compositionend="compositionEnd" @change="compositionEnd" @paste="pasteMessageImages">
          <template #header>
          <router-link v-if="!selectedModel && !agentWorking" class="sender-setup" :to="{ name: 'settings', query: modalQuery() }">{{ t('configureModelToStart') }}<IconArrowRight aria-hidden="true" /></router-link>
          <div v-if="$slots.execution" class="sender-status"><slot name="execution" /></div>
          <div v-if="pendingQuestion && !answering" class="sender-question-notice" role="status">
            <span>{{ t('questionPendingNotice') }}</span>
            <v-button type="button" variant="text" :disabled="busy || composing" @click="showAnswers">{{ t('questionReturnToAnswers') }}</v-button>
          </div>
          <div v-if="editingMessage" v-show="!answering" class="sender-editing" role="status"><span>{{ t(editingHistory?.branching === false ? 'editingSentMessageInPlace' : 'editingSentMessage') }}</span><v-button variant="text" :disabled="busy" @click="cancelEditMessage">{{ t('cancelEditMessage') }}</v-button></div>
          <div v-show="!answering"><ConversationQuotes :key="selected?.id" :quotes="quotedTexts" :disabled="busy" @remove="removeQuote" @locate="emit('locateQuote', $event)" /></div>
          <small v-if="!answering && longMessage" class="message-size-hint" role="status">{{ t('messageFileHint') }}</small>
          <div v-if="!answering && upload" class="draft-sync-notice upload-status">
            <small role="status">{{ upload.name }} · {{ t(upload.notice) }}{{ upload.controller ? ` ${upload.progress}%` : '' }}</small>
            <v-button v-if="!upload.controller && (!upload.file || upload.notice === 'uploadMismatch')" size="small" variant="text" :disabled="busy" @click="imageInput?.click()">{{ t('uploadChoose') }}</v-button>
            <v-button v-else-if="!upload.controller && !editingMessage" size="small" variant="text" :disabled="busy || upload.cancelling" @click="retryDraft">{{ t('retry') }}</v-button>
            <v-button size="small" variant="text" :disabled="upload.cancelling" @click="cancelAttachment">{{ t('cancel') }}</v-button>
          </div>
          <div v-if="imageDragDepth" class="sender-drop-hint" role="status"><IconPaperclip /><strong>{{ imageDropHint }}</strong><small>{{ t('imageLimit') }}</small></div>
          <div v-if="attachedImages.length" v-show="!answering" class="sender-attachments" aria-live="polite">
            <div v-for="(file, index) in attachedImages" :key="index" class="sender-attachment">
              <img v-if="attachedPreviewURLs[index]" :src="attachedPreviewURLs[index]" :alt="file.name"><IconPaperclip v-else aria-hidden="true" />
              <span :title="nativeAttachmentPath(file)">{{ file.name }}<small>{{ nativeAttachmentPath(file) || `${Math.ceil(attachmentSize(file) / 1024)} KiB` }}</small></span>
              <v-button variant="text" class="icon-button attachment-close icon-close" :aria-label="t('removeAttachment')" :disabled="busy" @click="removeImage(index)">×</v-button>
            </div>
          </div>

</template>
          <template v-if="pendingQuestion && selected" #content>
            <section ref="answerRegion" v-live-enter="{ tracker: liveEntry, key: `question:${questionKey}`, kind: 'card' }" class="sender-question-pane" tabindex="-1" :aria-label="t('questionAnswerMode')">
              <QuestionForm :key="questionKey" :session-id="selected.id" :run-id="pendingQuestion.runId" :call-id="pendingQuestion.callId" :questions="pendingQuestion.questions" :busy="busy || senderDisabled || !answering" :submit="answerQuestions" embedded />
            </section>
          </template>
          <template #footer><div v-if="!answering" class="sender-footer">
            <div v-if="!upload && !editingMessage && draftPhase && draftPhase !== 'idle'" class="draft-sync-notice">
              <small role="status">{{ t({ loadFailed: 'draftLoadFailed', saveFailed: 'draftUnsaved', conflict: 'draftConflict' }[draftPhase]) }}</small>
              <v-button v-if="draftPhase !== 'conflict'" size="small" variant="text" :disabled="busy" @click="retryDraft">{{ t('retry') }}</v-button>
            </div>
            <div class="sender-actions">
             <div class="composer-submit">
              <v-tooltip :title="t('addImagesHint')"><span class="sender-attach">
                <v-button class="icon-button" variant="text" :aria-label="t('addImage')" :disabled="imageInputDisabled" @click="imageInput?.click()"><IconPaperclip /><span class="sender-attach-label">{{ t('addImage') }}</span></v-button>
                <input ref="imageInput" type="file" multiple tabindex="-1" aria-hidden="true" :aria-label="t('addImage')" :disabled="imageInputDisabled" @change="chooseMessageImages">
              </span></v-tooltip>
              <v-button variant="primary" :loading="busy" class="composer-send" :class="{ 'execution-stop-button': agentWorking && !draft.trim() && !attachedImages.length }" :disabled="answering || busy || senderDisabled || (!agentWorking && !draft.trim() && !attachedImages.length)" :aria-label="busy ? sendButtonText : sendButtonLabel" :title="agentWorking && !draft.trim() && !attachedImages.length ? `${t('cancelExecution')} · Esc` : defaultSendHint" :aria-keyshortcuts="agentWorking && !draft.trim() && !attachedImages.length ? 'Escape' : undefined" @click="agentWorking && !draft.trim() && !attachedImages.length ? cancelExecution() : sendMessage()"><template v-if="!busy"><span v-if="agentWorking && !draft.trim() && !attachedImages.length" class="composer-stop-mark" aria-hidden="true" /><IconArrowUp v-else aria-hidden="true" /></template><span class="composer-send-label">{{ sendButtonText }}</span></v-button>
            </div></div></div></template>
        </Sender>
</template>

<style scoped>
.sender-setup{display:flex;align-items:flex-start;gap:20px;min-height:136px;padding:22px 24px;color:var(--muted);font-size:16px;line-height:1.7;text-decoration:none;cursor:pointer;transition:border-color .2s,box-shadow .2s,color .2s}
.sender-setup>span:first-child{flex:1;min-width:0}
.sender-setup>.tabler-icon{flex:none;margin-top:6px;color:var(--accent)}
.sender-setup:hover{border-color:var(--accent)!important;color:var(--text)}
.sender-setup:focus-visible{outline:var(--focus-outline, 2px solid var(--accent));outline-offset:3px}
@media(max-width:830px){.sender-setup{min-height:120px;padding:18px 20px}}
@media(max-height:520px){.sender-setup{min-height:88px;padding:16px 18px}}
@media(prefers-reduced-motion:reduce){.sender-setup{transition:none}}
.sender-status{padding:10px 18px 8px;border-bottom:1px solid var(--border-subtle);border-radius:17px 17px 0 0;background:var(--surface-subtle)}
.sender-card-with-status :deep(.ui-sender-content){padding-top:12px}
@media(max-width:520px){.sender-status{padding:8px 12px}}
@media(max-height:520px){.sender-status{padding:6px 10px}}
.sender-drop-hint{position:absolute;inset:0;z-index:5;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.3rem;padding:.6rem;pointer-events:none;border:2px dashed var(--accent);border-radius:inherit;background:var(--surface);text-align:center}
.sender-drop-hint>.tabler-icon{font-size:24px}
.sender-drop-hint strong{font-size:16px;font-weight:500}
.sender-drop-hint small{font-size:13px;overflow-wrap:anywhere}
.sender-drop-hint.unsupported{border-color:var(--faint);color:var(--muted)}
.sender-card:not(.ui-sender-disabled):hover{border-color:var(--primary-hover)}
.sender-card:not(.ui-sender-disabled):focus-within{border-color:var(--accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 18%,transparent)}
.sender-card .composer-send.ui-btn:focus-visible{outline:var(--focus-outline, 2px solid var(--accent));outline-offset:2px}
.sender-actions{display:flex;align-items:center;gap:8px;min-width:0;max-width:100%;margin-inline-start:auto}
.sender-card .composer-submit{width:auto;margin-left:0}
.message-size-hint,.upload-status{padding:4px 12px;color:var(--text-secondary);overflow-wrap:anywhere}
.draft-sync-notice{display:flex;flex-wrap:wrap;align-items:center;gap:.25rem .5rem;min-width:0;color:var(--muted);overflow-wrap:anywhere}
@media(max-height:520px){
  :where(:root:not([data-vista-android-app])) .sender-card :deep(.ui-sender-content){padding:4px 8px}
  :where(:root:not([data-vista-android-app])) .sender-card :deep(.ui-sender-footer){padding:0 8px 6px}
  .sender-card .sender-footer{flex-wrap:wrap;gap:.35rem;padding:0}
  .sender-actions{gap:.3rem}
  .sender-card .composer-submit{flex:0 1 auto;flex-wrap:nowrap;width:auto;gap:.3rem;min-width:0}
}

.sender-question-notice{display:flex;align-items:center;justify-content:space-between;gap:.5rem;padding:8px 12px;border-bottom:1px solid var(--border-subtle);color:var(--muted);font-size:14px;line-height:1.5}
.sender-question-notice>span{flex:1;min-width:0;overflow-wrap:anywhere}.sender-question-notice>.ui-btn{flex:none}
.sender-card-answering{display:flex;flex-direction:column;flex:0 1 auto;min-height:0;max-height:min(calc(var(--viewport-height) * .6),34rem)}
.sender-card-answering :deep(.ui-sender-header){flex:none}
.sender-card-answering :deep(.ui-sender-footer){display:none}
.sender-card-answering :deep(.ui-sender-alternate){display:flex;flex:1 1 auto;min-height:0;overflow:hidden;padding:12px 16px 8px}
.sender-question-pane{display:flex;flex:1 1 auto;min-width:0;min-height:0;outline:none}
@media(max-width:520px){.sender-card-answering :deep(.ui-sender-alternate){padding:8px 10px}.sender-question-notice{padding:6px 8px}}
@media(max-height:520px){.sender-card-answering{max-height:calc(var(--viewport-height) - 7rem)}.sender-card-answering :deep(.ui-sender-alternate){padding:4px 8px}.sender-question-notice{padding:4px 8px;font-size:13px}}
</style>
