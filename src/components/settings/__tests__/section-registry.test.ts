import { beforeEach, describe, expect, it } from 'vitest'
import { h } from 'vue'
import { listSettingsSections, registerSettingsSection, resetSettingsSections } from '../section-registry'

const c = { render: () => h('div') }

describe('settings sections', () => {
  beforeEach(() => resetSettingsSections())

  it('按注册顺序返回', () => {
    registerSettingsSection({ id: 'a', label: 'A', icon: c, desc: '', component: c })
    registerSettingsSection({ id: 'b', label: 'B', icon: c, desc: '', component: c })
    expect(listSettingsSections().map((s) => s.id)).toEqual(['a', 'b'])
  })

  it('同 id 后注册者覆盖', () => {
    registerSettingsSection({ id: 'a', label: 'A', icon: c, desc: '', component: c })
    registerSettingsSection({ id: 'a', label: 'A2', icon: c, desc: '', component: c })
    expect(listSettingsSections()).toHaveLength(1)
    expect(listSettingsSections()[0].label).toBe('A2')
  })

  it('注销后从清单移除', () => {
    const off = registerSettingsSection({ id: 'a', label: 'A', icon: c, desc: '', component: c })
    off()
    expect(listSettingsSections()).toHaveLength(0)
  })

  it('覆盖后注销回落到前一个（插件停用，内置分节要回来）', () => {
    const core = { id: 'ai', label: 'AI', icon: c, desc: '', component: c }
    const plugin = { id: 'ai', label: 'AI 增强', icon: c, desc: '', component: c }
    registerSettingsSection(core)
    const offPlugin = registerSettingsSection(plugin)
    expect(listSettingsSections()[0].label).toBe('AI 增强')

    offPlugin()
    expect(listSettingsSections()).toHaveLength(1)
    expect(listSettingsSections()[0].label).toBe('AI')
  })

  it('同一对象重复登记是幂等的（热重载不堆两层）', () => {
    const def = { id: 'a', label: 'A', icon: c, desc: '', component: c }
    registerSettingsSection(def)
    registerSettingsSection(def)
    expect(listSettingsSections()).toHaveLength(1)
  })
})
