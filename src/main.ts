import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { useAppearanceStore } from './stores/appearance'
import { registerBuiltinFormats } from '../shared/documents/format'
import { registerBuiltinEditors } from './components/editor/builtin-editors'
import './styles/index.css'

// 内核注册表：先有格式，再有编辑器。两者都必须在挂载前完成，
// 否则首屏恢复的标签会解析不到对应的编辑器而落到文本兜底。
registerBuiltinFormats()
registerBuiltinEditors()

const app = createApp(App)

app.use(createPinia())
useAppearanceStore().initAppearance()
app.mount('#app')
