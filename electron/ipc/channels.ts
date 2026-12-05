/**
 * IPC 通道常量定义
 *
 * 独立的通道定义文件，避免 preload 和主进程之间的循环依赖
 */

export const IPC_CHANNELS = {
  FILE: {
    NEW: 'file:new',
    OPEN: 'file:open',
    SAVE: 'file:save',
    SAVE_AS: 'file:saveAs',
    CLOSE: 'file:close',
    RECENT: 'file:recent',
    RECENT_ADD: 'file:addRecent',
    RECENT_REMOVE: 'file:removeRecent',
    RECENT_CLEAR: 'file:clearRecent',
    CREATE: 'file:create',
    RENAME: 'file:rename',
    MOVE: 'file:move',
    DELETE: 'file:delete',
    REVEAL_IN_EXPLORER: 'file:revealInExplorer',
    /** 导出二进制图片（思维导图 PNG / SVG） */
    EXPORT_IMAGE: 'file:exportImage',
    SEARCH: 'file:search',
    CLIPBOARD_READ_FILES: 'file:clipboardReadFiles',
    CLIPBOARD_WRITE_FILES: 'file:clipboardWriteFiles',
    COPY_INTO: 'file:copyInto'
  },
  MDX: {
    READ: 'mdx:read',
    WRITE: 'mdx:write',
    IMPORT_MD: 'mdx:importMd',
    IMPORT_FOLDER: 'mdx:importFolder',
    IMPORT_DOCX: 'mdx:importDocx',
    EXPORT_MD: 'mdx:exportMd',
    ADD_IMAGE: 'mdx:addImage',
    GET_IMAGE: 'mdx:getImage',
    REMOVE_ASSET: 'mdx:removeAsset',
    LIST_ASSETS: 'mdx:listAssets',
    ADD_ATTACHMENT: 'mdx:addAttachment',
    GET_ATTACHMENT: 'mdx:getAttachment',
    RESTORE_RECOVERY_ASSETS: 'mdx:restoreRecoveryAssets'
  },
  PDF: {
    READ_SOURCE: 'pdf:readSource',
    LIST_FOLDER: 'pdf:listFolder',
    PRINT: 'pdf:print'
  },
  MINDMAP: {
    /** 导入 `.xmind`（新版 content.json）→ 落盘 `.inkmind` 并返回路径 */
    IMPORT_XMIND: 'mindmap:importXmind',
    /** 把当前导图导出为 `.xmind` */
    EXPORT_XMIND: 'mindmap:exportXmind',
    /** 选一张图片拷进 `<导图名>.assets/`，返回相对路径 */
    ADD_ASSET: 'mindmap:addAsset',
    OPEN_ASSET: 'mindmap:openAsset',
    SAVE_ASSET_AS: 'mindmap:saveAssetAs',
    /**
     * 按**包内路径**移除解压目录里的资源（插件 `asset.remove` 的落点）。
     *
     * 与 `OPEN_ASSET` / `SAVE_ASSET_AS` 的区别：那两条从渲染层拿绝对路径，
     * 因为调用方是内核的导图编辑器；插件不该知道绝对路径，所以这里只收
     * `assets/...` 形式的包内路径，由主进程自己拼到解压目录下。
     */
    REMOVE_ASSET: 'mindmap:removeAsset',
    /** 按包内路径解析出解压后的绝对路径（宿主内部用，不经过预加载层暴露给插件） */
    RESOLVE_ASSET: 'mindmap:resolveAsset'
  },
  THEME: {
    /**
     * 把应用当前主题告诉主进程，落到 `nativeTheme.themeSource`。
     *
     * 这是「切主题不重建图表 iframe」的关键一环：draw.io 的配色由
     * `prefers-color-scheme` 决定，而 Electron 里这个媒体特性的值由
     * `nativeTheme.themeSource` 控制。改它会让所有渲染进程（含跨域 iframe）
     * 收到 media change，draw.io 自己就翻色了。
     */
    SET_SOURCE: 'theme:setSource'
  },
  APP: {
    PING: 'ping',
    GET_VERSION: 'app:getVersion',
    GET_PLATFORM: 'app:getPlatform',
    GET_USER_GUIDE_PATH: 'app:getUserGuidePath',
    CONFIRM_CLOSE: 'app:confirm-close',
    CLOSE_CONFIRMED: 'app:close-confirmed',
    /**
     * 主进程转发的快捷键。
     *
     * 图表编辑时焦点在 draw.io 的 iframe 里，跨域导致 keydown 不会冒泡到页面，
     * 渲染层自己的监听收不到 Ctrl+S；改由 webContents 的 before-input-event
     * 统一拦截再转过来，保证画布里按保存也有效。载荷是**命令 id**
     * （`file.save`），不是键位——键位只有渲染层的注册表说了算。
     */
    SHORTCUT: 'app:shortcut',
    /**
     * 渲染层把「主进程需要拦截的那几条命令」的当前绑定推给主进程。
     *
     * 用户可以在设置里改键，主进程若还写着 `key === 's'` 就会两头对不上：
     * 新键在画布里没反应、旧键反而还在保存。启动时推一次、每次改键后再推一次。
     */
    SYNC_SHORTCUTS: 'app:sync-shortcuts',
    RECOVERY_STATUS: 'recovery:status',
    RECOVERY_READ: 'recovery:read',
    RECOVERY_WRITE: 'recovery:write',
    RECOVERY_CLEAR: 'recovery:clear',
    OPEN_TARGETS: 'app:open-targets'
  },
  WINDOW: {
    MINIMIZE: 'window:minimize',
    MAXIMIZE: 'window:maximize',
    MAXIMIZED: 'window:maximized',
    UNMAXIMIZED: 'window:unmaximized',
    CLOSE: 'window:close',
    IS_MAXIMIZED: 'window:isMaximized'
  },
  UPDATE: {
    CHECK: 'update:check',
    OPEN_RELEASES: 'update:openReleases',
    DOWNLOAD: 'update:download',
    CANCEL_DOWNLOAD: 'update:cancelDownload',
    INSTALL: 'update:install',
    AVAILABLE: 'update:available',
    NOT_AVAILABLE: 'update:not-available',
    DOWNLOAD_PROGRESS: 'update:download-progress',
    DOWNLOADED: 'update:downloaded',
    ERROR: 'update:error'
  },
  DIALOG: {
    SHOW_OPEN: 'dialog:showOpen',
    SHOW_SAVE: 'dialog:showSave',
    SHOW_MESSAGE: 'dialog:showMessage'
  },
  FOLDER: {
    READ: 'folder:read',
    CREATE: 'folder:create',
    IMPORT_FILES: 'folder:importFiles',
    IMPORT_DIRECTORY: 'folder:importDirectory'
  },
  EXTERNAL_WATCH: {
    START: 'watch:start',
    CHANGED: 'watch:changed'
  },
  SYNC: {
    ATTACH_FOLDER: 'sync:attachFolder',
    DETACH_FOLDER: 'sync:detachFolder',
    STATUS: 'sync:status',
    PULL: 'sync:pull',
    PUSH: 'sync:push',
    CONTINUE_REBASE: 'sync:continueRebase',
    ABORT_REBASE: 'sync:abortRebase',
    RESOLVE_CONFLICTS: 'sync:resolveConflicts',
    ENABLE: 'sync:enable',
    DISABLE: 'sync:disable',
    CONFIG: {
      GET: 'sync:config:get',
      SET: 'sync:config:set'
    },
    EVENT: 'sync:event',
    FILE_CHANGED: 'sync:fileChanged'
  },
  LINK: {
    OPEN: 'link:open'
  },
  GRAPH: {
    /** invoke(root) → GraphPayload */
    BUILD: 'graph:build',
    /** webContents.send → { scanned, total } */
    PROGRESS: 'graph:progress',
    /** invoke(root, relPath) → 单文件重算出链 */
    REFRESH_FILE: 'graph:refreshFile',
    /** invoke({ root, from, to, title? }) → { line, skipped } */
    CREATE_LINK: 'graph:createLink'
  },
  AI: {
    CONFIG: {
      GET: 'ai:config:get',
      SET: 'ai:config:set',
      TEST: 'ai:config:test',
      /** 按地址与 Key 拉取服务端模型目录：invoke({ baseUrl, apiKey? }) → { models } */
      MODELS: 'ai:config:models',
      /** 按需返回明文 Key（设置页「小眼睛」专用，永不进 get 的返回值） */
      REVEAL_KEY: 'ai:config:revealKey'
    },
    MODEL: {
      /** 切换当前模型：只改配置里的 model，不重建 runtime */
      SET: 'ai:model:set'
    },
    RUN: {
      START: 'ai:run:start',
      CANCEL: 'ai:run:cancel'
    },
    PERMISSION: {
      /** 切换权限模式（只读 / 标准 / 完全控制）：写配置并热更新运行中的 runtime */
      SET: 'ai:permission:set'
    },
    APPROVAL: {
      CLAIM: 'ai:approval:claim',
      RESOLVE: 'ai:approval:resolve'
    },
    CONVERSATION: {
      LIST: 'ai:conversation:list',
      LOAD: 'ai:conversation:load',
      SAVE: 'ai:conversation:save',
      DELETE: 'ai:conversation:delete',
      SUMMARIZE: 'ai:conversation:summarize'
    },
    WORKSPACE: {
      AUTHORIZE: 'ai:workspace:authorize'
    },
    EVENT: 'ai:run:event'
  },
  PLUGIN: {
    /** invoke() → { plugins, errors }；每次调用都重新扫描，插件装完不必重启 */
    LIST: 'plugin:list',
    /** invoke({ id, enabled }) → 最新 PluginListItem[] */
    ENABLE: 'plugin:enable',
    /** invoke(id) → 在文件管理器中定位插件目录 */
    REVEAL: 'plugin:reveal',
    /** invoke() → 重新扫描并返回最新列表 */
    RELOAD: 'plugin:reload',
    /** invoke({ pluginId, tabId, path, allow }) → { url }；资产 token 只在这里签发 */
    ASSET_URL: 'plugin:assetUrl',
    /** invoke() → 打开文件框、预检并暂存；渲染层确认后再 INSTALL_CONFIRM */
    INSTALL: 'plugin:install',
    /** invoke({ pendingId }) → 落盘并重扫；调用前渲染层已过标签门禁 */
    INSTALL_CONFIRM: 'plugin:installConfirm',
    /** invoke({ pendingId }) → 丢弃暂存 */
    INSTALL_CANCEL: 'plugin:installCancel',
    /** invoke({ id }) → 卸载未审核插件（主进程校验目录归属） */
    UNINSTALL: 'plugin:uninstall',
    /** invoke({ id, capability, value }) → 设置/清除授权 */
    GRANT_SET: 'plugin:grantSet',
    /** invoke({ id }) → 清空该插件全部授权 */
    GRANT_RESET: 'plugin:grantReset',
    /** invoke() → 在文件管理器中定位审计日志 */
    REVEAL_AUDIT: 'plugin:revealAudit',
    /** invoke({ pluginId, action, result, tabId?, detail? }) → 追加审计（渲染层上报） */
    AUDIT: 'plugin:audit',
    /**
     * 系统能力：剪贴板 / 外部链接 / 用户选文件。
     *
     * 与 `PLUGIN.*` 分开命名，因为它们**不是**插件管理操作，而是「插件能代用户做的事」；
     * 参数收敛规则也完全不同（见 `plugin-capability-handlers.ts`）。
     */
    CAPABILITY: {
      CLIPBOARD_WRITE: 'plugin:clipboardWrite',
      OPEN_EXTERNAL: 'plugin:openExternal',
      PICK_FILE: 'plugin:pickFile'
    }
  }
} as const
