import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { appendAudit } from '../audit'

function tmpFile(name = 'plugin-audit.jsonl'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkase-audit-'))
  return path.join(dir, 'logs', name)
}

function readLines(file: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('plugin audit', () => {
  it('目录不存在时自动创建并追加 JSONL', () => {
    const file = tmpFile()
    appendAudit(file, { pluginId: 'acme.x', action: 'install', result: 'ok' }, { now: () => 111 })
    const lines = readLines(file)
    expect(lines).toEqual([{ ts: 111, pluginId: 'acme.x', action: 'install', result: 'ok' }])
  })

  it('多条按行追加，保留 tabId / detail', () => {
    const file = tmpFile()
    appendAudit(file, { pluginId: 'a.b', action: 'deny', result: 'E_PERMISSION', tabId: 't1', detail: 'document.write' })
    appendAudit(file, { pluginId: 'a.b', action: 'grant', result: 'always', detail: 'document:write' })
    const lines = readLines(file)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ tabId: 't1', detail: 'document.write' })
    expect(lines[1]).toMatchObject({ action: 'grant', result: 'always' })
  })

  it('超过阈值时轮转到 .1 并从新文件重新写', () => {
    const file = tmpFile()
    appendAudit(file, { pluginId: 'a.b', action: 'deny', result: 'old-1' })
    // 阈值调小，让下一次写入触发轮转
    appendAudit(file, { pluginId: 'a.b', action: 'deny', result: 'old-2' }, { maxBytes: 100 })
    appendAudit(file, { pluginId: 'a.b', action: 'deny', result: 'new' }, { maxBytes: 100 })
    expect(fs.existsSync(`${file}.1`)).toBe(true)
    const live = readLines(file)
    expect(live.at(-1)).toMatchObject({ result: 'new' })
    const rotated = readLines(`${file}.1`)
    expect(rotated.map((line) => line.result)).toContain('old-2')
  })

  it('写入失败不抛错（父路径是文件而不是目录）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inkase-audit-bad-'))
    const blocker = path.join(dir, 'logs')
    fs.writeFileSync(blocker, 'not a directory')
    expect(() =>
      appendAudit(path.join(blocker, 'plugin-audit.jsonl'), {
        pluginId: 'a.b',
        action: 'install',
        result: 'ok'
      })
    ).not.toThrow()
  })
})
