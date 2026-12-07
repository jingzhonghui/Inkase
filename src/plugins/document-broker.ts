/**
 * 文档 broker
 *
 * 插件读写宿主文档的**唯一通道**。它存在的意义是把三件事收在一处：
 * 1. **冲突检测**：`baseRevision` + `contentHash` 双校验，防止插件把用户在别处
 *    的改动覆盖掉（D7 / 设计文档 §8.5）。
 * 2. **只改内存**：`write` 只调 `applyContent`（写 store + 置脏），**绝不落盘**。
 *    落盘永远由内核的 `saveFile()` 负责——插件不该有直接写磁盘的能力。
 * 3. **revision 的所有权**：revision 由 broker 维护，插件只能读、不能写。
 *
 * `bumpExternal` 是给「文件被外部程序改了 / 用户回滚了」这类事件用的：它只递增
 * revision，使所有在途写入的 `baseRevision` 失效，逼插件重新 `read`。
 */
import { hashDocumentContent } from '../utils/ai/document-revision'

/** 宿主侧的最小依赖：抽象掉 Pinia，broker 本身因此可单测 */
export interface BrokerStore {
  read(tabId: string): { content: string; fileName: string; format: string } | null
  /**
   * 写回内存并置脏（由 `fileStore.updateTabContent` 提供）。
   * **不要**在这里落盘。
   */
  applyContent(tabId: string, content: string): void
}

export interface DocumentSnapshot {
  content: string
  revision: number
  contentHash: string
  fileName: string
  format: string
}

export type WriteResult =
  | { ok: true; revision: number }
  | { ok: false; code: 'E_CONFLICT' | 'E_NO_TAB'; currentRevision?: number }

export interface DocumentBroker {
  read(tabId: string): DocumentSnapshot | null
  write(input: {
    tabId: string
    content: string
    baseRevision: number
    contentHash: string
  }): WriteResult
  revisionOf(tabId: string): number
  /** 外部改动：revision++ 让旧的 baseRevision 失效 */
  bumpExternal(tabId: string): void
}

export function createDocumentBroker(store: BrokerStore): DocumentBroker {
  const revisions = new Map<string, number>()

  function revisionOf(tabId: string): number {
    return revisions.get(tabId) ?? 0
  }

  return {
    read(tabId) {
      const tab = store.read(tabId)
      if (!tab) return null
      return {
        content: tab.content,
        revision: revisionOf(tabId),
        contentHash: hashDocumentContent(tab.content),
        fileName: tab.fileName,
        format: tab.format
      }
    },

    write(input) {
      const tab = store.read(input.tabId)
      if (!tab) return { ok: false, code: 'E_NO_TAB' }

      // 顺序不能换：先比 revision（便宜），再比哈希（要遍历全文）
      const currentRevision = revisionOf(input.tabId)
      if (input.baseRevision !== currentRevision) {
        return { ok: false, code: 'E_CONFLICT', currentRevision }
      }
      if (hashDocumentContent(tab.content) !== input.contentHash) {
        return { ok: false, code: 'E_CONFLICT', currentRevision }
      }

      store.applyContent(input.tabId, input.content)
      const next = currentRevision + 1
      revisions.set(input.tabId, next)
      return { ok: true, revision: next }
    },

    revisionOf,

    bumpExternal(tabId) {
      revisions.set(tabId, revisionOf(tabId) + 1)
    }
  }
}
