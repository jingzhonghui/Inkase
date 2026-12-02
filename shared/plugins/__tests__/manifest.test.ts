import { describe, expect, it } from 'vitest'
import { parseManifest } from '../manifest'

const base = {
  id: 'inkase.pdf',
  name: 'PDF',
  version: '1.0.0',
  publisher: 'inkase',
  engines: { inkase: '>=0.5.0' },
  main: 'index.html',
  activationEvents: ['onDocument:*.pdf'],
  capabilities: ['document:read'],
  contributes: {
    customEditors: [
      { id: 'e', viewLabel: 'PDF', selector: [{ filenamePattern: '*.pdf' }] }
    ]
  }
}
const opts = { dirName: 'inkase.pdf', inkaseVersion: '0.5.0', existsMain: () => true }

describe('parseManifest', () => {
  it('合法清单通过', () => {
    const r = parseManifest(base, opts)
    expect(r.ok).toBe(true)
  })

  it('id 不合法', () => {
    const r = parseManifest({ ...base, id: 'Bad_ID' }, opts)
    expect(r).toMatchObject({ ok: false, code: 'E_MANIFEST_ID' })
  })

  it('id 与目录名不一致', () => {
    const r = parseManifest(base, { ...opts, dirName: 'other' })
    expect(r).toMatchObject({ ok: false, code: 'E_MANIFEST_ID_MISMATCH' })
  })

  it('引擎版本不兼容', () => {
    const r = parseManifest({ ...base, engines: { inkase: '>=9.0.0' } }, opts)
    expect(r).toMatchObject({ ok: false, code: 'E_ENGINE_INCOMPATIBLE' })
  })

  it('未知能力', () => {
    const r = parseManifest({ ...base, capabilities: ['fs:all'] }, opts)
    expect(r).toMatchObject({ ok: false, code: 'E_CAPABILITY_UNKNOWN' })
  })

  it('main 指向不存在的文件', () => {
    const r = parseManifest(base, { ...opts, existsMain: () => false })
    expect(r).toMatchObject({ ok: false, code: 'E_MANIFEST_MAIN' })
  })

  it('main 指向插件目录之外被拒绝', () => {
    const r = parseManifest({ ...base, main: '../../evil.html' }, opts)
    expect(r).toMatchObject({ ok: false, code: 'E_MANIFEST_MAIN' })
  })

  it('选择器为空被拒绝', () => {
    const bad = {
      ...base,
      contributes: {
        customEditors: [{ id: 'e', viewLabel: 'X', selector: [] }]
      }
    }
    expect(parseManifest(bad, opts)).toMatchObject({ ok: false, code: 'E_SELECTOR_EMPTY' })
  })

  // 以下补足设计文档 §6.5 表里其余规则。计划 Step 1 只列了 8 条，
  // 这些分支在实现里都存在，不加用例就等于没人守。

  it('version 非合法 semver', () => {
    expect(parseManifest({ ...base, version: '1.0' }, opts)).toMatchObject({
      ok: false,
      code: 'E_MANIFEST_VERSION'
    })
  })

  it('policy 含未知键被拒绝', () => {
    expect(parseManifest({ ...base, policy: { connectSelf: true, exec: true } }, opts)).toMatchObject({
      ok: false,
      code: 'E_POLICY_UNKNOWN'
    })
  })

  it('policy 允许 frameSelf，且仍只接受布尔值', () => {
    expect(parseManifest({ ...base, policy: { frameSelf: true } }, opts)).toMatchObject({
      ok: true
    })
    expect(parseManifest({ ...base, policy: { frameSelf: 'yes' } }, opts)).toMatchObject({
      ok: false,
      code: 'E_POLICY_UNKNOWN'
    })
  })

  it('policy 值不是布尔被拒绝', () => {
    expect(parseManifest({ ...base, policy: { wasm: 'yes' } }, opts)).toMatchObject({
      ok: false,
      code: 'E_POLICY_UNKNOWN'
    })
  })

  it('JSON 解析失败给出 E_MANIFEST_JSON', () => {
    expect(parseManifest('{ not json', opts)).toMatchObject({
      ok: false,
      code: 'E_MANIFEST_JSON'
    })
  })

  it('清单不是对象时给出 E_MANIFEST_SHAPE', () => {
    expect(parseManifest([], opts)).toMatchObject({ ok: false, code: 'E_MANIFEST_SHAPE' })
  })

  it('main 用反斜杠向上逃逸同样被拒绝（Windows 路径）', () => {
    expect(parseManifest({ ...base, main: '..\\evil.html' }, opts)).toMatchObject({
      ok: false,
      code: 'E_MANIFEST_MAIN'
    })
  })

  it('main 为绝对路径被拒绝', () => {
    expect(parseManifest({ ...base, main: 'C:/evil.html' }, opts)).toMatchObject({
      ok: false,
      code: 'E_MANIFEST_MAIN'
    })
  })

  it('能力去重但保持声明顺序，priority 缺省归一成 default', () => {
    const r = parseManifest(
      { ...base, capabilities: ['state', 'document:read', 'state'] },
      opts
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.manifest.capabilities).toEqual(['state', 'document:read'])
    expect(r.manifest.contributes.customEditors?.[0]?.priority).toBe('default')
  })

  it('引擎范围写成不支持的语法时按不兼容处理', () => {
    expect(parseManifest({ ...base, engines: { inkase: '^1.0.0' } }, opts)).toMatchObject({
      ok: false,
      code: 'E_ENGINE_INCOMPATIBLE'
    })
  })

  it('capabilities 允许空数组（「必填」指字段存在，不是至少一项）', () => {
    // 一个只做渲染、不碰宿主能力的编辑器插件是合法的：它连 document:read 都不需要
    expect(parseManifest({ ...base, capabilities: [] }, opts).ok).toBe(true)
  })
})
