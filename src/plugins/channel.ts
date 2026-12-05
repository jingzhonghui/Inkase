/**
 * 插件 postMessage 通道
 *
 * 宿主与插件之间的一切控制面交互都从这里过：请求配对、超时、能力校验、回调 id。
 *
 * 两个方向：
 * - `call`：**代表插件发起的调用**。先查 `METHOD_CAPABILITIES`，插件没声明对应
 *   能力就直接 reject `E_PERMISSION`，帧都不发（不能靠对端拒绝，否则等于把
 *   权限判断交给被约束的一方）。
 * - `invoke`：**宿主主动发给插件**。宿主自己知道该不该问，不做能力校验。
 *
 * 两者共用同一张 `pending` 表与超时机制，区别只有「是否过能力表」。
 *
 * 安全约束：`handleMessage` 第一步必须比对 `event.source`——同一页面里可能还有
 * 别的 iframe（draw.io、HTML 预览），不比对就等于接受任意来源伪造的响应。
 */
import type { PluginCapability } from '../../shared/plugins/manifest'
import {
  createRequest,
  isRpcFrame,
  type EventFrame,
  type RequestFrame,
  type ResponseFrame,
  type RpcFrame
} from '../../shared/plugins/rpc'

/**
 * 插件可调用的宿主方法 → 所需能力。
 *
 * `null` 表示「无需声明」（只有日志）。**未知方法一律拒绝**：不在表里的方法
 * 不可能有对应的宿主实现，放过去只会得到超时。
 *
 * 表的内容与设计文档 §7.4 的控制面方法表逐条对齐，顺序也保持一致，便于对照。
 */
export const METHOD_CAPABILITIES: Record<string, PluginCapability | null> = {
  // 文档
  'document.read': 'document:read',
  'document.write': 'document:write',
  'document.setDirty': 'document:write',
  // 资产
  'asset.url': 'asset:read',
  'asset.list': 'asset:read',
  'asset.add': 'asset:write',
  'asset.remove': 'asset:write',
  'asset.saveAs': 'asset:write',
  'asset.openExternal': 'asset:read',
  // 导出
  'export.image': 'export:write',
  // 标签级状态
  'state.get': 'state',
  'state.set': 'state',
  // UI
  'menu.show': 'ui:menu',
  'status.set': 'ui:status',
  // 弹一条全局通知（Toast）：错误/警告/成功/信息；与状态栏指标共用 ui:status 能力
  'ui.notify': 'ui:status',
  // 缩放读数：只是一个数字，不涉及用户数据，无需声明能力
  'zoom.set': null,
  // 侧栏大纲（PDF 目录）：发布条目 + 同步当前高亮
  'outline.set': 'ui:outline',
  'outline.active': 'ui:outline',
  // 系统
  'clipboard.writeText': 'clipboard:write',
  'shell.openExternal': 'network:external',
  'dialog.pickFile': 'fs:user-pick',
  // 日志：不涉及任何用户数据，无需声明
  log: null
}

export interface CreateChannelOptions {
  iframe: HTMLIFrameElement
  pluginId: string
  capabilities: ReadonlySet<string>
  /** 默认 10000ms；控制面里 120s 的方法（文件选择、导出）由调用方显式传 */
  timeoutMs?: number
  /** 发送实现；单测注入假实现，生产默认打到 iframe.contentWindow */
  post: (frame: RpcFrame) => void
  /**
   * 拒绝上报（审计钩子）。
   *
   * 两处会触发：能力未声明 / 未知方法。宿主侧转发给 `PLUGIN.AUDIT`；
   * 钩子抛错不影响拒绝本身。
   */
  onDenied?: (method: string, error: { code: string; message: string }) => void
}

export interface PluginChannel {
  call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  invoke<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T>
  onRequest(method: string, handler: (params: unknown) => unknown | Promise<unknown>): () => void
  onEvent(topic: string, handler: (payload: unknown) => void): () => void
  registerCallback(fn: (...args: unknown[]) => unknown): string
  handleMessage(event: MessageEvent): void
  dispose(): void
}

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (reason: unknown) => void
  timer: ReturnType<typeof setTimeout>
}

/** 通道内部错误统一成带 code 的普通对象，跨帧时也是普通对象，前后端一致 */
export function channelError(code: string, message: string): { code: string; message: string } {
  return { code, message }
}

const DEFAULT_TIMEOUT_MS = 10_000

export function createPluginChannel(opts: CreateChannelOptions): PluginChannel {
  const pending = new Map<string, PendingEntry>()
  const requestHandlers = new Map<string, (params: unknown) => unknown | Promise<unknown>>()
  const eventHandlers = new Map<string, Set<(payload: unknown) => void>>()
  const callbacks = new Map<string, (...args: unknown[]) => unknown>()
  let callbackSeq = 0
  let disposed = false

  let post = opts.post
  if (!post) {
    // 默认发送目标：插件 iframe 的 window
    post = (frame) => opts.iframe.contentWindow?.postMessage(frame, '*')
  }
  const send = post

  function notifyDenied(method: string, error: { code: string; message: string }): void {
    try {
      opts.onDenied?.(method, error)
    } catch {
      // 审计是旁路
    }
  }

  function sendRequest(
    method: string,
    params: unknown,
    timeoutMs: number | undefined,
    capabilityChecked: boolean
  ): Promise<unknown> {
    if (capabilityChecked) {
      if (!(method in METHOD_CAPABILITIES)) {
        const error = channelError('E_PERMISSION', `未知方法：${method}`)
        notifyDenied(method, error)
        return Promise.reject(error)
      }
      const required = METHOD_CAPABILITIES[method]
      if (required !== null && !opts.capabilities.has(required)) {
        const error = channelError(
          'E_PERMISSION',
          `插件未声明能力 ${required}（方法 ${method}）`
        )
        notifyDenied(method, error)
        return Promise.reject(error)
      }
    }
    if (disposed) {
      return Promise.reject(channelError('E_PLUGIN_DISPOSED', '通道已销毁'))
    }

    const frame = createRequest(method, params)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(frame.id)
        reject(channelError('E_TIMEOUT', `请求超时：${method}`))
      }, timeoutMs ?? opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)

      pending.set(frame.id, { resolve, reject, timer })
      send(frame)
    })
  }

  function settleResponse(frame: ResponseFrame): void {
    const entry = pending.get(frame.id)
    if (!entry) return
    pending.delete(frame.id)
    clearTimeout(entry.timer)
    if (frame.ok) entry.resolve(frame.result)
    else entry.reject(frame.error)
  }

  function handleRequest(frame: RequestFrame): void {
    const handler = requestHandlers.get(frame.method)
    if (!handler) {
      const error = channelError('E_NOT_IMPLEMENTED', `未实现：${frame.method}`)
      notifyDenied(frame.method, error)
      send({ kind: 'response', id: frame.id, ok: false, error })
      return
    }
    // 用 Promise.resolve 包一层：handler 同步抛错也要变成响应帧，而不是打断消息循环
    Promise.resolve()
      .then(() => handler(frame.params))
      .then(
        (result) => {
          send({ kind: 'response', id: frame.id, ok: true, result })
        },
        (error: unknown) => {
          const shaped = error as { code?: unknown; message?: unknown }
          send({
            kind: 'response',
            id: frame.id,
            ok: false,
            error: channelError(
              typeof shaped?.code === 'string' ? shaped.code : 'E_SCRIPT',
              typeof shaped?.message === 'string' ? shaped.message : String(error)
            )
          })
        }
      )
  }

  function handleEvent(frame: EventFrame): void {
    const handlers = eventHandlers.get(frame.topic)
    if (!handlers) return
    for (const handler of handlers) {
      try {
        handler(frame.payload)
      } catch {
        // 单个订阅者抛错不影响其他订阅者，也不该冒泡成未捕获异常
      }
    }
  }

  function handleCallback(handlerId: string, args: unknown[]): void {
    const fn = callbacks.get(handlerId)
    if (!fn) return
    try {
      fn(...args)
    } catch {
      // 回调里的异常不回传：它属于插件内部逻辑，宿主无法处理
    }
  }

  return {
    call<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
      return sendRequest(method, params, timeoutMs, true) as Promise<T>
    },

    invoke<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
      return sendRequest(method, params, timeoutMs, false) as Promise<T>
    },

    onRequest(method, handler) {
      requestHandlers.set(method, handler)
      return () => {
        if (requestHandlers.get(method) === handler) requestHandlers.delete(method)
      }
    },

    onEvent(topic, handler) {
      if (!eventHandlers.has(topic)) eventHandlers.set(topic, new Set())
      eventHandlers.get(topic)!.add(handler)
      return () => {
        eventHandlers.get(topic)?.delete(handler)
      }
    },

    registerCallback(fn) {
      callbackSeq += 1
      const id = `cb${callbackSeq}`
      callbacks.set(id, fn)
      return id
    },

    handleMessage(event) {
      // 第一步永远是来源比对：别的 iframe（draw.io、预览）不能被当成这个插件
      if (!event.source || event.source !== opts.iframe.contentWindow) return
      if (!isRpcFrame(event.data)) return

      switch (event.data.kind) {
        case 'response':
          settleResponse(event.data)
          return
        case 'request':
          handleRequest(event.data)
          return
        case 'event':
          handleEvent(event.data)
          return
        case 'callback':
          handleCallback(event.data.handlerId, event.data.args)
      }
    },

    dispose() {
      disposed = true
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer)
        entry.reject(channelError('E_PLUGIN_DISPOSED', '插件已卸载'))
        pending.delete(id)
      }
      requestHandlers.clear()
      eventHandlers.clear()
      callbacks.clear()
    }
  }
}
