# Inkase 插件系统设计文档

- **日期**：2026-12-01
- **状态**：待评审（实施级规格）
- **目标版本**：v0.5.0
- **实施计划**：`docs/2026-12-01-inkase-plugin-system-plan.md`
- **读者**：未接触过本仓库的实现者。本文档不假设你读过任何现有代码，引用处一律给出 `文件:行号`。

---

## 0. 怎么读这份文档

| 你想做什么 | 读哪几节 |
|---|---|
| 理解为什么这样设计 | 1、2、3、4 |
| 动手写宿主代码 | 5、6、7、9、12 |
| 写一个插件 | 6、7、8、11 |
| 做界面 | 10 |
| 验收/测试 | 13、14、17 |

**文档里的「必须 / 禁止」是硬约束**，评审时逐条对照；「可以」是实现者的自由。

---

## 1. 目标与非目标

### 1.1 目标

1. **把架构倒过来**：工作台（workbench）成为宿主，文档视图成为插件。
   - 内核只保留：标签栏、文件树、命令系统、Markdown 编辑器、工作台容器、设置中心外壳、**插件管理界面**。
   - 思维导图（`.inkmind`）、图表（`.drawio`）、PDF 阅读成为**内置插件**。
2. **内置插件与第三方插件同构**：同一份清单格式、同一条加载路径、同一套宿主 API、同一套安全校验。
   - 目的是用 dogfooding（吃自己的狗粮）保证 API 完备。
3. **第三方插件默认不可信**：独立 origin、固定基础 CSP、能力声明、写操作审批、文档冲突检测。
4. **可收回**：任一插件被禁用后，应用不崩溃；可降级的格式降级，不可降级的给出明确占位与恢复入口。

### 1.2 非目标（v1 明确不做）

| 不做 | 原因 |
|---|---|
| 插件市场与在线分发 | 独立项目；v1 只支持内置目录 + 本地开发目录 |
| 插件内嵌 Node 能力（`utilityProcess`） | 成本高；v1 用「宿主代理 + 审批」覆盖 95% 需求 |
| 插件自带原生模块（`.node`） | 涉及 ABI / 签名 / asar 解包，风险与收益不成比例 |
| 插件扩展 Markdown 语法（ProseMirror schema/keymap） | 见 D2 |
| 插件的插件（依赖树） | v1 只允许单层 `dependsOn` 校验 |
| 插件签名与 `verified` 分级 | 无市场即无发布方，见 D9 |

### 1.3 反目标（逐条禁止）

1. **禁止放宽宿主 CSP**。`index.html` 的 `script-src` 永不出现 `unsafe-eval` / `unsafe-inline` / 外部 origin。
2. **插件侧 `script-src` 永久只有 `'self'`**，可再追加 `'wasm-unsafe-eval'`；永不允许 `unsafe-inline` / `unsafe-eval` / 远程脚本。
3. **插件侧 `connect-src` 永不含外部 origin**，只允许 `'self'` 与 `inkase-asset:`。
4. **禁止插件直接操作宿主 DOM**。插件只提交结构化数据，由宿主渲染。
5. **禁止插件绕过 revision 检测写文档**。任何写入必须带 `baseRevision` + `contentHash`。
6. **禁止把工作区绝对路径交给插件**。插件只可见 `packPath` 与不透明 token。
7. **禁止「内置插件走捷径」**：内置与第三方共用 broker 与校验；差异只在是否弹审批。
8. **禁止把插件管理界面做成插件**。它能启停其他插件，等于给自己提权，必须被内核编译进安装包。

---

## 2. 术语表

| 术语 | 含义 |
|---|---|
| **内核（kernel / workbench）** | 不通过插件机制加载、直接编译进应用的代码：标签、文件树、命令、Markdown 编辑器、设置中心 |
| **插件（plugin）** | 一份 `plugin.json` + 一个 `index.html` 入口，运行在独立 origin 的 iframe 里 |
| **清单（manifest）** | 插件的 `plugin.json`，声明身份、入口、能力、贡献点 |
| **贡献点（contribution point）** | 清单里 `contributes` 下的一类声明，如 `customEditors`、`commands` |
| **能力（capability）** | 插件运行期可调用的宿主 API 分组，如 `document:read` |
| **数据面（data plane）** | 走自定义协议的只读大对象传输（PDF 二进制、图片、附件） |
| **控制面（control plane）** | 走 `postMessage` 的小消息（打开/关闭文档、读写、菜单、状态） |
| **revision** | 文档的单调递增版本号，由 `DocumentBroker` 维护，从 0 开始 |
| **contentHash** | 文档正文的 SHA-256 十六进制串，用于识别外部改动 |
| **tier（信任分级）** | `builtin` / `verified` / `unverified` |
| **PK（内联框架）** | `iframe`；每个插件一个，独立 origin |
| **TIER badge** | 管理界面上标识来源的徽标：「内置」「本地」 |

---

## 3. 现有基线（实现前必须知道的现状）

### 3.1 进程与安全配置

```ts
// electron/main.ts:198-202
webPreferences: {
  preload: join(__dirname, '../preload/preload.cjs'),
  sandbox: false,          // preload 拥有完整 Node 能力
  contextIsolation: true   // 渲染进程不能直接 require，但能调 window.electronAPI
}
```

- 渲染进程能做的全部事情 = preload 暴露的 **122 个方法**（`electron/preload.ts:125-548`），其中包含 `deleteFile`、`saveFile`、`writeMdx`。
- **没有任何通用 `invoke(channel)` 逃生通道**：能力集合在编译期冻结。
- 主进程产物是单文件 CJS：`out/main/main.cjs`（1,002,096 字节）；preload 为 `out/preload/preload.cjs`（22,363 字节）。
- `electron-builder.yml:52` 为 `asar: true`，因此 **asar 内不可写**；可写且可 `require` 的位置是 `extraResources`（现有：`resources/rg` → `rg`、`resources/drawio` → `drawio`）。

### 3.2 宿主 CSP（不得放宽）

```html
<!-- index.html:6 -->
default-src 'self'; script-src 'self' 'wasm-unsafe-eval';
style-src 'self' 'unsafe-inline'; img-src 'self' data: https: inkase-preview:;
frame-src inkase-preview: inkase-drawio:
```

**推论**：加载第三方 JS 必须新注册一个自定义协议，并把该协议写进 `frame-src`；不存在「动态 `<script>` 注入」这条路。

### 3.3 已有的两套自定义协议（照抄它们的注册姿势）

| 协议 | 用途 | 注册位置 |
|---|---|---|
| `inkase-preview://local/<绝对路径>` | MDX 预览资产 | `electron/ipc/preview-protocol.ts:72-95` |
| `inkase-drawio://app/<路径>` | 自托管 draw.io webapp | `electron/diagram/protocol.ts:190-214` |

注册**分两步且顺序不能错**：`registerSchemesAsPrivileged()` 必须在 `app.whenReady()` **之前**调用，`protocol.handle()` 在**之后**（`electron/main.ts:71-74` 与 `:449-453`）。

> ⚠️ `inkase-preview://` **没有根目录约束**（`electron/ipc/preview-protocol.ts:52-67` 只设 MIME、不设 CSP、URL 直接映射磁盘绝对路径）。**不要照抄它**，照抄 `electron/diagram/protocol.ts:95-122` 的根内校验写法。

### 3.4 已有的「准插件」子系统（本方案要复用）

| 现有能力 | 位置 | 本方案怎么用 |
|---|---|---|
| 工具注册表 | `electron/ai/tool-registry.ts:48-84` | 作为「注册表模式」的参照 |
| 权限三态 | `electron/ai/policy-engine.ts:18-27` | 插件审批的判定语义 |
| 审批队列 | `electron/ai/approval-manager.ts:15-69` | 视觉与交互参照（不直接复用，它绑定 AI 的 `runId`） |
| 受控写操作 | `src/utils/ai/workspace-context.ts:109-130` | `DocumentBroker` 转成 `replace-document` 分支 |
| 文档哈希 | `src/utils/ai/document-revision.ts` | `contentHash` 不用另写 |
| 保存前冲刷 | `src/utils/diagram/flush.ts:18-39` | 改名为通用 flusher，PDF/drawio 共用 |
| 请求-响应桥 | `src/utils/diagram/bridge.ts:173-251` | `PluginChannel` 的参照（含 source 校验、超时） |
| 路径包含判断 | `electron/workspace/workspace-authorization.ts:52-58` | 资产 token 的根内校验 |

### 3.5 必须改造的三处硬编码

| 位置 | 现状 | 影响 |
|---|---|---|
| `src/components/editor/EditorPanel.vue:189-260` | `v-if / v-else-if` 长链选择编辑器 | 插件无法插入编辑器 |
| `src/components/layout/AppHeader.vue:1034-1074` | `runCommand` 是 `switch` | 插件命令无法注册 |
| `src/components/settings/SettingsDialog.vue:66-83, 269-308` | 静态 `SECTIONS` + `v-if` 链 | 插件管理分节无处安放 |

另有 `src/shortcuts/match.ts:4` 注释写明「顺序写死、不做插件式扩展」，本方案要把这条约定改成「先内核、后插件」。

### 3.6 测试基线

- `vitest.config.ts` 只有 `plugins: [vue()]`，环境靠每个测试文件首行 `// @vitest-environment jsdom` 切换。
- **196 个测试文件 / 约 2586 个用例**。安全类断言已有先例：`electron/diagram/__tests__/protocol.test.ts` 断言响应头 CSP、`electron/workspace/__tests__/rg-resolver.test.ts` 断言路径包含。
- **没有 Electron 端到端框架**（无 playwright / spectron）。需要真浏览器语义的用例（`parent.document` 隔离）只能走第 17 节的冒烟脚本。

---

## 4. 已确认的前置决策

| # | 决策 | 取值 | 理由 |
|---|---|---|---|
| D1 | 运行路径 | **单一路径：全部 webview（iframe）** | 双路径会让第三方那条永远缺打磨，API 半年内腐化 |
| D2 | Markdown IR/Source 编辑器 | **留在内核** | 产品身份；插件化等于开放 ProseMirror schema，API 面积膨胀 3–5 倍且升级即破坏生态 |
| D3 | 首次交付范围 | 机制 + 第一个插件（PDF） | 机制「可用」必须由真实插件证明 |
| D4 | 信任分级 | `builtin` / `verified` / `unverified` | 只影响「能否安装」与「是否弹审批」，不影响运行方式 |
| D5 | 资产通道 | `inkase-asset://` + capability token | 修复 `inkase-preview://` 无根约束的缺陷 |
| D6 | 插件侧 CSP | **基础串固定 + 清单声明式放宽**（6.3） | draw.io 需要 `connect-src 'self'` 拉取 stencils、可能触发 wasm |
| D7 | 写入语义 | **只改内存 + 置脏**，落盘由内核 `saveFile()` 负责 | 插件编辑就是用户的未保存编辑；否则 Ctrl+S 失去意义 |
| D8 | v1 内置插件 | **PDF / drawio / 思维导图**；图片查看与 HTML 预览留在内核 | 后两者无独立渲染引擎，且 HTML 预览需目录型资产根 + 嵌套 iframe，与 `frame-src 'none'` 冲突 |
| D9 | v1 信任分级 | 只用 `builtin` 与 `unverified`；`verified` 仅保留枚举 | 无市场即无签名发布方，否则是不可达代码 |
| D10 | 灰度方式 | **按发布版本灰度**，不做旧组件回退 | 旧组件迁移后即删；开发期用 `--no-builtin-plugins` 验证降级 |
| D11 | 插件管理界面归属 | **内核**（`PluginsSection.vue`） | 见反目标 8 |

---

## 5. 目标架构

### 5.1 分层与进程职责

```
┌──────────────────────────────────────────────────────────────┐
│ 渲染层 · 内核                                                 │
│   TabBar · FileExplorer · CommandRegistry · MarkdownEditor    │
│   SettingsDialog（含「插件」分节）                             │
│  ┌────────────────────────────────────────────────────────┐  │
│  │ PluginHost                                              │  │
│  │  PluginRegistry  清单 → 注册表（format/command）         │  │
│  │  PluginChannel   postMessage 编解码 + 能力校验           │  │
│  │  DocumentBroker  读/写 + revision + contentHash          │  │
│  └────────────────────────────────────────────────────────┘  │
│        ▲ postMessage（控制面）        │                        │
│        │                              ▼                        │
│  ┌────────────────────────────────────────────────────────┐  │
│  │ <iframe sandbox="allow-scripts allow-same-origin"      │  │
│  │         src="inkase-plugin://<id>/index.html">         │  │
│  │   插件运行时（独立 origin，自带渲染器与依赖）            │  │
│  └────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────┘
        │ IPC（invoke / handle）      │ 自定义协议（数据面）
┌───────▼──────────────────────────────▼───────────────────────┐
│ 主进程                                                        │
│   protocol.handle('inkase-plugin')  → 插件静态资源（只读）     │
│   protocol.handle('inkase-asset')   → 文档资产（token 授权）   │
│   PluginDiscovery  · 插件清单扫描与校验                        │
│   PluginStateStore · 启用状态与授权授予（userData JSON）       │
│   Approval / Policy · 复用 electron/ai/policy-engine.ts       │
└──────────────────────────────────────────────────────────────┘
```

**职责边界**：

| 谁 | 负责 | 不负责 |
|---|---|---|
| 主进程 | 清单扫描与校验、静态资源托管、token 签发、启用状态持久化、审计落盘 | 文档内容（在渲染层 store） |
| 渲染层内核 | 标签/文件树/命令、文档内容真相、编辑器注册表、插件实例管理、UI | 读磁盘上的插件文件 |
| 插件 iframe | 渲染自己的文档视图、自带依赖 | 访问宿主 DOM、绝对路径、外部网络 |

### 5.2 控制面与数据面

| 通道 | 承载 | 实现 | 约束 |
|---|---|---|---|
| **控制面** | 打开/关闭文档、读写正文、导出、菜单、状态、对话框、日志 | `postMessage` + 结构化克隆 | 单帧 < 1 MB；**不传函数**；带能力校验 |
| **数据面** | 插件静态资源、PDF 二进制、图片、附件 | 自定义协议 + `fetch()` 流式 | 只读、token 授权、`Cache-Control: no-store` |

**关键约束**：PDF 正文、图片、附件**一律不得经控制面传输**。结构化克隆会把整份 `ArrayBuffer` 复制一遍，150 MB 的 PDF 会直接卡死渲染进程。

### 5.3 内核边界清单

| 能力 | 归属 |
|---|---|
| 标签栏、多标签生命周期、脏标记、会话恢复 | 内核 |
| 文件树、新建/重命名/删除/拖拽/剪贴板 | 内核 |
| 命令注册表、快捷键派发 | 内核 |
| Markdown 编辑器（IR / Source / 分屏预览）+ 格式工具栏 | 内核 |
| 工作台容器（图谱段 / AI 段的外壳） | 内核 |
| 设置中心外壳 + **「插件」分节** | 内核 |
| 图片查看、HTML 预览 | 内核 |
| 思维导图 `.inkmind`、图表 `.drawio`、PDF 阅读 | **插件（v1 三个内置）** |
| 知识图谱、AI 面板 | 插件（v2，本文档不实施） |

> **判据**：凡是「打开一个文件、占据整个编辑区」的都是插件；凡是「管理文件与标签」的都是内核。

### 5.4 目录结构

**源码**：
```
shared/
├── documents/format.ts          DocumentFormat + 格式注册表
└── plugins/
    ├── manifest.ts              清单类型 + parseManifest
    └── rpc.ts                   RPC 帧类型 + 编解码

electron/plugins/
├── discovery.ts                 扫描内置/用户目录
├── protocol.ts                  inkase-plugin:// 静态资源 + CSP 组装
├── asset-protocol.ts            inkase-asset:// + token 签发校验
├── state-store.ts               启用状态与授权授予持久化
└── handlers.ts                  PLUGIN.* IPC

src/plugins/
├── channel.ts                   PluginChannel
├── document-broker.ts           DocumentBroker
├── registry.ts                  清单 → 编辑器/命令注册表
├── host.ts                      实例管理与生命周期
└── grant.ts                     capability 授予判定

src/components/plugins/
├── PluginEditorHost.vue         单个插件的 iframe 容器
├── PluginUnavailable.vue        不可降级格式占位
└── PluginGrantDialog.vue        首次授权确认

src/components/settings/sections/
└── PluginsSection.vue           插件管理界面（内核）
```

**运行时**：
```
resources/plugins/<id>/          内置插件（随安装包，走 extraResources）
%userData%/plugins/<id>/         本地插件（开发/手动安装）
%userData%/plugins-state.json    启用状态与授权授予
%userData%/logs/plugin-<id>.log  插件日志（5MB 轮转）
%userData%/logs/plugin-audit.jsonl 审计日志
```

---

## 6. 插件清单规范

### 6.1 完整 schema

```jsonc
{
  "id": "inkase.pdf",                       // 必填，^[a-z0-9]+(\.[a-z0-9-]+)+$
  "name": "PDF 阅读器",                      // 必填，显示名
  "version": "1.0.0",                       // 必填，semver
  "publisher": "inkase",                    // 必填
  "description": "在 iframe 内用 pdf.js 渲染 PDF。",  // 可选
  "engines": { "inkase": ">=0.5.0" },       // 必填
  "main": "index.html",                     // 必填，插件目录内的相对路径
  "activationEvents": ["onDocument:*.pdf"], // 必填（可为空数组）
  "capabilities": ["document:read", "asset:read", "state"], // 必填
  "policy": { "connectSelf": true, "wasm": true },          // 可选，见 6.4
  "contributes": {                          // 必填（可为空对象）
    "customEditors": [
      {
        "id": "inkase.pdf.viewer",
        "viewLabel": "PDF",
        "selector": [{ "filenamePattern": "*.pdf" }],
        "priority": "default"               // "default" | "option"
      }
    ],
    "commands": [
      { "id": "inkase.pdf.zoom-in", "title": "放大", "group": "view", "binding": "Mod+=" }
    ]
  }
}
```

### 6.2 `capabilities` 全集（v1）

| capability | 含义 | 审批策略（`unverified`） |
|---|---|---|
| `document:read` | 读当前标签正文、文件名、格式、revision | 不弹 |
| `document:write` | 写回当前标签（内存 + 置脏） | **每个插件首次授予一次** |
| `asset:read` | 读包内资产、打开附件、取资产 URL | 不弹 |
| `asset:write` | 往容器写入文件（插入图片、添加附件、另存为） | 逐次（v1 只登记枚举，P4 实现） |
| `export:write` | 导出到用户选定路径 | 逐次 |
| `state` | 读写标签级私有状态 | 不弹 |
| `ui:menu` | 请求宿主渲染原生右键菜单 | 不弹 |
| `ui:status` | 向状态栏提交指标 | 不弹 |
| `clipboard:write` | 写系统剪贴板 | 逐次 |
| `network:external` | 用系统浏览器打开外部链接 | 逐次 |
| `fs:user-pick` | 弹系统文件选择/保存对话框 | 逐次 |

**v1 不提供**：任意 HTTP 请求、任意路径读写、子进程、全局快捷键注册。

> **为什么 `document:write` 按插件授权而不是逐次**：draw.io 的 autosave 每敲一下都会触发写入，逐次审批会让编辑器完全不可用。真正的风险点是「往容器外写东西」，审批压在那几条上。

### 6.3 `contributes`

| 贡献点 | 字段 | 宿主行为 |
|---|---|---|
| `customEditors` | `id` / `viewLabel` / `selector[].filenamePattern` / `priority` | 注册进编辑器注册表；`viewLabel` 用于状态栏「当前视图」标签 |
| `commands` | `id` / `title` / `group` / `binding?` | 注册进命令注册表；`binding` 缺省表示不分配默认键 |

`filenamePattern` 支持的语法**只有** `*.ext`（后缀匹配）。遇到 `**/*.x`、`{a,b}` 等扩展语法时：记录警告并**跳过该条**，不影响插件其余部分。

### 6.4 `policy`（CSP 放宽声明）

| 键 | 类型 | 效果 |
|---|---|---|
| `connectSelf` | boolean | `connect-src` 追加 `'self'`（插件 fetch 自己的资源） |
| `wasm` | boolean | `script-src` 追加 `'wasm-unsafe-eval'` |

未知键 → `E_POLICY_UNKNOWN`，拒绝加载（防止写错却静默生效）。

### 6.5 校验规则与错误码

| 规则 | 错误码 |
|---|---|
| `id` 不匹配 `^[a-z0-9]+(\.[a-z0-9-]+)+$` | `E_MANIFEST_ID` |
| `id` 与所在目录名不一致 | `E_MANIFEST_ID_MISMATCH` |
| `version` 非合法 semver | `E_MANIFEST_VERSION` |
| `engines.inkase` 不满足当前版本 | `E_ENGINE_INCOMPATIBLE` |
| `main` 不存在 / 含 `..` / 绝对路径 / 离开插件目录 | `E_MANIFEST_MAIN` |
| `capabilities` 含未知值 | `E_CAPABILITY_UNKNOWN` |
| `policy` 含未知键或非布尔值 | `E_POLICY_UNKNOWN` |
| `customEditors[].selector` 为空数组 | `E_SELECTOR_EMPTY` |
| 两个 `priority: "default"` 插件认领同一后缀 | 警告 `W_SELECTOR_CONFLICT`，按 `id` 字典序取第一个 |
| JSON 解析失败 | `E_MANIFEST_JSON` |

**处理原则**：清单非法 → 记录日志 + 在管理界面该行标红显示错误码 + 跳过该插件；**永不阻断应用启动**。

`engines.inkase` 的判定只支持 `>=x.y.z` 形式；其它形式一律 `E_ENGINE_INCOMPATIBLE`（宁可误拒，不做版本语法解释器）。

---

## 7. 运行时设计

### 7.1 状态机

```
          ┌──────────┐
  创建 ──▶ │ created  │
          └────┬─────┘
               │ iframe.src 设置
          ┌────▼─────┐
          │ loading  │  iframe load 事件
          └────┬─────┘
               │ 宿主 invoke('activate')
          ┌────▼──────────┐
          │ handshaking   │ 5s 超时 → crashed(E_HANDSHAKE_TIMEOUT)
          └────┬──────────┘
               │ 插件回 { ready:true, apiVersion:1 }
          ┌────▼─────┐  document.open
          │  ready   │◀──────────────┐
          └────┬─────┘               │
               │                     │ document.close
          ┌────▼─────┐  关闭最后文档  │
          │ editing  │───────────────┘
          └────┬─────┘
               │ 请求超时 / iframe 崩溃 / 内存超限
          ┌────▼─────┐
          │ crashed  │ ── 重建一次 ──▶ loading
          └────┬─────┘
               │ 二次崩溃 / 用户终止
          ┌────▼─────┐
          │ disposed │
          └──────────┘
```

### 7.2 激活时序（打开一个 `.pdf`）

```
用户双击 a.pdf
  ├─ 主进程 readMdx/openFile 判定 format='pdf'
  ├─ 渲染层 editorRegistry 解析：命中插件 inkase.pdf（priority=default）
  ├─ PluginHost.ensureInstance('inkase.pdf')
  │    ├─ 已有实例？复用；否则创建 iframe
  │    ├─ iframe.src = 'inkase-plugin://inkase.pdf/index.html'
  │    ├─ load → channel.invoke('activate', { pluginId, apiVersion:1 })
  │    └─ 收到 { ready:true } → 状态 ready
  ├─ channel.invoke('document.open', {
  │      tabId, fileName:'a.pdf', format:'pdf',
  │      content:'',            // PDF 正文为空
  │      revision:0, contentHash:<hash of ''>,
  │      readOnly:false })
  ├─ 插件调 asset.url → 拿 inkase-asset://<token>/__document__
  ├─ 插件 fetch(url) → 拿到 ArrayBuffer → pdf.js 渲染
  └─ 状态 editing
```

### 7.3 RPC 帧

```ts
// shared/plugins/rpc.ts
export type RpcFrame =
  | { kind: 'request';  id: string; method: string; params: unknown }
  | { kind: 'response'; id: string; ok: true;  result: unknown }
  | { kind: 'response'; id: string; ok: false; error: { code: string; message: string } }
  | { kind: 'event';    topic: string; payload: unknown }
  | { kind: 'callback'; handlerId: string; args: unknown[] }
```

- `id` 用 `crypto.randomUUID()`。
- **帧内绝不能出现函数**（结构化克隆会抛 `DataCloneError`）。回调一律转 `handlerId`。
- 宿主侧 `handleMessage` 第一步：`event.source !== iframe.contentWindow` → 直接丢弃（参照 `src/utils/diagram/bridge.ts:173-213`）。

### 7.4 方法表（控制面全量）

**插件 → 宿主**（`channel.call`，逐条校验 capability）：

| method | params | result | capability | 默认超时 |
|---|---|---|---|---|
| `document.read` | `{ tabId }` | `{ content, revision, contentHash, fileName, format }` | `document:read` | 10s |
| `document.write` | `{ tabId, content, baseRevision, contentHash }` | `{ ok:true, revision }` \| `{ ok:false, code:'E_CONFLICT', currentRevision }` | `document:write` | 10s |
| `document.setDirty` | `{ tabId, dirty }` | `void` | `document:write` | 10s |
| `asset.url` | `{ tabId, packPath }` | `{ url }` | `asset:read` | 10s |
| `asset.list` | `{ tabId }` | `{ items: Array<{ packPath, name, size, mime }> }` | `asset:read` | 10s |
| `asset.add` | `{ tabId, kind:'image'\|'file', name? }` | `{ packPath, name, size, mime }` | `asset:write` | 120s |
| `asset.remove` | `{ tabId, packPath }` | `void` | `asset:write` | 10s |
| `asset.saveAs` | `{ tabId, packPath, suggestedName? }` | `{ canceled, savedPath? }` | `asset:write` | 120s |
| `asset.openExternal` | `{ tabId, packPath }` | `void` | `asset:read` | 10s |
| `export.image` | `{ tabId, dataUrl, format:'png'\|'svg' }` | `{ canceled, savedPath? }` | `export:write` | 120s |
| `state.get` | `{ tabId, key }` | `unknown \| null` | `state` | 10s |
| `state.set` | `{ tabId, key, value }` | `void` | `state` | 10s |
| `menu.show` | `{ x, y, items: MenuItem[] }` | `{ selectedId } \| null` | `ui:menu` | 120s |
| `status.set` | `{ items: Array<{ id, label, value }> }` | `void` | `ui:status` | 10s |
| `clipboard.writeText` | `{ text }` | `void` | `clipboard:write` | 10s |
| `shell.openExternal` | `{ url }` | `void` | `network:external` | 10s |
| `dialog.pickFile` | `{ mode:'open'\|'save', filters, suggestedName? }` | `{ canceled, path? }` | `fs:user-pick` | 120s |
| `log` | `{ level:'info'\|'warn'\|'error', message }` | `void` | 无需声明 | 10s |

**宿主 → 插件**（`channel.invoke`，不做能力校验）：

| method | params |
|---|---|
| `activate` | `{ pluginId, apiVersion: 1 }` |
| `deactivate` | `{}` |
| `document.open` | `{ tabId, fileName, format, content, revision, contentHash, readOnly }` |
| `document.close` | `{ tabId }` |
| `document.externalChange` | `{ tabId, content, revision }` |
| `theme.changed` | `{ mode: 'light' \| 'dark' }` |
| `command.invoke` | `{ commandId, args? }` |
| `host.requestClose` | `{ tabId }` → 插件回 `{ allow: boolean }` |

**错误码全集**：

| code | 触发条件 | 插件该怎么处理 |
|---|---|---|
| `E_PERMISSION` | 未声明对应 capability | 不该发生，属清单写错 |
| `E_TIMEOUT` | 对端超时 | 提示用户重试 |
| `E_CONFLICT` | revision / hash 不匹配 | 提示「文档已在别处修改」，重新 `document.read` |
| `E_NO_TAB` | 标签已关闭 | 忽略该次操作 |
| `E_NOT_IMPLEMENTED` | 预留桩 | 忽略 |
| `E_ASSET_FORBIDDEN` | 路径越界/过期/不在 allow | 显示占位图 |
| `E_PLUGIN_DISABLED` | 插件被禁用 | 宿主切占位页，插件不应收到 |

### 7.5 生命周期与看门狗

| 参数 | 值 | 说明 |
|---|---|---|
| 握手超时 | 5 s | 超时 → `crashed(E_HANDSHAKE_TIMEOUT)` |
| 请求超时 | 10 s（弹窗类 120 s） | 超时 → reject `E_TIMEOUT`，不杀实例 |
| 崩溃重建次数 | 1 | 二次崩溃 → `disposed`，本次会话禁用 |
| 心跳 | 30 s 一次 `invoke('ping')` | 两次连续失败视为崩溃 |

### 7.6 保活与内存

| 场景 | 策略 |
|---|---|
| `builtin` 插件 | 关闭最后一个文档后**保活 5 分钟**（drawio 加载需 765–1260ms，实测） |
| `unverified` 插件 | 关闭最后一个文档后立即销毁 |
| 标签切换 | 复用同一实例；不做跨插件 `keep-alive` |
| 内存 | 单插件 JS 堆连续两轮 > 512 MB → 提示用户关闭 |

---

## 8. 安全模型

### 8.1 信任分级

| tier | 来源 | 安装 | 运行保障 | v1 可达 |
|---|---|---|---|---|
| `builtin` | `resources/plugins` | 不可装卸，可禁用 | 声明即授予；仍走 broker 与 revision 校验；不弹审批 | ✅ |
| `verified` | 用户目录 + 签名匹配 | 用户确认清单 | 同 `unverified` 但免「风险确认」 | ❌ 仅枚举 |
| `unverified` | 用户目录 / `--plugin-dir` | 「我了解风险」二次确认 | 首次授权 `document:write`，其余敏感能力逐次审批 | ✅ |

### 8.2 origin 隔离

- 协议注册为 `standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true`。
- URL 形如 `inkase-plugin://<pluginId>/<relPath>`，`<pluginId>` 作为 host → **每个插件一个独立 origin**。
- iframe 属性固定：`sandbox="allow-scripts allow-same-origin"`。

> **为什么同时给 `allow-scripts` 与 `allow-same-origin` 是安全的**：经典风险是「同源 iframe + 这两个属性 = 可逃逸到父页面」，但本设计中 iframe 与父页面**跨域**（父是 `file://` 或 `http://127.0.0.1:<port>`，子是 `inkase-plugin://<id>`），访问 `parent.document` 会被同源策略拒绝。放开 `allow-same-origin` 是为了让插件能用 `localStorage`/`IndexedDB` 与 `fetch` 自身资源。
>
> **必须验证**：用第 17 节的冒烟脚本钉死「插件内 `parent.document` 必须抛 SecurityError」。若实测不成立，回退为 opaque origin（去掉 `allow-same-origin`，牺牲存储能力）。

### 8.3 CSP 组装

由主进程按清单 `policy` 拼装，**响应头写死，插件不可覆盖**。

```ts
// electron/plugins/protocol.ts
export function buildPluginCsp(policy: PluginPolicy = {}): string {
  const script = ["'self'", ...(policy.wasm ? ["'wasm-unsafe-eval'"] : [])]
  const connect = ['inkase-asset:', ...(policy.connectSelf ? ["'self'"] : [])]
  return [
    "default-src 'none'",
    `script-src ${script.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: inkase-asset:",
    "font-src 'self'",
    "media-src 'self' inkase-asset:",
    "worker-src 'self'",
    `connect-src ${connect.join(' ')}`,
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'"
  ].join('; ')
}
```

- `style-src` 保留 `unsafe-inline`：样式注入无法提升为代码执行，这是唯一有意放宽项。
- `connect-src` **永不**出现 `https:` / `http:` / `*`。

### 8.4 资产 token 与授权

**URL**：`inkase-asset://<token>/<packPath>`

**token 结构**：
```
base64url(JSON payload) + "." + base64url(HMAC-SHA256(payloadB64, secret))
payload = { v:1, pluginId, tabId, root, allow: string[], exp: number }
```
- `secret`：主进程启动时 `randomUUID()` 生成，**仅存内存**（重启即失效）。
- `exp`：签发后 10 分钟。

**`root` 与 `allow`（不给插件「工作区根」）**：

| 文档类型 | `root` | `allow` |
|---|---|---|
| 容器（`.mdx` / `.inkmind`） | 解包后的临时目录 | `['*']` |
| 工作区内独立文件 | 该文件所在目录 | `[<文件名>]` |
| 工作区外独立文件 | 该文件所在目录 | `[<文件名>]` |

`__document__` 这个魔法 `packPath` 解析为 `allow[0]`。**因此插件永远无法枚举工作区**，最多读到自己打开的那一个文件（或其容器的全部资产）。

**校验顺序（必须按此序，错序即绕过）**：
1. 拆 `token`，验 HMAC（常数时间比较）
2. 解 JSON，校验 `v === 1`
3. `exp > now`，否则 403
4. `payload.pluginId` 等于请求来源插件的 id（协议 handler 从 Referer/发起方 context 取）
5. `decodeURIComponent(segments)`，逐段拒绝 `.`、`..`、空段、含 `/` `\` 的段
6. `path.resolve(root, ...segments)`
7. `fs.realpathSync`（防符号链接逃逸）
8. 根内包含判断（复用 `electron/workspace/workspace-authorization.ts:52-58` 语义）
9. 相对路径命中 `allow`（`'*'` 放行）
10. 命中 → 200 + MIME + `Cache-Control: no-store`；否则 403 + 审计日志

### 8.5 文档写入

- **语义（D7）**：写内存 + 置脏。等价于用户在编辑器里打字；落盘由内核 `saveFile()` 负责。
- 唯一入口 `document.write`，宿主转成 `ApprovedDocumentOperation` 的 `replace-document` 分支（`src/utils/ai/workspace-context.ts:115`）。
- 校验：`baseRevision === broker.revisionOf(tabId)` → `contentHash === hashDocumentContent(当前 content)` → 标签未被其他插件占用 → 落 store 并置脏 → `revision++`。
- 冲突返回 `E_CONFLICT` + `currentRevision`，**不静默覆盖**。
- 关闭前询问：宿主发 `host.requestClose`，插件可拒绝一次；第二次强制关闭（沿用 `app:confirm-close` 的两段式语义）。

### 8.6 网络

- 插件自身**无网络**（`connect-src` 仅 `'self'` + `inkase-asset:`）。
- `shell.openExternal` 只接受 `https:`，且必须过 `validatePublicHttpsUrl`（`electron/ai/url-policy.ts:141-167`）。
- v2 若开放「插件代理请求」，必须复用同一份 SSRF 防护（私网/元数据地址黑名单）。

### 8.7 宿主渲染铁律

1. 插件提交的 `content` / `menu.items` / `status.items` / `log.message` 一律**作为数据**渲染，禁止 `innerHTML`。
2. 插件提交的 `url` 必须过 scheme 白名单（`inkase-asset:` / `https:`）。
3. 日志消息截断到 4 KB。
4. 审计日志每条一 JSON 行：`{ ts, pluginId, method, tabId?, revision?, result, detail? }`。

> 依据：Logseq 的 CVE-2026-47901 正是「插件往宿主 DOM 注入任意属性 + 宿主 CSP 被禁用」导致沙箱逃逸。8.3 的固定 CSP 与本节的数据化渲染同时堵死这两条路。

---

## 9. 宿主模块设计

每个模块给出：职责、接口、依赖、错误处理。实现者只需按此签名落地。

### 9.1 `shared/plugins/manifest.ts`

```ts
export type PluginCapability =
  | 'document:read' | 'document:write' | 'asset:read' | 'asset:write'
  | 'export:write' | 'state' | 'ui:menu' | 'ui:status'
  | 'clipboard:write' | 'network:external' | 'fs:user-pick'

export type PluginTier = 'builtin' | 'verified' | 'unverified'

export interface PluginPolicy { connectSelf?: boolean; wasm?: boolean }

export interface CustomEditorContribution {
  id: string
  viewLabel: string
  selector: Array<{ filenamePattern: string }>
  priority: 'default' | 'option'
}

export interface CommandContribution {
  id: string
  title: string
  group: string
  binding?: string
}

export interface PluginManifest {
  id: string
  name: string
  version: string
  publisher: string
  description?: string
  engines: { inkase: string }
  main: string
  activationEvents: string[]
  capabilities: PluginCapability[]
  policy?: PluginPolicy
  contributes: {
    customEditors?: CustomEditorContribution[]
    commands?: CommandContribution[]
  }
}

export type ManifestResult =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; code: string; message: string }

export function parseManifest(
  raw: unknown,
  opts: { dirName: string; inkaseVersion: string; existsMain: (rel: string) => boolean }
): ManifestResult
```

- **纯函数**，零 IO，`existsMain` 由调用方注入。
- 校验顺序按 6.5 表从上到下；命中即返回错误。

### 9.2 `electron/plugins/discovery.ts`

```ts
export interface DiscoveredPlugin { manifest: PluginManifest; dir: string; tier: PluginTier }

export interface DiscoveryDeps {
  builtinDir: string
  userDir: string
  inkaseVersion: string
  readDir: (dir: string) => Promise<string[]>
  readFile: (path: string) => Promise<string>
  exists: (path: string) => Promise<boolean>
}

export interface DiscoveryResult {
  plugins: DiscoveredPlugin[]
  errors: Array<{ dir: string; code: string; message: string }>
}

export function discoverPlugins(deps: DiscoveryDeps): Promise<DiscoveryResult>
```

- 扫描 `builtinDir` → `tier: 'builtin'`；`userDir` → `tier: 'unverified'`。
- 同 `id` 时**内置优先**，用户目录那条进 `errors`（`E_DUPLICATE_ID`）。
- 单条失败不阻断其余（`try/catch` 逐条）。

### 9.3 `electron/plugins/protocol.ts`

```ts
export const PLUGIN_SCHEME = 'inkase-plugin'

export interface PluginProtocolDeps {
  resolvePluginDir: (pluginId: string) => string | null   // 查 discovery 结果
  getPolicy: (pluginId: string) => PluginPolicy | undefined
}

export function registerPluginSchemePrivileges(): void
export function registerPluginProtocol(deps: PluginProtocolDeps): void
export function buildPluginCsp(policy?: PluginPolicy): string
export function resolvePluginAssetPath(
  root: string,
  url: string
): { filePath: string; injectBridge: boolean } | null
```

- `injectBridge === true` 仅当请求的是插件根目录的 `index.html`。
- 注入内容是 9.9 的桥脚本，插在 `</head>` 之前。
- 每个响应都带 `Content-Security-Policy: buildPluginCsp(policy)`。

### 9.4 `electron/plugins/asset-protocol.ts`

```ts
export const ASSET_SCHEME = 'inkase-asset'

export interface AssetTokenPayload {
  v: 1
  pluginId: string
  tabId: string
  root: string
  allow: string[]
  exp: number
}

export function signAssetToken(p: AssetTokenPayload, secret: string): string
export function verifyAssetToken(token: string, secret: string, now?: number): AssetTokenPayload | null
export function resolveAssetPath(p: AssetTokenPayload, segments: string[]): string | null
export function registerAssetSchemePrivileges(): void
export function registerAssetProtocol(deps: {
  secret: string
  realpath: (p: string) => string
  isWithinRoot: (root: string, target: string) => boolean
}): void
```

- 校验顺序严格按 8.4。
- `realpath` 与 `isWithinRoot` 注入，便于单测。

### 9.5 `electron/plugins/state-store.ts`

```ts
export interface PluginStateFile {
  version: 1
  plugins: Record<string, {
    enabled: boolean
    grants: Partial<Record<PluginCapability, 'once' | 'always' | 'denied'>>
  }>
}

export function readPluginState(userDataPath: string): PluginStateFile
export function writePluginState(userDataPath: string, state: PluginStateFile): void
export function isPluginEnabled(state: PluginStateFile, id: string): boolean
export function hasGrant(state: PluginStateFile, id: string, cap: PluginCapability): boolean
export function setGrant(state: PluginStateFile, id: string, cap: PluginCapability, v: 'always' | 'denied'): void
```

- 写入用「临时文件 + rename」保证原子性。
- 文件损坏时回退为默认值（全启用、无授予）并记录日志，不崩溃。

### 9.6 `src/plugins/channel.ts`

```ts
export interface PluginChannel {
  /** 插件 → 宿主；先查 METHOD_CAPABILITIES，未声明直接 reject E_PERMISSION */
  call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  /** 宿主 → 插件；不做能力校验 */
  invoke<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  onRequest(method: string, handler: (params: unknown) => unknown | Promise<unknown>): () => void
  onEvent(topic: string, handler: (payload: unknown) => void): () => void
  registerCallback(fn: (...args: unknown[]) => unknown): string
  handleMessage(event: MessageEvent): void
  dispose(): void
}

export const METHOD_CAPABILITIES: Record<string, PluginCapability | null>
```

- `call` 与 `invoke` 共用 `pending: Map<id, {resolve, reject, timer}>`，区别只在「是否过能力表」与方向。
- `dispose()` 必须：清空 `pending`（全部 reject `E_PLUGIN_DISPOSED`）、清 timer、清 `handlers`。

### 9.7 `src/plugins/document-broker.ts`

```ts
export interface BrokerStore {
  read(tabId: string): { content: string; fileName: string; format: string } | null
  applyContent(tabId: string, content: string): void   // 写内存 + 置脏
}

export interface DocumentBroker {
  read(tabId: string): { content: string; revision: number; contentHash: string; fileName: string; format: string }
  write(input: { tabId: string; content: string; baseRevision: number; contentHash: string }):
    | { ok: true; revision: number }
    | { ok: false; code: 'E_CONFLICT' | 'E_NO_TAB'; currentRevision?: number }
  revisionOf(tabId: string): number
  bumpExternal(tabId: string): void   // 外部改动时调用，revision++ 使旧 base 失效
}

export function createDocumentBroker(store: BrokerStore): DocumentBroker
```

- `revision` 存 broker 内部 `Map<tabId, number>`，从 0 起。
- `applyContent` 的实现必须用 `updateTabContent`（`src/stores/file/index.ts:317`），它置 `modified = true`。

### 9.8 `src/plugins/registry.ts`

```ts
export interface PluginRegistry {
  registerEditors(plugins: DiscoveredPlugin[]): () => void
  registerCommands(plugins: DiscoveredPlugin[]): () => void
  findEditor(fileName: string, format: DocumentFormat): DiscoveredPlugin | null
  findCommand(commandId: string): DiscoveredPlugin | null
}
```

- 编辑器的 `match` 由 `filenamePattern` 生成：`*.ext` → `fileName.toLowerCase().endsWith('.ext')`。
- 注册进 `editor-registry`（计划 Task 2）与 `command handlers`（计划 Task 3），`component` 固定为 `PluginEditorHost`。

### 9.9 `src/plugins/host.ts` 与桥脚本

```ts
export interface PluginHost {
  ensure(pluginId: string): Promise<PluginChannel>
  open(pluginId: string, tabId: string): Promise<void>
  close(pluginId: string, tabId: string): Promise<void>
  disposePlugin(pluginId: string): void
  isAvailable(pluginId: string): boolean
}
```

**桥脚本**（`PLUGIN_BRIDGE_SCRIPT`，注入插件 `index.html`，**不含业务逻辑**）：

```js
window.inkase = {
  _pending: new Map(),
  _handlers: new Map(),
  request(method, params) { /* 发 request 帧，返回 Promise */ },
  on(method, fn) { /* 注册宿主 → 插件的处理器 */ },
  ready() { /* 发 { ready:true, apiVersion:1 } 的 response */ }
}
window.addEventListener('message', (e) => { /* 收到 request/response/event 后分发 */ })
```

### 9.10 `src/plugins/grant.ts`

```ts
export function needsGrant(tier: PluginTier, cap: PluginCapability): boolean
export function decideGrant(
  state: PluginStateFile,
  pluginId: string,
  cap: PluginCapability
): 'allow' | 'ask' | 'deny'
```

判定表见 6.2 与 8.1。

---

## 10. 界面设计

### 10.1 `PluginEditorHost.vue`

| 项 | 规格 |
|---|---|
| props | `{ pluginId: string; tabId: string }` |
| 结构 | `<iframe :src="\`inkase-plugin://${pluginId}/index.html\`" sandbox="allow-scripts allow-same-origin" @load="onLoad" />` |
| 三态 | `loading`（骨架屏）→ `ready`（iframe 可见）→ `error`（错误卡） |
| 错误卡 | 标题「插件启动失败」+ 错误码 + 两个按钮：`重试` / `用文本方式打开`（不可降级格式隐藏后者） |
| 超时 | `onLoad` 后 `invoke('activate')`，5 s 未回 → `error(E_HANDSHAKE_TIMEOUT)` |
| 卸载 | `onBeforeUnmount`：`channel.dispose()` + 注销该 tab 的 `registerDocumentFlusher` |
| 主题 | 监听 `prefers-color-scheme`，变化时 `invoke('theme.changed')` |

### 10.2 `PluginUnavailable.vue`

用于**不可降级**的格式（`.pdf`、`.inkmind`）在插件缺失/禁用时替换编辑器。

| 项 | 规格 |
|---|---|
| props | `{ fileName: string; format: DocumentFormat; reason: 'disabled' \| 'missing' \| 'error'; errorCode?: string }` |
| 文案 | 「打开 <文件名> 需要启用「<插件名>」插件」+ 原因副标题 |
| 主按钮 | `启用并打开`：调 `PLUGIN.ENABLE` → 重新打开当前文档 |
| 次按钮 | `打开插件设置`：`inkase:open-settings` 事件，`section='plugins'` |
| 无主按钮的情形 | `reason === 'missing'`（插件根本没装）→ 只显示「了解插件」说明，不给按钮 |

> `.drawio` 走内核文本编辑器降级，**不使用**本组件。

### 10.3 插件管理界面（内核，`PluginsSection.vue`）

挂在设置中心左栏第 5 位（在「AI 助手」之后、「快捷键」之前）。

**数据来源**：`PLUGIN.LIST` 返回 `PluginListItem[]`。

```ts
interface PluginListItem {
  id: string
  name: string
  version: string
  publisher: string
  tier: PluginTier
  enabled: boolean
  status: 'ready' | 'disabled' | 'error'
  error?: { code: string; message: string }
  viewLabels: string[]        // ['PDF']，来自 customEditors
  formats: string[]           // ['*.pdf']，来自 selector
  capabilities: PluginCapability[]
  dir: string                 // 展示用，只显示不复制
  builtin: boolean
}
```

**布局**：

```
┌ 插件 ─────────────────────────────────────────────┐
│ ⚠ 本地插件未经过审核，请确认来源可信。            │  ← 仅当存在 unverified 时显示
├──────────────────────────────────────────────────┤
│ [PDF]  PDF 阅读器            内置 · v1.0.0   [开]│
│       *.pdf                                     │
│       ▸ 详情                                     │
├──────────────────────────────────────────────────┤
│ [图]  流程图                内置 · v1.0.0   [关]│
│       *.drawio         已禁用                    │
└──────────────────────────────────────────────────┘
```

**行内元素**：

| 元素 | 规格 |
|---|---|
| 图标 | 内置用 `IconPlugConnected`；本地用 `IconPlug` |
| 名称 | 主标题；版本号与来源徽标为副标题（`内置` / `本地`） |
| 关联格式 | `*.pdf` 等，来自 `formats`，多个用 `·` 连接 |
| 状态 | `ready` 无标识；`disabled` 灰底标签「已禁用」；`error` 红底「加载失败」+ 错误码 |
| 开关 | 右侧 `role="switch"`，`aria-checked`；`error` 行开关置灰但可点击重试 |
| 详情展开 | `▸ 详情`：能力清单（每条中文解释）、安装路径、错误消息全文、按钮「打开所在目录」（`PLUGIN.REVEAL`） |

**能力的中文解释表**（界面直接查这张表）：

| capability | 解释 |
|---|---|
| `document:read` | 读取你打开的文档内容 |
| `document:write` | 修改你打开的文档（需你保存才落盘） |
| `asset:read` | 读取文档内的图片与附件 |
| `asset:write` | 向文档内写入图片或附件 |
| `export:write` | 把内容导出到你选择的文件 |
| `state` | 记住它自己的阅读位置等状态 |
| `ui:menu` | 在你的右键菜单里加项 |
| `ui:status` | 在状态栏显示信息 |
| `clipboard:write` | 写入系统剪贴板 |
| `network:external` | 用浏览器打开外部链接 |
| `fs:user-pick` | 弹出文件选择对话框 |

**交互契约**：

- 开关 → `PLUGIN.ENABLE` / `PLUGIN.DISABLE`（`{ id, enabled }`），成功后该行状态即时更新；正在使用的文档若被禁用 → 切 `PluginUnavailable`（`reason: 'disabled'`）并保留标签。
- `error` 行开关 → `PLUGIN.RELOAD`，重新扫描该插件。
- 空列表（只有内置时）→ 仍显示内置三行，底部加一块「如何编写插件」的说明与文档链接。
- 所有变更即时落盘 `plugins-state.json`，**不需要点"保存"**（与设置中心其它节不同，这点要在界面上说明，避免用户以为没生效）。

### 10.4 `PluginGrantDialog.vue`

首次调用敏感能力时弹出，用于 `unverified` 插件。

| 项 | 规格 |
|---|---|
| 触发 | `grant.decideGrant` 返回 `'ask'` |
| 内容 | 插件名 + 图标 + 一句话「<插件名> 请求：修改你打开的文档」+ 能力解释 + 路径提示 |
| 按钮 | `允许一次` / `始终允许` / `拒绝` |
| 结果 | `setGrant(state, id, cap, 'always' \| 'denied')`；`允许一次` 不改状态 |
| 视觉 | 复用 `AiApprovalCard.vue` 的卡片样式与按钮排布，但**独立组件**（AI 的审批绑定 `runId`，插件没有） |

### 10.5 状态栏指标

插件 `status.set` 提交的项追加在状态栏左侧统计之后，用 `·` 分隔。内核不再硬编码 `countDiagramCells`（`src/stores/file/index.ts:178`），改由图表插件上报。

---

## 11. 三个内置插件规格

### 11.1 PDF（首个交付）

| 项 | 规格 |
|---|---|
| 目录 | `resources/plugins/inkase.pdf/` |
| 依赖 | `pdfjs-dist@5.4.296`（构建时拷入 `vendor/`） |
| capabilities | `document:read`, `asset:read`, `state` |
| 渲染 | `<canvas>`，`pdfjsLib.getDocument({ data })` → `page.render()` |
| 数据 | `asset.url({ tabId, packPath: '__document__' })` → `fetch(url)` → `ArrayBuffer` |
| 状态 | `state.set({ key: 'pdf.position', value: { page, scale } })`，打开时 `state.get` 恢复 |
| 只读 | 不声明 `document:write`；不提供保存 |
| 缩放 | 25%–400%，`Ctrl+滚轮` |
| 分页 | `PageUp`/`PageDown`/`Home`/`End` + 页码输入框 |
| 错误 | 解析失败显示「无法解析此 PDF」+ 文件名 |

### 11.2 drawio

| 项 | 规格 |
|---|---|
| 目录 | `resources/plugins/inkase.drawio/`，`main` 指向**现有** `resources/drawio` 的 `index.html`（不复制 45 MB） |
| capabilities | `document:read`, `document:write`, `state`, `ui:status`, `export:write` |
| policy | `{ connectSelf: true, wasm: true }` |
| 桥接 | 注入脚本把 draw.io 的 `autosave` 消息翻译成 `document.write`（去抖 300ms） |
| 保存 | `registerDocumentFlusher` 冲刷最后一次 autosave |
| 快捷键 | `Ctrl+S` 由主进程 `before-input-event` 拦截后转发给聚焦的插件 iframe |
| 导出 | `export.image({ dataUrl, format:'svg'\|'png' })` |
| 计数 | `status.set([{ id:'cells', label:'图元', value: n }])` |

### 11.3 思维导图

| 项 | 规格 |
|---|---|
| 目录 | `resources/plugins/inkase.mindmap/` |
| 依赖 | `mind-elixir@5.15.1`（打进插件产物） |
| capabilities | `document:read`, `document:write`, `asset:read`, `asset:write`, `export:write`, `state`, `ui:menu` |
| 画布 | 现有 `MindMapEditor.vue` 的画布逻辑（约 117KB）整块搬入 iframe |
| 图片 | 节点图片 URL 由 `asset.url` 得到 |
| 附件 | `asset.list` 列清单，`asset.openExternal` 打开，`asset.saveAs` 另存为 |
| 插入图片/附件 | `asset.add`（P4 实现） |
| 右键菜单 | `menu.show`，宿主渲染 |
| 导出 | `export.image`（PNG/SVG） |
| 视口 | `state.set({ key:'viewport' })` |

---

## 12. 现有代码改造清单

| 文件 | 改动 | 归属任务 |
|---|---|---|
| `src/types/mdx.ts:88` | `DocumentFormat` 改为从 `shared/documents/format` 重导出并放宽 | T1 |
| `src/components/editor/EditorPanel.vue:189-260` | `v-if` 链改为注册表解析 | T2 |
| `src/components/layout/AppHeader.vue:1034-1074` | `runCommand` 先查注册表 | T3 |
| `src/utils/diagram/flush.ts` | 迁移为 `src/utils/documents/flush.ts` 并改名 | T4 |
| `src/components/settings/SettingsDialog.vue:66-83, 269-308` | 分节改注册表驱动 | T5 |
| `electron/ipc/channels.ts` | 新增 `PLUGIN` 分组 | T7 |
| `electron/preload.ts` | 新增 `listPlugins` / `setPluginEnabled` / `revealPlugin` / `reloadPlugin` | T7 |
| `electron/main.ts:71-74, 432-465` | 注册两个协议与 `registerPluginHandlers` | T8、T13 |
| `electron-builder.yml:56-68` | `extraResources` 增加 `resources/plugins` → `plugins` | T15 |
| `build/after-pack.cjs` | 校验内置插件齐全 | T15 |
| `src/stores/file/index.ts:178` | `countDiagramCells` 移交给插件上报 | T16 |
| `src/shortcuts/match.ts:4` | 注释改为「先内核、后插件」 | T3 |

---

## 13. 构建与打包

- 插件产物由独立脚本 `scripts/build-plugins.mjs` 生成到 `resources/plugins/<id>/`，**不参与** `electron.vite.config.ts` 的三段构建。
- 脚本职责：拷贝插件源码、把第三方依赖（pdfjs / mind-elixir）打进 `vendor/`、幂等（已存在且新则跳过）。
- `electron-builder.yml`：
  ```yaml
  extraResources:
    - from: resources/plugins
      to: plugins
      filter: ['**/*']
  ```
  并保持 `files` 里的 `!resources/**` 排除，避免重复打包。
- `build/after-pack.cjs` 增加 `ensurePluginBundles(resourcesPath)`：三个内置插件的 `plugin.json` 与 `index.html` 必须存在且非空，缺任一个让构建失败（沿用 `ensureDiagramWebapp` 的思路，因 electron-builder 对缺失的 `extraResources.from` 是**静默跳过**）。
- 安装包体积影响：drawio 复用现有 `resources/drawio`（不新增副本）；pdfjs 约 2 MB；mind-elixir 约 0.5 MB。

---

## 14. 迁移、降级与会话恢复

- **不保留双实现**（D10）：每个插件迁完即删旧组件与其专属测试，等价断言迁到插件侧。
- **灰度靠发布版本**：v0.5.0 直接以插件形态发布三个内置插件。开发期用 `--no-builtin-plugins` 关闭加载，验证降级路径。
- **迁移顺序**：PDF → drawio → 思维导图（按「暴露 API 缺陷的速度」排序：只读 → 双向 + 快捷键 → 资产 + 导出 + 菜单）。

**降级矩阵**：

| 格式 | 容器形态 | 插件不可用时 |
|---|---|---|
| `.drawio` | 纯文本 XML | 内核文本编辑器打开（可读、可改、能保存） |
| `.pdf` | 二进制 | **不可降级** → `PluginUnavailable`（`reason: 'disabled' \| 'missing'`） |
| `.inkmind` | **ZIP 容器** | **不可按文本打开**（会显示压缩字节）→ `PluginUnavailable`；不提供「解包取 map.json」的兜底（会引入读写歧义） |
| `.mdx` | ZIP 容器 | 内核自带读取，不受插件影响 |

**会话恢复**：`src/stores/session.ts` 恢复标签时若插件不可用 → 按上表降级；不可降级的标签**保留在标签栏但不激活**，标灰 + 悬停提示「需要启用 XX 插件」，避免用户丢掉「刚才开着的那份文件」。

---

## 15. 失败模式与降级矩阵

| 失败 | 用户看到 | 系统行为 |
|---|---|---|
| 清单非法 | 管理界面该行红底 + 错误码 | 跳过加载，写日志 |
| 插件被禁用 | `PluginUnavailable` 占位 | 不创建 iframe |
| 握手超时 | 「插件启动失败」+ 重试 / 文本打开 | 销毁 iframe |
| 请求超时 | 「插件无响应」浮层（重试 / 终止 / 文本打开） | 不杀实例，允许重试 |
| 写入冲突 | 「文档已在别处修改」 | 返回 `E_CONFLICT`，不覆盖 |
| 资产 403 | 「资源不可用」 | 写审计日志，插件内降级为占位图 |
| iframe 崩溃 | 「插件已崩溃，已重新加载」 | 重建一次；再崩则本次会话禁用 |
| 内存超限 | 「该插件占用内存过高，建议关闭」 | 不强制杀，仅提示 |

---

## 16. 可观测性

| 项 | 规格 |
|---|---|
| 插件日志 | `userData/logs/plugin-<id>.log`，单文件 5 MB 轮转，最多 3 份 |
| 审计日志 | `userData/logs/plugin-audit.jsonl`，每条一行 JSON（8.7） |
| 调试开关 | `--plugin-devtools`：插件 iframe 自动打开 DevTools |
| 沙箱自检 | `--plugin-sandbox-probe`：加载探针插件，输出 `parent.document` 是否可达 |
| 性能埋点 | 记录「清单扫描耗时」「首次创建 iframe 耗时」，超 200 ms 在开发版打警告 |

---

## 17. 测试策略与验收标准

### 17.1 分层

| 层次 | 覆盖 | 工具 |
|---|---|---|
| 单测 | 清单校验、能力判定、RPC 编解码与回调 id、协议路径解析、token 签发/校验/过期、revision 冲突、格式注册表、编辑器注册表、命令注册表、设置分节注册表 | vitest（沿用现有 196 个测试文件） |
| 集成 | 测试插件 + 完整握手 + 一次读写往返 + 能力拒绝 | vitest + jsdom |
| 安全冒烟 | `parent.document` 抛 SecurityError、越界资产 403、未声明能力拒绝 | `scripts/smoke-plugin.mjs` 启动真实 Electron，断言退出码 |
| 等价迁移 | 三个编辑器迁移后行为不变 | 复用 `MindMapEditor.test.ts` 的断言；PDF 由 `resources/plugins/inkase.pdf/__tests__/text-layer.test.ts` 与 `editor-panel-plugin-fallback.test.ts` 覆盖 |
| 构建 | `after-pack` 校验插件目录齐全 | `build/__tests__/after-pack.test.ts` |

### 17.2 阶段 0–2 的验收清单

依次全部满足才算完成：

- [ ] `pnpm vitest run` 全绿（既有 196 文件 + 新增约 9 个）
- [ ] `pnpm run typecheck` 通过（node 与 web 两段）
- [ ] `pnpm run dev` 打开 `.pdf` 由插件渲染，翻页位置可恢复
- [ ] 禁用该插件后打开 `.pdf`，出现 `PluginUnavailable`，按钮能重新启用并打开
- [ ] 插件内 `fetch('https://…')` 被 CSP 拦截（控制台报 `connect-src`）
- [ ] `inkase-plugin://inkase.pdf/../../package.json` 返回 403
- [ ] 冒烟脚本 `--plugin-sandbox-probe` 通过（`parent.document` 抛 SecurityError）
- [ ] 管理界面能启停插件、能显示注入的坏清单错误码
- [ ] `pnpm run build:win` 成功且 `after-pack` 校验通过

### 17.3 Review Focus（五类易被漏掉的输入）

| # | 输入 | 期望行为 | 用例归属 |
|---|---|---|---|
| 1 | `main` 指向插件目录外（`../../evil.html`） | 403，读不到宿主文件 | T8 |
| 2 | 打开无任何插件认领的格式（`.epub`） | 落到文本编辑器，不白屏 | T2 |
| 3 | 插件写入时 `baseRevision` 已落后 | `E_CONFLICT`，不覆盖 | T11 |
| 4 | 握手超时后立刻切走标签 | 不残留 iframe 与未决 Promise | T12 |
| 5 | 150 MB PDF | 正文不经 `postMessage`，走 `inkase-asset:` 流式 | T13 |

---

## 18. 风险登记

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | iframe 化后切标签变慢 | 体感退化 | 按 tier 保活；实测三插件同开 5 标签的内存与切换耗时 |
| R2 | 思维导图迁移超预期（117KB 组件，集成层全改） | 工期 | 先做 PDF/drawio 验证机制；必要时 P4 单独立项 |
| R3 | 自定义 scheme 的 origin 行为与预期不符 | 隔离失效 | 冒烟脚本钉死；不达标退回 opaque origin（牺牲存储） |
| R4 | 插件自带依赖与宿主 externalize 依赖版本冲突 | 运行时崩溃 | 插件必须自带 bundle，协议只提供静态文件 |
| R5 | 安装包增大 | 分发体积 | 复用现有 `resources/drawio`；pdfjs/mind-elixir 打进插件产物 |
| R6 | 生态起来后审核成本 | 长期人力 | v1 不做市场；`verified` 需签名与人工审核才启用 |
| R7 | 管理界面被做成插件 | 提权 | 反目标 8 + 评审检查 |

---

## 19. 开放问题

| # | 问题 | 当前倾向 |
|---|---|---|
| 1 | `builtin` 插件是否允许热更新（安装包外）？ | 不允许，随版本发布 |
| 2 | 插件能否注册全局快捷键？ | 不能；只声明命令，按键由用户设置统一分配（避免与 `src/shortcuts/registry.ts` 的冲突检测打架） |
| 3 | `.drawio` 的 45 MB webapp 放哪？ | 保留 `resources/drawio` 原地，清单 `main` 指向它，不复制 |
| 4 | 图谱与 AI 面板是否纳入插件（v2）？ | 是，边界表已预留 |
| 5 | 是否引入 Playwright 做端到端？ | v1 不引入，用冒烟脚本；v2 视插件数量再评估 |
