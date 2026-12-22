// ── i18n：界面文案必须来自字典（2026-12-22 一致性修复）──
// 审计发现一批绕过字典的用户可见字面量——英文界面在这些位置显示中文（或
// 未翻译的英文），中文界面显示英文。本钉子守住三件事：
//   (a) 改造过的文件不再在渲染位置携带被移除的原始字面量（注释除外）；
//   (b) 本次新增与复用的键在 zh / en 两份字典里都存在，且英文值是真正的译文；
//   (c) zh.ts 的第二人称统一为「你」，不再出现「您」。
// routine-form-model.ts 是纯逻辑（没有 hook 可用）：四条字面量只作为「调用方
// 未传 translate 回调」时的回退保留——这里钉住回退值与字典 zh 值逐字一致，
// 且它们只出现在回退位置。
// 文件用 jsdom 环境：末尾真渲染一次英文界面下的思考行，证实界面文案确实来自
// 字典（源码负扫只能证明「没有字面量」，证明不了「渲染出来的是英文」）。

// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { t, type TranslationDict } from '../src/renderer/src/i18n'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import { ThinkingRedactedRow } from '../src/renderer/src/components/chat/ThinkingBlockView'
import {
  EMPTY_DRAFT,
  draftToRoutineInput,
  validateDraft,
  type RoutineDraftState,
  type RoutineTranslate,
} from '../src/renderer/src/components/routine/routine-form-model'

const ROOT = join(__dirname, '..')
const RENDERER = join(ROOT, 'src', 'renderer', 'src')
const CJK = /[\u4e00-\u9fff]/

// ── 注释剥离 ──
// 负扫只看「会渲染/会返回」的代码：行注释与块注释（含 JSX 的花括号注释）里的
// 中英文说明不算字面量。按字符走一遍并原样保留字符串字面量（字符串内容正是
// 用户看到的文案），避免把 URL 里的 `//` 误当注释。

/** Source text with line and block comments removed; string literals are kept
 *  verbatim. */
function stripComments(src: string): string {
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const ch = src[i]
    const next = src[i + 1]
    if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      out += ch
      i++
      while (i < n) {
        if (src[i] === '\\') {
          out += src.slice(i, i + 2)
          i += 2
          continue
        }
        out += src[i]
        if (src[i] === ch) {
          i++
          break
        }
        i++
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

/** Comment-stripped source of a renderer file. `anchor` is a code-only snippet the
 *  file is known to contain — it proves the stripper did not eat real code (an
 *  over-eager stripper would make every negative scan below pass vacuously). */
function codeOf(relPath: string, anchor: string): string {
  const src = readFileSync(join(RENDERER, relPath), 'utf8')
  const code = stripComments(src)
  expect(code.length, `${relPath}: stripping removed nothing`).toBeLessThan(src.length)
  expect(code, `${relPath}: code anchor survived stripping`).toContain(anchor)
  return code
}

// routine-form-model.ts 的字面量 = 无翻译回调时的回退（见文件头说明）。
const FORM_MODEL = 'components/routine/routine-form-model.ts'
const FORM_FALLBACKS: Array<{ key: string; literal: string; en: string }> = [
  {
    key: 'task.validateFileTriggerNoPath',
    literal: '文件触发已启用，但监听路径为空',
    en: 'The file trigger is enabled, but no path is being watched',
  },
  { key: 'task.validateCronInvalid', literal: 'cron 表达式无效', en: 'Invalid cron expression' },
  { key: 'task.validateWeekdayRequired', literal: '请至少选择一个星期', en: 'Select at least one weekday' },
  { key: 'task.defaultName', literal: '未命名任务', en: 'Untitled task' },
]

// ── (a) 被移除的字面量 ──
// 每一项：文件 → 渲染位置曾经的原始字面量（精确匹配）+ 仍应存在的代码锚点。
const CONVERTED: Array<{ file: string; anchor: string; removed: string[] }> = [
  {
    file: 'components/chat/ThinkingBlockView.tsx',
    anchor: "t('executionSegment.thinkingLabel')",
    removed: ['深度思考', '（已隐藏）'],
  },
  {
    file: 'components/chat/BackgroundTasksStrip.tsx',
    anchor: "t('background.stripLabel', { count: rows.length })",
    removed: ['(尚无输出)', '后台任务 · '],
  },
  {
    file: 'components/capability/CapabilityCenter.tsx',
    anchor: "t('skills.scanNew')",
    removed: ['重新加载', '添加连接器', '扫描新技能', '导入技能'],
  },
  {
    file: 'components/common/CapabilityCard.tsx',
    anchor: "t('common.delete')",
    removed: ["tooltip = '删除'"],
  },
  {
    file: 'components/settings/VoiceSettings.tsx',
    anchor: "t('voiceInput.engineThreads', { count: state.numThreads })",
    removed: ['{state.numThreads} threads', "{t('voiceInput.engineError')}："],
  },
  {
    file: 'components/workbench/WorkspaceTabStrip.tsx',
    anchor: "title={t('workbench.more')}",
    removed: ['title="更多"', 'aria-label="更多"'],
  },
]

describe('(a) converted files no longer render the removed literals', () => {
  for (const { file, anchor, removed } of CONVERTED) {
    it(file, () => {
      const code = codeOf(file, anchor)
      for (const literal of removed) {
        expect(code, `${file} still renders the raw literal "${literal}"`).not.toContain(literal)
      }
      // These files are fully routed: after comments there is no CJK left in code
      // at all, so a future hardcoded label cannot slip back in anywhere in them.
      expect(code, `${file}: hardcoded CJK in code (route it through t())`).not.toMatch(CJK)
    })
  }

  it(`${FORM_MODEL}: each literal survives only as the no-translator fallback`, () => {
    const code = codeOf(FORM_MODEL, "textOf(t, 'task.defaultName',")
    for (const { key, literal } of FORM_FALLBACKS) {
      expect(code, `${key}: the fallback call`).toContain(`textOf(t, '${key}', '${literal}')`)
      expect(code.split(literal).length - 1, `${literal} must appear exactly once (the fallback)`).toBe(1)
    }
    // Everything else in the module is literal-free.
    const withoutFallbacks = code.replace(/textOf\(t, 'task\.[A-Za-z]+', '[^']*'\)/g, '')
    expect(withoutFallbacks).not.toMatch(CJK)
  })
})

// ── (b) 字典 ──
// 本次新增的键；`zh` 是中文界面的既有文案（逐字不变），`en` 是英文译文。
interface DictKey {
  path: string
  zh: string
  en: string
  values?: Record<string, string | number>
}

const ADDED_KEYS: DictKey[] = [
  { path: 'executionSegment.thinkingRedacted', zh: '（已隐藏）', en: '(hidden)' },
  { path: 'background.stripLabel', zh: '后台任务 · 3', en: 'Background tasks · 3', values: { count: 3 } },
  { path: 'background.noOutput', zh: '(尚无输出)', en: '(No output yet)' },
  { path: 'mcpSettings.reload', zh: '重新加载', en: 'Reload' },
  { path: 'skills.scanNew', zh: '扫描新技能', en: 'Scan for new skills' },
  { path: 'skills.importAction', zh: '导入技能', en: 'Import skill' },
  {
    path: 'voiceInput.engineErrorDetail',
    zh: '引擎异常：ENOENT',
    en: 'Engine error: ENOENT',
    values: { detail: 'ENOENT' },
  },
  { path: 'voiceInput.engineThreads', zh: '8 个线程', en: '8 threads', values: { count: 8 } },
  // The form-model strings: zh is the literal the module falls back to, en the
  // text the translator returns once the view passes its t.
  ...FORM_FALLBACKS.map(({ key, literal, en }) => ({ path: key, zh: literal, en })),
]

// 复用的既有键——中文值即原字面量，英文值是已有译文。
const REUSED_KEYS: DictKey[] = [
  { path: 'executionSegment.thinkingLabel', zh: '深度思考', en: 'Deep thinking' },
  { path: 'common.delete', zh: '删除', en: 'Delete' },
  { path: 'workbench.more', zh: '更多', en: 'More' },
  { path: 'mcpSettings.addTitle', zh: '添加连接器', en: 'Add connector' },
]

/** Resolve a dot path through the public t() and prove it did not echo the key. */
function lookup(dict: TranslationDict, path: string, values?: Record<string, string | number>): string {
  const rendered = t(dict, path, values)
  expect(rendered, `${path} did not resolve (missing key or non-string)`).not.toBe(path)
  expect(rendered.trim(), `${path} resolved to whitespace`).not.toBe('')
  return rendered
}

describe('(b) every key lives in BOTH dictionaries with a real English value', () => {
  const ALL_KEYS = [...ADDED_KEYS, ...REUSED_KEYS]

  for (const { path, values } of ALL_KEYS) {
    it(path, () => {
      const zh = lookup(zhDict, path, values)
      const en = lookup(enDict, path, values)
      expect(en, `${path}: the English value still carries Chinese`).not.toMatch(CJK)
      expect(zh, `${path}: the zh value is empty`).not.toBe('')
    })
  }

  it('the zh values are byte-identical to the literals the UI showed before', () => {
    for (const { path, zh, values } of ALL_KEYS) {
      expect(lookup(zhDict, path, values), path).toBe(zh)
    }
  })

  it('the en values are the natural translations (no raw key, no Chinese)', () => {
    for (const { path, en, values } of ALL_KEYS) {
      expect(lookup(enDict, path, values), path).toBe(en)
    }
  })

  it('each form-model fallback literal equals its dictionary zh value', () => {
    // The fallback is a second copy of the string — pin it to the dictionary so
    // the two cannot drift apart.
    for (const { key, literal } of FORM_FALLBACKS) {
      expect(lookup(zhDict, key), key).toBe(literal)
    }
  })

  it('the punctuation the view used to hardcode now lives per locale', () => {
    // zh 全角冒号；en 半角冒号 + 空格
    expect(lookup(zhDict, 'voiceInput.engineErrorDetail', { detail: 'boom' })).toBe('引擎异常：boom')
    expect(lookup(enDict, 'voiceInput.engineErrorDetail', { detail: 'boom' })).toBe('Engine error: boom')
  })
})

// ── routine-form-model：翻译回调 ──
describe('routine-form-model: the save path localizes through an optional translator', () => {
  const tr: RoutineTranslate = (path) => t(enDict, path)
  const fileTriggerDraft = (): RoutineDraftState => ({ ...EMPTY_DRAFT, triggers: [{ type: 'file', paths: ['  '] }] })
  const customCronDraft = (): RoutineDraftState => ({ ...EMPTY_DRAFT, scheduleEnabled: true, sched: { kind: 'custom', cron: 'nope' } })
  const weeklyDraft = (): RoutineDraftState => ({ ...EMPTY_DRAFT, scheduleEnabled: true, sched: { kind: 'weekly', weekdays: [], time: '09:00' } })

  it('validateDraft routes its own messages through t', () => {
    expect(validateDraft(fileTriggerDraft(), tr)).toBe('The file trigger is enabled, but no path is being watched')
    expect(validateDraft(customCronDraft(), tr)).toBe('Invalid cron expression')
    expect(validateDraft(weeklyDraft(), tr)).toBe('Select at least one weekday')
    expect(validateDraft(EMPTY_DRAFT, tr)).toBeNull()
  })

  it('without a translator the zh literals come back, byte-identical to the dictionary', () => {
    expect(validateDraft(fileTriggerDraft())).toBe(zhDict.task.validateFileTriggerNoPath)
    expect(validateDraft(customCronDraft())).toBe(zhDict.task.validateCronInvalid)
    expect(validateDraft(weeklyDraft())).toBe(zhDict.task.validateWeekdayRequired)
    expect(validateDraft(EMPTY_DRAFT)).toBeNull()
  })

  it('draftToRoutineInput: an empty name saves as the localized default', () => {
    expect(draftToRoutineInput(EMPTY_DRAFT, tr).name).toBe('Untitled task')
    expect(draftToRoutineInput(EMPTY_DRAFT).name).toBe(zhDict.task.defaultName)
    expect(draftToRoutineInput({ ...EMPTY_DRAFT, name: ' 巡检 ' }, tr).name).toBe('巡检')
  })
})

// ── (c) 第二人称 ──
describe('(c) zh.ts addresses the user as 你, never 您', () => {
  it('the dictionary file contains no 您', () => {
    expect(readFileSync(join(RENDERER, 'i18n', 'locales', 'zh.ts'), 'utf8')).not.toContain('您')
  })

  it('the five former 您 strings now read 你', () => {
    expect(zhDict.agentDrawer.myName).toBe('我该怎么称呼你？')
    expect(zhDict.agentDrawer.myNameHelp).toBe('设置助手在对话中对你的称呼方式。')
    expect(zhDict.agentDrawer.yourName).toBe('你想怎么称呼我？')
    expect(zhDict.agentDrawer.myNamePlaceholder).toBe('你的姓名...')
    expect(zhDict.search.roleUser).toBe('你')
  })
})

// ── 真渲染：英文界面下的思考行 ──
afterEach(() => { vi.unstubAllGlobals() })

describe('the redacted thinking row renders from the dictionary', () => {
  async function renderWith(locale: 'zh' | 'en'): Promise<string> {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(TranslationProvider, { initialLocale: locale }, React.createElement(ThinkingRedactedRow)))
    })
    const text = container.textContent ?? ''
    await act(async () => { root.unmount() })
    container.remove()
    return text
  }

  it('en: the English UI no longer shows Chinese', async () => {
    expect(await renderWith('en')).toBe('Deep thinking(hidden)')
  })

  it('zh: unchanged from the literals the UI showed before', async () => {
    expect(await renderWith('zh')).toBe('深度思考（已隐藏）')
  })
})
