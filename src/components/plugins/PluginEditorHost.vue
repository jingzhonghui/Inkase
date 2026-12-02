<script setup lang="ts">
/**
 * 插件编辑器宿主
 *
 * 负责把一个插件放进 iframe 并完成握手。插件的一切都跑在
 * `inkase-plugin://<pluginId>/index.html` 这个**独立 origin** 里，
 * 与宿主跨域——`parent.document` 会被同源策略拒绝，这是隔离的地基。
 *
 * 三个必须守住的点：
 * 1. **sandbox 固定**：`allow-scripts allow-same-origin`。少 `allow-scripts` 插件跑不起来，
 *    少 `allow-same-origin` 插件用不了 localStorage/IndexedDB；两个都给之所以安全，
 *    是因为它与宿主**跨域**（并非同源 iframe 叠加这两个属性）。
 * 2. **握手必须有超时**：插件崩了、脚本 404、或者根本没写 activate 处理器时，
 *    用户看到的不能是永久白屏。
 * 3. **卸载即销毁通道**：否则 pending 请求永远挂着，且 window 上的监听会泄漏。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  createPluginChannel,
  type PluginChannel
} from '../../plugins/channel'

const props = withDefaults(
  defineProps<{
    pluginId: string
    tabId: string
    /** 清单声明的能力；决定插件能调用哪些宿主方法 */
    capabilities?: string[]
    /** 握手超时；测试与排障时可调小 */
    handshakeTimeoutMs?: number
  }>(),
  { capabilities: () => [], handshakeTimeoutMs: 5000 }
)

const SANDBOX = 'allow-scripts allow-same-origin'

const frameRef = ref<HTMLIFrameElement | null>(null)
const state = ref<'loading' | 'ready' | 'error'>('loading')
const errorText = ref('')

const src = computed(() => `inkase-plugin://${props.pluginId}/index.html`)

let channel: PluginChannel | null = null
let handshakeTimer: ReturnType<typeof setTimeout> | null = null

function clearHandshakeTimer(): void {
  if (handshakeTimer !== null) {
    clearTimeout(handshakeTimer)
    handshakeTimer = null
  }
}

function fail(reason: string): void {
  if (state.value === 'ready') return
  clearHandshakeTimer()
  state.value = 'error'
  errorText.value = reason
}

async function onLoad(): Promise<void> {
  if (!channel) return
  clearHandshakeTimer()
  handshakeTimer = setTimeout(() => {
    fail(`插件未在 ${props.handshakeTimeoutMs}ms 内完成握手`)
  }, props.handshakeTimeoutMs)

  try {
    await channel.invoke('activate', { pluginId: props.pluginId, tabId: props.tabId, apiVersion: 1 })
    if (state.value === 'error') return
    clearHandshakeTimer()
    state.value = 'ready'
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}

function createChannel(): void {
  const frame = frameRef.value
  if (!frame) return
  channel = createPluginChannel({
    iframe: frame,
    pluginId: props.pluginId,
    capabilities: new Set(props.capabilities),
    post: (rpcFrame) => frame.contentWindow?.postMessage(rpcFrame, '*')
  })
  window.addEventListener('message', channel.handleMessage)
}

onMounted(() => {
  createChannel()
})

// 换插件（同一个标签被别的插件接管）时重建通道，避免旧通道继续接收新插件的消息
watch(
  () => props.pluginId,
  () => {
    teardown()
    state.value = 'loading'
    errorText.value = ''
    createChannel()
  }
)

function teardown(): void {
  clearHandshakeTimer()
  if (channel) {
    window.removeEventListener('message', channel.handleMessage)
    channel.dispose()
    channel = null
  }
}

onBeforeUnmount(teardown)

defineExpose({ state, errorText, channel: () => channel })
</script>

<template>
  <div class="plugin-editor-host">
    <iframe
      v-if="state !== 'error'"
      ref="frameRef"
      class="plugin-editor-host__frame"
      :src="src"
      :sandbox="SANDBOX"
      @load="onLoad"
    ></iframe>
    <div v-if="state === 'loading'" class="plugin-editor-host__hint">插件启动中…</div>
    <div v-else-if="state === 'error'" class="plugin-editor-host__error">
      <p>插件启动失败（{{ pluginId }}）</p>
      <p class="plugin-editor-host__reason">{{ errorText }}</p>
    </div>
  </div>
</template>

<style scoped>
.plugin-editor-host {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.plugin-editor-host__frame {
  flex: 1;
  width: 100%;
  border: 0;
  background: var(--bg-primary, #fff);
}

.plugin-editor-host__hint {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  color: var(--text-tertiary, #888);
  font-size: 13px;
}

.plugin-editor-host__error {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: center;
  justify-content: center;
  color: var(--text-secondary, #555);
  font-size: 13px;
}

.plugin-editor-host__reason {
  color: var(--text-tertiary, #888);
  font-size: 12px;
}
</style>
