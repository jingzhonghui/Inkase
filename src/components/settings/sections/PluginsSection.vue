<script setup lang="ts">
/**
 * 设置中心 · 插件
 *
 * 归内核而不是做成插件：它决定「谁能运行」。做成插件的话，任何插件都能通过
 * 修改自己的开关状态获得更高权限。
 *
 * 四块能力：插件列表（含错误行）、安装/卸载、授权重置、审计日志入口。
 */
import { computed, onMounted, ref } from 'vue'
import { usePluginStore } from '../../../stores/plugins'
import { useFileStore } from '../../../stores/file'
import { capabilityLabel } from '../../../plugins/grant'
import { requestDialog } from '../../../utils/dialog'
import { notifyError, notifySuccess, notifyWarning } from '../../../stores/notification'
import type { PluginListItem } from '../../../../electron/plugins/items'

const store = usePluginStore()
const fileStore = useFileStore()
const busy = ref(false)

/** 插件 `formats`（`*.pdf`）是否匹配这个文件名 */
function matchesFormats(fileName: string, formats: string[]): boolean {
  const lower = fileName.toLowerCase()
  return formats.some((pattern) => {
    const match = /^\*(\.[^*/\\{}[\]]+)$/.exec(pattern)
    return match ? lower.endsWith(match[1]!.toLowerCase()) : false
  })
}

/** 正在被这个插件渲染的标签 */
function tabsUsing(formats: string[]): typeof fileStore.tabs {
  return fileStore.tabs.filter(
    (tab) => tab.fileInfo && matchesFormats(tab.fileInfo.name, formats)
  )
}

const hasUnverified = computed(() =>
  store.items.some((item) => item.tier === 'unverified' && item.status !== 'error')
)

const isEmpty = computed(() => store.items.length === 0 && !store.loading)

/** 安装：预检 → 标签门禁 → 确认框 → 落盘 */
async function installPlugin(): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    const preview = await store.install()
    if (!preview) {
      if (store.error) notifyError('安装失败', store.error)
      return
    }
    if (tabsUsing(preview.formats).length > 0) {
      notifyWarning('请先关闭正在使用该插件的标签，再安装/升级')
      await store.cancelInstall(preview.pendingId)
      return
    }
    const caps = preview.manifest.capabilities.map(capabilityLabel).join('、') || '无'
    const override = preview.existing ? `（覆盖 v${preview.existing.version}）` : ''
    const choice = await requestDialog({
      title: '安装插件',
      message: `安装「${preview.manifest.name}」v${preview.manifest.version}${override}？`,
      detail:
        `发布者：${preview.manifest.publisher}\n` +
        `将接管的后缀：${preview.formats.join('、') || '无'}\n` +
        `可访问：${caps}\n\n` +
        '本地插件未经过审核，请确认来源可信。',
      buttons: [
        { label: '取消', value: 1 },
        { label: '安装', value: 0, primary: true }
      ]
    })
    if (choice !== 0) {
      await store.cancelInstall(preview.pendingId)
      return
    }
    const ok = await store.confirmInstall(preview.pendingId)
    if (ok) notifySuccess(`已安装 ${preview.manifest.name}`)
    else notifyError('安装失败', store.error)
  } finally {
    busy.value = false
  }
}

/** 卸载：先关独占标签（脏标签取消即中止），再确认、删除 */
async function uninstallPlugin(item: PluginListItem): Promise<void> {
  if (busy.value) return
  busy.value = true
  try {
    for (const tab of tabsUsing(item.formats)) {
      const closed = await fileStore.closeTab(tab.id)
      if (!closed) {
        notifyWarning('已取消卸载')
        return
      }
    }
    const choice = await requestDialog({
      title: '卸载插件',
      message: `卸载「${item.name}」v${item.version}？`,
      detail: '插件目录与它的授权记录会被删除，此操作不可撤销。',
      buttons: [
        { label: '取消', value: 1 },
        { label: '卸载', value: 0, primary: true }
      ]
    })
    if (choice !== 0) return
    const ok = await store.uninstall(item.id)
    if (ok) notifySuccess(`已卸载 ${item.name}`)
    else notifyError('卸载失败', store.error)
  } finally {
    busy.value = false
  }
}

function hasGrants(item: PluginListItem): boolean {
  return Object.keys(item.grants ?? {}).length > 0
}

async function resetGrants(item: PluginListItem): Promise<void> {
  const choice = await requestDialog({
    title: '重置授权',
    message: `清空「${item.name}」的授权记录？`,
    detail: '下次调用敏感能力会重新询问。',
    buttons: [
      { label: '取消', value: 1 },
      { label: '重置', value: 0, primary: true }
    ]
  })
  if (choice !== 0) return
  const ok = await store.resetGrants(item.id)
  if (ok) notifySuccess('已重置授权')
}

async function openAudit(): Promise<void> {
  await store.revealAudit()
}

onMounted(() => {
  if (store.items.length === 0) void store.load()
})
</script>

<template>
  <section class="plugins-section">
    <header class="plugins-section__head">
      <div class="plugins-section__head-row">
        <h3>插件</h3>
        <div class="plugins-section__head-actions">
          <button
            type="button"
            class="plugins-section__btn"
            :disabled="busy"
            @click="installPlugin"
          >
            安装插件
          </button>
          <button
            type="button"
            class="plugins-section__btn"
            @click="openAudit"
          >
            打开日志
          </button>
        </div>
      </div>
      <p class="plugins-section__desc">
        内置插件随应用分发；本地插件以 .zip 包安装，或放进用户插件目录后出现在这里。
      </p>
    </header>

    <p
      v-if="hasUnverified"
      class="plugins-section__warning"
    >
      本地插件未经过审核，请确认来源可信再启用。
    </p>
    <p
      v-if="store.error"
      class="plugins-section__error"
    >
      {{ store.error }}
    </p>

    <p
      v-if="store.loading && isEmpty"
      class="plugins-section__empty"
    >
      正在加载插件列表…
    </p>

    <ul
      v-else
      class="plugins-section__list"
    >
      <li
        v-for="item in store.items"
        :key="item.id"
        class="plugin-row"
        :class="{
          'plugin-row--error': item.status === 'error',
          'plugin-row--disabled': item.status === 'disabled'
        }"
      >
        <div class="plugin-row__main">
          <div class="plugin-row__title">
            <span class="plugin-row__name">{{ item.name }}</span>
            <span class="plugin-row__version">{{ item.version }}</span>
            <span
              v-if="item.builtin"
              class="plugin-row__badge"
            >内置</span>
            <span
              v-else
              class="plugin-row__badge plugin-row__badge--local"
            >本地</span>
          </div>

          <div class="plugin-row__meta">
            <span v-if="item.publisher">{{ item.publisher }}</span>
            <span v-if="item.formats.length > 0">{{ item.formats.join('、') }}</span>
            <span v-if="item.viewLabels.length > 0">视图：{{ item.viewLabels.join('、') }}</span>
          </div>

          <p
            v-if="item.status === 'error' && item.error"
            class="plugin-row__error"
          >
            <span class="plugin-row__code">{{ item.error.code }}</span>
            {{ item.error.message }}
          </p>

          <p
            v-if="item.capabilities.length > 0"
            class="plugin-row__caps"
          >
            可访问：{{ item.capabilities.map(capabilityLabel).join('、') }}
          </p>
        </div>

        <div class="plugin-row__actions">
          <button
            v-if="hasGrants(item)"
            type="button"
            class="plugin-row__reveal"
            title="清空该插件的授权记录"
            @click="resetGrants(item)"
          >
            重置授权
          </button>
          <button
            v-if="!item.builtin"
            type="button"
            class="plugin-row__reveal plugin-row__danger"
            title="卸载插件"
            :disabled="busy"
            @click="uninstallPlugin(item)"
          >
            卸载
          </button>
          <button
            v-if="!item.builtin"
            type="button"
            class="plugin-row__reveal"
            title="在文件管理器中打开"
            @click="store.reveal(item.id)"
          >
            定位
          </button>
          <button
            type="button"
            role="switch"
            class="plugin-row__switch"
            :aria-checked="item.enabled"
            :aria-label="`${item.enabled ? '停用' : '启用'} ${item.name}`"
            :disabled="item.status === 'error'"
            @click="store.setEnabled(item.id, !item.enabled)"
          >
            <span class="plugin-row__knob" />
          </button>
        </div>
      </li>
    </ul>

    <div
      v-if="isEmpty"
      class="plugins-section__empty"
    >
      <p>未发现插件。</p>
      <p>
        想自己写一个？插件是一个包含 <code>plugin.json</code> 与 <code>index.html</code>
        的目录，放进用户插件目录后重开本面板即可看到。
      </p>
    </div>
  </section>
</template>

<style scoped>
.plugins-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.plugins-section__head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.plugins-section__head-actions {
  display: flex;
  gap: 8px;
}

.plugins-section__btn {
  padding: 4px 10px;
  border: 1px solid var(--border-color, rgba(0, 0, 0, 0.12));
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  cursor: pointer;
}

.plugins-section__btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.plugins-section__head h3 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}

.plugins-section__desc {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-tertiary);
}

.plugins-section__warning {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(180, 83, 9, 0.12);
  color: #b45309;
  font-size: 12px;
}

.plugins-section__error {
  margin: 0;
  font-size: 12px;
  color: #dc2626;
}

.plugins-section__list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.plugin-row {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  justify-content: space-between;
  padding: 10px 12px;
  border: 1px solid var(--border-color, rgba(0, 0, 0, 0.08));
  border-radius: 8px;
}

.plugin-row--error {
  border-color: rgba(220, 38, 38, 0.4);
  background: rgba(220, 38, 38, 0.05);
}

.plugin-row--disabled {
  opacity: 0.65;
}

.plugin-row__main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.plugin-row__title {
  display: flex;
  gap: 8px;
  align-items: baseline;
}

.plugin-row__name {
  font-size: 13px;
  font-weight: 600;
}

.plugin-row__version,
.plugin-row__meta {
  font-size: 12px;
  color: var(--text-tertiary);
}

.plugin-row__meta {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.plugin-row__badge {
  padding: 0 6px;
  border-radius: 999px;
  font-size: 11px;
  background: rgba(76, 141, 255, 0.15);
  color: #3574e0;
}

.plugin-row__badge--local {
  background: rgba(0, 0, 0, 0.06);
  color: var(--text-secondary);
}

.plugin-row__error {
  margin: 0;
  font-size: 12px;
  color: #dc2626;
}

.plugin-row__code {
  font-family: var(--editor-mono-font-family, monospace);
}

.plugin-row__caps {
  margin: 0;
  font-size: 12px;
  color: var(--text-tertiary);
}

.plugin-row__actions {
  display: flex;
  gap: 8px;
  align-items: center;
}

.plugin-row__reveal {
  padding: 3px 8px;
  border: 1px solid var(--border-color, rgba(0, 0, 0, 0.12));
  border-radius: 6px;
  background: transparent;
  font-size: 12px;
  cursor: pointer;
}

.plugin-row__danger {
  border-color: rgba(220, 38, 38, 0.4);
  color: #dc2626;
}

.plugin-row__danger:disabled {
  opacity: 0.5;
  cursor: default;
}

.plugin-row__switch {
  position: relative;
  width: 34px;
  height: 20px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.2);
  cursor: pointer;
  transition: background 0.15s;
}

.plugin-row__switch[aria-checked='true'] {
  background: #4c8dff;
}

.plugin-row__switch:disabled {
  opacity: 0.4;
  cursor: default;
}

.plugin-row__knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
  transition: transform 0.15s;
}

.plugin-row__switch[aria-checked='true'] .plugin-row__knob {
  transform: translateX(14px);
}

.plugins-section__empty {
  padding: 16px;
  border: 1px dashed var(--border-color, rgba(0, 0, 0, 0.12));
  border-radius: 8px;
  font-size: 12px;
  color: var(--text-tertiary);
}

.plugins-section__empty p {
  margin: 0 0 6px;
}

.plugins-section__empty p:last-child {
  margin-bottom: 0;
}
</style>
