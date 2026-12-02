# Inkase draw.io 插件迁移 · 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把内核直连的 draw.io 图表编辑器迁成第一个**双向读写**的内置插件 `inkase.drawio`，验证 `document.write` + revision 冲突检测、保存前冲刷、跨域快捷键、`status.set` 与 `export.image`，并删除内核旧实现。

**Architecture:** draw.io webapp 仍放在 `resources/drawio` 原地（45MB 不复制）。插件目录只放一个轻量包装页：包装页用嵌套 iframe 以 draw.io 官方 embed 协议加载 webapp，自己通过 `window.inkase` 与宿主 RPC 通信，并在两者之间做翻译（`autosave → document.write`、`document.open/flush → load/export`）。协议层为 `inkase-plugin://inkase.drawio/webapp/*` 增加一个宿主注册的附加根，并给插件清单增加 `frameSelf` CSP 开关以允许同源子 iframe。

**Tech Stack:** Electron 34 · Vue 3.5 · TypeScript 5.7 · Pinia · vitest 2 · draw.io 自托管 webapp（`@guowenzhang/dsh-drawioedit@1.2.1`）

**Spec:** `docs/2026-12-01-inkase-plugin-system-design.md` §11.2、§13、§14、§19 问题 3

## Global Constraints

- 宿主 CSP（`index.html:6`）`script-src` 永不出现 `unsafe-eval`；插件 CSP 由 `buildPluginCsp(policy)` 生成，插件不可覆盖。
- 插件永远拿不到绝对路径；`asset.url` 只返回 `inkase-asset://`。
- 任何文档写入必须带 `baseRevision` + `contentHash`，冲突返回 `E_CONFLICT`，禁止静默覆盖。
- 插件提交的 `status.items` / `menu.items` 一律作为数据渲染，禁止 `innerHTML`。
- 代码注释与用户可见文案用中文；标识符用英文；错误码 `E_*` 大写。
- 每个任务结束时 `pnpm vitest run <相关目录>` 全绿，且 `pnpm run typecheck` 通过。
- 不保留双实现：drawio 插件迁完即删 `DiagramEditor.vue` 与 `inkase-drawio://` 协议。

## Review Focus

以下五类输入/时序，任何单个任务的测试都不天然覆盖；每条都已在对应任务里补了用例。

1. **加载期 autosave 不能把刚打开的文件标脏**：draw.io 装载后会补发一次 autosave；首帧到达时 `document.open` 可能还没返回，若直接 `document.write` 会把 store 里同样的内容当成一次修改（Task 2）。
2. **写入冲突不能覆盖用户改动**：用户在源码模式改过 `.drawio` 后插件再 autosave，`baseRevision` 已落后，必须返回 `E_CONFLICT` 并重新 `document.read`，不能静默覆盖（Task 2、Task 5）。
3. **画布内按 Ctrl+S 必须「先冲刷再保存」**：焦点在 draw.io 子 iframe 里，键不会冒泡到宿主；主进程 `before-input-event` 转发后，宿主必须先 `document.flush` 再读 store（Task 3）。
4. **插件停用时 `.drawio` 回退到文本编辑器**：不能白屏，也不能弹「插件不可用」——`.drawio` 是纯文本，可降级（Task 4）。
5. **大 webapp 首开不能误判握手超时**：`activate` 握手仍是 5s，但 `document.open` 要等 drawio 的 `init`，必须单独放宽到 30s（Task 2、Task 3）。

---

## 文件结构

```
resources/plugins/inkase.drawio/
├── plugin.json            清单：main=index.html，capabilities 见 §11.2
├── index.html             包装页：一个 draw.io 子 iframe + 自绘工具栏
└── src/main.js            embed 协议桥 + 宿主 RPC（autosave/write/flush/status/export）

resources/drawio/          现有 45MB webapp，原地复用（gitignored，由 fetch-drawio 拉取）

shared/plugins/manifest.ts           + policy.frameSelf
electron/plugins/protocol.ts         + /webapp 附加根、frameSelf CSP、webapp 不注入桥
electron/plugins/handlers.ts         + 暴露 drawio webapp 根
src/plugins/channel.ts               （方法表已含 status.set/export.image，无需改）
src/plugins/host.ts                  + status/export 回调、flush 下发
src/components/plugins/PluginEditorHost.vue  + 冲刷注册、status/export 接线
src/stores/plugin-status.ts          新增：按 tabId 的插件状态项
src/components/layout/StatusBar.vue  + 渲染插件状态项
```

---

### Task 1: 协议支持 webapp 附加根与 `frameSelf`

**Files:**
- Modify: `shared/plugins/manifest.ts`
- Modify: `electron/plugins/protocol.ts`
- Modify: `electron/main.ts`
- Test: `shared/plugins/__tests__/manifest.test.ts`
- Test: `electron/plugins/__tests__/protocol.test.ts`

**Interfaces:**
- Produces: `interface PluginPolicy { connectSelf?: boolean; wasm?: boolean; frameSelf?: boolean }`
- Produces: `interface PluginProtocolDeps { resolvePluginDir(pluginId: string): string | null; getPolicy(pluginId: string): PluginPolicy | undefined; resolveWebappDir?(pluginId: string): string | null }`
- Produces: `resolveWebappAssetPath(root: string, rawUrl: string): PluginAssetTarget | null`（URL 形如 `inkase-plugin://<id>/webapp/<rel>`；返回的 `injectBridge` 恒为 false）
- Consumes: 现有 `resolvePluginAssetPath` 的根内校验规则

- [ ] **Step 1: 写失败测试（manifest）**

```ts
it('policy 允许 frameSelf，未知键仍然拒绝', () => {
  const ok = parseManifest({ ...base, policy: { frameSelf: true } }, opts)
  expect(ok).toMatchObject({ ok: true })
  const bad = parseManifest({ ...base, policy: { frameSelf: 'yes' } }, opts)
  expect(bad).toMatchObject({ ok: false, code: 'E_POLICY_UNKNOWN' })
})
```

- [ ] **Step 2: 写失败测试（protocol）**

```ts
it('frameSelf 把 frame-src 从 none 放宽到 self', () => {
  expect(buildPluginCsp({})).toContain("frame-src 'none'")
  expect(buildPluginCsp({ frameSelf: true })).toContain("frame-src 'self'")
})

it('webapp 附加根解析到独立目录且不注入桥脚本', () => {
  const target = resolveWebappAssetPath('/apps/drawio', 'inkase-plugin://inkase.drawio/webapp/index.html')
  expect(target?.filePath).toBe(path.resolve('/apps/drawio', 'index.html'))
  expect(target?.injectBridge).toBe(false)
})

it('webapp 路径同样拒绝 .. 逃逸', () => {
  expect(resolveWebappAssetPath('/apps/drawio', 'inkase-plugin://inkase.drawio/webapp/../../package.json')).toBeNull()
})
```

- [ ] **Step 3: 跑测试确认失败**

Run: `pnpm vitest run shared/plugins/__tests__/manifest.test.ts electron/plugins/__tests__/protocol.test.ts`
Expected: FAIL — `frameSelf` 不在 `POLICY_KEYS`、`resolveWebappAssetPath` 未导出

- [ ] **Step 4: 实现**

- `PluginPolicy` 增加 `frameSelf?: boolean`；`POLICY_KEYS` 增加 `'frameSelf'`。
- `buildPluginCsp` 的 `frame-src` 改为 `policy.frameSelf ? "'self'" : "'none'"`。
- 新增 `resolveWebappAssetPath(root, rawUrl)`：要求 `url.pathname` 以 `/webapp/` 开头，剥掉该前缀后按 `resolvePluginAssetPath` 的同规则逐段校验 + 根内包含，`injectBridge` 固定 false。
- `registerPluginProtocol` 在桥脚本分支之后、普通插件根之前，先判 `/webapp/` 前缀：命中则用 `deps.resolveWebappDir?.(url.host)`，为空直接 404。
- `electron/main.ts` 注册协议时传入：

```ts
resolveWebappDir: (id) =>
  id === 'inkase.drawio'
    ? is.dev
      ? join(app.getAppPath(), 'resources', 'drawio')
      : join(process.resourcesPath, 'drawio')
    : null
```

- [ ] **Step 5: 跑测试确认通过**

Run: `pnpm vitest run shared/plugins/__tests__/manifest.test.ts electron/plugins/__tests__/protocol.test.ts`
Expected: PASS

- [ ] **Step 6: 回归 + 提交**

Run: `pnpm run typecheck && pnpm vitest run electron/plugins shared/plugins`
Expected: 全绿

```bash
git add shared/plugins/manifest.ts electron/plugins/protocol.ts electron/main.ts shared/plugins/__tests__/manifest.test.ts electron/plugins/__tests__/protocol.test.ts
git commit -m "feat(plugins): 插件协议支持 webapp 附加根与 frameSelf CSP"
```

---

### Task 2: `inkase.drawio` 插件包与 embed 桥

**Files:**
- Create: `resources/plugins/inkase.drawio/plugin.json`
- Create: `resources/plugins/inkase.drawio/index.html`
- Create: `resources/plugins/inkase.drawio/src/main.js`
- Test: `electron/plugins/__tests__/builtin-plugins.test.ts`（增加 drawio 断言）

**Interfaces:**
- Consumes: `window.inkase`（Task 1 的桥脚本）；`document.write` / `document.read` / `status.set` / `export.image`
- Produces: 插件同时注册 `onActivate`、`document.open`、`document.flush` 处理器；每次 autosave 去抖 300ms 后写入

- [ ] **Step 1: 写失败测试**

```ts
it('drawio 清单与入口齐全，policy 允许同源子 iframe', () => {
  const dir = join(ROOT, 'resources', 'plugins', 'inkase.drawio')
  const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf-8'))
  expect(manifest.id).toBe('inkase.drawio')
  expect(manifest.main).toBe('index.html')
  expect(manifest.capabilities).toEqual(
    expect.arrayContaining(['document:read', 'document:write', 'state', 'ui:status', 'export:write'])
  )
  expect(manifest.policy).toMatchObject({ frameSelf: true, connectSelf: true, wasm: true })
  expect(existsSync(join(dir, 'index.html'))).toBe(true)
  const js = readFileSync(join(dir, 'src', 'main.js'), 'utf-8')
  expect(js).toContain('inkase-plugin://inkase.drawio/webapp/index.html')
  expect(js).toContain("request('document.write'")
  expect(js).toContain("request('status.set'")
  expect(js).toContain("handle('document.flush'")
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run electron/plugins/__tests__/builtin-plugins.test.ts`
Expected: FAIL — drawio 目录不存在

- [ ] **Step 3: 写清单**

`plugin.json`：`id: "inkase.drawio"`、`main: "index.html"`、`engines.inkase: ">=0.4.0"`、
`capabilities: ["document:read","document:write","state","ui:status","export:write"]`、
`policy: { "connectSelf": true, "wasm": true, "frameSelf": true }`、`contributes.customEditors[0].selector = [{ "filenamePattern": "*.drawio" }]`、`priority: "default"`、`viewLabel: "图表"`。

- [ ] **Step 4: 写包装页**

`index.html` 只放容器、自绘工具栏（适应 / 导出 SVG / 导出 PNG）与 `<iframe id="canvas">`，不内联业务逻辑；iframe 的 `sandbox="allow-scripts allow-same-origin"`、`allow="clipboard-read; clipboard-write"`。

- [ ] **Step 5: 写 `src/main.js`（embed 桥）**

必须实现：

1. 组合子 iframe 的 URL：
   `inkase-plugin://inkase.drawio/webapp/index.html?embed=1&proto=json&spin=1&modified=0&noExitBtn=1&noSaveBtn=1&saveAndExit=0&lang=zh&libraries=1&ui=min&dark=auto`
2. 监听子 iframe 的 `message`，只认 `event.source === iframe.contentWindow`；等到 `{event:'init'}` 后才算画布就绪。
3. `window.inkase.onActivate(() => ({ ready: true, apiVersion: 1 }))`。
4. `document.open`：向子 iframe 发 `{action:'load', xml, autosave:1, title}`，等 `{event:'load'}` 后返回；记录 `tabId`、`baseRevision = payload.revision`、当前内容哈希。
5. `autosave`：去抖 300ms，取最新 XML，调用
   `window.inkase.request('document.write', { tabId, content: xml, baseRevision, contentHash })`；
   成功后 `baseRevision = result.revision`、`contentHash = fnv1a8(xml)`；返回 `E_CONFLICT` 时调用 `document.read` 刷新 `baseRevision/contentHash` 并重新 `load` 回画布（不覆盖）。
6. 加载期抑制：`document.open` 的第一条 `load` 完成前收到的 `autosave` 只更新「当前内容」不写入。
7. `document.flush`：向子 iframe 发 `{action:'export', format:'xml', border:10, spinKey:'flush'}`，从 `payload.xml` 取 XML，按 (5) 写入后返回。
8. `status.set`：每次 autosave/flush 后发 `[{ id:'cells', label:'图元', value: countCells(xml) }]`；`countCells = max(0, (match /<mxCell[\s/>]/g).length - 2 * max(1, (match /<diagram[\s>]/g).length))`。
9. `export.image`：工具栏点击后向子 iframe 发 `{action:'export', format, border:10}`，拿到 data URL 后 `window.inkase.request('export.image', { dataUrl, format })`。
10. `fnv1a8`：FNV-1a 32 位，`>>> 0` 后 `toString(16).padStart(8,'0')`，输入按 UTF-16 `charCodeAt`（与宿主 `hashDocumentContent` 一致）。
11. 宿主 `invoke('document.open')` 默认 10s，而 webapp 首开可能更久：Task 3 会把 `openDocument` 的超时调到 30s。

- [ ] **Step 6: 跑测试确认通过**

Run: `pnpm vitest run electron/plugins/__tests__/builtin-plugins.test.ts`
Expected: PASS

- [ ] **Step 7: 提交**

```bash
git add resources/plugins/inkase.drawio electron/plugins/__tests__/builtin-plugins.test.ts
git commit -m "feat(plugins): inkase.drawio 插件包与 embed 桥"
```

---

### Task 3: 宿主补齐 status / export / flush 与冲刷注册

**Files:**
- Create: `src/stores/plugin-status.ts`
- Modify: `src/plugins/host.ts`
- Modify: `src/components/plugins/PluginEditorHost.vue`
- Modify: `src/components/layout/StatusBar.vue`
- Test: `src/plugins/__tests__/host.test.ts`
- Test: `src/components/layout/__tests__/StatusBar.test.ts`

**Interfaces:**
- Consumes: `document.write` / `export.image` / `status.set`（方法表已有）
- Produces: `usePluginStatusStore()`：`items(tabId): PluginStatusItem[]`、`set(tabId, items)`、`clear(tabId)`；`interface PluginStatusItem { id: string; label: string; value: string | number }`
- Produces: `PluginHost.flush(): Promise<void>` → `channel.invoke('document.flush', {})`，超时 30s
- Produces: `PluginEditorHost` 对 `capabilities` 含 `document:write` 的插件登记 `registerDocumentFlusher(tabId, () => host.flush())`

- [ ] **Step 1: 写失败测试（host）**

```ts
it('status.set 清洗后交给宿主，export.image 转发 dataUrl', async () => {
  const onStatus = vi.fn()
  const exportImage = vi.fn(async () => ({ success: true }))
  const { call } = setup(['ui:status', 'export:write'], { onStatus, exportImage })
  await Promise.resolve(call('status.set', { tabId: 't1', items: [{ id: 'cells', label: '图元', value: 7 }, { bad: 1 }] }))
  expect(onStatus).toHaveBeenCalledWith([{ id: 'cells', label: '图元', value: 7 }])
  await Promise.resolve(call('export.image', { tabId: 't1', dataUrl: 'data:image/png;base64,AA', format: 'png' }))
  expect(exportImage).toHaveBeenCalledWith(expect.objectContaining({ format: 'png' }))
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run src/plugins/__tests__/host.test.ts`
Expected: FAIL — `status.set` 走 `E_NOT_IMPLEMENTED`，没有 `onStatus`

- [ ] **Step 3: 实现 host 处理器**

- `CreatePluginHostOptions` 增加 `onStatus?: (items: PluginStatusItem[]) => void`、`exportImage?: (input: { dataUrl: string; format: 'png' | 'svg' }) => Promise<unknown>`。
- `handle('status.set')`：清洗条目（保 `id/label` 为非空字符串，`value` 为 string|number），调 `onStatus`。
- `handle('export.image')`：校验 `dataUrl` 以 `data:image/` 开头、`format` 为 png|svg，调 `exportImage`。
- `PluginHost` 增加 `flush()`。

- [ ] **Step 4: 写失败测试（状态栏）**

```ts
it('插件上报的状态项显示在状态栏', async () => {
  // 设 activeTab 为 drawio，pluginStatus.set('tab', [{ id:'cells', label:'图元', value:12 }])
  expect(wrapper.text()).toContain('图元')
  expect(wrapper.text()).toContain('12')
})
```

- [ ] **Step 5: 实现状态 store 与状态栏渲染**

`usePluginStatusStore` 用 `reactive<Record<string, PluginStatusItem[]>>`；`StatusBar` 在缩放控件左侧渲染当前 tab 的项（`label value`），空数组不渲染。`PluginEditorHost` 卸载时 `clear(tabId)` 只清 UI 项（不进 `host.dispose` 的状态保留逻辑）。

- [ ] **Step 6: 接线 `PluginEditorHost`**

- `onStatus` → `pluginStatus.set(props.tabId, items)`。
- `exportImage` → `window.electronAPI.exportMindMapImage(baseName, format, bytes)`，`baseName` 取当前 tab 文件名去掉 `.drawio`；`decodeDiagramDataUrl` 复用现有实现（搬运到渲染层工具或就地实现）。
- `onMounted`：若 `props.capabilities.includes('document:write')`，`registerDocumentFlusher(props.tabId, () => host.flush())`；`onBeforeUnmount` 注销。
- `sendDocumentOpen` 的 `host.openDocument` 改为不设默认 10s：`PluginHost.openDocument` 内部 `channel.invoke('document.open', payload, 30_000)`。

- [ ] **Step 7: 回归 + 提交**

Run: `pnpm vitest run src/plugins src/components/layout src/stores`
Expected: 全绿

```bash
git add src/stores/plugin-status.ts src/plugins/host.ts src/components/plugins/PluginEditorHost.vue src/components/layout/StatusBar.vue src/plugins/__tests__/host.test.ts src/components/layout/__tests__/StatusBar.test.ts
git commit -m "feat(plugins): 宿主支持状态项、图片导出与保存前冲刷"
```

---

### Task 4: 退役内核 drawio 与旧协议

**Files:**
- Delete: `src/components/editor/DiagramEditor.vue`
- Delete: `src/utils/diagram/bridge.ts`、`src/utils/diagram/__tests__/bridge.test.ts`
- Delete: `electron/diagram/protocol.ts`、`electron/diagram/handlers.ts`、`electron/diagram/protocol-packaged.test.ts` 与对应测试
- Modify: `src/components/editor/builtin-editors.ts`（移除图表登记，插件注册表接管）
- Modify: `electron/main.ts`（移除 `registerDiagramSchemePrivileges` / `registerDiagramProtocol` / `registerDiagramHandlers`）
- Modify: `index.html`（`frame-src` 去掉 `inkase-drawio:`）
- Modify: `electron/plugins/__tests__/builtin-plugins.test.ts`、`build/after-pack.cjs` 与测试（`ensurePluginBundles` 检查 drawio 包装页）
- Test: `src/components/editor/__tests__/editor-registry.test.ts`（确认 drawio 由插件解析）

**Interfaces:**
- Consumes: Task 1–3
- Produces: `.drawio` 在插件停用/缺失时回退文本编辑器（`resolveEditor` 返回 null，`PluginUnavailable` 不触发）

- [ ] **Step 1: 写失败测试（降级）**

```ts
it('没有 drawio 插件时 .drawio 回退到文本编辑器而不是占位页', () => {
  // resetEditorRegistry + 只注册内置编辑器
  expect(resolveEditor({ format: 'diagram', fileName: 'a.drawio', readOnly: false })).toBeNull()
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run src/components/editor/__tests__/editor-registry.test.ts`
Expected: FAIL — 内核仍登记 `.drawio`

- [ ] **Step 3: 删除旧实现并改注册**

- `builtin-editors.ts` 删除图表条目与 `DiagramEditor` import。
- 删除 `electron/diagram/` 与 `src/utils/diagram/`（`shared/diagram/document.ts` 保留：`countDiagramCells` / `createEmptyDiagramXml` 仍被文件 store 与新建流程使用；`shared/diagram/embed.ts` 随旧协议删除）。
- `main.ts` 移除三个调用与 import；`index.html` 改 `frame-src inkase-preview: inkase-plugin:`。
- `electron-builder.yml` 保持 `resources/drawio → drawio` 与 `resources/plugins → plugins`。

- [ ] **Step 4: 更新产物校验**

`build/after-pack.cjs` 的 `ensurePluginBundles` 增加 `plugins/inkase.drawio/{plugin.json,index.html,src/main.js}` 存在且非空；保留 `ensureDiagramWebapp`（drawio webapp 仍随包分发）。

- [ ] **Step 5: 跑测试确认通过**

Run: `pnpm vitest run src/components/editor src/plugins electron/plugins electron/diagram 2>$null; pnpm run typecheck`
Expected: 全绿（`electron/diagram` 已删，命令会忽略）

- [ ] **Step 6: 提交**

```bash
git add -A
git commit -m "refactor(plugins): 退役内核 drawio 实现，图表改由 inkase.drawio 插件提供"
```

---

### Task 5: 端到端与验收

**Files:**
- Modify: `src/plugins/__tests__/e2e-plugin.test.ts`（增加 autosave→write→conflict 链路）
- Modify: `src/plugins/__tests__/fixtures/fake-plugin.ts`（如需）
- Test: `scripts/smoke-plugin.mjs`（不改逻辑，复跑）

**Interfaces:**
- Consumes: Task 1–4
- Produces: 可重复的冲突用例：先 `document.write(v1)`，再以过期 `baseRevision` 写 `v2` → `E_CONFLICT`，broker 内容仍为 v1

- [ ] **Step 1: 写失败测试（冲突不覆盖）**

```ts
it('过期 baseRevision 的 autosave 不覆盖用户改动', () => {
  const b = createDocumentBroker(store)
  const first = b.read('t1')!
  expect(b.write({ tabId: 't1', content: 'v2', baseRevision: first.revision, contentHash: first.contentHash })).toEqual({ ok: true, revision: 1 })
  expect(b.write({ tabId: 't1', content: 'v3', baseRevision: first.revision, contentHash: first.contentHash })).toMatchObject({ ok: false, code: 'E_CONFLICT' })
  expect(b.read('t1')!.content).toBe('v2')
})
```

- [ ] **Step 2: 跑测试确认失败或已覆盖**

Run: `pnpm vitest run src/plugins/__tests__/e2e-plugin.test.ts`
Expected: 若已覆盖则 PASS；否则 FAIL 并补齐

- [ ] **Step 3: 复跑关键验收**

Run: `pnpm run typecheck && pnpm vitest run src/plugins electron/plugins shared/plugins src/components/layout`
Expected: 全绿

- [ ] **Step 4: 人工/打包验收（在目标机执行）**

- `pnpm run smoke:plugin` → 退出码 0
- `pnpm run build:win` → 成功，`after-pack` 输出含 `ensurePluginBundles` 校验
- 开发态打开 `.drawio`：画布可编辑；拖动图形后立刻 `Ctrl+S`，重开文件改动还在
- 插件设置里停用 `inkase.drawio` 后打开 `.drawio` → 文本编辑器，不是白屏
- 源码模式改动后回到画布触发 autosave → 不覆盖，画布重新载入源码内容

- [ ] **Step 5: 提交**

```bash
git add -A
git commit -m "test(plugins): drawio 写入冲突与降级回归"
```

---

## 完成标准

- [ ] `.drawio` 由 `inkase.drawio` 插件渲染，内核不再有 `inkase-drawio://` 协议与 `DiagramEditor.vue`
- [ ] 画布编辑 → autosave → `document.write`（去抖 300ms），保存后重开内容一致
- [ ] 源码模式改动后画布 autosave 返回 `E_CONFLICT`，不静默覆盖
- [ ] 画布内 `Ctrl+S` 先冲刷再保存（焦点在子 iframe 里也生效）
- [ ] 停用/缺失插件时 `.drawio` 回退文本编辑器
- [ ] 状态栏显示「图元 n」；导出 SVG/PNG 可用
- [ ] `pnpm vitest run` 与 `pnpm run typecheck` 全绿；`smoke:plugin` 与 `build:win` 通过

## 后续

`inkase.mindmap`（资产 + 导出 + `menu.show`）与插件生态（第三方安装/签名/审批）分别在下一份计划中展开。

---

## 执行进度

| 任务 | 状态 | 提交 |
|---|---|---|
| Task 1 协议 webapp 附加根 + `frameSelf` | ✅ 完成 | `4dbc32b` |
| Task 2 `inkase.drawio` 插件包与 embed 桥 | ✅ 完成 | `e13efac` |
| Task 3 宿主 status / export / flush | ✅ 完成 | `743c16d` |
| Task 4 退役内核 drawio 与旧协议 | ✅ 完成 | `bae70ca`、`c1233e2` |
| Task 5 端到端与打包验收 | ✅ 完成（本机实测） | 见下方命令输出 |

**已验证（可复跑）**

- 全量测试：`218 files / 2800 passed / 2 skipped`
- 类型检查：`tsc -p tsconfig.node.json` 与 `vue-tsc -p tsconfig.web.json` 均通过
- 真实链路（最小 Electron 复现，复用真实 `protocol.ts` + `resources/drawio`）：
  `activate → document.open → 加载 drawio → status.set（图元 0）→ document.flush → document.write（revision=1）`
- `pnpm install`：`Already up to date`
- `pnpm run smoke:plugin`：`沙箱隔离成立：{"isolated":true,"canRequire":false}`
- `pnpm run build`：主/预加载/渲染全部构建成功
- `pnpm run build:win`：成功产出
  - `dist/Inkase-x64-0.4.6-Setup.exe`（96.5 MB）
  - `dist/Inkase-x64-0.4.6.zip`（145.1 MB）
  - 产物内含 `resources/plugins/inkase.drawio`、`resources/plugins/inkase.pdf/vendor`、`resources/drawio`（44.6 MB）
  - `after-pack` 的 `ensureDiagramWebapp` 与 `ensurePluginBundles` 均通过（未抛错）

**待人工验收（需要 GUI 交互）**

- 开发态打开 `.drawio`：编辑 → `Ctrl+S` 重开改动仍在
- 源码模式改动后回到画布触发 autosave → 返回 `E_CONFLICT`，不覆盖并重新载入
- 停用 `inkase.drawio` 后打开 `.drawio` → 回退文本编辑器
