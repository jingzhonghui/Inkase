/**
 * 插件沙箱隔离冒烟测试
 *
 * 目的：**用实测钉住设计文档 §8.2 的那个假设**——插件 iframe 与宿主跨域，
 * 因此 `parent.document` 抛 SecurityError；同时沙箱里不该有 Node 能力（`require`）。
 *
 * 为什么值得单独一个脚本：这条假设错了，整套「同源 iframe + allow-same-origin 是安全的」
 * 论证就崩了。靠人肉在 DevTools 里看一眼不算数，必须是可重复执行的检查。
 *
 * 用法：`pnpm run smoke:plugin`
 * 退出码：0 = 隔离成立；1 = 隔离不成立或超时。
 */
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(new URL('.', import.meta.url))))
const timeoutMs = 45_000
const marker = 'PROBE_RESULT'

const child = spawn(
  process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
  ['exec', 'electron', '.', '--plugin-sandbox-probe'],
  { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' }
)

let settled = false
let buffer = ''

function finish(code, message) {
  if (settled) return
  settled = true
  clearTimeout(timer)
  if (message) console[code === 0 ? 'log' : 'error'](message)
  try {
    child.kill()
  } catch {
    // 进程可能已经退出
  }
  process.exit(code)
}

function handleChunk(chunk) {
  buffer += chunk.toString()
  const lines = buffer.split(/\r?\n/)
  buffer = lines.pop() ?? ''
  for (const line of lines) {
    const at = line.indexOf(marker)
    if (at < 0) continue

    let result
    try {
      result = JSON.parse(line.slice(at + marker.length).trim())
    } catch {
      finish(1, `无法解析探针输出：${line}`)
      return
    }

    const problems = []
    if (result.isolated !== true) problems.push('插件能读到宿主 DOM（isolated=false）')
    if (result.canRequire !== false) problems.push('插件能 require Node 模块（canRequire=true）')

    if (problems.length > 0) {
      finish(1, `沙箱隔离不成立：${problems.join('；')}`)
      return
    }
    finish(0, `沙箱隔离成立：${JSON.stringify(result)}`)
    return
  }
}

child.stdout.on('data', handleChunk)
child.stderr.on('data', handleChunk)

child.on('error', (error) => finish(1, `启动 electron 失败：${error.message}`))

const timer = setTimeout(() => {
  finish(1, `探针 ${timeoutMs}ms 内没有输出 ${marker}（插件可能没加载成功）`)
}, timeoutMs)
