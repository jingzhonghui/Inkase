# 插件生态（本地 `.zip` 安装 + 授权 + 审计）· 设计

**日期：** 2026-12-04
**范围：** 让第三方插件以 `.zip` 包安装 / 卸载，补上「未经审核插件」的能力授权与安全审计。
**前置：** `docs/2026-12-01-inkase-plugin-system-design.md`（下称「主设计」）已落地：发现、清单校验、沙箱、资产 token、启停。

---

## 1. 现状

已完成：

| 能力 | 位置 |
|---|---|
| 扫描内置 `resources/plugins` 与用户 `%userData%/plugins`、内置优先 | `electron/plugins/discovery.ts` |
| 清单校验（id / 版本 / engines / main / 能力 / policy） | `shared/plugins/manifest.ts` |
| 启停、列表、定位、重扫 | `electron/plugins/handlers.ts`、`PluginsSection.vue` |
| 启用状态 + 授权记录持久化（原子写、坏文件回退） | `electron/plugins/state-store.ts` |
| 沙箱、固定 CSP、RPC、资产 token、文档 broker | 已验收 |

缺口：

1. **没有安装 / 卸载入口**：只能手动把文件夹拷进用户目录。
2. **授权记录存了但从没执行**：`hasGrant` / `setGrant` 在 `src/` 下没有任何调用方；第三方插件今天调 `document.write` 不会弹任何确认。
3. **没有审计**：主设计 §8.7 要求的 `plugin-audit.jsonl` 不存在。

---

## 2. 目标

1. 用户在设置中心选一个 `.zip` 即可安装本地插件；可卸载自己装的插件。
2. 未经审核（`unverified`）的插件在调用敏感能力时必须经用户授权；授权可重置。
3. 安装、卸载、授权、拒绝等安全事件落盘到审计日志，用户能打开日志文件。
4. 全程不执行插件代码：安装阶段只读清单与检查入口文件存在。

## 3. 非目标

- **不做签名 / `verified` 分级**：主设计 D9 已定 v1 只保留枚举，无市场即无发布方。
- **不做远程下载 / 插件市场**：安装来源只有本地 `.zip`。
- **不做内置审计日志查看器**：本期落盘 + 设置页「打开日志」按钮；查看器的 UI 增量留待以后。
- **不放开新的插件能力**（网络、任意路径、子进程仍然没有）。

---

## 4. 已考虑的方案

### 4.1 安装形态

| 方案 | 取舍 | 结论 |
|---|---|---|
| 选文件夹 | 最简单，但普通用户拿到的通常是一个压缩包 | ✗ |
| **选 `.zip`** | 需要防 zip slip、限体积与条目数；覆盖真实分发场景 | **采用** |
| URL / 市场下载 | 还要下载、校验、进度、取消、域名白名单 | ✗ 以后 |

### 4.2 安装确认的时机

| 方案 | 取舍 |
|---|---|
| 一次调用直接装 | 少一次往返，但用户看不到清单与能力，等于盲装 |
| **两阶段：预检 → 确认 → 落盘** | 多一次 IPC，但能在落盘前展示「名称 / 版本 / 发布者 / 能力 / 覆盖谁」 |

采用两阶段：`PLUGIN.INSTALL` 预检并暂存，`PLUGIN.INSTALL_CONFIRM` 落盘。暂存未确认的目录有 5 分钟 TTL，超时或取消即清理。

### 4.3 授权判定放在哪

| 方案 | 取舍 |
|---|---|
| 主进程判定 | 每次调用多一次 IPC，且授权弹窗在渲染层，仍要回来问 |
| **渲染层 host 判定 + 主进程只存状态** | 与现有 `METHOD_CAPABILITIES` 检查同处，一次往返都不多 |

采用后者：`PluginListItem` 带上 `grants`，host 在 `handle()` 里先查能力声明、再查授权；需要询问时调宿主注入的 `requestGrant`。

### 4.4 授权弹窗

复用现有 `requestDialog`（`src/utils/dialog.ts`，支持任意按钮 + 详情）而不是新建 `PluginGrantDialog.vue`：单例对话框层已经处理了层级、键盘与取消，再养一个会重复实现且容易与现有确认框打架。代价是少了插件图标与风险配色，可接受。

### 4.5 审计范围

主设计 §8.7 写的是「每次宿主调用一条」。全量把每次 `document.read` 都写盘会产生大量噪音，也会拖慢编辑器。本期记录**安全相关事件**：安装、卸载、授权决定、权限拒绝、资产 403、插件加载错误。普通读调用不记。

---

## 5. 安装包格式与校验

### 5.1 目录布局

接受两种：

```text
# A. plugin.json 在压缩包根
pkg.zip
├── plugin.json
├── index.html
└── ...

# B. 只有一个顶层目录（该目录里是插件根）
pkg.zip
└── acme.pdf/
    ├── plugin.json
    └── index.html
```

两者都不满足、或同时命中（根有 `plugin.json` 又只有一个目录）时：**根的 `plugin.json` 优先**；若根没有，则要求有且仅有一个顶层目录包含 `plugin.json`。

### 5.2 硬限制

| 项 | 上限 | 错误码 |
|---|---|---|
| 条目数 | 4000 | `E_PACKAGE_TOO_MANY_ENTRIES` |
| 解压后总字节 | 64 MiB | `E_PACKAGE_TOO_LARGE` |
| 单文件解压后 | 32 MiB | 同上 |
| 路径深度 | 16 段 | `E_PACKAGE_BAD_ENTRY` |
| 单个条目名长度 | 200 字符 | `E_PACKAGE_BAD_ENTRY` |

条目名拒绝：绝对路径、Windows 盘符、含 `..` 或空段、含 `\`（统一按 `/` 拒绝，避免平台差异绕过）、NUL 字符。**符号链接条目一律跳过**。

### 5.3 解压方式

用 `adm-zip`（项目已依赖）**逐条读取 `entry.getData()` 后由我们自己写文件**，不用 `extractAllTo`：这样能在写盘前逐条校验、按实际解压长度计数（防 zip bomb），也不依赖库对条目名的处理。

**符号链接条目的识别**：`adm-zip` 没有现成的 `isSymbolicLink`，但 `entry.attr`（外部文件属性，高 16 位是 unix mode）里 `0o120000` 就是符号链接。判断式：`(entry.attr >>> 16) & 0o170000 === 0o120000`（Windows 上 `attr` 高位为 0，不会误伤）。命中直接 `continue` 跳过，不写盘。**不要**试图解引用后判断目标——解引用本身就可能访问到包外路径。

目标目录：`%userData%/plugins/.staging-<uuid>`。确认后 `rename` 到 `%userData%/plugins/<id>`；同卷内 rename 是原子的。暂存目录名以 `.` 开头，`discovery.ts` 已经跳过隐藏目录，所以**不会被当成插件扫进来**。

### 5.4 清单校验

1. 读出 `plugin.json`，先取 `id`（必须匹配 `^[a-z0-9]+(\.[a-z0-9-]+)+$`）。
2. 若 `id` 已属于**内置**插件 → 拒绝 `E_BUILTIN_ID`（用户不能拿同名包顶掉内置实现）。
3. `parseManifest(raw, { dirName: id, inkaseVersion, existsMain })` 走完整校验。
4. **入口必须是 `index.html`**：宿主 iframe 固定加载 `inkase-plugin://<id>/index.html`（已验收的宿主与协议都这么写），`manifest.main` 只参与存在性校验、不参与加载。为免「装得上却打不开」，非 `index.html` 的包在预检阶段直接拒绝（`E_MAIN_UNSUPPORTED`）。这是 v1 的明确限制；将来要支持自定义入口，改的是宿主与协议，不是安装器。
5. 最终目录名一律用 `manifest.id`，因此目录名与 id 恒等。

### 5.5 覆盖与升级

- 已存在**用户插件**同名 id 时，预检返回 `existing: { version }`；确认弹窗写明「将覆盖 vX → vY」。
- **升级前必须没有正在使用该插件的标签**：这一判定**只能在渲染层做**——主进程看不到打开的标签，`PLUGIN.INSTALL` 的预检只做「包能不能解开、清单合不合法」这类磁盘检查，不返回 `E_TABS_OPEN`。渲染层在拿到预检结果、弹确认框**之前**，用 `usePluginStore().items` 里同 id 的插件 `formats` 去匹配当前 `fileStore.tabs`，命中则提示「请先关闭正在使用该插件的标签」并中止，**不自动关标签**（升级会换代码，静默重载可能丢未保存内容）。命中判据与 `EditorPanel` 的 `unavailable` 一致（后缀匹配，不看 `format` 字面量）。
- 确认后（渲染层的标签门禁已过）：删除旧目录 → rename 新目录 → **清空该插件所有授权记录**（升级可能换能力，旧授权不能自动继承）；`enabled` 状态保留。
- 允许降级，不做版本比较（用户自己选的包）。

### 5.6 卸载

- 只允许卸载 `tier === 'unverified'`；内置插件返回 `E_BUILTIN`。
- **删除前必须确认目标目录在用户插件目录之内**：从 IPC 拿到的只是 `id`，主进程要先用 `pluginIndex` 找到对应 `DiscoveredPlugin`，校验 `tier === 'unverified'` **且** `isPathWithinRoot(userPluginDir(), plugin.dir)` 为真，否则拒绝 `E_BAD_TARGET`。这条不是多余的防御——`id` 来自渲染层，若不校验目录归属，一个构造出来的 id / 陈旧索引就可能让 `rmSync` 落到用户插件目录之外。「内置 id」与「目录归属」两道都过，才允许删。
- 删除插件目录 → 删除 `plugins-state.json` 里该 id 的条目 → 重扫。
- **顺序：先关标签，再删目录**。渲染层先确认并关闭由该插件渲染的标签；关闭脏标签时用户若点了「取消」，卸载**整体中止**，目录与状态保持原样（不能出现「目录已删、标签还在」的半截状态）。卸载入口在渲染层：先做标签门禁，再调 `PLUGIN.UNINSTALL`。
- 关闭判据与 `EditorPanel` 的 `unavailable` 一致：用插件 `formats` 的后缀匹配 + 当前启用状态，而不是「格式等于某值」。两个插件认领同一后缀时以后注册者为准；这是已知的粗判据，误关风险低（关之前有确认框，且失败可取消）。

---

## 6. 授权模型

### 6.1 需要授权的能力（`unverified`）

| capability | 策略 |
|---|---|
| `document:write` | 首次询问；只提供「始终允许 / 拒绝」 |
| `asset:write` | 每次询问（可「始终允许」） |
| `export:write` | 每次询问（可「始终允许」） |
| `clipboard:write` | 每次询问（可「始终允许」） |
| `network:external` | 每次询问（可「始终允许」） |
| `fs:user-pick` | 每次询问（可「始终允许」） |

其余能力（`document:read`、`asset:read`、`state`、`ui:*`）声明即用，不弹窗。`builtin` 插件一律不问。

> `document:write` 不提供「允许一次」：自动保存会高频调用它，逐次弹窗会让编辑器不可用（与主设计 §6.2 的结论一致）。因此它只有「始终允许 / 拒绝」两档，授权一落下就是 `always`，不需要会话级授权缓存。其它逐次能力仍保留「允许一次 / 始终允许 / 拒绝」三档。

### 6.2 判定

```ts
type Decision = 'allow' | 'ask' | 'deny'

decideGrant({ tier, capability, grants }):
  tier === 'builtin'            → allow
  !GATED.has(capability)        → allow
  grants[capability] === 'always' → allow
  grants[capability] === 'denied' → deny
  其它                          → ask
```

模块放 `src/plugins/grant.ts`（纯函数，不碰 store）。

### 6.3 执行点

`src/plugins/host.ts` 的 `handle()` 包装里做判定（**不是** `channel.call` / `channel.sendRequest`——生产流量是插件发 `request` 帧、宿主 `channel.handleRequest` 分发到 `host.handle`，`channel.call` 只在单测里用到）：

1. 现有：方法未在 `METHOD_CAPABILITIES` 中声明 → `E_PERMISSION`。把这一步解析出的 **`required` 能力**透传给下一步，不要重新按方法名推一遍。
2. 新增：`decideGrant({ tier, capability: required, grants })` 为 `deny` → `E_PERMISSION`（文案「插件未获授权：<能力中文名>」）。
3. 为 `ask` → `await requestGrant(required)`：
   - 用户选「允许一次」→ 本次放行，不落盘（`document:write` 不提供此档）；
   - 「始终允许」→ 落盘 `always` 后放行；
   - 「拒绝」→ 落盘 `denied` 后抛 `E_PERMISSION`。

**`tier` 与 `grants` 的来源**：`createPluginHost` 增加两个必填输入 `tier: PluginTier` 与 `getGrant: (capability: string) => GrantState | undefined`（后者是**实时 getter**，每次调用都读 `usePluginStore()` 里同 id 的最新 `grants`，因此「重置授权 / 改成拒绝」对已打开标签立即生效，不需要重建 iframe）。`PluginEditorHost` 从 `usePluginStore()` 按 `pluginId` 查 `tier` 并构造 getter。`METHOD_CAPABILITIES[method] === null`（日志、缩放）**不参与**授权判定。

**并发去重（必须做）**：`document.write` 由 autosave 高频触发。若首次 `ask` 的弹窗还开着，后续请求不能各自再弹一个（`requestDialog` 是单例，叠起来会互相覆盖、前一个 Promise 永不 resolve）。`PluginEditorHost` 为每个「插件 + 能力」维护一个在途 Promise：`ask` 时若已有在途请求就 `await` 同一个 Promise，弹窗只弹一次；结论落盘后再统一放行/拒绝后续等待者。绝不能「后到的直接拒绝」——那会把连续自动保存打断。

`requestGrant` 由 `PluginEditorHost` 注入，内部用 `requestDialog` 展示插件名、能力解释与「允许一次 / 始终允许 / 拒绝」（`document:write` 只给后两档）。`requestDialog` 是全局单例：若同一时刻用户正在答别的确认框（删除文件等），授权请求直接以「拒绝」收尾并写审计，不排队、不覆盖前一个弹窗。

### 6.4 重置

设置中心插件详情的「能力」区域加「重置授权」：清空该 id 的 `grants`，下次调用重新询问。没有它，「拒绝」会永久锁死插件且无处恢复。

### 6.5 运行期状态来源

`PluginListItem` 增加 `grants`，由主进程在扫描时从 `plugins-state.json` 填入。`PluginEditorHost` 把**实时读取**的 getter 交给 host：

```ts
getGrant: (cap) => usePluginStore().items.find((i) => i.id === pluginId)?.grants[cap]
```

判定在每次方法调用时执行，因此「重置授权 / 改成拒绝」对已打开的标签立即生效，**不需要重建 iframe**（重建会丢未保存状态）。`GRANT_SET` / `GRANT_RESET` 返回最新 `PluginScanResult`，store 换掉 `items` 后 getter 自然读到新值。

---

## 7. 审计

- 文件：`%userData%/logs/plugin-audit.jsonl`，每行一个 JSON 对象。写入前 `mkdirSync(dirname, { recursive: true })`——日志目录默认不存在，不建目录会让第一条审计静默失败（写入本身吞异常，那就真的一条都看不到）。
- 结构：`{ ts, pluginId, action, result, tabId?, detail? }`。
- 事件：

| action | 触发 | result |
|---|---|---|
| `install` | 确认安装成功 | `ok` / 失败码 |
| `uninstall` | 卸载成功 | `ok` / 失败码 |
| `grant` | 授权弹窗有结论 | `once` / `always` / `denied` |
| `deny` | 能力/授权拒绝 | 失败码 |
| `asset-denied` | 资产协议 403 | 失败原因 |
| `load-error` | 清单/加载失败 | 错误码 |

- 轮转：单文件超过 5 MiB 时改名为 `.1`（覆盖旧 `.1`），再写新文件。
- 写入失败**不能影响主流程**：吞掉异常并 `console.warn`。
- **拒绝要记在两处真实出错点**（更正早先写成 `channel.sendRequest` 的说法——`channel.call` 在生产里没被调用，插件→宿主的拒绝不在那里发生）：
  1. **未知方法**：`src/plugins/channel.ts` 的 `handleRequest` 找不到处理器，回 `E_NOT_IMPLEMENTED`。这里加可选 `onDenied(method, error)`。
  2. **能力未声明 / 授权拒绝**：`src/plugins/host.ts` 的 `handle()` 包装里 `ensureCapability` 与 `decideGrant` 抛出的 `E_PERMISSION`。这里也调 `onDenied`。
  两处都汇到 `PluginEditorHost` 注入的同一条 `PLUGIN.AUDIT` 通道。
- `load-error` 分工：清单/发现错误在主进程扫描时记；握手超时、iframe 加载失败在渲染层 `PluginEditorHost` 记。
- `asset-denied`：`registerAssetProtocol` 的每个 403 分支（token 无效、越界、不在 allow）在主进程写审计。给它加一个可选 `onDenied?: (detail: string) => void`，由 `main.ts` 注入 `audit`。不要在渲染层补记——403 发生在主进程，渲染层根本收不到。
- 设置页头加「打开日志」按钮：`shell.showItemInFolder` 定位日志文件；文件还不存在时退回定位 `logs/` 目录（`shell.openPath(dir)` 或 `showItemInFolder(dir)`），否则一个不存在的路径点了没反应。

---

## 8. IPC 与类型

新增通道（`electron/ipc/channels.ts` → `PLUGIN`）：

| 通道 | 入参 | 返回 |
|---|---|---|
| `PLUGIN.INSTALL` | `{}` | 打开文件框 → `{ pendingId, manifest, existing? }` 或 `{ canceled: true }`（`manifest` 里的 `contributes.customEditors` 供渲染层展示「将接管的后缀」并做标签门禁） |
| `PLUGIN.INSTALL_CONFIRM` | `{ pendingId }` | `PluginScanResult`（**调用前**渲染层必须先过标签门禁） |
| `PLUGIN.INSTALL_CANCEL` | `{ pendingId }` | `{ success: true }` |
| `PLUGIN.UNINSTALL` | `{ id }` | `PluginScanResult`（渲染层先关标签；主进程再校验目录归属） |
| `PLUGIN.GRANT_SET` | `{ id, capability, value: 'always' \| 'denied' \| null }` | `PluginScanResult` |
| `PLUGIN.GRANT_RESET` | `{ id }` | `PluginScanResult` |
| `PLUGIN.REVEAL_AUDIT` | — | `{ success }` |
| `PLUGIN.AUDIT` | `{ pluginId, action, result, tabId?, detail? }` | `{ success }` |

`PluginListItem` 增加 `grants: Record<string, 'always' | 'denied'>`，供渲染层直接判定。

`PluginScanResult` 不变（`items` + `plugins`）。

---

## 9. 界面

`PluginsSection.vue`：

- 头部右侧加「安装插件」按钮（原生 `<button>`，开系统文件框）。
- 每行本地插件加「卸载」按钮（内置没有），走确认框。
- 详情区（已有能力列表）增加「重置授权」。
- 头部加「打开日志」。
- 安装流程：

```text
点「安装插件」→ 选 .zip
  → 主进程预检
  → 确认框：名称 / 版本 / 发布者 / 能力清单 / 将接管的后缀（formats）/ 未审核警告（+ 覆盖提示）
  → 确认 → 落盘、重扫
  → Toast「已安装 <名称>」
```

- 尺寸/错误一律走 `notifyError` 全局 Toast（项目已有约定），不新造提示条。
- 确认框必须把 **`formats`（将接管哪些后缀）** 亮出来：注册表是「后注册者优先」，未审核插件装完即可能成为某格式的默认查看器，这一点不能在用户看不见的情况下发生。

---

## 10. 测试

| 层 | 用例 |
|---|---|
| `electron/plugins/installer.test.ts` | 根布局 / 单目录布局；路径穿越与绝对路径拒绝；条目数与体积上限；符号链接跳过；内置 id 冲突；`main !== index.html` 拒绝；覆盖并清授权；取消清理 staging；清单非法错误码 |
| `electron/plugins/handlers.test.ts`（新增或补） | UNINSTALL 拒绝内置；卸载清状态；有运行中标签时卸载/升级的拒绝与中止；GRANT_SET / RESET 落盘并回填 `grants` |
| `electron/plugins/audit.test.ts` | 追加 JSONL；超限轮转；写失败不影响调用方 |
| `src/plugins/grant.test.ts` | 判定矩阵（builtin / 非敏感 / always / denied / ask）；`document:write` 无 once |
| `src/plugins/host.test.ts` | ask → 允许一次放行不落盘；始终允许落盘；拒绝抛 E_PERMISSION；builtin 不问；getter 换值后立即按新授权判定 |
| `src/plugins/channel.test.ts` | 未声明能力/未知方法被拒时触发 `onDenied`（审计钩子） |
| `src/stores/__tests__/plugins.test.ts`（新增或补） | 安装/卸载后更新列表与注册表；失败回滚；GRANT_RESET 后 `items` 更新 |
| `PluginsSection` 组件测试 | 安装按钮存在；本地插件有卸载、内置没有；确认框列出 formats |

---

## 11. 风险

1. **暂存目录泄漏**：确认前崩溃会留下 `.staging-*`。启动时清理超过 24 小时的暂存目录。
2. **覆盖时删除旧目录失败**（文件被占用）：不静默继续，报错并保留 staging；用户重试。
3. **授权弹窗与其它确认框撞车**：`requestDialog` 是单例。插件请求只会在用户主动使用插件时触发，撞车概率低；后到的请求以「拒绝」收尾并写审计，不排队。
4. **卸载时标签仍在运行**：按格式匹配关闭；匹配不到就提示用户手动关闭。
5. **升级清空授权**让用户重新确认一次，这是有意为之（安全优先）。

## 12. 交付批次

| 批次 | 内容 |
|---|---|
| A | 安装 / 卸载：解压校验、staging、覆盖、卸载、状态清理、IPC、UI |
| B | 授权：`grant.ts`、host 执行、弹窗、设置项、重置 |
| C | 审计：落盘、轮转、打开日志、IPC |

三批共用一次全量回归（`pnpm vitest run` + `typecheck` + `eslint`）。

---

## 13. 审核修订（2026-12-05）

对照现网代码逐条核对后修正的设计缺陷。实现必须按修订后的版本，不能沿用原措辞。

| # | 原设计的问题 | 修订 |
|---|---|---|
| R1 | §5.5 让主进程预检返回 `E_TABS_OPEN`。主进程看不到渲染层的标签，做不到。 | 标签门禁移到渲染层：拿到 `PLUGIN.INSTALL` 结果、弹确认框之前，用同 id 插件的 `formats` 匹配当前标签，命中即中止。主进程只做磁盘/清单校验。 |
| R2 | §7 说拒绝没收在 `channel.sendRequest`。但生产里 `channel.call` 从未被调用，插件→宿主的消息走 `channel.handleRequest` → `host.handle`。 | `onDenied` 挂在两处真实出错点：`channel.handleRequest`（未知方法 → `E_NOT_IMPLEMENTED`）与 `host.handle` 包装（能力未声明 / 授权拒绝）。 |
| R3 | §6.3 只说 `requestGrant`，没说 `tier` 从哪来、`document:write` 高频时并发弹窗怎么办。 | `createPluginHost` 新增必填 `tier` 与实时 `getGrant` getter；`PluginEditorHost` 从 `usePluginStore()` 取。每个「插件+能力」维护在途 Promise，`ask` 复用同一个弹窗，结论落盘后统一放行/拒绝，绝不「后到直接拒」。 |
| R4 | §5.6 只按 id 删目录，没校验目录归属。 | `PLUGIN.UNINSTALL` 先 `pluginIndex` 查 `DiscoveredPlugin`，要求 `tier==='unverified'` 且 `isPathWithinRoot(userPluginDir(), dir)`，否则 `E_BAD_TARGET`。 |
| R5 | §5.3 声称跳过符号链接，没说怎么识别。 | 用 `adm-zip` 的 `entry.attr >>> 16 & 0o170000 === 0o120000` 判定，命中即跳过；不解引用目标。 |
| R6 | §7 日志目录可能不存在，`showItemInFolder` 对不存在的文件无效。 | 写审计前 `mkdirSync(dirname, { recursive: true })`；「打开日志」在文件缺失时退回定位 `logs/` 目录。 |
| R7 | §6.1 把 `network:external` 等列为需授权能力，但 §6.3 未说明 `METHOD_CAPABILITIES === null`（log/zoom）不参与判定。 | 明确：`required === null` 直接放行；授权只看方法解析出的 `required` 能力。 |
