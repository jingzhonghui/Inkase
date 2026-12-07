# Inkase 思维导图插件迁移 · 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把内核直连的思维导图编辑器迁成第三个内置插件 `inkase.mindmap`，借此**真实实现**协议表里早已登记、宿主却一直没挂的 9 个方法（`asset.list/add/remove/saveAs/openExternal`、`menu.show`、`clipboard.writeText`、`shell.openExternal`、`dialog.pickFile`），并让"内核只剩文本 / 图片 / HTML 预览"这条边界真正成立。

**Architecture:** 画布逻辑整块搬进插件 iframe（`resources/plugins/inkase.mindmap/web/`，构建时由 esbuild 打成单个 ESM，Vue 换成轻量响应式，Pinia store 换成 `window.inkase` 适配层）。宿主侧补两类能力：① `asset.*` 走「容器临时目录 + 现有 `inkmind-archive`」，终止在 `signAsset(allow=[...])` 的 token 上；② `menu.show` 由宿主用 `useListboxMenu` 那套自绘浮层渲染，选中后回传 `menu.result`。保存前冲刷、`status.set`、`export.image`、`state.set('viewport')` 复用 drawio 已经跑通的通道。

**Tech Stack:** Electron 34 · Vue 3.5 · TypeScript 5.7 · vitest 2 · esbuild · mind-elixir 5.15.1

**Spec:** `docs/2026-12-01-inkase-plugin-system-design.md` §7.4、§8.4、§11.3

## Global Constraints

- 宿主 CSP（`index.html:6`）`script-src` 永不加 `unsafe-eval` / `unsafe-inline`；插件 CSP 仍由 `buildPluginCsp(policy)` 生成，插件不可覆盖。
- 插件永远拿不到绝对路径。`asset.url` 返回的仍是 `inkase-asset://<token>/<packPath>`，**唯一的 token 签发口**是主进程 `PLUGIN.SIGN_ASSET`；渲染层新增的参数只负责把 `root` / `allow` 算对。
- 任何文档写入必须带 `baseRevision` + `contentHash`，冲突返回 `E_CONFLICT`，禁止静默覆盖（沿用 `DocumentBroker`，不改）。
- 插件提交的 `content` / `menu.items` / `status.items` 一律作为数据渲染，禁止 `innerHTML`。
- 插件产物由 `scripts/build-plugins.mjs` 生成，**不参与** `electron.vite.config.ts` 的三段构建；`resources/plugins/*/web/` 与 `*/vendor/` 一并进 `.gitignore`，由 `postinstall` / `dev` / `build` 自动准备。

---

## Task 1: 主进程资产 token 支持「容器根 + 子路径」

**Files:**
- Modify: `electron/plugins/asset-protocol.ts`（`SignAssetInput` 增加 `root` / `allow`）
- Modify: `electron/plugins/handlers.ts`（`PLUGIN.SIGN_ASSET` 透传，校验 `root` 在允许范围内）
- Modify: `electron/preload.ts`、`electron/ipc/channels.ts`、`src/types/electron.d.ts`
- Test: `electron/plugins/__tests__/asset-protocol.test.ts`

**Interfaces:**
- Produces: `signAssetToken(input: { pluginId: string; tabId: string; path?: string; root?: string; allow?: string[] }, secret, now)`；`PLUGIN.SIGN_ASSET` 入参扩展为 `{ pluginId, tabId, path?, root?, allow? }`
- 语义：给了 `path` 且没给 `root` 时，沿用现在单文件根的算法（`root = dirname(path)`、`allow = [basename]`）；给了 `root` 时必须同时给 `allow`，`path` 被忽略。

- [ ] **Step 1: 写失败测试**

```ts
it('容器根：allow 列表逐项放行，其余 403', async () => {
  const input = { pluginId: 'inkase.mindmap', tabId: 't1', root: '/tmp/inkmind-1', allow: ['assets/images/a.png'] }
  const { token } = signAssetToken(input, secret, now)
  expect(await resolveAssetWith(rootOf, token, 'inkase.mindmap', 'assets/images/a.png')).toBe(200)
  expect(await resolveAssetWith(rootOf, token, 'inkase.mindmap', 'map.json')).toBe(403)
})

it('allow 为 * 时可访问根内任意文件，但穿出根仍 403', async () => { /* … */ })
it('root 与 path 都给时以 root 为准', () => { /* … */ })
it('缺 allow 的容器根请求被拒绝', () => { /* expect throws E_BAD_REQUEST */ })
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run electron/plugins/__tests__/asset-protocol.test.ts`
Expected: FAIL（`signAssetToken` 不认识 `root`）

- [ ] **Step 3: 实现**

`asset-protocol.ts` 里把「单文件根」的推导抽成 `resolveSignRoot(input)`，其它不动；`handlers.ts` 的 `PLUGIN.SIGN_ASSET` 只做**形状校验**——`root` 必须是绝对路径，`allow` 必须是非空字符串数组，且 `pluginId` 必须与渲染层声明的一致（沿用 `tabId` 的同一套越权检查），**不**做「这个目录是不是该文档的临时目录」的判断：渲染层拿到的临时目录本来就来自主进程 `OPEN` 的返回值（`mindMapAssets`），伪造一个根也只会拿到自己磁盘上已有文件的只读 token，且 `allow` 仍然要过根内校验。

- [ ] **Step 4: 跑测试与回归**

Run: `pnpm vitest run electron/plugins`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add electron/plugins electron/preload.ts electron/ipc/channels.ts src/types/electron.d.ts
git commit -m "feat(plugins): 资产 token 支持容器根与 allow 清单"
```

---

## Task 2: 宿主实现 `asset.*` 五个方法

**Files:**
- Create: `src/plugins/asset-host.ts`
- Modify: `src/plugins/host.ts`（挂 `asset.url` / `asset.list` / `asset.add` / `asset.remove` / `asset.saveAs` / `asset.openExternal`）
- Modify: `src/components/plugins/PluginEditorHost.vue`（把 `mindMapAssets` 与 `documentPath` 交给 host）
- Modify: `electron/ipc/mindmap-handlers.ts`（新增按**包内路径**操作的三个通道：`ADD_ASSET_FROM` / `REMOVE_ASSET` / `SAVE_ASSET`）
- Test: `src/plugins/__tests__/asset-host.test.ts`

**Interfaces:**
- Produces: `createAssetHost(opts: { pluginId, tabId, documentPath, assetRoot, assetMap, api }): AssetHost`，其中 `api` 是 electronAPI 的最小切片（测试可注入假实现）；`AssetHost.url(packPath)` / `list()` / `add(kind)` / `remove(packPath)` / `saveAs(packPath, suggestedName)` / `openExternal(packPath)`
- `assetRoot` 取 `assetMap` 里**第一个绝对路径的 dirname 再往上两级**（`assets/images/x.png` → 解压根）；`assetMap` 为空（未保存的新导图）时 `asset.url` 抛 `E_NOT_SAVED`，与内核「请先保存导图再插入资源」同一句文案。

- [ ] **Step 1: 写失败测试**

```ts
it('asset.url 对包内任何条目都给出 inkase-asset URL', async () => {
  const host = createAssetHost({ /* assetMap: { 'assets/images/a.png': '/tmp/x/assets/images/a.png' } */ })
  const { url } = await host.url('assets/images/a.png')
  expect(url).toMatch(/^inkase-asset:/)
  expect(signAsset).toHaveBeenCalledWith(expect.objectContaining({ allow: ['assets/images/a.png'] }))
})

it('未保存的导图拒绝资产访问', async () => { /* assetMap 为空 → E_NOT_SAVED */ })
it('asset.list 只列 assets/ 下条目', async () => { /* … */ })
it('asset.remove 不允许删 map.json', async () => { /* E_BAD_REQUEST */ })
it('asset.openExternal 只接受已存在的包内路径', async () => { /* … */ })
```

- [ ] **Step 2: 跑测试确认失败** → `pnpm vitest run src/plugins/__tests__/asset-host.test.ts`，FAIL

- [ ] **Step 3: 实现**

`asset.add` 走 `ADD_ASSET_FROM`（新通道）：主进程拿到 `documentPath` 与 `kind`，弹文件框，`storeAsset` 后返回 `{ src, absolutePath, name, size, mime }`，与现有 `ADD_ASSET` 逐字一致，只是不再让渲染层"先选文件再传绝对路径"——插件根本不该知道绝对路径。`asset.remove` 只解压目录内 `fs.rmSync`，并拒绝非 `assets/` 前缀。`asset.saveAs` 复用 `SAVE_ASSET_AS` 但入参换成 `(documentPath, packPath)`。

- [ ] **Step 4: 跑测试与回归** → `pnpm vitest run src/plugins/__tests__ electron/ipc/__tests__`

- [ ] **Step 5: 提交** → `feat(plugins): 宿主实现资产列表/增删/另存/外部打开`

---

## Task 3: 宿主实现 `menu.show`（数据化渲染 + `menu.result` 回传）

**Files:**
- Create: `src/components/plugins/PluginMenuLayer.vue`
- Modify: `src/plugins/host.ts`（`menu.show`）、`src/components/plugins/PluginEditorHost.vue`（挂图层）
- Test: `src/plugins/__tests__/host.test.ts`（新增 `menu.show` 三条）、`src/components/plugins/__tests__/plugin-menu-layer.test.ts`

**Interfaces:**
- `menu.show` params: `{ tabId, requestId: string, x: number, y: number, items: Array<{ id: string; label: string; enabled?: boolean; separator?: boolean; checked?: boolean }> }`
- 宿主 → 插件：`channel.invoke('menu.result', { requestId, itemId: string | null })`；`null` 表示点外面/按 Esc 关闭。
- 安全：`label` 一律 `textContent`；`items` 上限 64 条、`label` 截断 120 字符；坐标夹进视口。

- [ ] **Step 1: 写失败测试**

```ts
it('menu.show 把条目交给 onMenu，选中后回传 itemId', async () => { /* … */ })
it('关掉菜单回传 null', async () => { /* … */ })
it('超过 64 条被截断、label 超过 120 字符被截断', async () => { /* … */ })
it('未声明 ui:menu 直接 E_PERMISSION 且不派发', async () => { /* … */ })
```

- [ ] **Step 2: 跑测试确认失败**

- [ ] **Step 3: 实现**

复用 `useListboxMenu` 的定位/翻边/关闭逻辑，但**不复用它的选项渲染**——那是"单选下拉"，而这里要支持 separator / checked / disabled。图层用 `Teleport` 到 body、`z-index: var(--z-popover)`，`role="menu"` + `role="menuitem"`。

- [ ] **Step 4: 跑测试** → `pnpm vitest run src/plugins src/components/plugins`

- [ ] **Step 5: 提交** → `feat(plugins): 宿主渲染插件右键菜单并回传选择`

---

## Task 4: 宿主实现 `clipboard.writeText` / `shell.openExternal` / `dialog.pickFile`

**Files:**
- Modify: `src/plugins/host.ts`
- Modify: `electron/plugins/handlers.ts`（`PLUGIN.OPEN_EXTERNAL` 过现有 `validatePublicHttpsUrl`）
- Test: `src/plugins/__tests__/host.test.ts`

- [ ] **Step 1: 写失败测试**

```ts
it('clipboard.writeText 只接受字符串且截断到 1 MiB', async () => { /* … */ })
it('shell.openExternal 拒绝非 https 与非公网地址', async () => { /* … */ })
it('dialog.pickFile 返回 { canceled, files: [{ name, size }] }，不给绝对路径', async () => { /* … */ })
```

- [ ] **Step 2–5** 同前序任务节奏；`dialog.pickFile` 的返回值**只有** `{ name, size }` 与一个短期 `pickToken`，插件拿 `pickToken` 去 `asset.add({ pickToken })`，这样"选文件"与"入库"两步都是插件发起、但绝对路径从不离开主进程。

- [ ] **Step 6: 提交** → `feat(plugins): 剪贴板、外链与文件选择的宿主实现`

---

## Task 5: 构建管线生成插件产物

**Files:**
- Create: `resources/plugins/inkase.mindmap/{plugin.json,index.html}`
- Create: `resources/plugins/inkase.mindmap/web/`（源码，入库）
- Modify: `scripts/build-plugins.mjs`（新增 mindmap 打包步骤：esbuild bundle → `web/dist/main.js`，拷贝 `mind-elixir/dist/MindElixir.css` 到 `web/dist/`）
- Test: `electron/plugins/__tests__/builtin-plugins.test.ts`（第三个插件也进发现结果）

- [ ] **Step 1: 写失败测试** —— `builtin-plugins.test.ts` 断言发现列表含 `inkase.mindmap` 且 `capabilities` 包含 `document:write` / `ui:menu`。

- [ ] **Step 3: 实现**

`mind-elixir` 与 Vue **都不进**插件产物：画布改成原生 DOM + `mind-elixir` 的 `MindElixir.iife.js`（它把类挂到 `window.MindElixir`），插件用 `importScripts` 等效的 `<script src="../vendor/mind-elixir/MindElixir.iife.js">`。理由：插件 CSP 不含 `unsafe-eval`，而 Vue 的运行时编译器要 `new Function`；改为预编译的 `@vue/compiler-sfc` 产物需要把 Rollup 整套拉进构建脚本，收益不抵风险。**结论（本计划的关键取舍）**：插件侧不用 Vue，画布/属性栏/控制条用原生 DOM + 少量手写响应式（`src/utils/mindmap` 里那些纯函数原样复用）。内核的 `MindMapEditor.vue` 这一批**先不删**，等插件在三个场景（新建、打开、另存为）都验收通过后再删——避免同一提交里既拆内核又建插件，出问题时无法二分。

- [ ] **Step 4: 跑测试** → `pnpm vitest run electron/plugins/__tests__/builtin-plugins.test.ts` 与 `node scripts/build-plugins.mjs`

- [ ] **Step 5: 提交** → `feat(plugins): inkase.mindmap 插件骨架与构建产线`

---

## Task 6: 画布移植（渲染 + 编辑 + 序列化往返）

**Files:**
- Create: `resources/plugins/inkase.mindmap/web/canvas.js`、`store-sync.js`、`rich-content.js`
- Reuse（不改）：`src/utils/mindmap/{schema,adapter,rich-content,branch-color,theme,drag,viewport,context-menu,search,svg-export,png-export}.ts`

- [ ] **Step 1: 写失败测试** —— `resources/plugins/inkase.mindmap/web/__tests__/store-sync.test.ts`：打开 → 编辑 → `document.write` 带 `baseRevision`；收到 `E_CONFLICT` 后重新 `document.read` 并从磁盘内容重载画布；`document.flush` 把去抖窗口里的改动立刻写出。

- [ ] **Step 3: 实现** —— `createMindMapAutosave` 只依赖 `{ getData, serialize, commit }`，把 `commit` 换成 `window.inkase.request('document.write', …)` 即可，去抖与"取最后一条"的逻辑原样保留。

- [ ] **Step 4: 手工验收** —— `pnpm run dev`，打开一个含图片与附件的 `.inkmind`：图片出得来、附件卡片在、改主题后 `Ctrl+S` 落盘、重开内容一致。

- [ ] **Step 5: 提交** → `feat(plugins/mindmap): 画布移植与保存前冲刷`

---

## Task 7: 富内容与资产接线

- 图片：`asset.url(packPath)` 拿 URL 塞进 `<img>`，不再走 `assetMap` 的绝对路径。
- 附件：`asset.list()` 枚举、`asset.openExternal()` 打开、`asset.saveAs()` 另存、`asset.add()` 插入、`asset.remove()` 移除。
- 右键菜单：`menu.show` 交宿主渲染（主题菜单、附件卡片菜单）。
- 计数：`status.set([{ id:'nodes', label:'节点', value: n }])`。

- [ ] **Step 1: 写失败测试** —— 菜单项构造（`buildMindMapMenu` 的输入输出不变）与「卡片菜单只出三项」的快照。
- [ ] **Step 4: 手工验收** —— 插入图片、插入附件、打开附件、附件另存、删除附件、右键主题新建子主题。

---

## Task 8: 内核退役

**Files:**
- Modify: `src/components/editor/builtin-editors.ts`（删 `core.mindmap` 登记）
- Modify: `src/stores/file/*`（`convertActiveToMindMap` / `exportMindMapOutline` / `exportMindMapImage` 的调用面收窄）
- Move: `src/components/editor/MindMapEditor.vue`、`MindMapControlBar.vue`、`MindMapInspector.vue`、`src/utils/mindmap/*` → `resources/plugins/inkase.mindmap/web/`（或直接删除，若已被插件侧替代）
- Test: `src/components/editor/__tests__/editor-panel-toolbar-visibility.test.ts` 等回归

- [ ] **Step 1: 先删登记再跑回归**，确认「打开 .inkmind 由插件渲染」且没有任何用例依赖内核组件。
- [ ] **Step 2: 删除内核实现**，`pnpm run typecheck && pnpm run lint && pnpm test` 全绿。
- [ ] **Step 3: 手工验收** —— 新建导图、从 Markdown 转导图、导出大纲、导出 PNG/SVG、XMind 导入导出。

---

## Task 9: 打包与冒烟

- `build/after-pack.cjs` 的 `ensurePluginBundles` 增加 `inkase.mindmap` 的 `plugin.json` / `index.html` / `web/dist/main.js` / `vendor/mind-elixir/MindElixir.iife.js` 四项校验。
- `scripts/smoke-plugin.mjs` 不改（它只验隔离）。
- 验收记录写回本文件底部的「执行进度」表。

---

## 执行进度

| Task | 状态 | 提交 | 备注 |
|---|---|---|---|
| 1 资产 token 容器根 | 已完成 | | `asset-protocol.ts` 新增 `buildAssetTokenPayload` / `resolveContainerEntry`；`asset-protocol.test.ts` 22 条 |
| 2 `asset.*` 宿主实现 | 已完成 | | 新建 `src/plugins/asset-host.ts`；`asset-host.test.ts` 7 条、`host.test.ts` +9 条 |
| 3 `menu.show` | 已完成 | | `src/plugins/menu.ts`（纯函数归一化）+ `PluginMenuLayer.vue`；`menu.test.ts` 12 条 |
| 4 剪贴板 / 外链 / 文件选择 | 已完成 | | `electron/ipc/plugin-capability-handlers.ts`，`system.test.ts` 13 条 |
| 5 构建产线 + 插件骨架 | 已完成 | | `scripts/build-plugins.mjs` 重写；插件入口 TS + esbuild → `web/dist/main.js`（≈37 KB） |
| 6 画布移植 | 已完成 | | `canvas.ts` / `main.ts` / `index.html`；握手、`document.*`、autosave、菜单、缩放、主题 |
| 7 富内容与资产接线 | 已完成 | | 笔记/标签/链接/图片/附件 + `asset.*`；`menu.test.ts` 18 条全过 |
| 8 内核退役 | 已完成 | | `core.mindmap` 注销，删除 `MindMapEditor.vue` / `MindMapControlBar.vue` / `MindMapInspector.vue` / `export-bridge.ts` / `drag.ts` / `search.ts` / `image-src.ts` 及其测试；导出 PNG/SVG 改走 `inkase:plugin-export-image` 窗口事件 |
| 9 打包与冒烟 | 已完成 | | `build/after-pack.cjs` 校验插件四项产物；`after-pack.test.ts` 2 条负向用例 |

### Task 8 落地细节（内核退役）

- **只留一个实现**：`.inkmind` 由插件 `inkase.mindmap` 接管；插件停用时落进 `PluginUnavailable`，**不回落内核**（半迁移的编辑器比不可用更糟）。
- **导出图片跨域出图**：画布 DOM 在插件 iframe 里，内核抄不到。内核菜单栏「导出 → PNG / SVG」走同步 `CustomEvent<PluginExportImageRequest>('inkase:plugin-export-image')`（`detail = { tabId, format, result }`），`PluginEditorHost` 监听并在 `detail.result` 回填 dataUrl；插件侧 `export.image` 多一个 `mode: 'build'`（只出图、不落盘）。插件自己的右键菜单仍走 `export.image` 默认路径（插件出图 + 内核落盘）。
- **已删文件**：`src/components/editor/MindMapEditor.vue`、`MindMapControlBar.vue`、`MindMapInspector.vue`、`src/utils/mindmap/{export-bridge,drag,search,image-src}.ts` 与对应 5 个测试文件。
- **保留文件**（仍被 store / 主进程 / AI 工具 / 插件复用）：`schema.ts`、`adapter.ts`、`autosave.ts`、`rich-content.ts`、`viewport.ts`、`theme.ts`、`branch-color.ts`、`context-menu.ts`、`svg-export.ts`、`png-export.ts`。

## 关键风险（开工前已知）

1. **画布移植是最大的一块**（`MindMapEditor.vue` 3467 行）。它同时依赖 Vue 响应式、三个 Pinia store、`requestDialog`、系统文件对话框。计划的做法是**按能力找替代**而不是逐行翻译：store → `window.inkase` 适配层，`requestDialog` → 插件内的原生 `confirm()` 封装或直接内联提示，文件对话框 → `asset.*`。
2. **其它页面如果还调用内核实现，插件替换后仍可工作**，因为那条路径是 Vue 组件，不依赖编辑器实例。
3. **导出（PNG/SVG）**：`svg-export.ts` 读取的是**实时 DOM**，插件 iframe 里的 DOM 结构一致，因此可以原样复用；代价是那 25KB 代码要复制进插件目录（它只依赖 mind-elixir 的 DOM 约定，不依赖 Vue）。