<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import type { ThemeType } from '../../stores/theme'
import { useAppearanceStore } from '../../stores/appearance'
import { useFileStore } from '../../stores/file'
import { useThemeStore } from '../../stores/theme'
import { applyOverrides, getOverrides, type ShortcutOverrides } from '../../shortcuts/overrides'
import { listSettingsSections } from './section-registry'
import type { SettingsSectionId } from './types'
import './builtin-sections'
import './settings-controls.css'

/**
 * 设置中心。
 *
 * 版式照大多数桌面应用：左边是分组目录，右边是当前分组的内容，页脚固定贴底。
 * 目录只画「分组」不画子项——设置项本身已经是完整的一句话，再缩进一层反而难扫。
 *
 * 三条与状态有关的规则（重构前是混着的，现在是明确的一条）：
 * 1. **暂存**：除主题外，所有改动只写进本地草稿，点「保存」才落到 store；
 *    取消 / Esc / 点遮罩 = 丢掉草稿，不弹二次确认（设置项代价低）。
 * 2. **主题即时预览**：切换立刻生效，取消时回滚到打开设置时的那一档。
 *    否则用户会以为「主题没保存成功」——这是旧实现里最容易误解的地方。
 * 3. **Esc 归这里管**：外壳自己监听 Esc，AppHeader 的全局 Esc 不再代为关闭
 *    （将来快捷键节要「第一次 Esc 退出录制、第二次才关面板」）。
 *
 * 落点由 `initialSection` 决定：菜单/快捷键打开落在「外观」，AI 面板的「设置」
 * 按钮落在「AI 助手」——用户点的是哪一块，就把他放到哪一节，不要让他再找一次。
 */

const props = withDefaults(
  defineProps<{
    /** 打开时落在哪一节。默认「外观」，也是菜单入口的落点。 */
    initialSection?: SettingsSectionId
  }>(),
  { initialSection: 'appearance' }
)

const emit = defineEmits<{ close: [] }>()

const fileStore = useFileStore()
const themeStore = useThemeStore()
const appearanceStore = useAppearanceStore()

/**
 * 分节清单来自注册表（`builtin-sections.ts` 在模块加载时登记内核六节，插件可追加）。
 * 注册只发生在启动期，因此这里取一次快照就够，不需要响应式重算。
 */
const sections = listSettingsSections()

const activeSection = ref<string>(props.initialSection)
const currentSection = computed(
  () => sections.find((section) => section.id === activeSection.value) ?? sections[0]
)

/** 打开时记下主题，取消时用它回滚即时预览 */
const initialTheme = themeStore.theme

const draft = ref({
  compressEnabled: fileStore.imageCompressSettings.enabled,
  compressQuality: fileStore.imageCompressSettings.quality,
  maxTabs: fileStore.maxOpenTabs,
  uiFontSize: appearanceStore.uiFontSize,
  editorFontSize: appearanceStore.editorFontSize,
  editorFontFamily: appearanceStore.editorFontFamily,
  editorMonoFontFamily: appearanceStore.editorMonoFontFamily,
  editorLineHeight: appearanceStore.editorLineHeight,
  showEditorToolbar: appearanceStore.showEditorToolbar,
  theme: themeStore.theme as ThemeType,
  /** 快捷键也走草稿：录制期间只改这里，点「保存」才落盘生效 */
  overrides: { ...getOverrides() }
})

/** 主题走即时预览，不进草稿的提交阶段 */
const draftTheme = computed({
  get: () => draft.value.theme,
  set: (next: ThemeType) => {
    draft.value.theme = next
    themeStore.setTheme(next)
  }
})

/**
 * 提交。
 *
 * 本地设置是同步落 store，AI 配置要过主进程异步 IPC。两者失败语义不同：
 * 本地设置写不坏，AI 却可能因为地址非法、Key 失效而拒绝。所以 AI 保存失败时
 * **不关面板**，并自动切回「AI 助手」节——否则错误信息留在看不见的那一节里，
 * 用户只知道「点了保存没反应」。
 */
async function save(): Promise<void> {
  fileStore.setImageCompressSettings({
    enabled: draft.value.compressEnabled,
    quality: draft.value.compressQuality
  })
  fileStore.setMaxOpenTabs(draft.value.maxTabs)
  appearanceStore.setUiFontSize(draft.value.uiFontSize)
  appearanceStore.setEditorFontSize(draft.value.editorFontSize)
  appearanceStore.setEditorFontFamily(draft.value.editorFontFamily)
  appearanceStore.setEditorMonoFontFamily(draft.value.editorMonoFontFamily)
  appearanceStore.setEditorLineHeight(draft.value.editorLineHeight)
  appearanceStore.setShowEditorToolbar(draft.value.showEditorToolbar)
  applyOverrides(draft.value.overrides)

  const aiSaved = await (sectionRefs.get('ai')?.save?.() ?? true)
  if (!aiSaved) {
    activeSection.value = 'ai'
    return
  }
  // 模型目录、当前模型、接口格式都可能刚被改过：AI 面板的模型下拉要跟着刷新，
  // 否则关掉设置后它还挂着保存前的那份列表，切换模型会被主进程按「已不在列表中」拒绝
  window.dispatchEvent(new CustomEvent('ai:config-changed'))
  emit('close')
}

/**
 * AI 节常驻，其他节按需挂载。
 *
 * 它的表单状态活在组件里（草稿机制），跟着 `v-if` 走会在切节时被销毁——
 * 用户改了 API 地址去看了眼「外观」，回来就没了。首次进入才创建，
 * 之后用 `v-show` 保活，与工作台 `graph` / `ai` 两段同一种做法。
 */
/**
 * 分节实例引用：保存时要知道 AI 节有没有保存成功，因此按 id 存一份。
 * 用函数 ref 而不是 `ref="aiSectionRef"`，因为分节现在是 `v-for` 动态渲染的。
 */
interface SectionInstance {
  save?: () => Promise<boolean> | boolean
}

const sectionRefs = new Map<string, SectionInstance>()

function onSectionRef(id: string, instance: unknown): void {
  if (instance) sectionRefs.set(id, instance as SectionInstance)
  else sectionRefs.delete(id)
}

/**
 * 已经进入过的分节。`lazy` 的分节首次进入才挂载（见 `SectionDef.lazy`），
 * 之后用 `v-show` 保活，切节不丢组件内部草稿。
 */
const visitedSections = reactive(new Set<string>([props.initialSection]))
watch(activeSection, (section) => {
  visitedSections.add(section)
})

/**
 * 各分节的表单绑定。
 *
 * 草稿状态留在本组件（「暂存 / 取消」的语义在这里），分节只负责显示与回传。
 * 插件登记的分节不在表里，拿到空绑定——它们自己管自己的状态。
 */
const SECTION_PROPS: Record<string, () => Record<string, unknown>> = {
  appearance: () => ({
    theme: draftTheme.value,
    'onUpdate:theme': (value: ThemeType) => {
      draftTheme.value = value
    },
    uiFontSize: draft.value.uiFontSize,
    'onUpdate:uiFontSize': (value: number) => {
      draft.value.uiFontSize = value
    }
  }),
  editor: () => ({
    fontSize: draft.value.editorFontSize,
    'onUpdate:fontSize': (value: number) => {
      draft.value.editorFontSize = value
    },
    family: draft.value.editorFontFamily,
    'onUpdate:family': (value: string) => {
      draft.value.editorFontFamily = value
    },
    monoFamily: draft.value.editorMonoFontFamily,
    'onUpdate:monoFamily': (value: string) => {
      draft.value.editorMonoFontFamily = value
    },
    lineHeight: draft.value.editorLineHeight,
    'onUpdate:lineHeight': (value: number) => {
      draft.value.editorLineHeight = value
    },
    toolbarVisible: draft.value.showEditorToolbar,
    'onUpdate:toolbarVisible': (value: boolean) => {
      draft.value.showEditorToolbar = value
    }
  }),
  files: () => ({
    compressEnabled: draft.value.compressEnabled,
    'onUpdate:compressEnabled': (value: boolean) => {
      draft.value.compressEnabled = value
    },
    compressQuality: draft.value.compressQuality,
    'onUpdate:compressQuality': (value: number) => {
      draft.value.compressQuality = value
    }
  }),
  ai: () => ({
    onReadiness: onAiReadiness,
    onSubmit: save
  }),
  shortcuts: () => ({
    overrides: draft.value.overrides,
    'onUpdate:overrides': (value: ShortcutOverrides) => {
      draft.value.overrides = value
    }
  }),
  general: () => ({
    maxTabs: draft.value.maxTabs,
    'onUpdate:maxTabs': (value: number) => {
      draft.value.maxTabs = value
    }
  })
}

function sectionProps(id: string): Record<string, unknown> {
  return SECTION_PROPS[id]?.() ?? {}
}

/**
 * AI 配置的就绪状态要往外传。
 *
 * 「配置可用」的绿字挂在 AI 面板的标题栏，面板与设置中心不在同一棵子树里；
 * 保存/探测都会改变它，而 AI 面板没有理由知道设置中心存在。走一条窗口事件，
 * 与 `editor:image` 那几个同一种做法。
 */
function onAiReadiness(ready: boolean): void {
  window.dispatchEvent(new CustomEvent('ai:readiness', { detail: ready }))
}

/** 取消：主题回滚是唯一的副作用，其余草稿直接丢弃 */
function cancel(): void {
  if (themeStore.theme !== initialTheme) themeStore.setTheme(initialTheme)
  emit('close')
}

// ===== 左栏键盘导航 =====
const railRef = ref<HTMLElement | null>(null)

function focusActiveTab(): void {
  const tabs = railRef.value?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
  const index = sections.findIndex((section) => section.id === activeSection.value)
  tabs?.[index]?.focus()
}

function onRailKeydown(event: KeyboardEvent): void {
  const handled = ['ArrowDown', 'ArrowUp', 'Home', 'End']
  if (!handled.includes(event.key)) return
  event.preventDefault()

  const index = sections.findIndex((section) => section.id === activeSection.value)
  let next = index
  if (event.key === 'ArrowDown') next = (index + 1) % sections.length
  else if (event.key === 'ArrowUp') next = (index - 1 + sections.length) % sections.length
  else if (event.key === 'Home') next = 0
  else next = sections.length - 1

  activeSection.value = sections[next].id
  void nextTick(focusActiveTab)
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  cancel()
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  void nextTick(focusActiveTab)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div
    class="settings-overlay"
    @mousedown.self="cancel"
  >
    <section
      class="settings-shell"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
    >
      <nav
        ref="railRef"
        class="settings-rail"
        role="tablist"
        aria-orientation="vertical"
        @keydown="onRailKeydown"
      >
        <button
          v-for="section in sections"
          :key="section.id"
          type="button"
          role="tab"
          class="settings-rail__item"
          :class="{ active: section.id === activeSection }"
          :aria-selected="section.id === activeSection"
          :aria-controls="`settings-panel-${section.id}`"
          :tabindex="section.id === activeSection ? 0 : -1"
          @click="activeSection = section.id"
        >
          <component
            :is="section.icon"
            :size="14"
            stroke="1.8"
          />
          <span>{{ section.label }}</span>
        </button>
      </nav>

      <div class="settings-main">
        <header class="settings-main__head">
          <h2>{{ currentSection.label }}</h2>
          <p class="settings-main__desc">
            {{ currentSection.desc }}
          </p>
        </header>

        <div
          :id="`settings-panel-${currentSection.id}`"
          class="settings-main__body"
          role="tabpanel"
        >
          <!-- 分节由注册表驱动：内核六节与插件登记的节走同一条路径。
               `lazy` 的分节首次进入才挂载，之后 v-show 保活（见 SectionDef.lazy）；
               其余分节只在激活时挂载——不要给它们也套 v-show，多根节点的组件
               挂运行时指令会报警告。 -->
          <template
            v-for="section in sections"
            :key="section.id"
          >
            <component
              :is="section.component"
              v-if="section.lazy && visitedSections.has(section.id)"
              v-show="activeSection === section.id"
              :ref="(instance: unknown) => onSectionRef(section.id, instance)"
              v-bind="sectionProps(section.id)"
            />
            <component
              :is="section.component"
              v-else-if="!section.lazy && activeSection === section.id"
              :ref="(instance: unknown) => onSectionRef(section.id, instance)"
              v-bind="sectionProps(section.id)"
            />
          </template>
        </div>

        <footer class="settings-foot">
          <!-- 快捷键节的页脚多一个「恢复全部默认」：这份草稿就是整张覆盖表，清空即还原 -->
          <button
            v-if="activeSection === 'shortcuts'"
            type="button"
            class="secondary settings-foot__reset"
            :disabled="Object.keys(draft.overrides).length === 0"
            @click="draft.overrides = {}"
          >
            恢复全部默认
          </button>
          <button
            type="button"
            class="secondary"
            @click="cancel"
          >
            取消
          </button>
          <button
            type="button"
            class="primary"
            @click="save"
          >
            保存
          </button>
        </footer>
      </div>
    </section>
  </div>
</template>

<style scoped>
.settings-overlay {
  position: fixed;
  inset: 0;
  z-index: var(--z-settings-overlay);
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.4);
}

.settings-shell {
  display: grid;
  grid-template-columns: 196px minmax(0, 1fr);
  /**
   * 隐式行高是 `auto`，会被内容撑到高于 560px 的容器：右栏随之变高，
   * `.settings-main__body` 的 `flex: 1` 拿到足够空间，`overflow-y: auto`
   * 就永远没有触发条件——超出部分被 shell 的 `overflow: hidden` 直接裁掉，
   * 表现出来就是「快捷键面板滚不动、底下几行看不见」。
   * 钉死成 `minmax(0, 1fr)`，行高才真正等于容器高度。
   */
  grid-template-rows: minmax(0, 1fr);
  width: 860px;
  height: 560px;
  max-width: calc(100vw - 48px);
  max-height: calc(100vh - 48px);
  overflow: hidden;
  color: var(--color-text);
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.24);
}

/* ===== 左栏：分组目录 ===== */
.settings-rail {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 14px 10px;
  overflow-y: auto;
  border-right: 1px solid var(--color-border);
  background: color-mix(in srgb, var(--color-bg-secondary) 60%, transparent);
}

.settings-rail__item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: var(--ui-font-size);
  text-align: left;
  cursor: pointer;
}

.settings-rail__item:hover {
  background: var(--color-bg-tertiary);
  color: var(--color-text);
}

.settings-rail__item.active {
  background: var(--color-bg-tertiary);
  color: var(--color-text);
  font-weight: 600;
}

/* 选中项左侧的强调条：颜色之外再给一个不依赖色觉的位置信号 */
.settings-rail__item.active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 50%;
  width: 2px;
  height: 16px;
  margin-top: -8px;
  border-radius: 1px;
  background: var(--color-primary);
}

.settings-rail__item:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
}

/* ===== 右栏 ===== */
.settings-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  /* 同理：flex/grid 子项默认 min-height: auto，会被内容撑破行高 */
  min-height: 0;
  overflow: hidden;
}

.settings-main__head {
  flex-shrink: 0;
  padding: 18px 24px 10px;
}

.settings-main__head h2 {
  margin: 0;
  font-size: calc(var(--ui-font-size) + 4px);
}

.settings-main__desc {
  margin: 4px 0 0;
  color: var(--color-text-tertiary);
  font-size: calc(var(--ui-font-size) - 1px);
}

.settings-main__body {
  flex: 1;
  min-height: 0;
  /* 底部留白：滚到最后一行时不贴着页脚，否则看着像被切掉 */
  padding: 0 24px 18px;
  overflow-y: auto;
}

/* 内容区按行阅读，宽屏上不要拉成一条长线 */
.settings-main__body > :deep(*) {
  max-width: 720px;
}

.settings-foot {
  flex-shrink: 0;
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 24px;
  border-top: 1px solid var(--color-border);
}

/* 「恢复全部默认」贴左边：它不是确认动作，和保存/取消分开放 */
.settings-foot__reset {
  margin-right: auto;
}

.settings-foot__reset:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.settings-foot button {
  padding: 7px 14px;
  color: var(--color-text);
  background: transparent;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  font-size: var(--ui-font-size);
  cursor: pointer;
}

.settings-foot button:hover {
  filter: brightness(1.05);
}

.settings-foot button.primary {
  color: white;
  background: var(--color-primary);
  border-color: var(--color-primary);
}
</style>
