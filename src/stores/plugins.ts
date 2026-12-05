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
import type { PluginManifest } from '../../shared/plugins/manifest'

export const usePluginStore = defineStore('plugins', () => {
  const items = ref<PluginListItem[]>([])
  const loading = ref(false)
  const error = ref('')

  /** 安装预检结果（渲染层在弹确认框前用它做标签门禁与信息展示） */
  interface InstallPreview {
    pendingId: string
    manifest: PluginManifest
    formats: string[]
    existing?: { version: string }
  }

  async function refreshFrom(
    load: () => Promise<{ success: boolean; data?: { items: PluginListItem[]; plugins: unknown[] }; error?: string }>
  ): Promise<boolean> {
    loading.value = true
    error.value = ''
    try {
      const result = await load()
      if (!result.success || !result.data) {
        error.value = result.error ?? '插件操作失败'
        return false
      }
      items.value = result.data.items
      const { applyDiscoveredPlugins } = await import('../plugins/registry')
      applyDiscoveredPlugins(
        result.data.plugins as Parameters<typeof applyDiscoveredPlugins>[0]
      )
      return true
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
      return false
    } finally {
      loading.value = false
    }
  }

  /** 应用一次扫描结果；渲染层的编辑器注册表也要跟着换 */
  async function applyScanResult(
    load: () => Promise<{ success: boolean; data?: { items: PluginListItem[]; plugins: unknown[] }; error?: string }>
  ): Promise<void> {
    await refreshFrom(load)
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

  /* ------------------------------ 安装 / 卸载 ------------------------------ */

  /** 打开文件框并预检；返回 `null` 表示取消或失败 */
  async function install(): Promise<InstallPreview | null> {
    const api = window.electronAPI
    if (!api?.installPlugin) return null
    error.value = ''
    try {
      const result = await api.installPlugin()
      if (!result.success || !result.data || result.data.canceled) {
        if (!result.success) error.value = result.error ?? '安装失败'
        return null
      }
      const { pendingId, manifest, formats, existing } = result.data
      if (!pendingId || !manifest) return null
      return { pendingId, manifest, formats: formats ?? [], ...(existing ? { existing } : {}) }
    } catch (cause) {
      error.value = cause instanceof Error ? cause.message : String(cause)
      return null
    }
  }

  async function confirmInstall(pendingId: string): Promise<boolean> {
    const api = window.electronAPI
    if (!api?.confirmPluginInstall) return false
    return refreshFrom(() => api.confirmPluginInstall(pendingId))
  }

  async function cancelInstall(pendingId: string): Promise<void> {
    await window.electronAPI?.cancelPluginInstall?.(pendingId)
  }

  async function uninstall(id: string): Promise<boolean> {
    const api = window.electronAPI
    if (!api?.uninstallPlugin) return false
    return refreshFrom(() => api.uninstallPlugin(id))
  }

  /* ------------------------------ 授权 ------------------------------ */

  async function setGrant(
    id: string,
    capability: string,
    value: 'always' | 'denied' | null
  ): Promise<boolean> {
    const target = items.value.find((item) => item.id === id)
    // 乐观更新：授权弹窗要立刻反映，等 IPC 往返再变会显得卡住
    const previous = target?.grants
    if (target) {
      const next = { ...(target.grants ?? {}) }
      if (value === null) delete next[capability]
      else next[capability] = value
      target.grants = next
    }
    const api = window.electronAPI
    if (!api?.setPluginGrant) return false
    const ok = await refreshFrom(() => api.setPluginGrant(id, capability, value))
    if (!ok && target) target.grants = previous
    return ok
  }

  async function resetGrants(id: string): Promise<boolean> {
    const api = window.electronAPI
    if (!api?.resetPluginGrants) return false
    return refreshFrom(() => api.resetPluginGrants(id))
  }

  async function revealAudit(): Promise<void> {
    await window.electronAPI?.revealPluginAudit?.()
  }

  return {
    items,
    loading,
    error,
    load,
    reload,
    setEnabled,
    reveal,
    install,
    confirmInstall,
    cancelInstall,
    uninstall,
    setGrant,
    resetGrants,
    revealAudit
  }
})
