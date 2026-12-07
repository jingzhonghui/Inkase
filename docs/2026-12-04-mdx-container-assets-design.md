# `.mdx` 容器资产通道（只读）· 设计记录

**日期：** 2026-12-04
**范围：** 让插件能只读访问 `.mdx` 容器里的图片与附件（`asset.url` / `asset.list`）。
**前置：** `docs/2026-12-02-plugin-mindmap-plan.md` 已打通 `.inkmind` 的容器资产通道。

## 为什么做

`.mdx` 是 ZIP 容器（`mdx.json` + `content.md` + `assets/`），主进程打开时其实已经解压到临时目录。但那张「文件路径 → 临时目录」的表是 `electron/ipc/mdx-handlers.ts` 私有的，返回给渲染层的是内联 data URL；标签上没有 `assetMap` / `assetRoot`，插件宿主的 `containerAssets` 因此为空。将来任何插件（或 AI 工具）要读 `.mdx` 里的图片/附件，都拿不到可加载的 URL。

## 目标

- 打开已存在的 `.mdx` 时，把「包内路径 → 解压后绝对路径」的资产表与解压根一起返回。
- 渲染层把它存到标签上，插件宿主按标签格式选择资产表。
- 插件因此能用现有的 `asset.url` / `asset.list` 读取 `.mdx` 资产。

## 非目标

- 不做写入（`asset.add` / `remove` / `saveAs` / `openExternal`）。现在没有插件编辑 `.mdx`，写入没有消费者；且 `.mdx` 的 `mdx.json` 资产清单由内核 store 持有，插件在临时目录增删后必须同步内核清单，否则保存时可能写回旧清单。等真有消费者再补。
- 不改变 `.md` / `.mdx` 仍由内核 Markdown 编辑器处理这一现状。
- 不处理「新建但尚未保存」的 `.mdx`（没有解压目录，仍报 `E_NOT_SAVED`）。

## 做法

1. `electron/ipc/mdx-handlers.ts`
   - `FILE.OPEN` 的 `.mdx` 分支增加 `assetMap` 与 `assetRoot`（临时目录）。
   - 资产表从解压目录的 `assets/` 下递归收集（只收文件，键为正斜杠包内路径）。用磁盘实际内容而不是 `mdx.json` 元数据，避免元数据与文件不一致时列出不存在的条目。
   - 只暴露 `assets/` 前缀；`mdx.json` / `content.md` 不进入资产表。
2. `src/stores/file/types.ts` + `index.ts`
   - 标签新增 `mdxAssets` / `mdxAssetRoot`；打开 `format === 'mdx'` 时写入。
3. 资产表选择逻辑
   - 在 `src/plugins/asset-host.ts` 新增纯函数 `resolveTabContainerAssets(tab)`，按 `fileInfo.format` 返回 `{ assetMap, root }`（`mindmap` 用 `mindMapAssets`，`mdx` 用 `mdxAssets`，其余 `undefined`）。
   - `PluginEditorHost.vue` 改调它，不再硬编码 `mindMapAssets`。
4. `src/plugins/host.ts`
   - `E_NOT_SAVED` 文案按容器类型给（导图仍为「请先保存导图再插入资源」，其它为「请先保存文档再插入资源」）。

## 已考虑的替代方案

- **读写全套**：多出路径 → asset id 映射、内核资产清单同步与脏标记管理，约 3 倍工作量，且当前无消费者、无法真实验收。暂缓。
- **沿用 `MDX.GET_ATTACHMENT` 的 data URL 给插件**：会把文件内容整段经 IPC 塞进插件，绕过了 token / 允许清单这套安全边界；不采用。

## 验收

- `FILE.OPEN` 打开含图片与附件的 `.mdx`：`assetMap` 含 `assets/images/…` 与 `assets/attachments/…`，`assetRoot` 为解压目录，不含 `mdx.json`。
- 渲染层打开后标签上能看到这两项。
- 插件宿主对 `.mdx` 标签给出同样的 `containerAssets`，`asset.list` / `asset.url` 行为与 `.inkmind` 一致。
  - `.mdx` 的附件在 `assets/attachments/`（`.inkmind` 是 `assets/files/`），`asset.list({ kind: 'file' })` 两处都要认。
- 全量 `pnpm vitest run`、`pnpm run typecheck`、`pnpm exec eslint` 通过。
