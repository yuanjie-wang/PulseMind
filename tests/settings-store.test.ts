import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type AppSettings = Record<string, unknown> & { profiles?: Array<Record<string, unknown>>; providers?: Array<Record<string, unknown>> }

const HOME = process.env.HOME as string
const DATA_DIR = join(HOME, '.pulsemind')
const SETTINGS_PATH = join(DATA_DIR, 'settings.json')

const RAW_BASE: AppSettings = {
  activeProfileId: 'p1',
  profiles: [{
    id: 'p1',
    name: 'test-profile',
    baseURL: 'https://api.example.com',
    model: 'test-model',
    maxTokens: 1024,
    apiKey: '${PULSE_TEST_KEY}',
    headers: { 'x-custom': '${PULSE_TEST_KEY}' },
  }],
  theme: 'light',
  myName: 'tester',
  locale: 'zh',
  encryptSecrets: true, // the ciphertext-on-disk assertions exercise the ON path (P1 opt-in)
}

function writeRaw(content: unknown): void {
  writeFileSync(SETTINGS_PATH, JSON.stringify(content, null, 2), 'utf-8')
}

function readRaw(): AppSettings {
  return JSON.parse(readFileSync(SETTINGS_PATH, 'utf-8'))
}

// settings-store caches by mtime in module state; a fresh module registry per
// test keeps tests independent of cache-ordering side effects.
async function freshStore() {
  vi.resetModules()
  const mod = await import('../src/main/storage/settings-store')
  return mod.settingsStore
}

beforeEach(() => {
  mkdirSync(DATA_DIR, { recursive: true })
  writeRaw(RAW_BASE)
})

afterEach(() => {
  delete process.env.PULSE_TEST_KEY
  delete process.env.PULSE_TEST_NAME
})

describe('SettingsStore.get', () => {
  it('keeps apiKey and headers raw while resolving other fields', async () => {
    process.env.PULSE_TEST_KEY = 'sk-resolved'
    process.env.PULSE_TEST_NAME = 'resolved-name'
    const raw = { ...RAW_BASE, myName: '${PULSE_TEST_NAME}' }
    writeRaw(raw)

    const store = await freshStore()
    const s = await store.get()

    expect(s.profiles[0].apiKey).toBe('${PULSE_TEST_KEY}') // skip-key: raw even when env IS set
    expect((s.profiles[0].headers as Record<string, string>)['x-custom']).toBe('${PULSE_TEST_KEY}')
    expect(s.myName).toBe('resolved-name') // non-skipped fields still resolve
  })

  it('migrates legacy single-profile format into a profiles array', async () => {
    writeRaw({ baseURL: 'https://legacy.example.com', apiKey: 'legacy-key', theme: 'dark' })
    const store = await freshStore()
    const s = await store.get()
    expect(s.profiles).toHaveLength(1)
    expect(s.profiles[0].id).toBe('default')
    expect(s.profiles[0].apiKey).toBe('legacy-key')
    expect(s.theme).toBe('dark')
  })

  // 无配置默认浅色 (2026-11-05 user ruling, flipping the 2026-09-20 dark
  // default): a file with NO theme key — a brand-new install or a
  // pre-theme-era write — reads as light; an explicit `system` still wins.
  it('defaults the theme to light when the file carries none', async () => {
    const noTheme = await freshStore()
    writeRaw({ profiles: RAW_BASE.profiles, activeProfileId: RAW_BASE.activeProfileId })
    expect((await noTheme.get()).theme).toBe('light')

    const explicitSystem = await freshStore()
    writeRaw({ ...RAW_BASE, theme: 'system' })
    expect((await explicitSystem.get()).theme).toBe('system')
  })

  // 转写语言缺省 zh（2026-11-22 user ruling）：无配置/非法值读作 zh；显式
  // 'auto'（模型自判）仍是合法值、原样尊重——与 theme 缺省裁定同款三处同源
  // （readVoiceLanguage 回落 + FALLBACK + 修复路径）。
  it('defaults voiceLanguage to zh when the file carries none', async () => {
    const noVoice = await freshStore()
    writeRaw({ profiles: RAW_BASE.profiles, activeProfileId: RAW_BASE.activeProfileId })
    expect((await noVoice.get()).voiceLanguage).toBe('zh')

    const explicitAuto = await freshStore()
    writeRaw({ ...RAW_BASE, voiceLanguage: 'auto' })
    expect((await explicitAuto.get()).voiceLanguage).toBe('auto')

    const junk = await freshStore()
    writeRaw({ ...RAW_BASE, voiceLanguage: 'fr' })
    expect((await junk.get()).voiceLanguage).toBe('zh')
  })

  it('normalizes editor settings: clamps ranges, drops junk, sanitizes byLanguage keys', async () => {
    writeRaw({
      ...RAW_BASE,
      editor: {
        tabSize: 99,
        insertSpaces: 'yes',
        fontSize: 2,
        wordWrap: true,
        formatOnSave: 'nope',
        byLanguage: {
          python: { tabSize: 0, insertSpaces: false },
          'bad key!': { tabSize: 4 },
          broken: 'not-an-object',
          emptied: { tabSize: 'x' },
        },
      },
    })
    const store = await freshStore()
    const editor = (await store.get()).editor
    expect(editor).toMatchObject({
      tabSize: 8,
      fontSize: 10,
      wordWrap: true,
    })
    expect('insertSpaces' in (editor as Record<string, unknown>)).toBe(false)
    expect('formatOnSave' in (editor as Record<string, unknown>)).toBe(false)
    expect(editor?.byLanguage).toEqual({ python: { tabSize: 1, insertSpaces: false } })
  })

  it('leaves editor undefined when the file carries no editor group', async () => {
    const store = await freshStore()
    expect((await store.get()).editor).toBeUndefined()
  })

  it('serves a cached copy until the file mtime changes', async () => {
    const store = await freshStore()
    const first = await store.get()
    const second = await store.get()
    expect(second).toEqual(first)

    writeRaw({ ...RAW_BASE, theme: 'dark' })
    const third = await store.get()
    expect(third.theme).toBe('dark')
  })

  // 运行历史保留策略 drives a destructive prune at startup, so only a real
  // day count may survive normalization — anything else means 永久保留.
  it('normalizes the run-history retention policy, defaulting to keep-forever', async () => {
    const withPolicy = await freshStore()
    writeRaw({ ...RAW_BASE, routineRunRetentionDays: 30 })
    expect((await withPolicy.get()).routineRunRetentionDays).toBe(30)

    const absent = await freshStore()
    writeRaw({ ...RAW_BASE })
    expect((await absent.get()).routineRunRetentionDays).toBe(0)

    const junk = await freshStore()
    writeRaw({ ...RAW_BASE, routineRunRetentionDays: -5 })
    expect((await junk.get()).routineRunRetentionDays).toBe(0)
  })

  // 助手设置的两项运行上限（循环次数 / 并行专家）直接喂给引擎的边界判断：
  // 合法值原样通过，缺失 / 非法 / 越界一律回落默认（200 / 5），不放行坏值。
  it('normalizes the agent run limits, falling back to 200 / 5 / 2', async () => {
    const saved = await freshStore()
    writeRaw({ ...RAW_BASE, maxLoopIterations: 80, maxParallelSubAgents: 3, maxConcurrentLoops: 4 })
    const s = await saved.get()
    expect(s.maxLoopIterations).toBe(80)
    expect(s.maxParallelSubAgents).toBe(3)
    expect(s.maxConcurrentLoops).toBe(4)

    const absent = await freshStore()
    writeRaw({ ...RAW_BASE })
    const s2 = await absent.get()
    expect(s2.maxLoopIterations).toBe(200)
    expect(s2.maxParallelSubAgents).toBe(5)
    expect(s2.maxConcurrentLoops).toBe(2)

    const junk = await freshStore()
    writeRaw({ ...RAW_BASE, maxLoopIterations: 'lots', maxParallelSubAgents: 99, maxConcurrentLoops: 0 })
    const s3 = await junk.get()
    expect(s3.maxLoopIterations).toBe(200)
    expect(s3.maxParallelSubAgents).toBe(5)
    expect(s3.maxConcurrentLoops).toBe(2)

    const bounds = await freshStore()
    writeRaw({ ...RAW_BASE, maxLoopIterations: 501, maxParallelSubAgents: 2.9, maxConcurrentLoops: 99 })
    const s4 = await bounds.get()
    expect(s4.maxLoopIterations).toBe(200) // over the 500 ceiling → default
    expect(s4.maxParallelSubAgents).toBe(2) // in range → floored
    expect(s4.maxConcurrentLoops).toBe(2) // over the 16 ceiling → default
  })

  // 历史会话数量上限（自动清理强制开启，2026-12-21）：默认 500、合法值原样、
  // 非法/越界/缺席回落默认；布尔开关 autoCleanup 不再存在。
  it('normalizes maxConversations (default 500, bounds 10–10000) and drops legacy autoCleanup', async () => {
    const saved = await freshStore()
    writeRaw({ ...RAW_BASE, maxConversations: 800 })
    expect((await saved.get()).maxConversations).toBe(800)

    const absent = await freshStore()
    writeRaw({ ...RAW_BASE, autoCleanup: true })
    const s = await absent.get()
    expect(s.maxConversations).toBe(500)
    expect('autoCleanup' in s).toBe(false)

    const junk = await freshStore()
    writeRaw({ ...RAW_BASE, maxConversations: 'lots' })
    expect((await junk.get()).maxConversations).toBe(500)

    const bounds = await freshStore()
    writeRaw({ ...RAW_BASE, maxConversations: 9 })
    expect((await bounds.get()).maxConversations).toBe(500)

    const floored = await freshStore()
    writeRaw({ ...RAW_BASE, maxConversations: 250.9 })
    expect((await floored.get()).maxConversations).toBe(250)
  })

  // 授权档位 is per conversation now (conversations.approval_mode): settings must
  // not carry it any more, even for a file written by an older build.
  it('ignores approvalMode / yoloMode left over in settings.json', async () => {
    const store = await freshStore()
    writeRaw({ ...RAW_BASE, approvalMode: 'always-ask', yoloMode: false })
    const settings = await store.get()
    expect('approvalMode' in settings).toBe(false)
  })

  // H1/H2 (review 2026-09-18): the optional group keys are rebuilt by get()'s
  // field-by-field branch — a fresh module registry is a process restart, so
  // every key below must come back, not revert to its default.
  it('reads back projectSortMode / git / knowledge / browser written to the file', async () => {
    writeRaw({
      ...RAW_BASE,
      projectSortMode: 'manual',
      git: { contextInjection: false },
      knowledge: { autoCompile: true },
      browser: { backend: 'managed', headless: false, timeoutMs: 120000, paneWidth: 720 },
    })
    const store = await freshStore()
    const s = await store.get()
    expect(s.projectSortMode).toBe('manual')
    expect(s.git).toEqual({ contextInjection: false })
    expect(s.knowledge).toEqual({ autoCompile: true })
    expect(s.browser).toEqual({ backend: 'managed', headless: false, timeoutMs: 120000, paneWidth: 720 })
  })

  it('whitelists projectSortMode and normalizes the group keys instead of trusting the file', async () => {
    writeRaw({
      ...RAW_BASE,
      projectSortMode: 'bogus',
      git: { contextInjection: 'no', futureSubKey: 1 },
      browser: { paneWidth: -5, backend: 'hijacked' },
    })
    const store = await freshStore()
    const s = await store.get()
    expect(s.projectSortMode).toBeUndefined()
    expect(s.git).toEqual({ contextInjection: false, futureSubKey: 1 }) // non-true → default off; unknown sub-keys kept
    expect(s.browser).toEqual({}) // junk fields dropped, no crash
  })

  it('a whole-object save of a get() copy keeps the group keys in the file', async () => {
    writeRaw({
      ...RAW_BASE,
      projectSortMode: 'manual',
      git: { contextInjection: false },
      knowledge: { autoCompile: true },
    })
    const store = await freshStore()
    const rendererCopy = await store.get()
    // 改主题这类无关保存曾把 projectSortMode / git 从文件里抹掉（H1/H2）。
    await store.set({ ...rendererCopy, theme: 'dark' } as AppSettings)
    const raw = readRaw()
    expect(raw.projectSortMode).toBe('manual')
    expect(raw.git).toEqual({ contextInjection: false })
    expect(raw.knowledge).toEqual({ autoCompile: true })
    expect(raw.theme).toBe('dark')
  })

  // review 2026-09-26 中1: shortcuts rides doSet's ...rest onto disk, but was
  // missing from get()'s field-by-field rebuild — rebinds never reached the
  // menu, a restart dropped the override markers, and the next rebind's
  // `{ ...undefined, 新键 }` erased the file's overrides wholesale. The
  // round-trip below is the shape that catches every future missing key.
  it('round-trips shortcut overrides through get() (a fresh registry = a restart)', async () => {
    writeRaw({
      ...RAW_BASE,
      shortcuts: { 'new-task': 'CmdOrCtrl+Shift+T', 'open-settings': 'CmdOrCtrl+Alt+,' },
    })
    const store = await freshStore()
    const s = await store.get()
    expect(s.shortcuts).toEqual({ 'new-task': 'CmdOrCtrl+Shift+T', 'open-settings': 'CmdOrCtrl+Alt+,' })
  })

  it('drops junk shortcut values but keeps the real ones, and an unrelated save preserves the file', async () => {
    writeRaw({
      ...RAW_BASE,
      shortcuts: { 'new-task': 'CmdOrCtrl+Shift+T', 'open-usage': 42 as unknown as string },
    })
    const store = await freshStore()
    const rendererCopy = await store.get()
    expect(rendererCopy.shortcuts).toEqual({ 'new-task': 'CmdOrCtrl+Shift+T' })
    await store.set({ ...rendererCopy, theme: 'dark' } as AppSettings)
    const raw = readRaw()
    expect(raw.shortcuts).toEqual({ 'new-task': 'CmdOrCtrl+Shift+T' })
    expect(raw.theme).toBe('dark')
  })
})

describe('SettingsStore.set — placeholder preservation', () => {
  it('renderer round-trip of resolved values never rewrites the apiKey placeholder', async () => {
    // Env set before the read, as happens when app-start hooks completed first.
    process.env.PULSE_TEST_KEY = 'sk-resolved'
    const store = await freshStore()
    const rendererCopy = await store.get()
    expect(rendererCopy.profiles[0].apiKey).toBe('${PULSE_TEST_KEY}') // raw after the fix

    // Any settings save (theme toggle etc.) round-trips the renderer copy.
    // The two-layer format writes providers (the derived profiles are
    // re-computed main-side), and the secret rides the provider now.
    await store.set({ ...rendererCopy, theme: 'dark' } as AppSettings)
    expect(readRaw().providers![0].apiKey).toBe('${PULSE_TEST_KEY}')
    expect(readRaw().theme).toBe('dark')
  })

  it('placeholder survives even when env changes between read and save', async () => {
    const store = await freshStore()
    const rendererCopy = await store.get() // env unset here
    process.env.PULSE_TEST_KEY = 'sk-late' // hook sets it afterwards
    await store.set({ ...rendererCopy, theme: 'dark' } as AppSettings)
    expect(readRaw().providers![0].apiKey).toBe('${PULSE_TEST_KEY}')
  })

  it('keeps a non-skipped placeholder whose resolution round-trips unchanged', async () => {
    process.env.PULSE_TEST_NAME = 'resolved-name'
    writeRaw({ ...RAW_BASE, myName: '${PULSE_TEST_NAME}' })
    const store = await freshStore()
    const rendererCopy = await store.get()
    expect(rendererCopy.myName).toBe('resolved-name')
    await store.set({ ...rendererCopy } as AppSettings)
    expect(readRaw().myName).toBe('${PULSE_TEST_NAME}')
  })

  it('persists genuine edits (value differs from the placeholder resolution)', async () => {
    process.env.PULSE_TEST_KEY = 'sk-resolved'
    const store = await freshStore()
    const rendererCopy = await store.get()
    // The two-layer edit path: the provider carries the secret.
    await store.set({
      ...rendererCopy,
      providers: [{ ...rendererCopy.providers![0], apiKey: 'sk-brand-new' }],
    } as AppSettings)
    // P1 (PLAN-security-hardening): the disk now carries ciphertext; the
    // genuine-edit contract is that the value survives the round-trip as
    // plaintext IN MEMORY and stays a single enc layer on disk.
    const reread = await store.get()
    expect(reread.profiles[0].apiKey).toBe('sk-brand-new')
    expect(readRaw().providers![0].apiKey as string).toContain('enc:v1:')
  })
})

// fs/promises 的 writeFile 包一层可编程 mock（默认全转发），用于验证写链
// 的容错。node:fs（本文件其余测试用的同步 API）不受影响。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, writeFile: vi.fn(actual.writeFile) }
})

describe('SettingsStore — concurrent writers (PLAN-parallel-experts T10)', () => {
  it('two concurrent update() calls merge — neither field is lost', async () => {
    const store = await freshStore()
    await Promise.all([
      store.update(s => ({ ...s, theme: 'dark' })),
      store.update(s => ({ ...s, myName: 'other-writer' })),
    ])
    const raw = readRaw()
    expect(raw.theme).toBe('dark')
    expect(raw.myName).toBe('other-writer')
    expect(raw.activeProfileId).toBe('p1') // untouched fields survive too
  })

  it('a whole-file user save racing a small patch merges instead of rolling back', async () => {
    const store = await freshStore()
    const userSnapshot = await store.get()
    // 面板宽度更新与用户整块保存同时入队：链序 = 入队序，且 update 的「读」
    // 发生在自己链位内——宽度落在保存之后的文件上，用户的字段不被回滚。
    await Promise.all([
      store.set({ ...userSnapshot, theme: 'dark' } as AppSettings),
      store.update(s => ({ ...s, browser: { ...s.browser, paneWidth: 777 } })),
    ])
    const raw = readRaw()
    expect(raw.theme).toBe('dark')
    expect((raw as unknown as { browser?: { paneWidth?: number } }).browser?.paneWidth).toBe(777)
  })

  it('a failing write does not poison the chain — later writes still land', async () => {
    const store = await freshStore()
    const fsPromises = await import('node:fs/promises')
    const writeFileMock = vi.mocked(fsPromises.writeFile)
    writeFileMock.mockImplementationOnce(async () => { throw new Error('disk on fire') })
    try {
      await expect(store.set({ ...RAW_BASE, theme: 'dark' } as AppSettings)).rejects.toThrow('disk on fire')
      await store.set({ ...RAW_BASE, myName: 'after-failure' } as AppSettings)
    } finally {
      writeFileMock.mockImplementation(undefined)
    }
    expect(readRaw().myName).toBe('after-failure')
  })
})

/** 上次记忆提取时刻（2026-10-28：设置面板展示「上次提取」）。运行态字段与
 *  last-used 同病同治：get() 是逐字段重建，漏了归一化就是写进去读不出来。 */
describe('memoryLastSweepAt', () => {
  it('round-trips through update() and normalizes on get()', async () => {
    const store = await freshStore()
    await store.update((s) => ({ ...s, memoryLastSweepAt: '2026-10-28T08:30:00.000Z' }))
    expect((await store.get()).memoryLastSweepAt).toBe('2026-10-28T08:30:00.000Z')
    // 非字符串视为缺失（类型不合法就读成 undefined，不是把脏值透传给 UI）
    writeRaw({ ...RAW_BASE, memoryLastSweepAt: 42 })
    expect((await (await freshStore()).get()).memoryLastSweepAt).toBeUndefined()
  })
})

/** 按模型的 llm-request 钩子开关（2026-11-10）：字段住在两层格式的模型条目
 *  上（旧扁平 profiles 本就没有它，无需迁移）。缺席 = 执行（缺省开，升级已
 *  部署脚本的机器行为不变），显式 false = 忽略脚本，显式 true 归一为缺席；
 *  物化视图必须把字段带进 profiles——漏了就是写进去读不出来（H1/H2 同病）。 */
describe('llmHookEnabled — 按模型的 llm-request 钩子开关', () => {
  const PROVIDERS_BASE = {
    activeProfileId: 'model_x',
    providers: [{
      id: 'prov_x',
      name: 'P',
      apiFormat: 'openai',
      baseURL: 'https://api.example.com',
      apiKey: 'sk-x',
      models: [{ id: 'model_x', model: 'm1', maxTokens: 1024 }],
    }],
    theme: 'light',
  }

  it('显式 false 在 providers 与物化 profiles 两视图都存活', async () => {
    writeRaw({
      ...PROVIDERS_BASE,
      providers: [{ ...PROVIDERS_BASE.providers[0], models: [{ id: 'model_x', model: 'm1', maxTokens: 1024, llmHookEnabled: false }] }],
    })
    const store = await freshStore()
    const s = await store.get()
    expect(s.providers![0].models![0].llmHookEnabled).toBe(false)
    expect(s.profiles![0].llmHookEnabled).toBe(false)
  })

  it('缺席 = undefined（两视图）；显式 true 归一为 undefined（与缺席同义 = 开）', async () => {
    writeRaw(PROVIDERS_BASE)
    const s1 = await (await freshStore()).get()
    expect(s1.providers![0].models![0].llmHookEnabled).toBeUndefined()
    expect(s1.profiles![0].llmHookEnabled).toBeUndefined()

    writeRaw({
      ...PROVIDERS_BASE,
      providers: [{ ...PROVIDERS_BASE.providers[0], models: [{ id: 'model_x', model: 'm1', maxTokens: 1024, llmHookEnabled: true }] }],
    })
    const s2 = await (await freshStore()).get()
    expect(s2.providers![0].models![0].llmHookEnabled).toBeUndefined()
    expect(s2.profiles![0].llmHookEnabled).toBeUndefined()
  })

  it('整存往返：无关保存（改主题）不抹掉模型条目上的 false', async () => {
    writeRaw({
      ...PROVIDERS_BASE,
      providers: [{ ...PROVIDERS_BASE.providers[0], models: [{ id: 'model_x', model: 'm1', maxTokens: 1024, llmHookEnabled: false }] }],
    })
    const store = await freshStore()
    const rendererCopy = await store.get()
    await store.set({ ...rendererCopy, theme: 'dark' } as AppSettings)
    const raw = readRaw()
    const model = (raw.providers![0].models as Array<Record<string, unknown>>)[0]
    expect(model.llmHookEnabled).toBe(false)
    expect(raw.theme).toBe('dark')
  })
})
