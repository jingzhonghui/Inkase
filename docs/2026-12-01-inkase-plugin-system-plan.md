# Inkase 插件系统 · 阶段 0–2 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 Inkase 的工作台改造成插件宿主——内核只保留标签/文件树/命令/Markdown 编辑器，文档视图由插件提供——并用一个 PDF 插件证明这套机制可用。

**Architecture:** 四步走。①内核抽出四个注册表（文档格式、编辑器、命令处理器、设置分节），把三处硬编码 `v-if`/`switch` 变成可注册；②主进程扫描并校验插件清单、用 `inkase-plugin://` 协议托管插件静态资源；③渲染层 `PluginHost` 用 `postMessage` RPC 接插件，所有文档写入经 `DocumentBroker` 做 revision 校验并复用现有 `applyDocumentOperation`；④把 PDF 阅读器实现为第一个内置插件。

**Tech Stack:** Electron 34 · Vue 3.5 · TypeScript 5.7 · Pinia · vitest 2 · pdfjs-dist 5.4

**Spec:** `docs/2026-12-01-inkase-plugin-system-design.md`

## Global Constraints

- 宿主 CSP（`index.html:6`）永不加 `unsafe-eval` / `unsafe-inline` 到 `script-src`；插件侧 CSP 见 Spec §6.3，逐字照抄。
- 插件永远拿不到绝对路径：`asset.url` 只返回 `inkase-asset://<token>/<packPath>`。
- 任何文档写入必须带 `baseRevision` + `contentHash`，冲突返回 `E_CONFLICT`，禁止静默覆盖。
- 插件提交的 `content` / `menu.items` / `status.items` 一律作为数据渲染，禁止 `innerHTML`。
- 代码注释与用户可见文案用中文；标识符用英文。错误码用 `E_*` 大写常量。
- 新建文件放在 `shared/plugins/`（主进程与渲染层共用）、`electron/plugins/`（仅主进程）、`src/plugins/`（仅渲染层）。
- 每个任务结束时 `pnpm vitest run` 全绿，且 `pnpm run typecheck` 通过。

## Review Focus

以下五类输入，规格隐含但任何单个任务的测试都不覆盖；每条都已在对应任务里补了用例。

1. `plugin.json` 的 `main` 指向插件目录之外（`../../evil.html`）时，协议必须 403——否则读得到宿主文件（Task 8）。
2. 打开一个没有任何插件认领的格式（`.epub`）时，必须落到文本编辑器而不是白屏（Task 2）。
3. 插件 `document.write` 时 `baseRevision` 已落后（用户刚在源码模式改过），必须返回 `E_CONFLICT` 而非覆盖（Task 11）。
4. 握手超时后用户立刻切走标签，不得残留悬挂 iframe 或未决 Promise（Task 12）。
5. 打开 150MB 的 PDF 时，正文不得经 `postMessage` 传输（结构化克隆会整份复制），必须走 `inkase-asset:` 流式读取（Task 13）。

---

## 文件结构

```
shared/plugins/
├── manifest.ts          清单类型、能力枚举、parseManifest 校验
└── rpc.ts               RPC 帧类型与编解码

shared/documents/
└── format.ts            DocumentFormat、FormatDefinition、格式注册表

electron/plugins/
├── discovery.ts         扫描 resources/plugins + userData/plugins
├── protocol.ts          inkase-plugin:// 静态资源 + 插件 CSP
└── handlers.ts          PLUGIN.LIST / PLUGIN.DIR 两个 IPC

src/plugins/
├── channel.ts           postMessage 通道：请求配对、超时、回调 id
├── document-broker.ts   文档读写 + revision 校验（转 ApprovedDocumentOperation）
├── host.ts              清单→注册表、插件实例管理、生命周期
└── __tests__/

src/components/plugins/
└── PluginEditorHost.vue 一个插件的 iframe 容器

src/components/editor/
└── editor-registry.ts   格式 → 编辑器组件

src/utils/documents/
└── flush.ts             保存前冲刷注册表（由 utils/diagram/flush.ts 迁移）

resources/plugins/inkase.pdf/
├── plugin.json
├── index.html
└── assets/
```

---

### Task 1: 文档格式注册表

**Files:**
- Create: `shared/documents/format.ts`
- Create: `shared/documents/__tests__/format.test.ts`
- Modify: `src/types/mdx.ts:88`

**Interfaces:**
- Produces: `type BuiltinFormat = 'mdx' | 'markdown' | 'image' | 'pdf' | 'mindmap' | 'diagram' | 'text'`；`type DocumentFormat = BuiltinFormat | (string & {})`；`interface FormatDefinition { format: DocumentFormat; extensions: string[]; label: string; builtin: boolean }`；`registerFormat(def: FormatDefinition): void`；`resolveFormat(fileName: string): DocumentFormat`；`listFormats(): FormatDefinition[]`；`resetFormatRegistry(): void`
- Consumes: 无

- [ ] **Step 1: 写失败测试**

```ts
// shared/documents/__tests__/format.test.ts
import { beforeEach, describe, expect, it } from 'vitest'
import { listFormats, registerFormat, resetFormatRegistry, resolveFormat } from '../format'

describe('format registry', () => {
  beforeEach(() => resetFormatRegistry())

  it('按扩展名解析，忽略大小写', () => {
    registerFormat({ format: 'pdf', extensions: ['pdf'], label: 'PDF', builtin: true })
    expect(resolveFormat('报告.PDF')).toBe('pdf')
  })

  it('无扩展名与未知扩展名都回退到 text', () => {
    expect(resolveFormat('Makefile')).toBe('text')
    expect(resolveFormat('book.epub')).toBe('text')
  })

  it('点文件不当作扩展名', () => {
    expect(resolveFormat('.gitignore')).toBe('text')
  })

  it('同一扩展名后注册者覆盖先注册者', () => {
    registerFormat({ format: 'pdf', extensions: ['pdf'], label: 'PDF', builtin: true })
    registerFormat({ format: 'acme.pdf', extensions: ['pdf'], label: 'Acme', builtin: false })
    expect(resolveFormat('a.pdf')).toBe('acme.pdf')
    expect(listFormats().map((d) => d.format)).toEqual(['acme.pdf'])
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run shared/documents/__tests__/format.test.ts`
Expected: FAIL — `Failed to resolve import "../format"`

- [ ] **Step 3: 实现 `shared/documents/format.ts` 与放宽类型**

注册表内部用 `Map<string, FormatDefinition>` 以扩展名为 key；`resetFormatRegistry()` 重新播种内置七种格式。`resolveFormat` 复用 `src/utils/formatters/index.ts:76` 的 `fileExtension` 规则（点文件返回 null），但不要 import 渲染层文件——在 `format.ts` 内实现同规则。

`src/types/mdx.ts` 改为：

```ts
export type { BuiltinFormat, DocumentFormat } from '../../shared/documents/format'
```
并从 `shared/documents/format` 重新导出，保持既有 import 路径不失效。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run shared/documents/__tests__/format.test.ts`
Expected: PASS（4 个用例）

- [ ] **Step 5: 全量回归 + 提交**

Run: `pnpm run typecheck && pnpm vitest run`
Expected: 类型检查通过；196 个既有测试文件仍全绿

```bash
git add shared/documents src/types/mdx.ts
git commit -m "feat(documents): 抽出文档格式注册表，DocumentFormat 允许插件扩展"
```

---

### Task 2: 编辑器注册表替换 EditorPanel 的硬编码分支

**Files:**
- Create: `src/components/editor/editor-registry.ts`
- Create: `src/components/editor/__tests__/editor-registry.test.ts`
- Modify: `src/components/editor/EditorPanel.vue:94-102,189-260`

**Interfaces:**
- Consumes: `DocumentFormat`、`resolveFormat`（Task 1）
- Produces: `interface EditorMatchContext { format: DocumentFormat; fileName: string; readOnly: boolean }`；`interface EditorDefinition { id: string; match: (ctx: EditorMatchContext) => boolean; component: Component }`；`registerEditor(def: EditorDefinition): () => void`；`resolveEditor(ctx: EditorMatchContext): EditorDefinition | null`；`resetEditorRegistry(): void`

- [ ] **Step 1: 写失败测试**

```ts
// src/components/editor/__tests__/editor-registry.test.ts
import { beforeEach, describe, expect, it } from 'vitest'
import { h } from 'vue'
import { registerEditor, resetEditorRegistry, resolveEditor } from '../editor-registry'

const stub = { render: () => h('div') }
const ctx = (fileName: string, format = 'text' as const) =>
  ({ fileName, format, readOnly: false })

describe('editor registry', () => {
  beforeEach(() => resetEditorRegistry())

  it('后注册者优先（插件覆盖内置）', () => {
    registerEditor({ id: 'core.text', match: () => true, component: stub })
    registerEditor({ id: 'acme.pdf', match: (c) => c.format === 'pdf', component: stub })
    registerEditor({ id: 'acme.pdf2', match: (c) => c.format === 'pdf', component: stub })
    expect(resolveEditor(ctx('a.pdf', 'pdf'))?.id).toBe('acme.pdf2')
  })

  it('没有匹配时返回 null，由调用方兜底文本编辑器', () => {
    expect(resolveEditor(ctx('book.epub'))).toBeNull()
  })

  it('注销后不再参与匹配', () => {
    const off = registerEditor({ id: 'acme.pdf', match: (c) => c.format === 'pdf', component: stub })
    off()
    expect(resolveEditor(ctx('a.pdf', 'pdf'))).toBeNull()
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run src/components/editor/__tests__/editor-registry.test.ts`
Expected: FAIL — 找不到模块

- [ ] **Step 3: 实现注册表并改造 `EditorPanel.vue`**

注册表内部是数组，**逆序**遍历（后注册优先），返回第一个 `match` 为真的定义。

`EditorPanel.vue` 把模板中的 `isImageTab / isMindMapTab / isDiagramTab / isPdfTab / isHtmlTab` 五个 computed 与对应 `v-if` 分支替换为：

```ts
const resolvedEditor = computed(() => resolveEditor({
  format: fileStore.activeTab?.fileInfo?.format ?? 'text',
  fileName: fileStore.activeTab?.fileInfo?.name ?? '',
  readOnly: false
}))
```

模板保留一个桶：

```vue
<component
  :is="resolvedEditor.component"
  v-else-if="resolvedEditor"
  :key="fileStore.activeTabId"
/>
```

纯文本 / IR / 分屏三支**保留在原处**（它们属于内核，Spec §3.3）。`src/main.ts` 或 `App.vue` 启动时注册五个内置编辑器（image / pdf / mindmap / diagram / html-preview），本任务先用**现有组件**注册，保证行为不变；后续任务逐个把它们换成插件宿主。

- [ ] **Step 4: 跑测试与回归**

Run: `pnpm vitest run src/components/editor/__tests__/editor-registry.test.ts src/components/editor/__tests__/editor-panel-toolbar-visibility.test.ts`
Expected: 全部 PASS（含「格式工具栏只对 Markdown 显示」这条既有回归用例）

- [ ] **Step 5: 提交**

```bash
git add src/components/editor/editor-registry.ts src/components/editor/__tests__/editor-registry.test.ts src/components/editor/EditorPanel.vue src/main.ts
git commit -m "refactor(editor): 编辑器按格式从注册表解析，去掉 EditorPanel 的硬编码分支链"
```

---

### Task 3: 命令处理器注册表

**Files:**
- Create: `src/shortcuts/handlers.ts`
- Create: `src/shortcuts/__tests__/handlers.test.ts`
- Modify: `src/components/layout/AppHeader.vue:1034-1074`

**Interfaces:**
- Produces: `registerCommandHandler(id: CommandId | string, fn: (ctx: CommandContext) => void | Promise<void>): () => void`；`runCommandById(id: string, ctx: CommandContext): Promise<boolean>`（返回是否被处理）；`resetCommandHandlers(): void`
- Consumes: 无（`CommandId` 来自 `src/shortcuts/registry.ts:33`）

- [ ] **Step 1: 写失败测试**

```ts
// src/shortcuts/__tests__/handlers.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerCommandHandler, resetCommandHandlers, runCommandById } from '../handlers'

describe('command handlers', () => {
  beforeEach(() => resetCommandHandlers())

  it('已注册的命令被执行并返回 true', async () => {
    const fn = vi.fn()
    registerCommandHandler('file.save', fn)
    await expect(runCommandById('file.save', {})).resolves.toBe(true)
    expect(fn).toHaveBeenCalledOnce()
  })

  it('未注册的命令返回 false，交给内建 switch 兜底', async () => {
    await expect(runCommandById('file.open', {})).resolves.toBe(false)
  })

  it('同名命令后注册者覆盖（插件覆盖内置）', async () => {
    const a = vi.fn()
    const b = vi.fn()
    registerCommandHandler('file.save', a)
    registerCommandHandler('file.save', b)
    await runCommandById('file.save', {})
    expect(a).not.toHaveBeenCalled()
    expect(b).toHaveBeenCalledOnce()
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run src/shortcuts/__tests__/handlers.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现并改造 `runCommand`**

`runCommand` 改为先查注册表：

```ts
async function runCommand(id: CommandId): Promise<void> {
  if (await runCommandById(id, {})) return
  switch (id) { /* 原有 case 全部保留不动 */ }
}
```

内建 `switch` 保留作为兜底，后续任务再逐步把其中分支迁到注册表。

- [ ] **Step 4: 跑测试与回归**

Run: `pnpm vitest run src/shortcuts src/components/layout/__tests__/AppHeader.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/shortcuts/handlers.ts src/shortcuts/__tests__/handlers.test.ts src/components/layout/AppHeader.vue
git commit -m "feat(shortcuts): 命令处理器注册表，runCommand 先查注册表再走内建分支"
```

---

### Task 4: 保存前冲刷注册表通用化

**Files:**
- Create: `src/utils/documents/flush.ts`
- Create: `src/utils/documents/__tests__/flush.test.ts`
- Delete: `src/utils/diagram/flush.ts`
- Modify: `src/components/editor/DiagramEditor.vue`、`src/stores/file/index.ts`（`flushDiagramEdits` 调用点）

**Interfaces:**
- Produces: `type DocumentFlusher = () => Promise<void> | void`；`registerDocumentFlusher(tabId: string, flusher: DocumentFlusher): () => void`；`flushDocumentEdits(tabId?: string | null): Promise<void>`；`resetDocumentFlushers(): void`
- Consumes: 无

- [ ] **Step 1: 写失败测试**

```ts
// src/utils/documents/__tests__/flush.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushDocumentEdits, registerDocumentFlusher, resetDocumentFlushers } from '../flush'

describe('document flushers', () => {
  beforeEach(() => resetDocumentFlushers())

  it('按 tabId 调用已登记的冲刷函数', async () => {
    const fn = vi.fn()
    registerDocumentFlusher('t1', fn)
    await flushDocumentEdits('t1')
    expect(fn).toHaveBeenCalledOnce()
  })

  it('没有登记时是空操作', async () => {
    await expect(flushDocumentEdits('nope')).resolves.toBeUndefined()
    await expect(flushDocumentEdits(null)).resolves.toBeUndefined()
  })

  it('冲刷抛错不阻断保存', async () => {
    registerDocumentFlusher('t1', () => { throw new Error('boom') })
    await expect(flushDocumentEdits('t1')).resolves.toBeUndefined()
  })

  it('注销后不再被调用', async () => {
    const fn = vi.fn()
    const off = registerDocumentFlusher('t1', fn)
    off()
    await flushDocumentEdits('t1')
    expect(fn).not.toHaveBeenCalled()
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run src/utils/documents/__tests__/flush.test.ts`
Expected: FAIL

- [ ] **Step 3: 迁移实现并替换调用点**

把 `src/utils/diagram/flush.ts` 的实现搬过去，只改三处命名（`DiagramFlusher`→`DocumentFlusher`、`registerDiagramFlusher`→`registerDocumentFlusher`、`flushDiagramEdits`→`flushDocumentEdits`、`resetDiagramFlushers`→`resetDocumentFlushers`）。文件头注释改写为通用语义：**任何异步回写的编辑器（iframe 插件尤甚）在保存前都要冲一次**。

更新 `DiagramEditor.vue` 的 import 与 `stores/file/index.ts` 中的调用；删除旧文件。

- [ ] **Step 4: 跑测试与回归**

Run: `pnpm vitest run src/utils/documents src/utils/diagram src/stores/__tests__/file.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add -A src/utils/documents src/utils/diagram/flush.ts src/components/editor/DiagramEditor.vue src/stores/file/index.ts
git commit -m "refactor(documents): 保存前冲刷注册表从 diagram 通用化为 document"
```

---

### Task 5: 设置分节注册表

**Files:**
- Create: `src/components/settings/section-registry.ts`
- Create: `src/components/settings/__tests__/section-registry.test.ts`
- Modify: `src/components/settings/types.ts`、`src/components/settings/SettingsDialog.vue:66-83,269-308`

**Interfaces:**
- Produces: `interface SectionDef { id: string; label: string; icon: Component; desc: string; component: Component; lazy?: boolean }`；`registerSettingsSection(def: SectionDef): void`；`listSettingsSections(): SectionDef[]`；`resetSettingsSections(): void`
- Consumes: 无

- [ ] **Step 1: 写失败测试**

```ts
// src/components/settings/__tests__/section-registry.test.ts
import { beforeEach, describe, expect, it } from 'vitest'
import { h } from 'vue'
import { listSettingsSections, registerSettingsSection, resetSettingsSections } from '../section-registry'

const c = { render: () => h('div') }

describe('settings sections', () => {
  beforeEach(() => resetSettingsSections())

  it('按注册顺序返回', () => {
    registerSettingsSection({ id: 'a', label: 'A', icon: c, desc: '', component: c })
    registerSettingsSection({ id: 'b', label: 'B', icon: c, desc: '', component: c })
    expect(listSettingsSections().map((s) => s.id)).toEqual(['a', 'b'])
  })

  it('同 id 后注册者覆盖', () => {
    registerSettingsSection({ id: 'a', label: 'A', icon: c, desc: '', component: c })
    registerSettingsSection({ id: 'a', label: 'A2', icon: c, desc: '', component: c })
    expect(listSettingsSections()).toHaveLength(1)
    expect(listSettingsSections()[0].label).toBe('A2')
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run src/components/settings/__tests__/section-registry.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现并改造 `SettingsDialog.vue`**

把六个分节的组件与元数据搬进注册表（`AppearanceSection` 等仍在原文件，只是改为由注册表登记）。`SettingsDialog.vue` 的右栏改为：

```vue
<component
  :is="section.component"
  v-if="activeSection === section.id"
  v-for="section in sections"
  :key="section.id"
/>
```

`activeSection` 的类型改为 `string`，`SettingsSectionId` 联合类型保留给内建六节做编译期检查。AI 节的 `v-show` 保活特例改为注册表里的 `lazy: true` 标记，语义不变。

- [ ] **Step 4: 跑测试与回归**

Run: `pnpm vitest run src/components/settings`
Expected: PASS（含 `settings-dialog.test.ts` 与 `ai-settings.test.ts`）

- [ ] **Step 5: 提交**

```bash
git add src/components/settings
git commit -m "refactor(settings): 设置分节改为注册表驱动"
```

---

### Task 6: 插件清单类型与校验

**Files:**
- Create: `shared/plugins/manifest.ts`
- Create: `shared/plugins/__tests__/manifest.test.ts`

**Interfaces:**
- Produces: `type PluginCapability`（Spec §4.3 的十个值）；`interface PluginManifest`（Spec §4.2 的全部字段）；`type ManifestResult = { ok: true; manifest: PluginManifest } | { ok: false; code: string; message: string }`；`parseManifest(raw: unknown, opts: { dirName: string; inkaseVersion: string; existsMain: (rel: string) => boolean }): ManifestResult`；`type PluginTier = 'builtin' | 'verified' | 'unverified'`
- Consumes: 无

- [ ] **Step 1: 写失败测试**

```ts
// shared/plugins/__tests__/manifest.test.ts
import { describe, expect, it } from 'vitest'
import { parseManifest } from '../manifest'

const base = {
  id: 'inkase.pdf', name: 'PDF', version: '1.0.0', publisher: 'inkase',
  engines: { inkase: '>=0.5.0' }, main: 'index.html',
  activationEvents: ['onDocument:*.pdf'],
  capabilities: ['document:read'],
  contributes: { customEditors: [{ id: 'e', viewLabel: 'PDF', selector: [{ filenamePattern: '*.pdf' }], priority: 'default' }] }
}
const opts = { dirName: 'inkase.pdf', inkaseVersion: '0.5.0', existsMain: () => true }

describe('parseManifest', () => {
  it('合法清单通过', () => {
    const r = parseManifest(base, opts)
    expect(r.ok).toBe(true)
  })

  it('id 不合法', () => {
    const r = parseManifest({ ...base, id: 'Bad_ID' }, opts)
    expect(r).toMatchObject({ ok: false, code: 'E_MANIFEST_ID' })
  })

  it('id 与目录名不一致', () => {
    const r = parseManifest(base, { ...opts, dirName: 'other' })
    expect(r).toMatchObject({ ok: false, code: 'E_MANIFEST_ID_MISMATCH' })
  })

  it('引擎版本不兼容', () => {
    const r = parseManifest({ ...base, engines: { inkase: '>=9.0.0' } }, opts)
    expect(r).toMatchObject({ ok: false, code: 'E_ENGINE_INCOMPATIBLE' })
  })

  it('未知能力', () => {
    const r = parseManifest({ ...base, capabilities: ['fs:all'] }, opts)
    expect(r).toMatchObject({ ok: false, code: 'E_CAPABILITY_UNKNOWN' })
  })

  it('main 指向不存在的文件', () => {
    const r = parseManifest(base, { ...opts, existsMain: () => false })
    expect(r).toMatchObject({ ok: false, code: 'E_MANIFEST_MAIN' })
  })

  it('main 指向插件目录之外被拒绝', () => {
    const r = parseManifest({ ...base, main: '../../evil.html' }, opts)
    expect(r).toMatchObject({ ok: false, code: 'E_MANIFEST_MAIN' })
  })

  it('选择器为空被拒绝', () => {
    const bad = { ...base, contributes: { customEditors: [{ id: 'e', viewLabel: 'X', selector: [], priority: 'default' }] } }
    expect(parseManifest(bad, opts)).toMatchObject({ ok: false, code: 'E_SELECTOR_EMPTY' })
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run shared/plugins/__tests__/manifest.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 `parseManifest`**

手写校验（不引第三方 schema 库，保持零新增依赖）。语义版本比较实现一个最小的 `satisfiesEngine(range, version)`，只支持 `>=x.y.z` 形式——超出形式返回 `E_ENGINE_INCOMPATIBLE`。

`main` 的目录逃逸检查：`main` 不得以 `/`、`\` 或盘符开头，且 `main.split(/[\\/]/)` 不含 `..` 或空段。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run shared/plugins/__tests__/manifest.test.ts`
Expected: PASS（8 个用例）

- [ ] **Step 5: 提交**

```bash
git add shared/plugins
git commit -m "feat(plugins): 插件清单类型与校验（含目录逃逸与能力白名单）"
```

---

### Task 7: 插件发现与 IPC 暴露

**Files:**
- Create: `electron/plugins/discovery.ts`
- Create: `electron/plugins/handlers.ts`
- Create: `electron/plugins/__tests__/discovery.test.ts`
- Modify: `electron/ipc/channels.ts`（新增 `PLUGIN` 分组）、`electron/preload.ts`（新增 `listPlugins`）、`electron/main.ts:432-465`（注册 handler）

**Interfaces:**
- Consumes: `parseManifest`、`PluginTier`（Task 6）
- Produces: `interface DiscoveredPlugin { manifest: PluginManifest; dir: string; tier: PluginTier }`；`interface DiscoveryDeps { builtinDir: string; userDir: string; inkaseVersion: string; readDir: (d: string) => Promise<string[]>; readFile: (p: string) => Promise<string>; exists: (p: string) => Promise<boolean> }`；`discoverPlugins(deps: DiscoveryDeps): Promise<{ plugins: DiscoveredPlugin[]; errors: Array<{ dir: string; code: string; message: string }> }>`；IPC 通道 `PLUGIN.LIST = 'plugin:list'`

- [ ] **Step 1: 写失败测试**

```ts
// electron/plugins/__tests__/discovery.test.ts
import { describe, expect, it } from 'vitest'
import { discoverPlugins } from '../discovery'

const manifest = (id: string) => JSON.stringify({
  id, name: id, version: '1.0.0', publisher: 'inkase',
  engines: { inkase: '>=0.5.0' }, main: 'index.html',
  activationEvents: [], capabilities: [],
  contributes: { customEditors: [{ id: 'e', viewLabel: 'X', selector: [{ filenamePattern: '*.x' }], priority: 'default' }] }
})

describe('discoverPlugins', () => {
  it('扫描两个目录并标注 tier', async () => {
    const r = await discoverPlugins({
      builtinDir: '/builtin', userDir: '/user', inkaseVersion: '0.5.0',
      readDir: async (d) => d === '/builtin' ? ['inkase.pdf'] : ['acme.x'],
      readFile: async (p) => manifest(p.includes('inkase.pdf') ? 'inkase.pdf' : 'acme.x'),
      exists: async () => true
    })
    expect(r.plugins.map((p) => [p.manifest.id, p.tier]))
      .toEqual([['inkase.pdf', 'builtin'], ['acme.x', 'unverified']])
  })

  it('非法清单进 errors 且不阻断其他插件', async () => {
    const r = await discoverPlugins({
      builtinDir: '/b', userDir: '/u', inkaseVersion: '0.5.0',
      readDir: async (d) => d === '/b' ? ['bad', 'good'] : [],
      readFile: async (p) => p.includes('bad') ? '{not json' : manifest('good'),
      exists: async () => true
    })
    expect(r.errors).toHaveLength(1)
    expect(r.plugins.map((p) => p.manifest.id)).toEqual(['good'])
  })

  it('内置与用户目录同 id 时内置优先', async () => {
    const r = await discoverPlugins({
      builtinDir: '/b', userDir: '/u', inkaseVersion: '0.5.0',
      readDir: async (d) => d === '/b' ? ['inkase.pdf'] : ['inkase.pdf'],
      readFile: async () => manifest('inkase.pdf'),
      exists: async () => true
    })
    expect(r.plugins).toHaveLength(1)
    expect(r.plugins[0].tier).toBe('builtin')
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run electron/plugins/__tests__/discovery.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现 discovery 与 IPC**

`discoverPlugins` 纯函数化（所有 IO 经 `deps` 注入，沿用 `electron/workspace/rg-resolver.ts:14-36` 的依赖注入风格）。目录路径由调用方给出：内置 `join(process.resourcesPath, 'plugins')`（开发态 `join(app.getAppPath(), 'resources/plugins')`），用户 `join(app.getPath('userData'), 'plugins')`。

`handlers.ts` 注册 `PLUGIN.LIST`，返回 `{ plugins, errors }`；`preload.ts` 暴露 `listPlugins()`；`main.ts` 在 `registerGraphHandlers()` 之后调用 `registerPluginHandlers()`。

- [ ] **Step 4: 跑测试与回归**

Run: `pnpm vitest run electron/plugins electron/ai/__tests__/ipc-handlers.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add electron/plugins electron/ipc/channels.ts electron/preload.ts electron/main.ts
git commit -m "feat(plugins): 插件清单发现与 PLUGIN.LIST 通道"
```

---

### Task 8: 插件静态资源协议

**Files:**
- Create: `electron/plugins/protocol.ts`
- Create: `electron/plugins/__tests__/protocol.test.ts`
- Modify: `electron/main.ts:71-74,449-453`

**Interfaces:**
- Consumes: `PluginPolicy`（Task 6）
- Produces: `PLUGIN_SCHEME = 'inkase-plugin'`；`buildPluginCsp(policy?: PluginPolicy): string`（按 Spec §8.3 逐字实现：基础串固定 + 仅按 `policy.connectSelf` / `policy.wasm` 追加）；`registerPluginSchemePrivileges(): void`；`interface PluginProtocolDeps { resolvePluginDir: (pluginId: string) => string | null; getPolicy: (pluginId: string) => PluginPolicy | undefined }`；`registerPluginProtocol(deps: PluginProtocolDeps): void`；`resolvePluginAssetPath(root: string, url: string): { filePath: string; injectBridge: boolean } | null`

- [ ] **Step 1: 写失败测试**

```ts
// electron/plugins/__tests__/protocol.test.ts
import { describe, expect, it } from 'vitest'
import { buildPluginCsp, resolvePluginAssetPath } from '../protocol'

const root = 'C:\\res\\plugins\\inkase.pdf'

describe('resolvePluginAssetPath', () => {
  it('解析正常资源', () => {
    const r = resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf/assets/a.js')
    expect(r?.filePath.replace(/\\/g, '/')).toMatch(/inkase\.pdf\/assets\/a\.js$/)
  })

  it('index.html 需要注入桥脚本', () => {
    expect(resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf/index.html')?.injectBridge).toBe(true)
    expect(resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf/assets/a.js')?.injectBridge).toBe(false)
  })

  it('拒绝 .. 逃逸', () => {
    expect(resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf/../../secret.txt')).toBeNull()
  })

  it('拒绝编码后的 ..', () => {
    expect(resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf/%2e%2e/secret.txt')).toBeNull()
  })

  it('拒绝绝对路径段', () => {
    expect(resolvePluginAssetPath(root, 'inkase-plugin://inkase.pdf//etc/passwd')).toBeNull()
  })
})

describe('buildPluginCsp', () => {
  it('默认不含 unsafe-eval，connect-src 只有 inkase-asset', () => {
    const csp = buildPluginCsp()
    expect(csp).not.toContain('unsafe-eval')
    expect(csp).toContain("script-src 'self'")
    expect(csp).toContain('connect-src inkase-asset:')
    expect(csp).toContain("frame-src 'none'")
  })

  it('connectSelf 只追加 self', () => {
    expect(buildPluginCsp({ connectSelf: true })).toContain("connect-src inkase-asset: 'self'")
  })

  it('wasm 只追加 wasm-unsafe-eval，绝不出现 unsafe-eval', () => {
    const csp = buildPluginCsp({ wasm: true })
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'")
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-eval'/)
  })

  it('永远不放行外部 origin', () => {
    const csp = buildPluginCsp({ connectSelf: true, wasm: true })
    expect(csp).not.toMatch(/connect-src[^;]*https:/)
    expect(csp).not.toMatch(/connect-src[^;]*\*/)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run electron/plugins/__tests__/protocol.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现协议**

- `registerPluginSchemePrivileges()`：`standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true`。
- `resolvePluginAssetPath`：先 `decodeURIComponent`，再逐段校验（拒绝 `.`、`..`、空段、含 `/` `\` 的段），`path.resolve` 后做根内包含判断（照抄 `electron/diagram/protocol.ts:95-122` 的写法）。
- 响应：`index.html` 与 `.js`/`.css` 一律带 `Content-Security-Policy: buildPluginCsp(getPolicy(pluginId))`；`index.html` 在 `</head>` 前注入桥脚本（见 Task 12）。MIME 用一份小表，未知类型 `application/octet-stream`。
- `main.ts` 在 ready 之前调用 `registerPluginSchemePrivileges()`，ready 之后调用 `registerPluginProtocol({ resolvePluginDir })`。

- [ ] **Step 4: 跑测试与回归**

Run: `pnpm vitest run electron/plugins electron/diagram/__tests__/protocol.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add electron/plugins/protocol.ts electron/plugins/__tests__/protocol.test.ts electron/main.ts
git commit -m "feat(plugins): inkase-plugin 协议，静态资源根内校验 + 固定 CSP"
```

---

### Task 9: RPC 帧编解码

**Files:**
- Create: `shared/plugins/rpc.ts`
- Create: `shared/plugins/__tests__/rpc.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type RpcFrame =
    | { kind: 'request'; id: string; method: string; params: unknown }
    | { kind: 'response'; id: string; ok: true; result: unknown }
    | { kind: 'response'; id: string; ok: false; error: { code: string; message: string } }
    | { kind: 'event'; topic: string; payload: unknown }
    | { kind: 'callback'; handlerId: string; args: unknown[] }
  ```
  `isRpcFrame(value: unknown): value is RpcFrame`；`createRequest(method: string, params: unknown): RpcFrame`；`createResponse(id: string, result: unknown): RpcFrame`；`createErrorResponse(id: string, code: string, message: string): RpcFrame`；`createCallback(handlerId: string, args: unknown[]): RpcFrame`
- Consumes: 无

- [ ] **Step 1: 写失败测试**

```ts
// shared/plugins/__tests__/rpc.test.ts
import { describe, expect, it } from 'vitest'
import { createCallback, createErrorResponse, createRequest, isRpcFrame } from '../rpc'

describe('rpc frames', () => {
  it('isRpcFrame 拒绝非对象与未知 kind', () => {
    expect(isRpcFrame(null)).toBe(false)
    expect(isRpcFrame('x')).toBe(false)
    expect(isRpcFrame({ kind: 'nope' })).toBe(false)
  })

  it('接受五种合法帧', () => {
    expect(isRpcFrame(createRequest('document.read', { tabId: 't' }))).toBe(true)
    expect(isRpcFrame(createCallback('h1', [1]))).toBe(true)
    expect(isRpcFrame(createErrorResponse('1', 'E_CONFLICT', '冲突'))).toBe(true)
  })

  it('request 的 id 唯一', () => {
    expect(createRequest('a', {})).not.toMatchObject({ id: createRequest('a', {}) })
  })

  it('帧可被结构化克隆', () => {
    const f = createRequest('document.read', { tabId: 't' })
    expect(structuredClone(f)).toEqual(f)
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run shared/plugins/__tests__/rpc.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

`isRpcFrame` 逐 kind 校验必需字段类型；`createRequest` 用 `crypto.randomUUID()`。**不允许出现函数值**——`isRpcFrame` 里对 `params` / `result` 只做「非函数」检查即可，深层由 `structuredClone` 兜底。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run shared/plugins/__tests__/rpc.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add shared/plugins/rpc.ts shared/plugins/__tests__/rpc.test.ts
git commit -m "feat(plugins): RPC 帧类型与编解码"
```

---

### Task 10: postMessage 通道（请求配对、超时、回调 id）

**Files:**
- Create: `src/plugins/channel.ts`
- Create: `src/plugins/__tests__/channel.test.ts`

**Interfaces:**
- Consumes: `RpcFrame` 与 `createRequest` 等（Task 9）
- Produces:
  ```ts
  interface CreateChannelOptions {
    iframe: HTMLIFrameElement
    pluginId: string
    capabilities: ReadonlySet<string>
    timeoutMs?: number        // 默认 10000
    post: (frame: RpcFrame) => void
  }
  interface PluginChannel {
    /** 插件 → 宿主：先查 METHOD_CAPABILITIES，未声明直接 reject E_PERMISSION */
    call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
    /** 宿主 → 插件：不做能力校验（getter 方向由宿主自己保证） */
    invoke<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
    onRequest(method: string, handler: (params: unknown) => unknown | Promise<unknown>): () => void
    onEvent(topic: string, handler: (payload: unknown) => void): () => void
    registerCallback(fn: (...args: unknown[]) => unknown): string
    handleMessage(event: MessageEvent): void
    dispose(): void
  }
  createPluginChannel(opts: CreateChannelOptions): PluginChannel
  ```
  `call` 与 `invoke` 共用同一张 `pending` 表与超时机制，区别只在「是否过能力表」与发出方向。

- [ ] **Step 1: 写失败测试**

```ts
// src/plugins/__tests__/channel.test.ts
import { describe, expect, it, vi } from 'vitest'
import { createPluginChannel } from '../channel'

const fakeIframe = { contentWindow: {} } as unknown as HTMLIFrameElement
const make = (caps: string[], post = vi.fn()) =>
  createPluginChannel({ iframe: fakeIframe, pluginId: 'p', capabilities: new Set(caps), post })

describe('plugin channel', () => {
  it('未声明能力的方法直接拒绝 E_PERMISSION，且不发帧', async () => {
    const post = vi.fn()
    const ch = make([], post)
    await expect(ch.call('document.write', {})).rejects.toMatchObject({ code: 'E_PERMISSION' })
    expect(post).not.toHaveBeenCalled()
  })

  it('已声明能力的方法发出请求帧', async () => {
    const post = vi.fn()
    const ch = make(['document:read'], post)
    void ch.call('document.read', { tabId: 't' })
    expect(post).toHaveBeenCalledOnce()
    expect(post.mock.calls[0][0]).toMatchObject({ kind: 'request', method: 'document.read' })
  })

  it('宿主 → 插件方向不做能力校验', () => {
    const post = vi.fn()
    const ch = make([], post)
    void ch.invoke('activate', { pluginId: 'p' })
    expect(post).toHaveBeenCalledOnce()
  })

  it('收到匹配 id 的 response 后 resolve', async () => {
    const post = vi.fn()
    const ch = make(['document:read'], post)
    const p = ch.call('document.read', { tabId: 't' })
    const requestId = (post.mock.calls[0][0] as { id: string }).id
    ch.handleMessage({
      source: fakeIframe.contentWindow,
      data: { kind: 'response', id: requestId, ok: true, result: { content: 'x' } }
    } as MessageEvent)
    await expect(p).resolves.toEqual({ content: 'x' })
  })

  it('超时后 reject E_TIMEOUT', async () => {
    vi.useFakeTimers()
    const post = vi.fn()
    const ch = make(['document:read'], post)
    const p = ch.call('document.read', {}, 50)
    vi.advanceTimersByTime(51)
    await expect(p).rejects.toMatchObject({ code: 'E_TIMEOUT' })
    vi.useRealTimers()
  })

  it('丢弃来源不匹配的消息', () => {
    const ch = make(['document:read'])
    const spy = vi.fn()
    ch.onEvent('theme.changed', spy)
    ch.handleMessage({ source: {}, data: { kind: 'event', topic: 'theme.changed', payload: {} } } as MessageEvent)
    expect(spy).not.toHaveBeenCalled()
  })
})
```


- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run src/plugins/__tests__/channel.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

要点：`pending: Map<string, { resolve, reject, timer }>`；`handleMessage` 先比对 `event.source !== iframe.contentWindow` 直接 return（照抄 `src/utils/diagram/bridge.ts:173-213`）；`callback` 帧统一走一个内部 `dispatcher`；`dispose()` 清空 `pending` 与 `timers`。

`METHOD_CAPABILITIES` 表按 Spec §5.3 逐条写死。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run src/plugins/__tests__/channel.test.ts`
Expected: PASS（5 个用例）

- [ ] **Step 5: 提交**

```bash
git add src/plugins/channel.ts src/plugins/__tests__/channel.test.ts
git commit -m "feat(plugins): postMessage 通道（能力校验、请求配对、超时）"
```

---

### Task 11: 文档 broker

**Files:**
- Create: `src/plugins/document-broker.ts`
- Create: `src/plugins/__tests__/document-broker.test.ts`

**Interfaces:**
- Consumes: `hashDocumentContent`（`src/utils/ai/document-revision.ts`）
- Produces:
  ```ts
  interface BrokerStore {
    read(tabId: string): { content: string; fileName: string; format: string } | null
    /** 必须实现为「写内存 + 置脏」（Spec §8.5 / D7），由 updateTabContent 提供 */
    applyContent(tabId: string, content: string): void
  }
  interface DocumentBroker {
    read(tabId: string): { content: string; revision: number; contentHash: string; fileName: string; format: string }
    write(input: { tabId: string; content: string; baseRevision: number; contentHash: string }):
      { ok: true; revision: number } | { ok: false; code: 'E_CONFLICT' | 'E_NO_TAB'; currentRevision?: number }
    revisionOf(tabId: string): number
    /** 外部改动时调用，revision++ 使旧 baseRevision 失效 */
    bumpExternal(tabId: string): void
  }
  createDocumentBroker(store: BrokerStore): DocumentBroker
  ```
  **语义硬约束**：`write` 只改内存并置 `modified = true`，**不落盘**。落盘由内核 `saveFile()` 负责（D7）。

- [ ] **Step 1: 写失败测试**

```ts
// src/plugins/__tests__/document-broker.test.ts
import { describe, expect, it } from 'vitest'
import { createDocumentBroker } from '../document-broker'

const mk = () => {
  const tabs = new Map([['t1', { content: 'v1', fileName: 'a.md', format: 'markdown' }]])
  return createDocumentBroker({
    read: (id) => tabs.get(id) ?? null,
    applyContent: (id, c) => { const t = tabs.get(id)!; tabs.set(id, { ...t, content: c }) }
  })
}

describe('document broker', () => {
  it('read 返回 revision=0 的初始内容与哈希', () => {
    const b = mk()
    const r = b.read('t1')
    expect(r).toMatchObject({ content: 'v1', revision: 0 })
    expect(r.contentHash).toHaveLength(64)
  })

  it('baseRevision 匹配时写入成功并递增 revision', () => {
    const b = mk()
    const { contentHash } = b.read('t1')
    expect(b.write({ tabId: 't1', content: 'v2', baseRevision: 0, contentHash })).toEqual({ ok: true, revision: 1 })
    expect(b.read('t1').content).toBe('v2')
  })

  it('baseRevision 落后时返回 E_CONFLICT 且不写入', () => {
    const b = mk()
    const { contentHash } = b.read('t1')
    b.write({ tabId: 't1', content: 'v2', baseRevision: 0, contentHash })
    const stale = { contentHash: b.read('t1').contentHash }
    expect(b.write({ tabId: 't1', content: 'v3', baseRevision: 0, contentHash: stale.contentHash }))
      .toEqual({ ok: false, code: 'E_CONFLICT', currentRevision: 1 })
    expect(b.read('t1').content).toBe('v2')
  })

  it('contentHash 与基线不一致时也判冲突（外部改动）', () => {
    const b = mk()
    expect(b.write({ tabId: 't1', content: 'v2', baseRevision: 0, contentHash: 'deadbeef' }).ok).toBe(false)
  })

  it('未知标签返回 E_NO_TAB', () => {
    expect(createDocumentBroker({ read: () => null, applyContent: () => {} })
      .write({ tabId: 'x', content: '', baseRevision: 0, contentHash: '' }))
      .toEqual({ ok: false, code: 'E_NO_TAB' })
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run src/plugins/__tests__/document-broker.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

`revision` 存 broker 内部 `Map<tabId, number>`，从 0 起。`write` 依次校验：标签存在 → `baseRevision === revisionOf` → `hashDocumentContent(当前 content) === 传入 contentHash` → `applyContent` → `revision++`。任一不符返回对应错误，**不写入**。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run src/plugins/__tests__/document-broker.test.ts`
Expected: PASS（5 个用例）

- [ ] **Step 5: 提交**

```bash
git add src/plugins/document-broker.ts src/plugins/__tests__/document-broker.test.ts
git commit -m "feat(plugins): 文档 broker，写入带 revision 与内容哈希双校验"
```

---

### Task 12: iframe 宿主组件与握手

**Files:**
- Create: `src/components/plugins/PluginEditorHost.vue`
- Create: `src/components/plugins/__tests__/PluginEditorHost.test.ts`

**Interfaces:**
- Consumes: `createPluginChannel`（Task 10）、`createDocumentBroker`（Task 11）、`registerEditor`（Task 2）
- Produces:
  - 组件 props `{ pluginId: string; tabId: string }`
  - `PLUGIN_BRIDGE_SCRIPT: string`（Task 8 的协议在 `index.html` 里注入它）
  - `registerPluginEditors(plugins: DiscoveredPlugin[]): () => void` —— 读每个清单的 `contributes.customEditors`，用 `registerEditor` 把 `selector.filenamePattern` 转成 `match` 函数（`*.pdf` → 后缀相等；`**/*.x` 目前不支持，遇到时记警告跳过），`component` 固定为 `PluginEditorHost`
  - 行为：iframe `load` 后 `invoke('activate')`，5s 未回握手则渲染错误态

- [ ] **Step 1: 写失败测试**

```ts
// src/components/plugins/__tests__/PluginEditorHost.test.ts
import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import PluginEditorHost from '../PluginEditorHost.vue'

vi.mock('../../../plugins/channel', () => ({
  createPluginChannel: () => ({ request: vi.fn(() => new Promise(() => {})), onEvent: () => () => {}, handleMessage: vi.fn(), dispose: vi.fn() })
}))

describe('PluginEditorHost', () => {
  it('iframe 的 src 指向插件协议，且带 sandbox', () => {
    const w = mount(PluginEditorHost, { props: { pluginId: 'inkase.pdf', tabId: 't1' } })
    const frame = w.get('iframe')
    expect(frame.attributes('src')).toBe('inkase-plugin://inkase.pdf/index.html')
    expect(frame.attributes('sandbox')).toBe('allow-scripts allow-same-origin')
  })

  it('握手超时后显示错误态而不是空白', async () => {
    vi.useFakeTimers()
    const w = mount(PluginEditorHost, { props: { pluginId: 'inkase.pdf', tabId: 't1' } })
    await w.get('iframe').trigger('load')
    vi.advanceTimersByTime(5001)
    await w.vm.$nextTick()
    expect(w.text()).toContain('插件启动失败')
    vi.useRealTimers()
  })

  it('卸载时销毁通道（不留悬挂 pending）', () => {
    const dispose = vi.fn()
    vi.mocked(createPluginChannel).mockReturnValue({
      call: vi.fn(() => new Promise(() => {})),
      invoke: vi.fn(() => new Promise(() => {})),
      onRequest: () => () => {},
      onEvent: () => () => {},
      registerCallback: () => 'h',
      handleMessage: vi.fn(),
      dispose
    } as never)
    const w = mount(PluginEditorHost, { props: { pluginId: 'inkase.pdf', tabId: 't1' } })
    w.unmount()
    expect(dispose).toHaveBeenCalledOnce()
  })
})
```


- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run src/components/plugins/__tests__/PluginEditorHost.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现组件与桥脚本**

组件结构：`<iframe :src="`inkase-plugin://${pluginId}/index.html`" sandbox="allow-scripts allow-same-origin" @load="onLoad" />` + 三态视图（loading / ready / error）。

`PLUGIN_BRIDGE_SCRIPT` 是注入到插件 `index.html` 的字符串常量，内容：暴露 `window.inkase` 对象（`onActivate` / `request` / `on`），并用 `window.addEventListener('message')` 接收宿主帧。**它不含业务逻辑**，只做编解码转发。

`onLoad` 里创建 channel，`invoke('activate', { pluginId, apiVersion: 1 })` 等握手；超时 5s 切错误态。`onBeforeUnmount` 调 `dispose()`，同时从 `registerDocumentFlusher` 注销该标签的冲刷函数（Task 4）。

`registerPluginEditors(plugins)` 与组件同文件导出：遍历 `contributes.customEditors`，把每个 `selector.filenamePattern`（只支持 `*.<ext>` 形式）转成 `match: (ctx) => ctx.fileName.toLowerCase().endsWith(ext)`，以 `pluginId` 作为 `registerEditor` 的 id。启动时（`App.vue` 或 `src/main.ts`）在 `listPlugins()` 返回后调用一次。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run src/components/plugins/__tests__/PluginEditorHost.test.ts`
Expected: PASS（3 个用例）

- [ ] **Step 5: 提交**

```bash
git add src/components/plugins
git commit -m "feat(plugins): 插件 iframe 宿主组件与握手超时处理"
```

---

### Task 13: 资产协议与 capability token

**Files:**
- Create: `electron/plugins/asset-protocol.ts`
- Create: `electron/plugins/__tests__/asset-protocol.test.ts`
- Modify: `electron/main.ts`（注册协议）、`electron/plugins/handlers.ts`（签发 token）

**Interfaces:**
- Produces: `ASSET_SCHEME = 'inkase-asset'`；`interface AssetTokenPayload { v: 1; pluginId: string; tabId: string; root: string; allow: string[]; exp: number }`；`signAssetToken(payload: AssetTokenPayload, secret: string): string`；`verifyAssetToken(token: string, secret: string, now?: number): AssetTokenPayload | null`；`resolveAssetPath(payload: AssetTokenPayload, segments: string[]): string | null`（同时校验 `allow`）；`registerAssetSchemePrivileges(): void`；`registerAssetProtocol(deps: { secret: string; realpath: (p: string) => string; isWithinRoot: (root: string, target: string) => boolean }): void`
- Consumes: 根内包含判断的既有语义（`electron/workspace/workspace-authorization.ts:52-58`）

- [ ] **Step 1: 写失败测试**

```ts
// electron/plugins/__tests__/asset-protocol.test.ts
import { describe, expect, it } from 'vitest'
import { resolveAssetPath, signAssetToken, verifyAssetToken } from '../asset-protocol'

const secret = 'test-secret'
const expires = 2000
const container = { v: 1 as const, pluginId: 'inkase.pdf', tabId: 't1', root: 'C:\\tmp\\mdx1', allow: ['*'], exp: expires }
const single = { v: 1 as const, pluginId: 'inkase.pdf', tabId: 't1', root: 'C:\\docs', allow: ['a.pdf'], exp: expires }

describe('asset token', () => {
  it('签发后可验证', () => {
    expect(verifyAssetToken(signAssetToken(container, secret), secret, 1000)).toMatchObject({ tabId: 't1' })
  })

  it('过期后失效', () => {
    expect(verifyAssetToken(signAssetToken(container, secret), secret, 2001)).toBeNull()
  })

  it('篡改后失效', () => {
    const t = signAssetToken(container, secret)
    expect(verifyAssetToken(t.slice(0, -1) + 'x', secret, 1000)).toBeNull()
  })

  it('拒绝 ../ 逃逸', () => {
    expect(resolveAssetPath(container, ['..', 'secret.txt'])).toBeNull()
  })

  it('拒绝绝对路径段', () => {
    expect(resolveAssetPath(container, ['', 'etc', 'passwd'])).toBeNull()
  })

  it('容器根的 * 放行正常相对路径', () => {
    expect(resolveAssetPath(container, ['assets', 'a.png'])?.replace(/\\/g, '/'))
      .toMatch(/tmp\/mdx1\/assets\/a\.png$/)
  })

  it('单文件根只放行 allow 中的那一个文件', () => {
    expect(resolveAssetPath(single, ['a.pdf'])).not.toBeNull()
    expect(resolveAssetPath(single, ['b.pdf'])).toBeNull()
    expect(resolveAssetPath(single, ['sub', 'a.pdf'])).toBeNull()
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run electron/plugins/__tests__/asset-protocol.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

token 格式：`base64url(JSON payload) + '.' + base64url(HMAC-SHA256(payloadB64, secret))`。`secret` 在 `main.ts` 启动时用 `randomUUID()` 生成，**仅存内存**（应用重启后旧 token 自然失效）。

`resolveAssetPath` 严格按 Spec §8.4 的十步顺序：拒绝 `.`、`..`、空段、含 `/` `\` 的段 → `path.resolve(root, ...segments)` → `realpath` → 根内包含判断 → 命中 `allow`（`'*'` 放行，否则必须**精确等于**某个条目）。顺序不能调换，`allow` 必须在根内校验之后。

`allow` 的取值由调用方决定（Spec §8.4 表）：容器用 `['*']`，独立文件用 `[<文件名>]`。

协议响应：`200` + 正确 MIME + `Cache-Control: no-store`；越界/过期/不在 allow 一律 `403` 并写审计日志。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run electron/plugins/__tests__/asset-protocol.test.ts`
Expected: PASS（7 个用例）

- [ ] **Step 5: 提交**

```bash
git add electron/plugins/asset-protocol.ts electron/plugins/__tests__/asset-protocol.test.ts electron/main.ts
git commit -m "feat(plugins): inkase-asset 协议与 capability token（HMAC + 过期 + 根内校验）"
```

---

### Task 14: PDF 插件（第一个内置插件）

**Files:**
- Create: `resources/plugins/inkase.pdf/plugin.json`
- Create: `resources/plugins/inkase.pdf/index.html`
- Create: `resources/plugins/inkase.pdf/src/main.js`
- Create: `scripts/build-plugins.mjs`
- Modify: `package.json`（`build` 与 `dev` 前置调用 `node scripts/build-plugins.mjs`）

**Interfaces:**
- Consumes: 桥脚本 `window.inkase`（Task 12 注入）、`asset.url` / `state.get` / `state.set`（Spec §5.3）
- Produces: 可被宿主发现的 `inkase.pdf` 插件；`contributes.customEditors[0].selector = [{ filenamePattern: '*.pdf' }]`

- [ ] **Step 1: 写清单与最小页面（失败验证方式：宿主报「插件启动失败」）**

`plugin.json`：

```json
{
  "id": "inkase.pdf",
  "name": "PDF 阅读器",
  "version": "1.0.0",
  "publisher": "inkase",
  "description": "在 iframe 内用 pdf.js 渲染 PDF。",
  "engines": { "inkase": ">=0.5.0" },
  "main": "index.html",
  "activationEvents": ["onDocument:*.pdf"],
  "capabilities": ["document:read", "asset:read", "state"],
  "contributes": {
    "customEditors": [
      { "id": "inkase.pdf.viewer", "viewLabel": "PDF", "selector": [{ "filenamePattern": "*.pdf" }], "priority": "default" }
    ]
  }
}
```

`index.html`：只有 `<div id="app">`、`<canvas>` 与 `<script type="module" src="./src/main.js">`。

- [ ] **Step 2: 跑宿主确认失败**

Run: `pnpm run dev`，打开任意 `.pdf`
Expected: 插件面板显示「插件启动失败」（因为 `main.js` 还没实现握手）

- [ ] **Step 3: 实现插件**

`main.js` 要点：
1. 监听 `window.inkase.onActivate`，回 `{ ready: true, apiVersion: 1 }`。
2. 收 `document.open` 后调 `inkase.request('asset.url', { tabId, packPath: '__document__' })` 拿 URL，再 `fetch(url)` 得 `ArrayBuffer` 交给 `pdfjsLib.getDocument({ data })`。
3. 渲染：`page.render({ canvasContext, viewport })`；翻页/缩放写 `state.set({ tabId, key: 'pdf.position', value: { page, scale } })`。
4. **不要**请求 document 正文（PDF 是二进制，正文为空）；`document:read` 声明只为拿 `fileName`。

`scripts/build-plugins.mjs`：把 `pdfjs-dist` 的 `build/pdf.min.mjs` 与 `build/pdf.worker.min.mjs` 拷进 `resources/plugins/inkase.pdf/vendor/`，并把 `src/*.js` 原样输出。脚本幂等，缺依赖时给出中文提示并不阻断 `dev`（沿用 `scripts/fetch-drawio.mjs --optional` 的思路）。

- [ ] **Step 4: 手工验收**

Run: `pnpm run dev`
Expected：
- 打开 `.pdf` 显示第一页，分辨率正常；
- 翻到第 3 页 → 切到别的标签 → 切回，仍在第 3 页；
- DevTools 里 `document.querySelector('iframe').src` 为 `inkase-plugin://inkase.pdf/index.html`；
- 插件内 `fetch('https://example.com')` 被 CSP 拦截（控制台报 `connect-src`）。

- [ ] **Step 5: 提交**

```bash
git add resources/plugins/inkase.pdf scripts/build-plugins.mjs package.json
git commit -m "feat(plugins): 首个内置插件 PDF 阅读器"
```

---

### Task 15: 构建产物校验

**Files:**
- Modify: `build/after-pack.cjs`
- Modify: `build/__tests__/after-pack.test.ts`
- Modify: `electron-builder.yml:56-68`

**Interfaces:**
- Consumes: 无
- Produces: `ensurePluginBundles(resourcesPath: string): void`（缺失时 `throw`，消息含缺失文件路径）

- [ ] **Step 1: 写失败测试**

```ts
// build/__tests__/after-pack.test.ts 追加
it('缺少内置插件时构建失败', () => {
  const dir = mkTempResources() // 只放 drawio 与 rg，不放 plugins
  expect(() => ensurePluginBundles(dir)).toThrow(/plugins\/inkase\.pdf\/plugin\.json/)
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run build/__tests__/after-pack.test.ts`
Expected: FAIL — `ensurePluginBundles is not a function`

- [ ] **Step 3: 实现校验并接进打包**

`ensurePluginBundles` 检查三个文件存在且非空：`plugins/inkase.pdf/{plugin.json,index.html}`（本阶段只需 PDF；drawio 与 mindmap 在后续计划里加入同一函数）。`electron-builder.yml` 的 `extraResources` 增加：

```yaml
  - from: resources/plugins
    to: plugins
    filter:
      - '**/*'
```

`afterPack` 里与 `ensureDiagramWebapp` 并列调用。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run build/__tests__/after-pack.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add build electron-builder.yml
git commit -m "build: 校验内置插件产物齐全，缺失则构建失败"
```

---

### Task 16: 端到端集成测试与安全用例

**Files:**
- Create: `src/plugins/__tests__/e2e-plugin.test.ts`
- Create: `src/plugins/__tests__/fixtures/fake-plugin.ts`

**Interfaces:**
- Consumes: Task 10/11/12 的全部产物
- Produces: 可复用的测试插件工厂 `createFakePlugin(overrides: Partial<PluginManifest>): DiscoveredPlugin`

- [ ] **Step 1: 写测试**

```ts
// src/plugins/__tests__/e2e-plugin.test.ts
import { describe, expect, it, vi } from 'vitest'
import { METHOD_CAPABILITIES, createPluginChannel } from '../channel'
import { createDocumentBroker } from '../document-broker'

// 本文件内的测试替身
const fakeIframe = { contentWindow: {} } as unknown as HTMLIFrameElement
const noop = () => {}
const mkBroker = () => {
  const tabs = new Map([['t1', { content: 'v1', fileName: 'a.pdf', format: 'pdf' }]])
  return createDocumentBroker({
    read: (id) => tabs.get(id) ?? null,
    applyContent: (id, c) => { const t = tabs.get(id)!; tabs.set(id, { ...t, content: c }) }
  })
}

describe('插件端到端', () => {
  it('未声明 document:write 的插件写文档被拒', async () => {
    const ch = createPluginChannel({ iframe: fakeIframe, pluginId: 'p', capabilities: new Set(['document:read']), post: noop })
    await expect(ch.call('document.write', {})).rejects.toMatchObject({ code: 'E_PERMISSION' })
  })

  it('读写往返：写入后 read 拿到新内容与新 revision', () => {
    const b = mkBroker()
    const first = b.read('t1')
    expect(b.write({ tabId: 't1', content: 'v2', baseRevision: first.revision, contentHash: first.contentHash }))
      .toEqual({ ok: true, revision: 1 })
    expect(b.read('t1')).toMatchObject({ content: 'v2', revision: 1 })
  })

  it('能力表覆盖 Spec §7.4 的全部方法（防止漏配）', () => {
    expect(Object.keys(METHOD_CAPABILITIES).sort()).toEqual([
      'asset.add', 'asset.list', 'asset.openExternal', 'asset.remove', 'asset.saveAs', 'asset.url',
      'clipboard.writeText', 'dialog.pickFile',
      'document.read', 'document.setDirty', 'document.write',
      'export.image', 'log', 'menu.show', 'shell.openExternal',
      'state.get', 'state.set', 'status.set'
    ])
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run src/plugins/__tests__/e2e-plugin.test.ts`
Expected: FAIL — `METHOD_CAPABILITIES` 未导出

- [ ] **Step 3: 导出能力表并补齐缺失方法**

从 `src/plugins/channel.ts` 导出 `METHOD_CAPABILITIES: Record<string, PluginCapability | null>`（`log` 为 `null` 表示无需声明）。补齐 Spec §7.4 表里尚未实现的方法桩（`asset.add` / `asset.remove` / `asset.saveAs` / `asset.openExternal` / `asset.list` / `export.image` / `menu.show` / `status.set` / `dialog.pickFile` / `clipboard.writeText` / `shell.openExternal`），每个桩先返回 `{ code: 'E_NOT_IMPLEMENTED' }`，并在后续计划里逐个接线。

- [ ] **Step 4: 跑测试与全量回归**

Run: `pnpm vitest run && pnpm run typecheck`
Expected: 全绿；196 个既有测试文件无回归

- [ ] **Step 5: 提交**

```bash
git add src/plugins
git commit -m "test(plugins): 端到端集成测试与能力表完备性校验"
```

---

### Task 17: 插件管理界面（内核）

**Files:**
- Create: `electron/plugins/state-store.ts`
- Create: `electron/plugins/__tests__/state-store.test.ts`
- Create: `src/stores/plugins.ts`
- Create: `src/components/plugins/PluginUnavailable.vue`
- Create: `src/components/settings/sections/PluginsSection.vue`
- Create: `src/components/settings/__tests__/plugins-section.test.ts`
- Modify: `electron/plugins/handlers.ts`（新增 ENABLE / DISABLE / REVEAL / RELOAD）、`electron/preload.ts`、`src/main.ts`（注册分节）、`src/components/editor/EditorPanel.vue`（不可降级格式回退到占位）

**Interfaces:**
- Consumes: `discoverPlugins`（Task 7）、`registerSettingsSection`（Task 5）
- Produces:
  ```ts
  interface PluginStateFile {
    version: 1
    plugins: Record<string, { enabled: boolean; grants: Record<string, 'always' | 'denied'> }>
  }
  readPluginState(userDataPath: string): PluginStateFile
  writePluginState(userDataPath: string, state: PluginStateFile): void   // 临时文件 + rename 原子写
  isPluginEnabled(state: PluginStateFile, id: string): boolean

  interface PluginListItem {
    id: string; name: string; version: string; publisher: string
    tier: 'builtin' | 'verified' | 'unverified'
    enabled: boolean
    status: 'ready' | 'disabled' | 'error'
    error?: { code: string; message: string }
    viewLabels: string[]
    formats: string[]
    capabilities: string[]
    dir: string
    builtin: boolean
  }
  ```
  IPC：`PLUGIN.ENABLE = 'plugin:enable'`（`{ id, enabled }`）、`PLUGIN.REVEAL = 'plugin:reveal'`、`PLUGIN.RELOAD = 'plugin:reload'`
  Pinia：`usePluginStore()` → `{ items, load(), setEnabled(id, enabled), reveal(id), reload(id) }`

- [ ] **Step 1: 写失败测试**

```ts
// electron/plugins/__tests__/state-store.test.ts
import { describe, expect, it } from 'vitest'
import { isPluginEnabled, readPluginState, writePluginState } from '../state-store'

describe('plugin state store', () => {
  it('文件不存在时返回默认值（全启用、无授予）', () => {
    const s = readPluginState('/nonexistent/x.json')
    expect(s).toEqual({ version: 1, plugins: {} })
    expect(isPluginEnabled(s, 'inkase.pdf')).toBe(true)
  })

  it('往返读写保持内容', () => {
    const p = tmpPath()
    writePluginState(p, { version: 1, plugins: { 'acme.x': { enabled: false, grants: { 'document:write': 'always' } } } })
    const s = readPluginState(p)
    expect(s.plugins['acme.x'].enabled).toBe(false)
    expect(isPluginEnabled(s, 'acme.x')).toBe(false)
  })

  it('文件损坏时回退默认值而不是抛错', () => {
    const p = tmpPath()
    require('node:fs').writeFileSync(p, '{broken')
    expect(() => readPluginState(p)).not.toThrow()
    expect(readPluginState(p).version).toBe(1)
  })
})
```

```ts
// src/components/settings/__tests__/plugins-section.test.ts
import { mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import PluginsSection from '../sections/PluginsSection.vue'
import { usePluginStore } from '../../../stores/plugins'

const items = (over: object[] = []) => ([
  { id: 'inkase.pdf', name: 'PDF 阅读器', version: '1.0.0', publisher: 'inkase',
    tier: 'builtin', enabled: true, status: 'ready', viewLabels: ['PDF'],
    formats: ['*.pdf'], capabilities: ['document:read'], dir: 'C:/x', builtin: true },
  ...over
])

describe('PluginsSection', () => {
  it('内置插件显示「内置」徽标与关联格式', () => {
    const store = usePluginStore(); store.items = items() as never
    const w = mount(PluginsSection)
    expect(w.text()).toContain('PDF 阅读器')
    expect(w.text()).toContain('内置')
    expect(w.text()).toContain('*.pdf')
  })

  it('加载失败的插件显示错误码', () => {
    const store = usePluginStore()
    store.items = items([{ id: 'acme.x', name: 'Acme', version: '1.0.0', publisher: 'a',
      tier: 'unverified', enabled: true, status: 'error',
      error: { code: 'E_MANIFEST_MAIN', message: '入口不存在' },
      viewLabels: [], formats: [], capabilities: [], dir: 'C:/y', builtin: false }]) as never
    const w = mount(PluginsSection)
    expect(w.text()).toContain('E_MANIFEST_MAIN')
  })

  it('切换开关调用 setEnabled 并带插件 id', async () => {
    const store = usePluginStore()
    const spy = vi.spyOn(store, 'setEnabled').mockResolvedValue()
    store.items = items() as never
    const w = mount(PluginsSection)
    await w.get('[role="switch"]').trigger('click')
    expect(spy).toHaveBeenCalledWith('inkase.pdf', false)
  })

  it('存在本地插件时显示未审核提示', () => {
    const store = usePluginStore()
    store.items = items([{ id: 'acme.x', name: 'Acme', version: '1.0.0', publisher: 'a',
      tier: 'unverified', enabled: true, status: 'ready', viewLabels: [],
      formats: [], capabilities: [], dir: 'C:/y', builtin: false }]) as never
    expect(mount(PluginsSection).text()).toContain('未经过审核')
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run electron/plugins/__tests__/state-store.test.ts src/components/settings/__tests__/plugins-section.test.ts`
Expected: FAIL — 模块不存在

- [ ] **Step 3: 实现**

1. `state-store.ts`：默认值 `{ version: 1, plugins: {} }`；`isPluginEnabled` 在无记录时返回 `true`；写入用 `writeFileSync(tmp)` + `renameSync(tmp, target)`；`JSON.parse` 包 `try/catch`，失败回退默认值。
2. `handlers.ts`：`PLUGIN.LIST` 把 `DiscoveredPlugin[]` + `state` 合成 `PluginListItem[]`（`status` 由「有无 error」与 `enabled` 决定）；`ENABLE` 写 state 并返回最新列表；`REVEAL` 走 `shell.showItemInFolder`；`RELOAD` 重新 `discoverPlugins` 该目录。
3. `src/stores/plugins.ts`：`items` 用 `ref<PluginListItem[]>([])`，`setEnabled` 先乐观更新再 `invoke`，失败回滚。
4. `PluginsSection.vue`：按 Spec §10.3 的布局与能力中文解释表实现；开关用 `role="switch"` + `aria-checked`；`error` 行红底显示 `error.code`；本地插件存在时顶部显示「本地插件未经过审核，请确认来源可信」；空列表时底部给「如何编写插件」说明。
5. `PluginUnavailable.vue`：按 Spec §10.2 实现——props `{ fileName, format, reason: 'disabled'|'missing'|'error', errorCode? }`；主按钮「启用并打开」→ `PLUGIN.ENABLE` 成功后再打开该文件；次按钮「打开插件设置」→ `window.dispatchEvent(new CustomEvent('inkase:open-settings', { detail: { section: 'plugins' } }))`；`reason === 'missing'` 时不给主按钮。
6. `EditorPanel.vue`：`resolveEditor` 返回 `null` 且格式属于 `pdf`/`mindmap` 时渲染 `PluginUnavailable`（`reason` 由 store 判定），其余格式仍回退文本编辑器。
7. `src/main.ts` 调 `registerSettingsSection({ id: 'plugins', label: '插件', icon: IconPlug, desc: '管理内置与本地插件。', component: PluginsSection })`。

- [ ] **Step 4: 跑测试与回归**

Run: `pnpm vitest run src/components/settings electron/plugins`
Expected: PASS（含既有 `settings-dialog.test.ts`）

- [ ] **Step 5: 手工验收 + 提交**

Run: `pnpm run dev` → 设置 → 插件
Expected：三个内置插件在列表；关掉 PDF 插件后打开 `.pdf` 出现占位页；把某个 `plugin.json` 改坏后该行红底显示错误码。

```bash
git add electron/plugins src/stores/plugins.ts src/components/settings
git commit -m "feat(plugins): 插件管理界面与启用状态持久化"
```

---

### Task 18: 沙箱隔离冒烟脚本

**Files:**
- Create: `scripts/smoke-plugin.mjs`
- Create: `resources/plugins/__probe__/plugin.json`
- Create: `resources/plugins/__probe__/index.html`
- Modify: `electron/main.ts`（处理 `--plugin-sandbox-probe`）、`package.json`（`scripts.smoke:plugin`）

**Interfaces:**
- Consumes: `registerPluginProtocol`（Task 8）、`registerPluginSchemePrivileges`（Task 8）
- Produces: `npm run smoke:plugin` 退出码 0/1；控制台输出 `PROBE_RESULT {"isolated":true}`

- [ ] **Step 1: 写探针插件与脚本**

`resources/plugins/__probe__/index.html`：

```html
<!doctype html><meta charset="utf-8">
<script>
  let isolated = false
  try { void parent.document.body; isolated = false } catch { isolated = true }
  let canRequire = false
  try { void require('fs'); canRequire = true } catch {}
  window.inkase?.ready?.()
  const report = () => window.inkase?.request?.('log', {
    level: 'info', message: 'PROBE_RESULT ' + JSON.stringify({ isolated, canRequire })
  })
  setTimeout(report, 300)
</script>
```

`scripts/smoke-plugin.mjs`：用 `child_process.spawn` 启动 `electron .` 并带 `--plugin-sandbox-probe`，监听 stdout 中的 `PROBE_RESULT` 行；30s 超时；`isolated === true && canRequire === false` → 退出 0，否则退出 1 并打印原因。

`electron/main.ts` 的 `--plugin-sandbox-probe` 分支：注册完两个协议后，创建一个隐藏 `BrowserWindow` 加载 `inkase-plugin://__probe__/index.html`，`webContents.on('console-message')` 或 `PLUGIN` 日志通道收到结果后打印并 `app.exit(...)`。

- [ ] **Step 2: 运行确认当前失败（或通过）**

Run: `pnpm run smoke:plugin`
Expected（实现正确时）：`PROBE_RESULT {"isolated":true,"canRequire":false}` 且退出码 0

- [ ] **Step 3: 修正 `iframe` 属性**

若 `isolated` 为 `false`，说明同源判定与 Spec §8.2 的假设不符：把 `PluginEditorHost.vue` 的 `sandbox` 从 `allow-scripts allow-same-origin` 改为 `allow-scripts`（退回 opaque origin），并在 Spec §8.2 记录实测结论。

- [ ] **Step 4: 复跑至通过**

Run: `pnpm run smoke:plugin`
Expected: 退出码 0

- [ ] **Step 5: 提交**

```bash
git add scripts/smoke-plugin.mjs resources/plugins/__probe__ electron/main.ts package.json
git commit -m "test(plugins): 沙箱隔离冒烟脚本，验证插件读不到宿主 DOM"
```

---

## 完成标准（阶段 0–2 交付验收）

依次全部满足才算完成：

- [ ] `pnpm vitest run` 全绿（既有 196 文件 + 新增约 10 个）
- [ ] `pnpm run typecheck` 通过（node 与 web 两段）
- [ ] `pnpm run dev` 打开 `.pdf` 由插件渲染，翻页位置可恢复
- [ ] 禁用 PDF 插件后打开 `.pdf`，出现 `PluginUnavailable` 占位，按钮能重新启用并打开（注意：`.pdf` 是二进制，**不提供**文本降级）
- [ ] 打开 `.drawio` 仍走内核文本编辑器（可降级格式不受影响）
- [ ] 插件内 `fetch('https://…')` 被 CSP 拦截
- [ ] `inkase-plugin://inkase.pdf/../../package.json` 返回 403
- [ ] `npm run smoke:plugin` 退出码 0（`parent.document` 抛错、`require` 不可用）
- [ ] 设置 → 插件：能启停、能看到坏清单的错误码
- [ ] `pnpm run build:win` 成功，且 `after-pack` 校验通过
- [ ] `git log` 上每个任务一个提交，信息符合规范

---

## 后续计划（不在本次范围）

| 计划 | 内容 | 依赖 |
|---|---|---|
| `2026-XX-XX-plugin-drawio.md` | 把 `resources/drawio` 迁成 `inkase.drawio` 插件，验证双向读写 + 跨域快捷键 + 保存前冲刷 + `status.set` 图元计数 | 本计划完成 |
| `2026-XX-XX-plugin-mindmap.md` | 思维导图迁成插件，真实实现 `asset.list` / `asset.add` / `asset.remove` / `asset.saveAs` / `asset.openExternal` / `export.image` / `menu.show` | 上一项完成 |
| `2026-XX-XX-plugin-ecosystem.md` | 第三方安装/卸载、`verified` 签名、`PluginGrantDialog` 审批、审计日志查看器 | 三个内置插件全部迁完 |
