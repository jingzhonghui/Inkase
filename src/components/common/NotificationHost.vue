<script setup lang="ts">
/**
 * 全局通知浮层（Toast）
 *
 * 挂在 `App.vue` 根部，只渲染 `stores/notification` 里的条目。
 * 所有模块共用这一份样式与生命周期，不再各画各的错误条。
 */
import { ref } from 'vue'
import { dismiss, notifications, type NotificationKind } from '../../stores/notification'

const ICONS: Record<NotificationKind, string> = {
  success: '✓',
  info: 'i',
  warning: '!',
  error: '×'
}

/** 展开「详情」的条目 id；默认收起，避免把技术细节糊到用户脸上 */
const expanded = ref<Set<number>>(new Set())

function toggleDetail(id: number): void {
  const next = new Set(expanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  expanded.value = next
}

function isExpanded(id: number): boolean {
  return expanded.value.has(id)
}
</script>

<template>
  <teleport to="body">
    <div
      class="toast-host"
      aria-live="polite"
      aria-atomic="false"
    >
      <TransitionGroup name="toast">
        <div
          v-for="item in notifications.items"
          :key="item.id"
          class="toast"
          :class="`toast--${item.kind}`"
          :role="item.kind === 'error' ? 'alert' : 'status'"
        >
          <span
            class="toast__icon"
            aria-hidden="true"
          >{{ ICONS[item.kind] }}</span>
          <div class="toast__body">
            <p class="toast__message">
              {{ item.message }}
            </p>
            <p
              v-if="item.detail && isExpanded(item.id)"
              class="toast__detail"
            >
              {{ item.detail }}
            </p>
            <button
              v-if="item.detail"
              type="button"
              class="toast__detail-toggle"
              @click="toggleDetail(item.id)"
            >
              {{ isExpanded(item.id) ? '收起详情' : '详情' }}
            </button>
          </div>
          <button
            type="button"
            class="toast__close"
            aria-label="关闭通知"
            @click="dismiss(item.id)"
          >
            ×
          </button>
        </div>
      </TransitionGroup>
    </div>
  </teleport>
</template>

<style scoped>
.toast-host {
  position: fixed;
  top: calc(var(--header-height) + 12px);
  right: 16px;
  z-index: var(--z-toast);
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(380px, calc(100vw - 32px));
  pointer-events: none;
}

.toast {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--color-border);
  border-left: 3px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary);
  color: var(--color-text);
  box-shadow: 0 10px 30px rgba(15, 23, 42, 0.18);
  pointer-events: auto;
}

.toast__icon {
  flex: none;
  width: 18px;
  height: 18px;
  margin-top: 1px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  color: #fff;
  background: var(--color-text-tertiary);
}

.toast__body {
  flex: 1;
  min-width: 0;
}

.toast__message {
  margin: 0;
  font-size: var(--ui-font-size);
  line-height: 1.5;
  word-break: break-word;
}

.toast__detail {
  margin: 6px 0 0;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  background: var(--color-bg-secondary);
  color: var(--color-text-tertiary);
  font-family: var(--font-mono);
  font-size: calc(var(--ui-font-size) - 2px);
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
}

.toast__detail-toggle {
  margin-top: 4px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
  font-size: calc(var(--ui-font-size) - 1px);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.toast__detail-toggle:hover {
  color: var(--color-text);
}

.toast__close {
  flex: none;
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: var(--color-text-tertiary);
  cursor: pointer;
  font-size: calc(var(--ui-font-size) + 5px);
  line-height: 1;
}

.toast__close:hover {
  color: var(--color-text);
}

.toast--success {
  border-left-color: var(--color-success, #2f9e44);
}
.toast--success .toast__icon {
  background: var(--color-success, #2f9e44);
}

.toast--info {
  border-left-color: var(--color-primary);
}
.toast--info .toast__icon {
  background: var(--color-primary);
}

.toast--warning {
  border-left-color: #d97706;
}
.toast--warning .toast__icon {
  background: #d97706;
}

.toast--error {
  border-left-color: var(--color-error);
}
.toast--error .toast__icon {
  background: var(--color-error);
}

.toast-enter-active,
.toast-leave-active {
  transition: opacity 0.16s ease, transform 0.16s ease;
}

.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateX(12px);
}
</style>
