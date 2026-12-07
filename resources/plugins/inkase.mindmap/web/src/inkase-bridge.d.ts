/**
 * 插件侧 `window.inkase` 的最小声明
 *
 * 桥脚本（`shared/plugins/bridge-script.ts`）在运行时往 `window` 挂这个对象，
 * 但它是**字符串**注入到插件页的（宿主以同源资源 `/__inkase-bridge__.js` 提供），
 * 所以没法从 TS 侧直接 `import` 到类型。这份声明与桥脚本的实际导出逐条对应；
 * 改桥脚本的 API 时这里必须同步，否则插件会在类型检查里「看起来对、跑起来炸」。
 *
 * 只覆盖思维导图插件用到的部分；drawio 插件是纯 JS，不走这套类型。
 */

/** 宿主拒绝时 reject 的对象形状（不是 Error，别按 message 取值） */
export interface PluginRequestError {
  code: string
  message: string
}

export interface InkaseBridge {
  /** 调宿主方法；`METHOD_CAPABILITIES` 之外的未知方法会被拒 */
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  /** 订阅宿主事件，返回退订函数 */
  on(topic: string, handler: (payload: unknown) => void): () => void
  /** 握手：宿主发 `activate` 时调用，返回值作为握手结果 */
  onActivate(handler: () => unknown | Promise<unknown>): void
  /** 注册宿主可调用的方法（document.open / document.flush …） */
  handle(method: string, handler: (params: unknown) => unknown | Promise<unknown>): void
  /** 把函数登记到宿主侧，返回可在消息里传的 id */
  registerCallback(fn: (...args: unknown[]) => unknown): string
}

declare global {
  interface Window {
    inkase: InkaseBridge
    /**
     * `vendor/mind-elixir/MindElixir.iife.js` 挂到全局的对象。
     *
     * **它不是构造函数本身**：IIFE 产物是 ESM 互操作形式（末尾
     * `I.default = Ct` + `__esModule`），所以真正的构造器在 `.default` 上，
     * `SIDE` / `LEFT` / `RIGHT` / `DOWN` / `DARK_THEME` 这些常量留在命名空间上。
     * 取值统一走 `canvas.ts` 的 `resolveMindElixir()`，不要直接 `new`。
     */
    MindElixir?: {
      default?: typeof import('mind-elixir').default
      SIDE?: number
      LEFT?: number
      RIGHT?: number
      DOWN?: number
      DARK_THEME?: unknown
    }
  }
}