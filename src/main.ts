import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { useAppearanceStore } from './stores/appearance'
import { registerBuiltinFormats } from '../shared/documents/format'
import { registerBuiltinEditors } from './components/editor/builtin-editors'
import { applyDiscoveredPlugins } from './plugins/registry'
import './styles/index.css'

// 内核注册表：先有格式，再有编辑器。两者都必须在挂载前完成，
// 否则首屏恢复的标签会解析不到对应的编辑器而落到文本兜底。
registerBuiltinFormats()
registerBuiltinEditors()

/**
 * 插件发现：**不阻塞首屏**。
 *
 * 插件编辑器是在主进程扫完磁盘之后才登记进注册表的（注册表有版本号，晚到也会
 * 触发重新解析），所以这里直接发起、不 await。失败时保持「没有插件」的状态，
 * 用户仍能用内核的编辑器打开文档。
 */
void window.electronAPI
  ?.listPlugins()
  .then((result) => {
    if (result.success && result.data) applyDiscoveredPlugins(result.data.plugins)
  })
  .catch(() => {
    // 插件是增强项：发现失败不该影响应用启动
  })

const app = createApp(App)

app.use(createPinia())
useAppearanceStore().initAppearance()
app.mount('#app')
