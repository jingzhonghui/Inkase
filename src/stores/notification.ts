/**
 * 全局通知（Toast，浮层提示）
 *
 * 这是全系统**唯一**的轻量错误/状态提示通道。设计目标：
 * - 任何模块（内核组件、store、插件）都往这里投递，不再各自画一套；
 * - 自动消失，用户不用点；错误留久一点（8s），成功/信息 3s 左右；
 * - 技术细节（堆栈式的 `path.isAbsolute is not a function`）放 `detail`，
 *   默认收起，避免把内部实现暴露给用户；
 * - 需要用户**做选择**的场景仍然走 `requestDialog`（模态对话框），
 *   这里只承载「告知」类信息。
 */
import { reactive, readonly } from 'vue'

export type NotificationKind = 'info' | 'success' | 'warning' | 'error'

export interface NotificationItem {
  id: number
  kind: NotificationKind
  message: string
  /** 技术细节 / 补充说明，默认收起 */
  detail?: string
  /** 毫秒；`<= 0` 表示不自动消失（不推荐，除非确实需要常驻） */
  duration: number
}

export interface NotifyInput {
  kind?: NotificationKind
  message: string
  detail?: string
  duration?: number
}

/** 同屏最多几条；超出时顶掉最老的，避免错误风暴糊满屏幕 */
const MAX_VISIBLE = 5

const DEFAULT_DURATION: Record<NotificationKind, number> = {
  success: 3000,
  info: 3500,
  warning: 6000,
  error: 8000
}

const state = reactive<{ items: NotificationItem[] }>({ items: [] })
const timers = new Map<number, ReturnType<typeof setTimeout>>()
let seq = 0

function clearTimer(id: number): void {
  const timer = timers.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    timers.delete(id)
  }
}

/** 投递一条通知，返回 id（用于手动关闭）；空文案直接忽略 */
export function notify(input: NotifyInput): number {
  const message = input.message.trim()
  if (message === '') return -1
  const kind = input.kind ?? 'info'
  const duration = input.duration ?? DEFAULT_DURATION[kind]
  const id = ++seq
  state.items.push({
    id,
    kind,
    message,
    detail: input.detail?.trim() || undefined,
    duration
  })
  while (state.items.length > MAX_VISIBLE) {
    const removed = state.items.shift()
    if (removed) clearTimer(removed.id)
  }
  if (duration > 0) {
    timers.set(
      id,
      setTimeout(() => dismiss(id), duration)
    )
  }
  return id
}

/** 手动关闭一条 */
export function dismiss(id: number): void {
  clearTimer(id)
  const index = state.items.findIndex((item) => item.id === id)
  if (index >= 0) state.items.splice(index, 1)
}

/** 清空全部（切换工作区/窗口卸载时用） */
export function clearNotifications(): void {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  state.items.splice(0, state.items.length)
}

export function notifySuccess(message: string, detail?: string): number {
  return notify({ kind: 'success', message, detail })
}

export function notifyInfo(message: string, detail?: string): number {
  return notify({ kind: 'info', message, detail })
}

export function notifyWarning(message: string, detail?: string): number {
  return notify({ kind: 'warning', message, detail })
}

export function notifyError(message: string, detail?: string): number {
  return notify({ kind: 'error', message, detail })
}

export const notifications = readonly(state)

export function useNotificationStore(): {
  notifications: typeof notifications
  notify: typeof notify
  dismiss: typeof dismiss
  clearNotifications: typeof clearNotifications
  notifySuccess: typeof notifySuccess
  notifyInfo: typeof notifyInfo
  notifyWarning: typeof notifyWarning
  notifyError: typeof notifyError
} {
  return {
    notifications,
    notify,
    dismiss,
    clearNotifications,
    notifySuccess,
    notifyInfo,
    notifyWarning,
    notifyError
  }
}
