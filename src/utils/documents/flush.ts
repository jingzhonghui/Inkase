/**
 * 「保存前冲刷」注册表（内核）
 *
 * 问题：有些编辑器的改动是**异步回写**的——draw.io 经 `autosave` 消息回传（还带去抖），
 * 将来的 iframe 插件更是只能经 `postMessage` 回来。而 Ctrl+S 走的是 store 的
 * `saveFile()`，读的是 `tab.content`。用户刚拖完一个框就按保存，很可能把异步窗口里
 * 的最后一次改动写丢。
 *
 * 解法：这类编辑器挂载时往这里登记一个「立刻把最新内容推给 store」的函数，
 * store 在写盘前按 tabId 找它冲一次。用注册表而不是让 store 直接引用组件，
 * 是为了保持「store 不认识 UI」这条边界。
 *
 * 约束：
 * 1. 每个 tabId 只保留**最新**登记的冲刷函数：同一标签换编辑器时，旧实例晚一步
 *    卸载不会把新实例顶掉。
 * 2. 冲刷失败不阻断保存——宁可写上一份已知内容，也不能让保存彻底失败。
 */

export type DocumentFlusher = () => Promise<void> | void

const flushers = new Map<string, DocumentFlusher>()

/** 登记某个标签的冲刷函数，返回注销函数（组件卸载时调用）。 */
export function registerDocumentFlusher(tabId: string, flusher: DocumentFlusher): () => void {
  flushers.set(tabId, flusher)
  return () => {
    // 只删自己那一个：新实例已经把它替换掉了，这里不能误删
    if (flushers.get(tabId) === flusher) flushers.delete(tabId)
  }
}

/** 保存前调用：把编辑器里最新状态同步进 store。没有登记时是空操作。 */
export async function flushDocumentEdits(tabId?: string | null): Promise<void> {
  if (!tabId) return
  const flusher = flushers.get(tabId)
  if (!flusher) return
  try {
    await flusher()
  } catch {
    // 冲刷失败（例如编辑器已销毁）不应阻断保存
  }
}

/** 仅用于测试：清空登记表。 */
export function resetDocumentFlushers(): void {
  flushers.clear()
}
