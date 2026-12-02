/**
 * 插件面板状态
 *
 * 与文件/主题等 store 不同，这里**没有本地真相**：插件列表的唯一来源是主进程
 * 的扫描结果。store 只做三件事——缓存列表、乐观更新开关、失败回滚。
 *
 * 乐观更新的理由：开关是「立刻要看到反馈」的控件，等 IPC 往返再变会显得卡住；
 * 失败时把值翻回去，与 `SYNC`/`AI` 面板对开关的处理保持一致。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import type { PluginListItem } from '../../electron/plugins/items'

export const usePluginStore = defineStore('plugins', () => {
  const items = ref<PluginListItem[]>([])
  const loading = ref(false)
  const error = ref('')

  /** 应用一次扫描结果；渲染层的编辑器注册表也要跟着换 */
  async function applyScanResult(
    load: () => Promise<{ success: boolean; data?: { items: PluginListItem[]; plugins: unknown[] }; error?: string }>
  ): Promise<void> {
    loading.value = true
    error.value = ''
    try {
      const result = await load()
      if (!result.success || !result.data) {
        error.value = result.error ?? '插件列表加载失败'
        return
      }
      items.value = result.data.items
      // 延迟 import：registry 持有编辑器组件，没必要在设置页之外提前加载
      const { applyDiscoveredPlugins } = await import('../plugins/registry')
      applyDiscoveredPlugins(
        result.data.plugins as Parameters<typeof applyDiscoveredPlugins>[0]
      )
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
    } finally {
      loading.value = false
    }
  }

  async function load(): Promise<void> {
    if (!window.electronAPI?.listPlugins) return
    await applyScanResult(() => window.electronAPI.listPlugins())
  }

  async function reload(): Promise<void> {
    if (!window.electronAPI?.reloadPlugins) return
    await applyScanResult(() => window.electronAPI.reloadPlugins())
  }

  async function setEnabled(id: string, enabled: boolean): Promise<void> {
    const target = items.value.find((item) => item.id === id)
    if (!target) return

    const previous = target.enabled
    const previousStatus = target.status
    target.enabled = enabled
    target.status = enabled ? 'ready' : 'disabled'

    try {
      const result = await window.electronAPI.setPluginEnabled(id, enabled)
      if (!result.success || !result.data) {
        target.enabled = previous
        target.status = previousStatus
        error.value = result.error ?? '切换插件状态失败'
        return
      }
      items.value = result.data.items
      const { applyDiscoveredPlugins } = await import('../plugins/registry')
      applyDiscoveredPlugins(
        result.data.plugins as Parameters<typeof applyDiscoveredPlugins>[0]
      )
    } catch (cause) {
      target.enabled = previous
      target.status = previousStatus
      error.value = cause instanceof Error ? cause.message : String(cause)
    }
  }

  async function reveal(id: string): Promise<void> {
    await window.electronAPI.revealPlugin?.(id)
  }

  return { items, loading, error, load, reload, setEnabled, reveal }
})
