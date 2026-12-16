import type { Component, CSSProperties } from 'vue'
import type { MobilePageExit } from './mobilePageMotion'

export interface TextAreaRef {
  focus: (options?: FocusOptions & { cursor?: 'start' | 'end' }) => void
  readonly input?: HTMLTextAreaElement
}

export interface ModalProps {
  open?: boolean
  title?: string
  width?: string | number
  footer?: null
  centered?: boolean
  mobilePage?: boolean
  mobilePageExit?: MobilePageExit
  historyBack?: boolean
  backDisabled?: boolean
  closable?: boolean
  closeLabel?: string
  closeDisabled?: boolean
  keyboard?: boolean
  maskClosable?: boolean
  destroyOnHidden?: boolean
  zIndex?: number
  rootClass?: string
  wrapClassName?: string
  okText?: string
  cancelText?: string
  confirmLoading?: boolean
  okButtonProps?: { danger?: boolean; disabled?: boolean }
  cancelButtonProps?: { disabled?: boolean }
  afterClose?: () => void
  initialFocusEl?: () => HTMLElement | null | false
  finalFocusEl?: () => HTMLElement | null
  styles?: Partial<Record<'container' | 'body' | 'mask' | 'root', CSSProperties>>
}

export interface SelectOption { value: string | number; label: string; searchText?: string; fullLabel?: string; badge?: string; disabled?: boolean; action?: () => void }
export interface TabItem { value: string; label: string; icon?: Component; invalid?: boolean; disabled?: boolean }
export interface SelectGroup { key?: string; label: string; options: SelectOption[] }
export interface TreeNode { value: string; label: string; children?: TreeNode[]; modified?: boolean }
