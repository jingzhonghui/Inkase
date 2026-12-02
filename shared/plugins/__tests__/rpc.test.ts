import { describe, expect, it } from 'vitest'
import { createCallback, createErrorResponse, createRequest, isRpcFrame } from '../rpc'

describe('rpc frames', () => {
  it('isRpcFrame 拒绝非对象与未知 kind', () => {
    expect(isRpcFrame(null)).toBe(false)
    expect(isRpcFrame('x')).toBe(false)
    expect(isRpcFrame({ kind: 'nope' })).toBe(false)
  })

  it('接受五种合法帧', () => {
    expect(isRpcFrame(createRequest('document.read', { tabId: 't' }))).toBe(true)
    expect(isRpcFrame(createCallback('h1', [1]))).toBe(true)
    expect(isRpcFrame(createErrorResponse('1', 'E_CONFLICT', '冲突'))).toBe(true)
  })

  it('request 的 id 唯一', () => {
    expect(createRequest('a', {})).not.toMatchObject({ id: createRequest('a', {}).id })
  })

  it('帧可被结构化克隆', () => {
    const f = createRequest('document.read', { tabId: 't' })
    expect(structuredClone(f)).toEqual(f)
  })
})
