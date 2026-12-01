<script setup lang="ts">
import { computed } from 'vue'
import { useUpdateStore } from '../../stores/update'
import { renderMarkdown } from '../../utils/markdown'

const updateStore = useUpdateStore()

const releaseNotesHtml = computed(() => {
  const notes = updateStore.info?.releaseNotes
  if (!notes) return ''
  return renderMarkdown(notes)
})

const sizeText = computed(() => {
  const size = updateStore.info?.size
  if (!size || size <= 0) return ''
  return formatBytes(size)
})

const percentText = computed(() => {
  const percent = updateStore.progress?.percent ?? 0
  return `${Math.min(100, Math.max(0, percent)).toFixed(0)}%`
})

const transferText = computed(() => {
  const progress = updateStore.progress
  if (!progress) return ''
  const parts = [formatBytes(progress.transferred)]
  if (progress.total > 0) parts.push(formatBytes(progress.total))
  const text = parts.join(' / ')
  const speed = formatBytes(progress.bytesPerSecond)
  return speed ? `${text} · ${speed}/s` : text
})

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

async function handleDownload(): Promise<void> {
  await updateStore.download()
}

async function handleCancel(): Promise<void> {
  await updateStore.cancelDownload()
}

/** 收起弹窗、让下载在后台继续；完成时不再自动弹窗，改由顶栏指示器提示 */
function handleBackground(): void {
  updateStore.sendToBackground()
}

async function handleInstall(): Promise<void> {
  await updateStore.install()
}

async function handleOpenReleases(): Promise<void> {
  await updateStore.openReleases()
}
</script>

<template>
  <teleport to="body">
    <div
      v-if="updateStore.dialogOpen"
      class="update-overlay"
      @mousedown.self="updateStore.status === 'downloading' ? handleBackground() : undefined"
    >
      <section
        class="update-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-dialog-title"
        @click.stop
      >
        <!-- 发现新版本 -->
        <template v-if="updateStore.status === 'available'">
          <h3 id="update-dialog-title">
            发现新版本
          </h3>
          <p class="update-version">
            Inkase v{{ updateStore.info?.version }}
            <span
              v-if="sizeText"
              class="update-size"
            >· {{ sizeText }}</span>
          </p>
          <div
            v-if="releaseNotesHtml"
            class="update-notes"
            v-html="releaseNotesHtml"
          />
          <div class="update-actions">
            <button
              type="button"
              class="update-btn update-btn-cancel"
              @click="updateStore.dismiss"
            >
              稍后
            </button>
            <button
              type="button"
              class="update-btn update-btn-confirm"
              @click="handleDownload"
            >
              下载更新
            </button>
          </div>
        </template>

        <!-- 下载中 -->
        <template v-else-if="updateStore.status === 'downloading'">
          <h3 id="update-dialog-title">
            正在下载更新
          </h3>
          <p class="update-version">
            Inkase v{{ updateStore.info?.version }}
          </p>
          <div
            class="update-progress"
            role="progressbar"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="updateStore.progress?.percent ?? 0"
          >
            <div
              class="update-progress__bar"
              :style="{ width: percentText }"
            />
          </div>
          <p class="update-progress__meta">
            <span>{{ percentText }}</span>
            <span>{{ transferText }}</span>
          </p>
          <p class="update-message update-message--hint">
            可以转入后台继续下载，不耽误你继续写作；下载完成后顶栏会出现安装入口。
          </p>
          <div class="update-actions">
            <button
              type="button"
              class="update-btn update-btn-cancel"
              @click="handleCancel"
            >
              取消
            </button>
            <button
              type="button"
              class="update-btn update-btn-confirm"
              @click="handleBackground"
            >
              后台下载
            </button>
          </div>
        </template>

        <!-- 已下载 -->
        <template v-else-if="updateStore.status === 'downloaded'">
          <h3 id="update-dialog-title">
            更新已就绪
          </h3>
          <p class="update-version">
            Inkase v{{ updateStore.info?.version }}
          </p>
          <p class="update-message">
            安装会关闭应用并弹出安装向导，按提示完成后可重新打开 Inkase。未保存的内容会写入恢复快照，重开后可以恢复。
          </p>
          <div class="update-actions">
            <button
              type="button"
              class="update-btn update-btn-cancel"
              @click="updateStore.dismiss"
            >
              稍后
            </button>
            <button
              type="button"
              class="update-btn update-btn-confirm"
              @click="handleInstall"
            >
              重启并安装
            </button>
          </div>
        </template>

        <!-- 错误 -->
        <template v-else-if="updateStore.status === 'error'">
          <h3 id="update-dialog-title">
            更新失败
          </h3>
          <p class="update-message">
            {{ updateStore.errorMessage }}
          </p>
          <div class="update-actions">
            <button
              type="button"
              class="update-btn update-btn-text"
              @click="handleOpenReleases"
            >
              前往下载
            </button>
            <button
              type="button"
              class="update-btn update-btn-cancel"
              @click="updateStore.dismiss"
            >
              关闭
            </button>
            <button
              v-if="updateStore.info"
              type="button"
              class="update-btn update-btn-confirm"
              @click="handleDownload"
            >
              重试
            </button>
          </div>
        </template>
      </section>
    </div>
  </teleport>
</template>

<style scoped>
.update-overlay {
  position: fixed;
  inset: 0;
  z-index: 12000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, 0.35);
}

.update-dialog {
  width: min(440px, calc(100vw - 32px));
  padding: 20px;
  color: var(--color-text);
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: 0 16px 48px rgba(15, 23, 42, 0.2);
}

.update-dialog h3 {
  margin: 0 0 12px;
  font-size: calc(var(--ui-font-size) + 3px);
  font-weight: 600;
}

.update-version {
  margin: 0 0 12px;
  font-weight: 600;
  color: var(--color-primary);
}

.update-size {
  margin-left: 4px;
  font-weight: 400;
  color: var(--color-text-secondary);
}

.update-message {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: var(--ui-font-size);
  line-height: 1.6;
}

.update-message--hint {
  margin-top: 12px;
  font-size: calc(var(--ui-font-size) - 1px);
}

.update-notes {
  max-height: 240px;
  margin: 0 0 4px;
  padding: 10px 12px;
  overflow: auto;
  font-size: var(--ui-font-size);
  line-height: 1.6;
  color: var(--color-text-secondary);
  background: var(--color-bg-secondary);
  border-radius: var(--radius-md);
}

.update-progress {
  height: 8px;
  margin: 16px 0 8px;
  overflow: hidden;
  background: var(--color-bg-secondary);
  border-radius: 999px;
}

.update-progress__bar {
  height: 100%;
  background: var(--color-primary);
  border-radius: inherit;
  transition: width 0.2s ease;
}

.update-progress__meta {
  display: flex;
  justify-content: space-between;
  margin: 0;
  font-size: calc(var(--ui-font-size) - 1px);
  color: var(--color-text-secondary);
}

.update-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 20px;
}

.update-btn {
  padding: 7px 14px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  cursor: pointer;
  font-size: var(--ui-font-size);
}

.update-btn-cancel {
  background: var(--color-bg-primary);
  color: var(--color-text-secondary);
}

.update-btn-text {
  border-color: transparent;
  background: transparent;
  color: var(--color-text-secondary);
}

.update-btn-confirm {
  border-color: var(--color-primary);
  background: var(--color-primary);
  color: white;
}
</style>
