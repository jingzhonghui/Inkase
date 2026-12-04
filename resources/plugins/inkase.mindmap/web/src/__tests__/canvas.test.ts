// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { resolveMindElixir } from '../canvas'

describe('resolveMindElixir', () => {
  it('IIFE/ESM 互操作：构造器在 default 上，命名空间本身不是构造函数', () => {
    class FakeMindElixir {}
    // 与 MindElixir.iife.js 末尾的产物形状一致：命名空间对象 + default + 常量
    const namespace = { default: FakeMindElixir, SIDE: 2, LEFT: 0, RIGHT: 1, DOWN: 3 }

    // 旧写法（直接 new 命名空间）正是启动失败的原因：not a constructor
    expect(() => new (namespace as unknown as new () => unknown)()).toThrow()
    expect(() => new (namespace.default as unknown as new () => unknown)()).not.toThrow()

    const { ctor, SIDE } = resolveMindElixir(namespace)
    expect(ctor).toBe(FakeMindElixir)
    expect(SIDE).toBe(2)
  })

  it('第三方换成直接挂构造函数的产物时也能认', () => {
    class Direct {}
    const { ctor, SIDE } = resolveMindElixir(Direct)
    expect(ctor).toBe(Direct)
    // 常量找不到时退回 SIDE 的默认数值
    expect(SIDE).toBe(2)
  })

  it('全局缺失时给出可执行的提示', () => {
    expect(() => resolveMindElixir(undefined)).toThrow(/MindElixir\.iife\.js 缺失/)
  })

  it('既不是函数也没有 default 时报构造器不可用', () => {
    expect(() => resolveMindElixir({ SIDE: 2 })).toThrow(/构造器不可用/)
  })
})
