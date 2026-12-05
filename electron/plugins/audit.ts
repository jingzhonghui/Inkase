/**
 * 插件安全审计
 *
 * 只记录**安全相关**事件（安装、卸载、授权决定、权限拒绝、资产 403、加载错误），
 * 不记录每次 `document.read`——那会把日志刷成编辑器的心跳，既吵又拖慢主流程。
 *
 * 三条硬约束（见设计文档 §7）：
 * 1. **落盘失败不影响主流程**：审计是旁路，写不进去只 `console.warn`，绝不抛给调用方。
 * 2. **目录要先建**：`logs/` 默认不存在，少了 `mkdirSync` 第一条审计就静默丢。
 * 3. **超限轮转**：单文件超过 5 MiB 时改名 `.1`（覆盖旧 `.1`），再写新文件。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'

export type AuditAction =
  | 'install'
  | 'uninstall'
  | 'grant'
  | 'deny'
  | 'asset-denied'
  | 'load-error'

export interface AuditEntry {
  /** 毫秒时间戳 */
  ts: number
  pluginId: string
  action: AuditAction
  /** 结果：`ok` / 失败码 / `once` / `always` / `denied` / 具体原因 */
  result: string
  tabId?: string
  detail?: string
}

export interface AuditOptions {
  /** 时间源，测试注入 */
  now?: () => number
  /** 轮转阈值，默认 5 MiB；测试可调小 */
  maxBytes?: number
}

export const AUDIT_MAX_BYTES = 5 * 1024 * 1024
export const AUDIT_ROTATED_SUFFIX = '.1'

/** 单文件超过阈值就滚到 `.1`；目标已存在时先删（Windows 上 rename 不覆盖） */
function rotateIfNeeded(filePath: string, maxBytes: number): void {
  let size: number
  try {
    size = fs.statSync(filePath).size
  } catch {
    return
  }
  if (size < maxBytes) return
  const rotated = `${filePath}${AUDIT_ROTATED_SUFFIX}`
  try {
    fs.rmSync(rotated, { force: true })
  } catch {
    // 删不掉就放弃轮转，继续往原文件追加：宁可日志变大，也不能丢事件
    return
  }
  try {
    fs.renameSync(filePath, rotated)
  } catch {
    // 同理，轮转失败不阻断写入
  }
}

/**
 * 追加一条审计。
 *
 * `entry.ts` 可省略（默认取 `options.now()` 或当前时间）。返回值无意义——调用方
 * 不该依赖「审计写成功没有」，这正是旁路语义。
 */
export function appendAudit(
  filePath: string,
  entry: Omit<AuditEntry, 'ts'> & { ts?: number },
  options: AuditOptions = {}
): void {
  try {
    const target = path.resolve(filePath)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    rotateIfNeeded(target, options.maxBytes ?? AUDIT_MAX_BYTES)

    const record: AuditEntry = {
      ts: entry.ts ?? options.now?.() ?? Date.now(),
      pluginId: entry.pluginId,
      action: entry.action,
      result: entry.result,
      ...(entry.tabId ? { tabId: entry.tabId } : {}),
      ...(entry.detail ? { detail: entry.detail } : {})
    }
    fs.appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf-8')
  } catch (error) {
    // 旁路失败：吞掉并告警，绝不影响安装/授权/渲染主流程
    console.warn('[plugin-audit] 写入失败', error)
  }
}
