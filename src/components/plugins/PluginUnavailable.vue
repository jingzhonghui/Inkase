<script setup lang="ts">
/**
 * 插件不可用占位页
 *
 * 插件是「可禁用」的，所以「打开一个原本由插件渲染的文档」必然有不可用的时候。
 * 这里**不能白屏**：要说清是哪份文件、为什么打不开、以及一键怎么修。
 *
 * 三种原因：
 * - `disabled`：插件被用户停用 → 给「启用并打开」
 * - `missing`：没装对应插件 → 不给主按钮（点了也没用），只引导去设置
 * - `error`：插件加载失败 → 显示错误码，引导去设置
 */
import { computed, ref } from 'vue'

const props = defineProps<{
  fileName: string
  format: string
  reason: 'disabled' | 'missing' | 'error'
  errorCode?: string
  /** 启用插件；返回是否成功 */
  onEnable?: () => Promise<boolean>
  /** 打开文档 */
  onOpen?: () => void
}>()

const busy = ref(false)
const failed = ref(false)

const title = computed(() => {
  if (props.reason === 'disabled') return '对应的插件已停用'
  if (props.reason === 'missing') return '没有安装能打开它的插件（未安装对应插件）'
  return '插件加载失败'
})

const detail = computed(() => {
  if (props.reason === 'disabled') return `「${props.fileName}」由插件渲染，启用后即可继续阅读。`
  if (props.reason === 'missing') {
    return `「${props.fileName}」需要第三方插件才能打开，当前没有已安装的插件认领该格式。`
  }
  const code = props.errorCode ? `（${props.errorCode}）` : ''
  return `「${props.fileName}」的插件加载失败${code}，可以在插件设置里查看原因。`
})

async function enableAndOpen(): Promise<void> {
  if (!props.onEnable) return
  busy.value = true
  failed.value = false
  try {
    const ok = await props.onEnable()
    if (!ok) {
      failed.value = true
      return
    }
    props.onOpen?.()
  } finally {
    busy.value = false
  }
}

function openSettings(): void {
  window.dispatchEvent(
    new CustomEvent('inkase:open-settings', { detail: { section: 'plugins' } })
  )
}
</script>

<template>
  <div class="plugin-unavailable">
    <div class="plugin-unavailable__card">
      <h2 class="plugin-unavailable__title">
        {{ title }}
      </h2>
      <p class="plugin-unavailable__detail">
        {{ detail }}
      </p>
      <p
        v-if="failed"
        class="plugin-unavailable__error"
      >
        启用失败，请到插件设置里检查。
      </p>

      <div class="plugin-unavailable__actions">
        <button
          v-if="reason === 'disabled'"
          type="button"
          data-action="enable"
          class="plugin-unavailable__primary"
          :disabled="busy"
          @click="enableAndOpen"
        >
          {{ busy ? '启用中…' : '启用并打开' }}
        </button>
        <button
          type="button"
          data-action="settings"
          class="plugin-unavailable__secondary"
          @click="openSettings"
        >
          打开插件设置
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.plugin-unavailable {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
  padding: 24px;
}

.plugin-unavailable__card {
  max-width: 460px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 20px 22px;
  border: 1px solid var(--border-color, rgba(0, 0, 0, 0.1));
  border-radius: 10px;
}

.plugin-unavailable__title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.plugin-unavailable__detail {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary, #555);
}

.plugin-unavailable__error {
  margin: 0;
  font-size: 12px;
  color: #dc2626;
}

.plugin-unavailable__actions {
  display: flex;
  gap: 8px;
  margin-top: 4px;
}

.plugin-unavailable__primary,
.plugin-unavailable__secondary {
  padding: 5px 12px;
  border-radius: 6px;
  font-size: 13px;
  cursor: pointer;
}

.plugin-unavailable__primary {
  border: 0;
  background: #4c8dff;
  color: #fff;
}

.plugin-unavailable__primary:disabled {
  opacity: 0.6;
  cursor: default;
}

.plugin-unavailable__secondary {
  border: 1px solid var(--border-color, rgba(0, 0, 0, 0.15));
  background: transparent;
  color: inherit;
}
</style>
