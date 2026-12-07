import { describe, expect, it } from 'vitest'
import { capabilityLabel, decideGrant, GATED_CAPABILITIES, ONCE_GRANTABLE } from '../grant'

describe('decideGrant', () => {
  it('内置插件一律放行', () => {
    expect(decideGrant({ tier: 'builtin', capability: 'document:write' })).toBe('allow')
  })

  it('不需要声明能力的方法（null）直接放行', () => {
    expect(decideGrant({ tier: 'unverified', capability: null })).toBe('allow')
  })

  it('非敏感能力声明即用', () => {
    expect(decideGrant({ tier: 'unverified', capability: 'document:read' })).toBe('allow')
    expect(decideGrant({ tier: 'unverified', capability: 'state' })).toBe('allow')
  })

  it('敏感能力未决定时询问', () => {
    expect(decideGrant({ tier: 'unverified', capability: 'document:write' })).toBe('ask')
  })

  it('已授权的敏感能力放行', () => {
    expect(
      decideGrant({ tier: 'unverified', capability: 'document:write', granted: 'always' })
    ).toBe('allow')
  })

  it('被拒绝的敏感能力拒绝', () => {
    expect(
      decideGrant({ tier: 'unverified', capability: 'export:write', granted: 'denied' })
    ).toBe('deny')
  })

  it('document:write 不允许「允许一次」，其余敏感能力允许', () => {
    expect(ONCE_GRANTABLE.has('document:write')).toBe(false)
    expect(ONCE_GRANTABLE.has('clipboard:write')).toBe(true)
    expect(GATED_CAPABILITIES.has('document:write')).toBe(true)
  })

  it('能力中文名覆盖未知值', () => {
    expect(capabilityLabel('document:write')).toBe('修改当前文档')
    expect(capabilityLabel('unknown:cap')).toBe('unknown:cap')
  })
})
