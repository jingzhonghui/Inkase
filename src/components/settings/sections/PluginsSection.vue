<script setup lang="ts">
/**
 * 设置中心 · 插件
 *
 * 归内核而不是做成插件：它决定「谁能运行」。做成插件的话，任何插件都能通过
 * 修改自己的开关状态获得更高权限。
 *
 * 三块信息：插件列表（含错误行）、未审核提示、空列表时的编写指引。
 */
import { computed, onMounted } from 'vue'
import { usePluginStore } from '../../../stores/plugins'
import type { PluginCapability } from '../../../../shared/plugins/manifest'

const store = usePluginStore()

/** 能力的中文解释：用户不需要理解 `document:write` 这种字面量 */
const CAPABILITY_LABELS: Record<PluginCapability, string> = {
  'document:read': '读取当前文档',
  'document:write': '修改当前文档',
  'asset:read': '读取文档内附件',
  'asset:write': '写入文档内附件',
  'export:write': '导出文件',
  state: '保存阅读位置等私有状态',
  'ui:menu': '显示右键菜单',
  'ui:status': '更新状态栏指标',
  'ui:outline': '显示侧栏大纲（目录）',
  'clipboard:write': '写入剪贴板',
  'network:external': '用浏览器打开链接',
  'fs:user-pick': '弹出文件选择框'
}

function capabilityLabel(capability: string): string {
  return CAPABILITY_LABELS[capability as PluginCapability] ?? capability
}

const hasUnverified = computed(() =>
  store.items.some((item) => item.tier === 'unverified' && item.status !== 'error')
)

const isEmpty = computed(() => store.items.length === 0 && !store.loading)

onMounted(() => {
  if (store.items.length === 0) void store.load()
})
</script>

<template>
  <section class="plugins-section">
    <header class="plugins-section__head">
      <h3>插件</h3>
      <p class="plugins-section__desc">
        内置插件随应用分发；本地插件放进用户插件目录后即可出现在这里。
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
