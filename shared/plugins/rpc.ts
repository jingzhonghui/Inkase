/**
 * RPC 帧
 *
 * 宿主与插件之间只通过 `postMessage` 传这五种帧，**不传函数、不传类实例**：
 * 帧必须能被 `structuredClone` 克隆（浏览器 postMessage 的硬要求），否则会在
 * 发送端抛 DataCloneError，表现为「调用无响应」。
 *
 * 用 `kind` 而不是「有没有 id」来区分类型：`event` 与 `callback` 没有 id，
 * 靠字段存在与否猜类型在边界检查里很容易放过畸形输入。
 */

export type RpcFrame =
  | { kind: 'request'; id: string; method: string; params: unknown }
  | { kind: 'response'; id: string; ok: true; result: unknown }
  | { kind: 'response'; id: string; ok: false; error: { code: string; message: string } }
  | { kind: 'event'; topic: string; payload: unknown }
  | { kind: 'callback'; handlerId: string; args: unknown[] }

export type RequestFrame = Extract<RpcFrame, { kind: 'request' }>
export type ResponseFrame = Extract<RpcFrame, { kind: 'response' }>
export type EventFrame = Extract<RpcFrame, { kind: 'event' }>
export type CallbackFrame = Extract<RpcFrame, { kind: 'callback' }>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 载荷只检查「不是函数」这一层。
 *
 * 深层结构由 `structuredClone` 兜底：能克隆的才发得出去，克隆不了的浏览器会
 * 在 postMessage 时直接抛错。在这里递归遍历一遍对象既慢又会把合法但有环的
 * 结构误判。
 */
function isClonablePayload(value: unknown): boolean {
  return typeof value !== 'function' && typeof value !== 'symbol'
}

function isErrorShape(value: unknown): value is { code: string; message: string } {
  return isRecord(value) && typeof value.code === 'string' && typeof value.message === 'string'
}

/** 边界检查：来自插件的任何消息都要先过这一关，畸形帧直接丢弃 */
export function isRpcFrame(value: unknown): value is RpcFrame {
  if (!isRecord(value)) return false
  if (typeof value.kind !== 'string') return false

  switch (value.kind) {
    case 'request':
      return (
        typeof value.id === 'string' &&
        value.id.length > 0 &&
        typeof value.method === 'string' &&
        value.method.length > 0 &&
        isClonablePayload(value.params)
      )
    case 'response':
      if (typeof value.id !== 'string' || value.id.length === 0) return false
      if (value.ok === true) return isClonablePayload(value.result)
      if (value.ok === false) return isErrorShape(value.error)
      return false
    case 'event':
      return (
        typeof value.topic === 'string' &&
        value.topic.length > 0 &&
        isClonablePayload(value.payload)
      )
    case 'callback':
      return (
        typeof value.handlerId === 'string' &&
        value.handlerId.length > 0 &&
        Array.isArray(value.args) &&
        value.args.every(isClonablePayload)
      )
    default:
      return false
  }
}

let sequence = 0

/**
 * 请求 id 必须唯一。
 *
 * 用 `crypto.randomUUID()` 打底，是因为同一时刻可能有两个窗口各发一号请求；
 * 再拼一个进程内自增序号，便于日志里看出先后顺序。
 */
function nextRequestId(): string {
  sequence += 1
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : Math.random().toString(36).slice(2)
  return `${sequence}-${uuid}`
}

export function createRequest(method: string, params: unknown): RequestFrame {
  return { kind: 'request', id: nextRequestId(), method, params }
}

export function createResponse(id: string, result: unknown): ResponseFrame {
  return { kind: 'response', id, ok: true, result }
}

export function createErrorResponse(id: string, code: string, message: string): ResponseFrame {
  return { kind: 'response', id, ok: false, error: { code, message } }
}

export function createEvent(topic: string, payload: unknown): EventFrame {
  return { kind: 'event', topic, payload }
}

export function createCallback(handlerId: string, args: unknown[]): CallbackFrame {
  return { kind: 'callback', handlerId, args }
}
