// ── 技能扫描 / 开关的立即生效（2026-12-31）──
// 引擎在主进程，pick_skill 描述/候选、关键词触发（matchSkills）、子代理附录
// 都读共享 SkillManager + mcp-cache 的 skillPrefs。此前：
//   - 面板「扫描新技能」只登记渲染端本地 manager，主进程注册表要到重启才扫盘；
//   - 面板开关只写 skill_preferences，共享 manager 不重读，上下文翻转要到重启；
//   - mainHost.onSkillsChanged 是 no-op，关键词缓存永远不刷新。
// 钉两层：live-skill-registry / skill-change-bus 对真 SkillManager 的行为 +
// skills.handler / main-host / mcp-cache 的接线形状（源码扫描，handler 拖着
// better-sqlite3 链，vitest 起不来）。

import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SkillManager } from '../src/renderer/src/skills/SkillManager'
import { applyLiveSkillPreferences, bindLiveSkillManager, liveSkillKeywords, syncLiveSkills } from '../src/main/agent/live-skill-registry'
import { notifyMainSkillsChanged, subscribeMainSkillsChanged } from '../src/main/agent/skill-change-bus'
import type { SkillDefinition, SkillPreferences } from '../src/shared/types/skill-types'

const REPO = process.cwd()
const read = (...p: string[]): string => readFileSync(join(REPO, ...p), 'utf-8')

const skill = (name: string, triggers?: string[]): SkillDefinition => ({
  name,
  description: `${name} 的用途`,
  category: 'user',
  triggers,
  systemPrompt: 'body',
})

const prefs = (over: Partial<SkillPreferences> = {}): SkillPreferences => ({
  enabledSkills: [],
  disabledSkills: [],
  ...over,
})

const enabledNames = (m: SkillManager): string[] => m.getEnabledSkills().map((s) => s.definition.name)

describe('syncLiveSkills: scan / prefs reach the shared SkillManager', () => {
  let manager: SkillManager

  beforeEach(() => {
    manager = new SkillManager()
    bindLiveSkillManager(manager)
  })

  it('registers disk-only skills enabled and returns their seeded triggers', () => {
    const keywords = syncLiveSkills([skill('scanned', ['扫描词'])], prefs())
    expect(manager.getSkill('scanned')?.definition.name).toBe('scanned')
    expect(enabledNames(manager)).toContain('scanned')
    expect(keywords?.['scanned']).toEqual(['扫描词'])
    expect(liveSkillKeywords()?.['scanned']).toEqual(['扫描词'])
  })

  it('keeps an explicit opt-out sticky for scanned skills', () => {
    syncLiveSkills([skill('scanned')], prefs({ disabledSkills: ['scanned'] }))
    expect(manager.getSkill('scanned')).toBeDefined()
    expect(enabledNames(manager)).not.toContain('scanned')
  })

  it('applies persisted toggle state to already-registered skills', () => {
    syncLiveSkills([skill('existing')], prefs())
    expect(enabledNames(manager)).toContain('existing')

    syncLiveSkills([], prefs({ disabledSkills: ['existing'] }))
    expect(enabledNames(manager)).not.toContain('existing')

    syncLiveSkills([], prefs())
    expect(enabledNames(manager)).toContain('existing')
  })

  it('applyLiveSkillPreferences flips enabled state immediately (toggle door)', () => {
    syncLiveSkills([skill('toggled')], prefs())
    expect(applyLiveSkillPreferences(prefs({ disabledSkills: ['toggled'] }))).toBeDefined()
    expect(enabledNames(manager)).not.toContain('toggled')
    applyLiveSkillPreferences(prefs())
    expect(enabledNames(manager)).toContain('toggled')
  })

  it('no-ops before the shared manager is assembled', () => {
    bindLiveSkillManager(null)
    expect(() => syncLiveSkills([skill('early')], prefs())).not.toThrow()
    expect(syncLiveSkills([skill('early')], prefs())).toBeUndefined()
    expect(applyLiveSkillPreferences(prefs())).toBeUndefined()
    expect(liveSkillKeywords()).toBeUndefined()
  })
})

describe('skill-change-bus: in-process notification for the main cache', () => {
  it('notifies subscribers and honours unsubscribe', () => {
    let hits = 0
    const unsub = subscribeMainSkillsChanged(() => {
      hits++
    })
    notifyMainSkillsChanged()
    expect(hits).toBe(1)
    unsub()
    notifyMainSkillsChanged()
    expect(hits).toBe(1)
  })

  it('isolates a throwing listener from the rest', () => {
    const out: string[] = []
    const unsubBad = subscribeMainSkillsChanged(() => {
      throw new Error('boom')
    })
    const unsubGood = subscribeMainSkillsChanged(() => out.push('ok'))
    expect(() => notifyMainSkillsChanged()).not.toThrow()
    expect(out).toEqual(['ok'])
    unsubBad()
    unsubGood()
  })
})

describe('wiring: IPC doors and main host refresh the live registry + cache', () => {
  const HANDLER = read('src', 'main', 'ipc', 'skills.handler.ts')
  const MAIN_HOST = read('src', 'main', 'agent', 'main-host.ts')
  const CACHE = read('src', 'renderer', 'src', 'agent', 'mcp-cache.ts')

  it('SKILLS_LIST_IMPORTED (the scan button) syncs disk into the shared registry', () => {
    const start = HANDLER.indexOf('IPC_CHANNELS.SKILLS_LIST_IMPORTED')
    expect(start).toBeGreaterThan(-1)
    const body = HANDLER.slice(start, start + 900)
    expect(body).toContain('skillStore.listImported()')
    expect(body).toContain('syncLiveSkills(defs, skillStore.get())')
    expect(body).toContain('commitLiveSkillSync(')
    expect(body.indexOf('skillStore.listImported()')).toBeLessThan(body.indexOf('syncLiveSkills'))
  })

  it('both preference doors apply the stored prefs to the shared registry after writing', () => {
    for (const channel of ['IPC_CHANNELS.SKILLS_SET_PREFERENCES', 'IPC_CHANNELS.SKILLS_UPDATE_PREFERENCES']) {
      const start = HANDLER.indexOf(channel)
      expect(start).toBeGreaterThan(-1)
      const body = HANDLER.slice(start, start + 700)
      const storeWrite = channel.includes('SET_PREFERENCES') ? body.indexOf('skillStore.set(prefs)') : body.indexOf('skillStore.update(patch)')
      expect(storeWrite).toBeGreaterThan(-1)
      expect(body).toContain('applyLiveSkillPreferences(skillStore.get())')
      expect(body.indexOf('applyLiveSkillPreferences')).toBeGreaterThan(storeWrite)
      expect(body).toContain('commitLiveSkillSync(')
    }
  })

  it('commitLiveSkillSync persists only absent seeded keywords and notifies', () => {
    const start = HANDLER.indexOf('function commitLiveSkillSync')
    expect(start).toBeGreaterThan(-1)
    const body = HANDLER.slice(start, start + 700)
    expect(body).toContain('stored[name]')
    expect(body).toContain('skillStore.update({ setKeywordIfAbsent: missing })')
    expect(body).toContain('notifyMainSkillsChanged()')
  })

  it('main-host onSkillsChanged is a real subscription and host writes notify', () => {
    expect(MAIN_HOST).toContain('onSkillsChanged: (callback) => subscribeMainSkillsChanged(callback)')
    const setIdx = MAIN_HOST.indexOf('setSkillPreferences: async (prefs)')
    expect(setIdx).toBeGreaterThan(-1)
    expect(MAIN_HOST.slice(setIdx, setIdx + 220)).toContain('notifyMainSkillsChanged()')
    const updateIdx = MAIN_HOST.indexOf('updateSkillPreferences: async (patch)')
    expect(updateIdx).toBeGreaterThan(-1)
    expect(MAIN_HOST.slice(updateIdx, updateIdx + 220)).toContain('notifyMainSkillsChanged()')
  })

  it('the engine prefs cache still subscribes through onSkillsChanged', () => {
    expect(CACHE).toContain('getHost().onSkillsChanged(refetchSkillPrefs)')
  })
})
