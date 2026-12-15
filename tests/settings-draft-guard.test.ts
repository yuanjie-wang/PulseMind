// @vitest-environment jsdom
// ── Settings draft 脏保护（2026-12-12 Nielsen 审查 批次③）──
// 常规/助手/记忆三个分区的文本/数值草稿原来切走即静默丢稿——脏提示与离开拦截
// 只有 LlmSettings 有。本文件真挂 useSettingsDraft 跑脏判定与守卫协议，外加三处
// 分区接线与 i18n 同步的扫描。
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runSettingsLeaveGuard, registerSettingsLeaveGuard } from '../src/renderer/src/components/settings/settings-leave-guard'
import { useSettingsDraft, type SettingsDraftGuard } from '../src/renderer/src/components/settings/useSettingsDraft'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const hookSource = read('src/renderer/src/components/settings/useSettingsDraft.ts')
const environmentSource = read('src/renderer/src/components/settings/EnvironmentSettings.tsx')
const agentSource = read('src/renderer/src/components/settings/AgentSettings.tsx')
const memorySource = read('src/renderer/src/components/settings/MemorySettings.tsx')
const zhSource = read('src/renderer/src/i18n/locales/zh.ts')
const enSource = read('src/renderer/src/i18n/locales/en.ts')

let root: ReturnType<typeof createRoot> | null = null

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

afterEach(() => {
  act(() => { root?.unmount() })
  root = null
  registerSettingsLeaveGuard(null)
})

interface Mounted {
  guard: SettingsDraftGuard
  asks: number
}

/** 真挂一个只用钩子的探针组件；confirmDiscard 记录被问了几次。 */
function mount(draft: unknown, persisted: unknown, answer: boolean): Mounted {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const state = { guard: null as SettingsDraftGuard | null, asks: 0 }
  const confirmDiscard = async (): Promise<boolean> => { state.asks += 1; return answer }
  function Probe(): null {
    state.guard = useSettingsDraft(draft, persisted, confirmDiscard)
    return null
  }
  act(() => { root!.render(React.createElement(Probe)) })
  if (!state.guard) throw new Error('probe did not mount')
  return state as Mounted
}

describe('useSettingsDraft 行为', () => {
  it('干净态：不脏、守卫直接放行且不问', async () => {
    const m = mount({ a: 1 }, { a: 1 }, false)
    expect(m.guard.isDirty).toBe(false)
    expect(await runSettingsLeaveGuard()).toBe(true)
    expect(m.asks).toBe(0)
  })

  it('脏判定按值不按引用，也不看键序（同值新对象不算脏）', () => {
    expect(mount({ a: 1, b: 'x' }, { b: 'x', a: 1 }, false).guard.isDirty).toBe(false)
    expect(mount({ a: 1, b: undefined }, { a: 1 }, false).guard.isDirty).toBe(false)
    expect(mount({ a: 2 }, { a: 1 }, false).guard.isDirty).toBe(true)
    expect(mount('edited', 'saved', false).guard.isDirty).toBe(true)
  })

  it('脏态 + 确认拒绝：守卫拦下（切分区被拒）', async () => {
    const m = mount('edited', 'saved', false)
    expect(m.guard.isDirty).toBe(true)
    expect(await runSettingsLeaveGuard()).toBe(false)
    expect(m.asks).toBe(1)
  })

  it('脏态 + 确认放行：守卫放行', async () => {
    const m = mount('edited', 'saved', true)
    expect(await runSettingsLeaveGuard()).toBe(true)
    expect(m.asks).toBe(1)
  })

  it('Drawer 形态的离开走同一份确认（confirmLeave）', async () => {
    const m = mount('edited', 'saved', false)
    expect(await m.guard.confirmLeave()).toBe(false)
    expect(m.asks).toBe(1)
  })

  it('卸载后守卫槽清空（不会拦下一个分区的切换）', async () => {
    mount('edited', 'saved', false)
    act(() => { root?.unmount() })
    root = null
    expect(await runSettingsLeaveGuard()).toBe(true)
  })
})

describe('三分区接线', () => {
  const sections: Array<[string, string]> = [
    ['常规', environmentSource],
    ['助手', agentSource],
    ['记忆', memorySource],
  ]

  it.each(sections)('%s：接上 useSettingsDraft + 脏提示 + 保存钮禁用 + 抽屉关闭守卫', (_name, source) => {
    expect(source).toContain("import { useSettingsDraft } from './useSettingsDraft'")
    expect(source).toMatch(/useSettingsDraft\(/)
    expect(source).toContain("t('common.unsavedHint')")
    expect(source).toMatch(/disabled=\{!isDirty/)
    // 抽屉关闭必须过守卫（原来的裸 onClose 是丢稿入口）
    expect(source).toContain('void confirmLeave().then((leave) => { if (leave) onClose() })')
    expect(source).not.toContain('onClose={onClose}')
  })

  it('记忆：MEMORY.md 基线随 loadMd 同写、保存成功后转正', () => {
    expect(memorySource).toMatch(/setMdContent\(text\)\s*\n\s*setMdBaseline\(text\)/)
    expect(memorySource).toMatch(/setMdBaseline\(mdContent\)\s*\n\s*notify\.success/)
  })

  it('钩子每次 render 重注册、卸载清槽', () => {
    expect(hookSource).toMatch(/useEffect\(\(\) => \{\s*\n\s*registerSettingsLeaveGuard\(confirmLeave\)\s*\n\s*return \(\) => registerSettingsLeaveGuard\(null\)\s*\n\s*\}\)/)
  })
})

describe('i18n：脏保护文案两 locale 同步', () => {
  /** 抠出词典顶层 `  <name>: { … }` 子对象的文本——断言必须限定命名空间，整份
   *  词典扫 `^\s{4}key:` 会被其它分区的同名键放行（review_20261215 中5 同刀）。
   *  值内插值占位 {{x}} 括号配平，深度计数安全；不平衡直接红。 */
  const namespaceBody = (source: string, name: string): string => {
    const anchor = source.match(new RegExp(`^  ${name}: \\{$`, 'm'))
    expect(anchor, `namespace ${name} not found`).toBeTruthy()
    const open = source.indexOf('{', anchor!.index!)
    let depth = 0
    for (let i = open; i < source.length; i++) {
      if (source[i] === '{') depth++
      else if (source[i] === '}') {
        depth--
        if (depth === 0) return source.slice(open, i + 1)
      }
    }
    throw new Error(`unbalanced braces in namespace ${name}`)
  }

  it('common.unsavedHint / discardTitle / discardContent / discard（限定 common 命名空间）', () => {
    for (const [locale, src] of [['zh', zhSource], ['en', enSource]] as const) {
      const common = namespaceBody(src, 'common')
      for (const key of ['unsavedHint', 'discardTitle', 'discardContent', 'discard']) {
        expect(common, `${locale}.common.${key} missing`).toMatch(new RegExp(`^\\s{4}${key}: `, 'm'))
      }
    }
  })
})
