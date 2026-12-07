/**
 * 内置设置分节登记
 *
 * 六个内核分节在这里登记一次，`SettingsDialog` 只按注册表渲染。分节的表单绑定
 * （v-model）仍由 `SettingsDialog` 按 id 提供——注册表管「有哪些分节」，
 * 不接管草稿状态，否则「暂存 / 取消」的语义会被拆成两处。
 *
 * **登记时机**：本模块在 `SettingsDialog` 的 import 处求值，也就是应用启动、
 * 模块图加载阶段；插件的登记发生在运行期（应用起来之后）。注册表是「后注册者
 * 优先」的栈，所以「插件覆盖内置分节」天然生效。反过来若将来有谁把插件登记提前到
 * 模块加载期，就必须保证内置登记先求值——这条顺序是本文件唯一需要小心的地方。
 */
import {
  IconAdjustmentsHorizontal,
  IconKeyboard,
  IconPalette,
  IconPhoto,
  IconPlugConnected,
  IconRobot,
  IconTypography
} from '@tabler/icons-vue'
import AppearanceSection from './sections/AppearanceSection.vue'
import AiSection from './sections/AiSection.vue'
import EditorSection from './sections/EditorSection.vue'
import FilesSection from './sections/FilesSection.vue'
import GeneralSection from './sections/GeneralSection.vue'
import PluginsSection from './sections/PluginsSection.vue'
import ShortcutsSection from './sections/ShortcutsSection.vue'
import { registerSettingsSection, type SectionDef } from './section-registry'
import type { SettingsSectionId } from './types'

/** 分组顺序按使用频率排，不按「文件里出现的先后」 */
const BUILTIN_SECTIONS: readonly (SectionDef & { id: SettingsSectionId })[] = [
  {
    id: 'appearance',
    label: '外观',
    icon: IconPalette,
    desc: '主题与主界面字号。',
    component: AppearanceSection
  },
  {
    id: 'editor',
    label: '编辑器',
    icon: IconTypography,
    desc: '编辑区的字号、字体与行高。',
    component: EditorSection
  },
  {
    id: 'files',
    label: '文件与图片',
    icon: IconPhoto,
    desc: '插入图片时的压缩策略。',
    component: FilesSection
  },
  {
    id: 'ai',
    label: 'AI 助手',
    icon: IconRobot,
    desc: 'Provider 连接参数。API Key 只保存在本机。',
    component: AiSection,
    // 表单草稿活在组件里，切节不能丢（见 SectionDef.lazy）
    lazy: true
  },
  {
    id: 'shortcuts',
    label: '快捷键',
    icon: IconKeyboard,
    desc: '点键位后按下新组合，Backspace 清除。',
    component: ShortcutsSection
  },
  {
    id: 'general',
    label: '通用',
    icon: IconAdjustmentsHorizontal,
    desc: '标签页与窗口层面的行为。',
    component: GeneralSection
  },
  {
    id: 'plugins',
    label: '插件',
    icon: IconPlugConnected,
    // 列表来自主进程扫描，进面板才拉一次，不做草稿
    desc: '管理内置与本地插件。',
    component: PluginsSection
  }
]

for (const def of BUILTIN_SECTIONS) registerSettingsSection(def)
