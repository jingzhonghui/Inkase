<script setup lang="ts">
/**
 * 插件右键菜单浮层
 *
 * 插件通过 `menu.show` 把「菜单长什么样」交过来，由宿主画。为什么不给插件
 * 自己画的自由：右键菜单要盖住**整个窗口**（包括标签栏、状态栏、侧栏），
 * 而插件只占编辑器那一块 iframe，画在自己里面会被裁掉。
 *
 * 交互约定（与画布里的原生菜单一致）：
 * - 点外部 / 滚轮 / 窗口缩放 / Esc / 失焦 关闭；
 * - `↑`/`↓` 在可用项之间移动，`→` 展开子菜单，`←` 收起，`Enter` 选中；
 * - 禁用项不可高亮、不可点，但仍在列表里（用户需要看见「为什么不能点」）。
 *
 * 位置：先按锚点放在右下，放不下就翻边并夹进视口——右下角右键不该弹出一半在屏幕外。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { IconCheck, IconChevronRight } from '@tabler/icons-vue'
import type { MenuSelection, PluginMenuItem } from '../../plugins/menu'

const props = withDefaults(
  defineProps<{
    visible: boolean
    x: number
    y: number
    items: PluginMenuItem[]
    /** 多选模式（画布的「批量删除」之类）；默认单选 */
    multiple?: boolean
  }>(),
  { multiple: false }
)

const emit = defineEmits<{
  (event: 'close'): void
  (event: 'select', selection: MenuSelection): void
}>()

const panelRef = ref<HTMLElement | null>(null)
const position = ref({ left: 0, top: 0 })
/** 子菜单用「父项在列表里的下标」标识；同一层只开一个 */
const openSubmenu = ref<number | null>(null)
/** 子菜单的翻边方向：右侧放不下就翻到左侧 */
const submenuFlip = ref(false)
const activeIndex = ref(-1)

/** 可高亮的项：非分隔线、非禁用、非分组入口、非色板区 */
function isPicker(item: PluginMenuItem): boolean {
  return !item.separator && !item.disabled && !item.children?.length && !item.swatches?.length
}

const enabledIndexes = computed(() =>
  props.items.map((item, index) => (isPicker(item) ? index : -1)).filter((index) => index >= 0)
)

function currentSubmenu(): PluginMenuItem | null {
  if (openSubmenu.value === null) return null
  const item = props.items[openSubmenu.value]
  return item?.children?.length ? item : null
}

/** 视口尺寸夹取：先试右下，放不下再往左上翻 */
async function place(): Promise<void> {
  await nextTick()
  const el = panelRef.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const gap = 8
  const vw = window.innerWidth
  const vh = window.innerHeight
  let left = props.x
  let top = props.y
  if (left + rect.width + gap > vw) left = Math.max(gap, props.x - rect.width)
  if (top + rect.height + gap > vh) top = Math.max(gap, props.y - rect.height)
  position.value = { left, top }
}

watch(
  () => props.visible,
  (visible) => {
    if (!visible) {
      openSubmenu.value = null
      activeIndex.value = -1
      return
    }
    activeIndex.value = -1
    void place()
  },
  { immediate: true }
)

/** 子菜单打开后若右侧越界，改成贴父项左侧 */
function placeSubmenu(): void {
  const host = panelRef.value?.querySelector<HTMLElement>(
    `.plugin-menu__row[data-index="${openSubmenu.value ?? -1}"]`
  )
  const sub = panelRef.value?.querySelector<HTMLElement>('.plugin-menu__submenu')
  if (!host || !sub) {
    submenuFlip.value = false
    return
  }
  const subRect = sub.getBoundingClientRect()
  const hostRect = host.getBoundingClientRect()
  submenuFlip.value = hostRect.right + subRect.width + 8 > window.innerWidth
}

watch(openSubmenu, () => {
  void nextTick(() => placeSubmenu())
})

function close(): void {
  emit('close')
}

function choose(item: PluginMenuItem): void {
  if (!isPicker(item)) return
  emit('select', { id: item.id })
}

/**
 * 鼠标移到某一行。
 *
 * 与内核改造前的菜单一致：带子菜单的分组**悬停即展开**（不必先点一下），
 * 移到别的行则把旧子菜单收起——旧版靠 CSS `:hover` 实现，这里用状态复刻。
 */
function onRowEnter(index: number, item: PluginMenuItem): void {
  activeIndex.value = index
  openSubmenu.value = item.children?.length ? index : null
}

function moveActive(step: number): void {
  const list = enabledIndexes.value
  if (list.length === 0) return
  const current = list.indexOf(activeIndex.value)
  const next = current < 0 ? 0 : (current + step + list.length) % list.length
  activeIndex.value = list[next]
  // 高亮跳到分组入口上时不能直接展开，交给 → / Enter
  openSubmenu.value = null
}

function onKeydown(event: KeyboardEvent): void {
  if (!props.visible) return
  const sub = currentSubmenu()
  switch (event.key) {
    case 'Escape':
      event.preventDefault()
      if (sub) {
        openSubmenu.value = null
        return
      }
      close()
      return
    case 'ArrowDown':
      event.preventDefault()
      if (sub) {
        // 子菜单已展开时用「宿主绘制」的那一层做键盘逻辑太绕：
        // 这里只是把高亮交给宿主子菜单，真正的选中仍由鼠标完成
        return
      }
      moveActive(1)
      return
    case 'ArrowUp':
      event.preventDefault()
      moveActive(-1)
      return
    case 'ArrowRight': {
      const item = props.items[activeIndex.value]
      if (item?.children?.length) {
        event.preventDefault()
        openSubmenu.value = activeIndex.value
      }
      return
    }
    case 'ArrowLeft':
      if (sub) {
        event.preventDefault()
        openSubmenu.value = null
      }
      return
    case 'Enter':
    case ' ': {
      const item = props.items[activeIndex.value]
      if (!item) return
      event.preventDefault()
      if (item.children?.length) {
        openSubmenu.value = openSubmenu.value === activeIndex.value ? null : activeIndex.value
        return
      }
      choose(item)
      return
    }
  }
}

/** 点外部关闭：用捕获阶段，避免被画布里的 preventDefault 吞掉 */
function onPointerDownOutside(event: Event): void {
  if (!props.visible) return
  const target = event.target as Node | null
  if (target && panelRef.value?.contains(target)) return
  close()
}

function onViewportChange(): void {
  if (props.visible) close()
}

onMounted(() => {
  window.addEventListener('pointerdown', onPointerDownOutside, true)
  window.addEventListener('wheel', onViewportChange, true)
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('blur', onViewportChange)
  window.addEventListener('keydown', onKeydown, true)
})

onBeforeUnmount(() => {
  window.removeEventListener('pointerdown', onPointerDownOutside, true)
  window.removeEventListener('wheel', onViewportChange, true)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('blur', onViewportChange)
  window.removeEventListener('keydown', onKeydown, true)
})
</script>

<template>
  <teleport to="body">
    <!--
      全屏背板：菜单画在宿主窗口里，而触发它的画布在跨域 iframe 内，
      iframe 的 pointerdown 不会冒泡到宿主 window。铺一层宿主侧背板，
      让「点画布空白处」这类点击落回宿主 DOM，交给下面窗口级的外部点击监听收尾。
      层级必须低于菜单本身（`--z-popover`），否则会盖住菜单。
    -->
    <div
      v-if="props.visible"
      class="plugin-menu__backdrop"
      aria-hidden="true"
      @contextmenu.prevent.stop
    />
    <div
      v-if="props.visible"
      ref="panelRef"
      class="plugin-menu"
      role="menu"
      :style="{ left: `${position.left}px`, top: `${position.top}px` }"
      @contextmenu.prevent.stop
    >
      <template
        v-for="(item, index) in props.items"
        :key="index"
      >
        <div
          v-if="item.separator"
          class="plugin-menu__divider"
          role="separator"
        />
        <!-- 色板区：一行色块 + 可选「自动」，点一下直接回传该项 id -->
        <div
          v-else-if="item.swatches?.length"
          class="plugin-menu__swatches"
          role="group"
          :aria-label="item.label"
        >
          <div class="plugin-menu__swatches-label">
            {{ item.label }}
          </div>
          <div class="plugin-menu__swatches-row">
            <button
              v-for="swatch in item.swatches"
              :key="swatch.id"
              type="button"
              class="plugin-menu__swatch"
              :class="{ 'is-active': item.active === swatch.id }"
              :style="{ backgroundColor: swatch.color }"
              :title="swatch.color"
              :aria-label="`分支颜色 ${swatch.color}`"
              @click.stop="emit('select', { id: swatch.id })"
            />
            <button
              v-if="item.autoId"
              type="button"
              class="plugin-menu__swatch is-auto"
              :class="{ 'is-active': item.active === item.autoId }"
              title="跟随调色板自动分配"
              @click.stop="emit('select', { id: item.autoId })"
            >
              自动
            </button>
          </div>
        </div>
        <div
          v-else
          class="plugin-menu__row"
          :class="{
            'is-disabled': item.disabled,
            'is-active': activeIndex === index,
            'has-submenu': !!item.children?.length
          }"
          :data-index="index"
          role="menuitem"
          :aria-disabled="item.disabled ? 'true' : undefined"
          :aria-haspopup="item.children?.length ? 'menu' : undefined"
          :tabindex="-1"
          @mouseenter="onRowEnter(index, item)"
          @click="item.children?.length ? (openSubmenu = index) : choose(item)"
        >
          <span class="plugin-menu__check">
            <IconCheck
              v-if="item.checked && !props.multiple"
              :size="14"
            />
          </span>
          <span class="plugin-menu__label">{{ item.label }}</span>
          <span
            v-if="item.hint"
            class="plugin-menu__hint"
          >{{ item.hint }}</span>
          <IconChevronRight
            v-if="item.children?.length"
            class="plugin-menu__arrow"
            :size="14"
          />
          <div
            v-if="item.children?.length && openSubmenu === index"
            class="plugin-menu__submenu"
            :class="{ 'is-flipped': submenuFlip }"
            role="menu"
          >
            <div
              v-for="(child, childIndex) in item.children"
              :key="childIndex"
              class="plugin-menu__row"
              :class="{ 'is-disabled': child.disabled }"
              role="menuitem"
              :aria-disabled="child.disabled ? 'true' : undefined"
              @click.stop="choose(child)"
            >
              <span
                v-if="child.glyph"
                class="plugin-menu__glyph"
              >{{ child.glyph }}</span>
              <span class="plugin-menu__label">{{ child.label }}</span>
              <span
                v-if="child.checked"
                class="plugin-menu__check"
              >
                <IconCheck :size="14" />
              </span>
            </div>
          </div>
        </div>
      </template>
    </div>
  </teleport>
</template>

<style scoped>
.plugin-menu__backdrop {
  position: fixed;
  inset: 0;
  z-index: calc(var(--z-popover) - 1);
  background: transparent;
}

.plugin-menu {
  position: fixed;
  z-index: var(--z-popover);
  min-width: 176px;
  max-width: 240px;
  padding: 4px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary);
  box-shadow: 0 8px 24px rgb(0 0 0 / 16%);
  font-size: 13px;
  user-select: none;
}

.plugin-menu__row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 5px 8px;
  border-radius: calc(var(--radius-md) - 2px);
  color: var(--color-text);
  cursor: default;
  white-space: nowrap;
}

.plugin-menu__row.is-active:not(.is-disabled) {
  background: var(--color-bg-hover, var(--color-bg-secondary));
}

.plugin-menu__row.is-disabled {
  color: var(--color-text-tertiary);
}

.plugin-menu__check {
  display: inline-flex;
  width: 14px;
  flex: none;
  justify-content: center;
}

.plugin-menu__label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
}

.plugin-menu__hint {
  flex: none;
  color: var(--color-text-tertiary);
  font-size: 11px;
}

.plugin-menu__arrow {
  flex: none;
  color: var(--color-text-tertiary);
}

.plugin-menu__divider {
  height: 1px;
  margin: 4px 6px;
  background: var(--color-border);
}

/* —— 色板区（「分支颜色」） —— */
.plugin-menu__swatches {
  padding: 0;
}

.plugin-menu__swatches-label {
  padding: 2px 8px 4px;
  color: var(--color-text-tertiary);
  font-size: 11px;
}

.plugin-menu__swatches-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 2px 8px 6px;
}

.plugin-menu__swatch {
  width: 16px;
  height: 16px;
  padding: 0;
  border: 1px solid var(--color-border);
  border-radius: 50%;
  cursor: pointer;
}

.plugin-menu__swatch:hover {
  transform: scale(1.15);
}

/* 选中色块用外圈描边表示，避免改色块本身的填充色 */
.plugin-menu__swatch.is-active {
  box-shadow:
    0 0 0 2px var(--color-bg-primary),
    0 0 0 3px var(--color-primary);
}

.plugin-menu__swatch.is-auto {
  width: auto;
  height: 18px;
  padding: 0 6px;
  border-radius: 9px;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 11px;
}

.plugin-menu__glyph {
  width: 1.2em;
  flex: none;
  font-size: 14px;
  line-height: 1;
  text-align: center;
}

.plugin-menu__submenu {
  position: absolute;
  top: -5px;
  left: 100%;
  z-index: 1;
  min-width: 132px;
  padding: 4px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary);
  box-shadow: 0 8px 24px rgb(0 0 0 / 16%);
}

.plugin-menu__submenu.is-flipped {
  right: 100%;
  left: auto;
}
</style>