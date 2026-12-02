/**
 * 命令处理器注册表（内核）
 *
 * `AppHeader` 的 `runCommand` 以前是一张写死的 `switch`。现在它先问这张表：
 * 谁注册了，谁处理；没注册才落到内建的 `switch`。插件因此可以接管某个命令
 * （例如把 `file.export` 换成自己的实现），内核不需要知道插件的存在。
 *
 * 三条约束：
 * 1. **后注册者优先**：同名命令用「栈」保存，解析时取最后压入的那个。
 * 2. **注销后回落到前一个**：插件停用时，它覆盖过的内核处理器要重新生效。
 * 3. **返回是否认领**：`false` 表示「没人管这条命令」，调用方继续走内建分支。
 */
import type { CommandId } from './registry'

/** 处理器拿到的上下文；目前为空对象，将来放派发时的调用方信息 */
export interface CommandContext {
  [key: string]: unknown
}

export type CommandHandler = (ctx: CommandContext) => void | Promise<void>

const handlers = new Map<string, CommandHandler[]>()

/**
 * 登记命令处理器，返回注销函数。
 *
 * 参数类型是 `CommandId | string`：内建命令有联合类型可做编译期检查，
 * 插件注册自己的命令 id（如 `acme.format`）时不受内建清单限制。
 */
export function registerCommandHandler(id: CommandId | string, fn: CommandHandler): () => void {
  const stack = handlers.get(id)
  if (stack) stack.push(fn)
  else handlers.set(id, [fn])

  return () => {
    const list = handlers.get(id)
    if (!list) return
    const index = list.indexOf(fn)
    if (index >= 0) list.splice(index, 1)
    if (list.length === 0) handlers.delete(id)
  }
}

/**
 * 有没有人认领这条命令。
 *
 * 给派发器做**同步**快路径用：没人认领时直接走内建分支，不引入 `await` 的
 * 微任务延迟——否则 `Ctrl+P` 这类「按下去立刻开面板」的命令会晚一拍，
 * 既有的时序断言会失败，用户侧则是可感知的卡顿。
 */
export function hasCommandHandler(id: string): boolean {
  const stack = handlers.get(id)
  return !!stack && stack.length > 0
}

/**
 * 执行命令；返回是否被注册表认领。
 *
 * 处理器抛错不向外传播：派发器多半在 `keydown` 回调里，异常冒出去会变成
 * unhandled rejection，而这条命令确实已经被认领了——所以记日志后仍返回 `true`，
 * 不让它再落到内建分支造成重复执行。
 */
export async function runCommandById(id: string, ctx: CommandContext): Promise<boolean> {
  const stack = handlers.get(id)
  if (!stack || stack.length === 0) return false

  const fn = stack[stack.length - 1]
  try {
    await fn(ctx)
  } catch (error) {
    console.error(`[commands] 处理器执行失败：${id}`, error)
  }
  return true
}

/** 清空注册表。测试用；应用启动时需重新登记内建处理器 */
export function resetCommandHandlers(): void {
  handlers.clear()
}
