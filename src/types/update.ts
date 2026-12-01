/**
 * 更新类型定义（前端共享）
 *
 * 这些类型与 electron/updater.ts 中的 UpdateInfoPayload / UpdateProgressPayload 保持一致。
 */

/** 更新信息（展示给用户的最小字段集） */
export interface UpdateInfo {
  version: string
  releaseNotes?: string
  releaseDate?: string
  /** 安装包字节数 */
  size?: number
}

/** 下载进度 */
export interface UpdateProgress {
  percent: number
  transferred: number
  total: number
  bytesPerSecond: number
}

/**
 * 更新状态机
 *
 * available → downloading → downloaded → （安装并重启）
 * 任意阶段失败都会落到 error。
 */
export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'not-available'
  | 'error'
