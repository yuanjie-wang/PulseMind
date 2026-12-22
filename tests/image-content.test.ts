/**
 * 图片输入全链路（PLAN-0.5.3 二，2026-11-28）：
 *
 * 图片此前从不以图片形式上线——附件只是 `[file:路径]` 文本，模型靠 ocr 工具
 * 事后取文字。这一版把 ImageBlock 铺进整条链路：shared 类型 → 两个 adapter
 * 的 wire 形态（Anthropic native image block / OpenAI content parts）→ 引擎
 * 暂存（setTurnImages → prepareTurn 消费）→ 发送前 ensureImageData 补 base64
 * → 落库剥 data（path 是唯一持久化事实）→ 切割时过期图片降级为文本指针。
 * 纯逻辑全部真驱动；跨进程接线的契约用源码扫描钉住（house style）。
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openaiAdapter } from '../src/renderer/src/llm/OpenAIAdapter'
import { anthropicAdapter } from '../src/renderer/src/llm/AnthropicAdapter'
import { IMAGE_ARCHIVE_KEEP_USER_TURNS, IMAGE_ARCHIVE_OCR_CHAR_CAP, IMAGE_ARCHIVE_OCR_MAX_FILES, IMAGE_ARCHIVE_OCR_TOTAL_MS, imageArchiveTextOf, imagePlaceholderOf, ContextCompactor } from '../src/renderer/src/agent/engine/context-compactor'
import { estimateMessagesTokens } from '../src/renderer/src/agent/engine/context-estimate'
import { stripImageBlockData } from '../src/main/storage/conversation.db'
import { isImageUnsupportedError } from '../src/shared/image-errors'
import { stripImageFileRefs } from '../src/shared/image-refs'
import { IMAGE_FILE_EXTENSIONS, IMAGE_MEDIA_TYPES, imageMediaTypeForPath, isImageFilePath, type ContentBlock, type ImageBlock } from '../src/shared/types/agent'
import type { AgentMessage } from '../src/renderer/src/types/agent'

const root = join(__dirname, '..')
const read = (...p: string[]): string => readFileSync(join(root, ...p), 'utf-8')

function msg(role: 'user' | 'assistant', contentBlocks: ContentBlock[], id = 'm1'): AgentMessage {
  return { id, role, contentBlocks, createdAt: '2026-11-28T00:00:00.000Z' }
}
const text = (t: string): ContentBlock => ({ type: 'text', text: t })
const image = (path: string, mediaType: ImageBlock['mediaType'] = 'image/png', data?: string): ImageBlock => ({
  type: 'image',
  path,
  mediaType,
  ...(data ? { data } : {}),
})

// ── shared 类型与判定 ──────────────────────────────────────────────────

describe('ImageBlock shared helpers', () => {
  it('扩展名判定覆盖两规范都接受的四种媒体类型', () => {
    expect(IMAGE_MEDIA_TYPES).toEqual(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
    expect(IMAGE_FILE_EXTENSIONS).toContain('.png')
    expect(isImageFilePath('/tmp/a.PNG')).toBe(true)
    expect(isImageFilePath('/tmp/a.jpg')).toBe(true)
    expect(isImageFilePath('/tmp/a.jpeg')).toBe(true)
    expect(isImageFilePath('/tmp/b.webp')).toBe(true)
    expect(isImageFilePath('/tmp/c.gif')).toBe(true)
    expect(isImageFilePath('/tmp/d.pdf')).toBe(false)
    expect(isImageFilePath('/tmp/d.png.txt')).toBe(false)
  })

  it('mediaType 由扩展名映射；未知回落 null', () => {
    expect(imageMediaTypeForPath('/x/a.png')).toBe('image/png')
    expect(imageMediaTypeForPath('/x/a.JPG')).toBe('image/jpeg')
    expect(imageMediaTypeForPath('/x/a.webp')).toBe('image/webp')
    expect(imageMediaTypeForPath('/x/a.gif')).toBe('image/gif')
    expect(imageMediaTypeForPath('/x/a.svg')).toBeNull()
  })
})

// ── Anthropic adapter ─────────────────────────────────────────────────

describe('AnthropicAdapter: image blocks on the wire', () => {
  it('user 消息的 image block 映射为 native image content block', () => {
    const { apiMessages } = anthropicAdapter.buildMessages([msg('user', [text('看看这张图'), image('/tmp/a.png', 'image/png', 'QUJD')], 'u1')], 'sys')
    const last = apiMessages[apiMessages.length - 1] as { content: Array<Record<string, unknown>> }
    expect(Array.isArray(last.content)).toBe(true)
    expect(last.content[0]).toEqual({ type: 'text', text: '看看这张图' })
    expect(last.content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } })
  })

  it('data 缺失（ensureImageData 失败）降级为文本占位，绝不发出 data:undefined', () => {
    const { apiMessages } = anthropicAdapter.buildMessages([msg('user', [image('/tmp/gone.png', 'image/png')], 'u1')], 'sys')
    const last = apiMessages[apiMessages.length - 1] as { content: Array<Record<string, unknown>> }
    expect(last.content[0]).toEqual({ type: 'text', text: '[image unavailable: /tmp/gone.png]' })
    expect(JSON.stringify(last.content)).not.toContain('undefined')
  })

  it('tool_result 的 imageData（browser 截图）随 content 数组上线为 image block', () => {
    const { apiMessages } = anthropicAdapter.buildMessages(
      [
        msg('assistant', [{ type: 'tool_use', id: 't1', name: 'browser', input: {} }], 'a1'),
        msg(
          'user',
          [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: '截图完成',
              imageData: 'AAA=',
            },
          ],
          'u1',
        ),
      ],
      'sys',
    )
    const trMsg = apiMessages[1] as { content: Array<Record<string, unknown>> }
    const tr = trMsg.content[0] as { content: Array<Record<string, unknown>> }
    expect(Array.isArray(tr.content)).toBe(true)
    expect(tr.content[0]).toEqual({ type: 'text', text: '截图完成' })
    expect(tr.content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA=' } })
  })

  it('纯文本单块消息保持 string 形态（前缀缓存字节形态不变）', () => {
    const { apiMessages } = anthropicAdapter.buildMessages([msg('user', [text('hi')], 'u1')], 'sys')
    expect(apiMessages[0].content).toBe('hi')
  })
})

// ── OpenAI adapter ────────────────────────────────────────────────────

describe('OpenAIAdapter: image parts', () => {
  const build = (messages: AgentMessage[]): unknown[] => openaiAdapter.buildMessages(messages, 'sys').apiMessages as unknown[]

  it('user 消息含图时 content 变 parts 数组（text + image_url data URL）', () => {
    const result = build([msg('user', [text('看图'), image('/tmp/a.png', 'image/png', 'QUJD')], 'u1')])
    const user = result[result.length - 1] as { role: string; content: Array<Record<string, unknown>> }
    expect(user.role).toBe('user')
    expect(user.content[0]).toEqual({ type: 'text', text: '看图' })
    expect(user.content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } })
  })

  it('无图消息保持纯 string content；data 缺失降级为文本 part', () => {
    const plain = build([msg('user', [text('hi')], 'u1')])
    const plainUser = plain[plain.length - 1] as { content: string }
    expect(plainUser.content).toBe('hi')

    const degraded = build([msg('user', [image('/tmp/gone.png', 'image/png')], 'u1')])
    const degradedUser = degraded[degraded.length - 1] as { content: Array<Record<string, unknown>> }
    expect(degradedUser.content[0]).toEqual({ type: 'text', text: '[image unavailable: /tmp/gone.png]' })
  })

  it('tool 消息（tool_result）不发图片——OpenAI 规范 tool content 只收 string', () => {
    const result = build([
      msg('assistant', [{ type: 'tool_use', id: 't1', name: 'browser', input: {} }], 'a1'),
      msg('user', [{ type: 'tool_result', tool_use_id: 't1', content: '截图完成', imageData: 'AAA=' }], 'u1'),
    ])
    const toolMsg = result.find((m) => (m as { role?: string }).role === 'tool') as { role: string; content: string }
    expect(toolMsg).toBeTruthy()
    expect(typeof toolMsg.content).toBe('string')
    expect(JSON.stringify(toolMsg)).not.toContain('image_url')
  })
})

// ── 计价 ──────────────────────────────────────────────────────────────

describe('image block pricing', () => {
  it('image block 按 ~1600 tokens 固定价计入（1568px 长边的诚实上界）', () => {
    const withImage = estimateMessagesTokens([msg('user', [text('hi'), image('/a.png')], 'm1')])
    const withoutImage = estimateMessagesTokens([msg('user', [text('hi')], 'm2')])
    expect(withImage - withoutImage).toBe(1600)
  })

  it('tool_result 随带的截图 imageData 同计一笔图片价（只数文本会让工具轮近乎免费）', () => {
    const shotThread = (imageData?: string): AgentMessage[] => [
      msg('assistant', [{ type: 'tool_use', id: 't1', name: 'browser', input: {} }], 'a1'),
      msg('user', [{ type: 'tool_result', tool_use_id: 't1', content: '截图完成', ...(imageData ? { imageData } : {}) }], 'u1'),
    ]
    expect(estimateMessagesTokens(shotThread('AAA=')) - estimateMessagesTokens(shotThread())).toBe(1600)
  })

  it('nano 的逐块定价与 estimateBlocksTokens 同价（同一常量、同一判据）', () => {
    const compactor = read('src/renderer/src/agent/engine/context-compactor.ts')
    expect(compactor).toContain("price = estimateTextTokens(tr.content || '') + (tr.imageData ? IMAGE_BLOCK_TOKEN_ESTIMATE : 0)")
    const estimate = read('src/renderer/src/agent/engine/context-estimate.ts')
    expect(estimate).toContain('export const IMAGE_BLOCK_TOKEN_ESTIMATE = 1600')
  })
})

// ── 压缩：过期图片归档 ────────────────────────────────────────────────

describe('archiveStaleImages (directCut step)', () => {
  const compactor = new ContextCompactor({
    runHistorySummary: async () => 's',
    getMessages: () => [],
  })

  /** 首轮带图，之后每轮一条 assistant + 一条用户文本——用来量保鲜窗的边界。 */
  function withFollowUps(n: number): AgentMessage[] {
    const msgs: AgentMessage[] = [msg('user', [text('首轮'), image('/one.png', 'image/png', 'QQ==')], 'u0')]
    for (let k = 1; k <= n; k++) {
      msgs.push(msg('assistant', [text('答')], `a${k}`))
      msgs.push(msg('user', [text(`第${k}轮`)], `u${k}`))
    }
    return msgs
  }

  function thread(): AgentMessage[] {
    // 4 个真实用户回合：第 1 回合的图已过期（自身 + 3 个后续回合），
    // 第 4 回合的图在保鲜窗内。
    return [
      msg('user', [text('第一轮'), image('/old.png', 'image/png', 'QQ==')], 'u1'),
      msg('assistant', [text('答')], 'a1'),
      msg('user', [text('第二轮')], 'u2'),
      msg('assistant', [text('答')], 'a2'),
      msg('user', [text('第三轮')], 'u3'),
      msg('assistant', [text('答')], 'a3'),
      msg('user', [text('第四轮'), image('/new.png')], 'u4'),
    ]
  }

  it('KEEP 是保底：图片之后还有 2 个用户回合时整条线程原样返回', async () => {
    // 用户 2026-11-29 裁定：KEEP=2 是保底，不是「一到阈值就丢」——
    // 图片在自身回合 + 之后 2 个回合内必须还能被看到。
    const msgs = withFollowUps(IMAGE_ARCHIVE_KEEP_USER_TURNS)
    expect(await compactor.archiveStaleImages(msgs)).toBe(msgs)
  })

  it('第 KEEP+1 个后续用户回合起才降级为带 ocr 提示的路径文本', async () => {
    const out = await compactor.archiveStaleImages(withFollowUps(IMAGE_ARCHIVE_KEEP_USER_TURNS + 1))
    expect(out[0].contentBlocks).toEqual([text('首轮'), { type: 'text', text: imagePlaceholderOf('/one.png') }])
  })

  it('窗外的用户图降级为路径文本，窗内原样', async () => {
    const out = await compactor.archiveStaleImages(thread())
    expect(out[0].contentBlocks).toEqual([text('第一轮'), { type: 'text', text: imagePlaceholderOf('/old.png') }])
    // 保鲜窗内（第 4 回合）的图必须还在
    expect(out[6].contentBlocks).toEqual([text('第四轮'), image('/new.png')])
  })

  it('窗外的 tool_result imageData 同窗剥离并注明', async () => {
    const msgs: AgentMessage[] = [
      msg('assistant', [{ type: 'tool_use', id: 't1', name: 'browser', input: {} }], 'a1'),
      msg('user', [{ type: 'tool_result', tool_use_id: 't1', content: '截图完成', imageData: 'AAA=' }, text('第二轮回执')], 'u1'),
      msg('user', [text('第三轮')], 'u2'),
      msg('user', [text('第四轮')], 'u3'),
      msg('user', [text('第五轮')], 'u4'),
    ]
    const out = await compactor.archiveStaleImages(msgs)
    const tr = out[1].contentBlocks[0] as { imageData?: string; content: string }
    expect(tr.imageData).toBeUndefined()
    expect(tr.content).toContain('截图完成')
    expect(tr.content).toContain('[screenshot archived]')
  })

  it('保鲜窗按真实用户回合数：tool_result 回执不占窗（旧判据的回归钉）', async () => {
    // 一个回合里跑几轮工具就会插几条 user 角色的 tool_result 回执；把它们
    // 当回合，只有 2 个真实回合的线程也会触发归档——第一轮明明在保鲜窗内，
    // 图却被降级成路径文本（模型正看着的图当场消失）。
    const carrier = (id: string): AgentMessage => msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }], id)
    const msgs: AgentMessage[] = [
      msg('user', [text('第一轮'), image('/one.png')], 'u1'),
      carrier('t1'),
      carrier('t2'),
      carrier('t3'),
      msg('user', [text('第二轮'), image('/two.png')], 'u2'),
    ]
    expect(await compactor.archiveStaleImages(msgs)).toBe(msgs)
  })

  it('四轮之间夹回执：回执不占窗、不挪 keepFrom（只归档第 1 回合的图）', async () => {
    const carrier = (id: string): AgentMessage => msg('user', [{ type: 'tool_result', tool_use_id: id, content: 'ok' }], id)
    const msgs: AgentMessage[] = [
      msg('user', [text('一'), image('/one.png')], 'u1'),
      carrier('a'),
      msg('user', [text('二'), image('/two.png')], 'u2'),
      carrier('b'),
      msg('user', [text('三'), image('/three.png')], 'u3'),
      carrier('c'),
      msg('user', [text('四'), image('/four.png')], 'u4'),
    ]
    const out = await compactor.archiveStaleImages(msgs)
    expect(out[0].contentBlocks[1]).toEqual(text(imagePlaceholderOf('/one.png')))
    expect(out[2].contentBlocks[1]).toEqual(image('/two.png'))
    expect(out[4].contentBlocks[1]).toEqual(image('/three.png'))
    expect(out[6].contentBlocks[1]).toEqual(image('/four.png'))
  })

  it('确定性：同一线程两次归档字节一致；没有可归档图时原数组返回', async () => {
    const once = await compactor.archiveStaleImages(thread())
    expect(await compactor.archiveStaleImages(once)).toEqual(once)
    const noImages = [msg('user', [text('a')], 'u1'), msg('user', [text('b')], 'u2'), msg('user', [text('c')], 'u3')]
    expect(await compactor.archiveStaleImages(noImages)).toBe(noImages)
  })

  it('保鲜窗常量为 2（正在讨论的截图必须还能被看到）', () => {
    expect(IMAGE_ARCHIVE_KEEP_USER_TURNS).toBe(2)
  })
})

// ── 归档时补 OCR 文本（2026-11-29）────────────────────────────────────
// 视觉负责当下的理解，OCR 负责长期可查：像素离开请求后，同一张图的内容
// 仍以文字留在上下文里，模型不必为已看过的截图再跑一趟 ocr 工具。

describe('archiveStaleImages + OCR 文本', () => {
  const withReader = (reader: (path: string) => Promise<string | null>): ContextCompactor =>
    new ContextCompactor({ runHistorySummary: async () => 's', getMessages: () => [], imageOcrText: reader })

  // KEEP=2 是保底（图片自身回合 + 之后 2 个真实用户回合），要归档第 1 回合的图
  // 后面必须有 3 个用户回合。
  const fourTurns = (blocks: ContentBlock[]): AgentMessage[] => [
    msg('user', blocks, 'u1'),
    msg('assistant', [text('答')], 'a1'),
    msg('user', [text('二')], 'u2'),
    msg('assistant', [text('答')], 'a2'),
    msg('user', [text('三')], 'u3'),
    msg('assistant', [text('答')], 'a3'),
    msg('user', [text('四')], 'u4'),
  ]

  it('取到 OCR 文本时归档块 = 指针 + 正文（模型不必再跑工具）', async () => {
    const compactor = withReader(async (p) => (p === '/old.png' ? '按钮文字：提交' : null))
    const out = await compactor.archiveStaleImages(fourTurns([text('看图'), image('/old.png')]))
    expect(out[0].contentBlocks[1]).toEqual(text(imageArchiveTextOf('/old.png', '按钮文字：提交')))
    const archived = (out[0].contentBlocks[1] as { text: string }).text
    expect(archived).toContain('/old.png')
    expect(archived).toContain('按钮文字：提交')
    expect(archived).toContain('pixels dropped from context')
  })

  it('OCR 缺席/抛错/空文本 → 回落带 ocr 提示的路径指针（绝不静默丢图）', async () => {
    const noReader = new ContextCompactor({ runHistorySummary: async () => 's', getMessages: () => [] })
    const throwing = withReader(async () => {
      throw new Error('OCR 模型未安装')
    })
    const empty = withReader(async () => '   ')
    for (const compactor of [noReader, throwing, empty]) {
      const out = await compactor.archiveStaleImages(fourTurns([text('看图'), image('/old.png')]))
      expect(out[0].contentBlocks[1]).toEqual(text(imagePlaceholderOf('/old.png')))
    }
  })

  it('OCR 文本按字数帽截断（归档省下的图价不能被万言 OCR 立刻还回去）', async () => {
    const long = 'x'.repeat(IMAGE_ARCHIVE_OCR_CHAR_CAP + 500)
    const compactor = withReader(async () => long)
    const out = await compactor.archiveStaleImages(fourTurns([image('/big.png')]))
    const archived = (out[0].contentBlocks[0] as { text: string }).text
    expect(archived).toContain('…[ocr truncated]')
    expect(archived.length).toBeLessThan(IMAGE_ARCHIVE_OCR_CHAR_CAP + 200)
  })

  it('窗内图片不跑 OCR；同一路径只跑一次；超过张数帽的图只拿指针', async () => {
    let calls = 0
    const compactor = withReader(async () => {
      calls++
      return 'T'
    })
    // 第 1 回合两张同一路径的图：窗内，reader 一次都不该被调用。
    const inWindow = await compactor.archiveStaleImages([
      msg('user', [image('/same.png'), image('/same.png')], 'u1'),
      msg('user', [text('二')], 'u2'),
      msg('user', [text('三')], 'u3'),
    ])
    expect(inWindow[0].contentBlocks).toEqual([image('/same.png'), image('/same.png')])
    expect(calls).toBe(0)

    // 过期回合里 6 个不同路径：只前 IMAGE_ARCHIVE_OCR_MAX_FILES 张跑 OCR。
    calls = 0
    const many: ContentBlock[] = Array.from({ length: 6 }, (_, k) => image(`/p${k}.png`))
    const out = await compactor.archiveStaleImages(fourTurns(many))
    expect(calls).toBe(IMAGE_ARCHIVE_OCR_MAX_FILES)
    const texts = out[0].contentBlocks.map((b) => (b as { text: string }).text)
    expect(texts[0]).toContain('OCR text follows')
    expect(texts[IMAGE_ARCHIVE_OCR_MAX_FILES]).toBe(imagePlaceholderOf(`/p${IMAGE_ARCHIVE_OCR_MAX_FILES}.png`))
  })

  it('整刀总预算到点就放弃剩余图（陈年截图不能把首字延迟拖到 40s）', async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      // 第一张永不返回：只能靠总预算把它掐掉，后面的图直接拿指针。
      const compactor = withReader(() => {
        calls++
        return new Promise<string | null>(() => {})
      })
      const pending = compactor.archiveStaleImages(fourTurns([image('/a.png'), image('/b.png'), image('/c.png')]))
      await vi.advanceTimersByTimeAsync(IMAGE_ARCHIVE_OCR_TOTAL_MS + 10)
      const out = await pending
      expect(calls).toBe(1)
      expect(out[0].contentBlocks).toEqual([
        text(imagePlaceholderOf('/a.png')),
        text(imagePlaceholderOf('/b.png')),
        text(imagePlaceholderOf('/c.png')),
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('imageArchiveTextOf 纯函数：无正文回落指针，有正文加头指纹', () => {
    expect(imageArchiveTextOf('/a.png', null)).toBe(imagePlaceholderOf('/a.png'))
    expect(imageArchiveTextOf('/a.png', '  ')).toBe(imagePlaceholderOf('/a.png'))
    expect(imageArchiveTextOf('/a.png', ' 正文 ')).toBe('[image: /a.png — pixels dropped from context; OCR text follows]\n正文')
  })
})

// ── 持久化：data 永不落盘 ─────────────────────────────────────────────

describe('stripImageBlockData (content_blocks 落库前)', () => {
  it('剥 data 留 path+mediaType；无图块的原数组直接返回', () => {
    const blocks: ContentBlock[] = [text('看'), image('/a.png', 'image/png', 'QUJD')]
    const out = stripImageBlockData(blocks) as ContentBlock[]
    expect(out[1]).toEqual({ type: 'image', path: '/a.png', mediaType: 'image/png' })
    expect(JSON.stringify(out)).not.toContain('QUJD')
    const plain: ContentBlock[] = [text('hi')]
    expect(stripImageBlockData(plain)).toBe(plain)
    expect(stripImageBlockData(undefined)).toBeUndefined()
  })
})

// ── 气泡显示去重（图片预览 vs 同路径 [file:] chip）────────────────────

describe('stripImageFileRefs (气泡显示去重)', () => {
  const p = '/home/u/图片/a (1).png'

  it('只剥与图片块同路径的标记；其他附件引用与正文原样', () => {
    const text = `[file:/home/u/report.pdf]\n[file:${p}]\n\n这张图说了什么？`
    expect(stripImageFileRefs(text, [p])).toBe('[file:/home/u/report.pdf]\n\n这张图说了什么？')
  })

  it('同路径重复标记全剥；不在图片块里的图仍留 chip（超 MAX_TURN_IMAGES 的图不发块）', () => {
    const text = `[file:${p}]\n[file:${p}]\n[file:/tmp/not-attached.png]\n\n正文`
    expect(stripImageFileRefs(text, [p])).toBe('[file:/tmp/not-attached.png]\n\n正文')
  })

  it('整行只剩被剥标记时连行丢掉；首尾空行收敛，正文中间排版不动', () => {
    expect(stripImageFileRefs(`[file:${p}]`, [p])).toBe('')
    expect(stripImageFileRefs(`\n[file:${p}]\n\n正文\n第二行\n`, [p])).toBe('正文\n第二行')
  })

  it('没有图片块（历史会话 / vision=false 只剩文本引用）逐字返回', () => {
    const text = `[file:${p}]\n正文`
    expect(stripImageFileRefs(text, [])).toBe(text)
  })

  it('按字面匹配：正则元字符路径不需要转义', () => {
    const weird = '/tmp/a+b(c)$1^v2.png'
    const text = `[file:${weird}]\n[file:${weird}X]`
    expect(stripImageFileRefs(text, [weird])).toBe(`[file:${weird}X]`)
  })
})

// ── 拒图识别（shared/image-errors，桌面 ErrorDisplay 与扩展 ErrorCard 共用）──

describe('isImageUnsupportedError', () => {
  it('四家真实拒法全部命中', () => {
    // Anthropic：老模型不认 image content block（拒绝语义词表没收录这句，
    // 命中靠显式 400——状态码本身就是拒绝）
    expect(
      isImageUnsupportedError(
        "400 invalid_request_error: messages.0.content.0.type: Input tag 'image' found using 'type' does not match any of the expected tags",
      ),
    ).toBe(true)
    // OpenAI：image_url 只被部分模型支持
    expect(isImageUnsupportedError("Invalid value: 'image_url'. 'image_url' is only supported for vision-capable models.")).toBe(true)
    // DeepSeek 兼容端点：反序列化层直接不认这个 variant
    expect(
      isImageUnsupportedError('Failed to deserialize the JSON body into the target type: messages[0].content[1]: unknown variant `image_url`, expected `text`'),
    ).toBe(true)
    // 国内网关的中文拒法
    expect(isImageUnsupportedError('当前模型不支持图片输入')).toBe(true)
    expect(isImageUnsupportedError('HTTP 400: 该模型无法处理多模态输入')).toBe(true)
  })

  it('显式 400/422 时拒绝语义可缺省（状态码本身就是拒绝）', () => {
    expect(isImageUnsupportedError('400 Bad Request: image payload rejected')).toBe(true)
    expect(isImageUnsupportedError('422 Unprocessable Entity: image content')).toBe(true)
  })

  it('宁漏勿错：无图片指涉或无关错误不误报', () => {
    expect(isImageUnsupportedError('401 Unauthorized: invalid api key')).toBe(false)
    expect(isImageUnsupportedError('context_length_exceeded: too many tokens')).toBe(false)
    // 状态码像 400 但不点名图片 → 不引导（用户的问题不是视觉开关）
    expect(isImageUnsupportedError('400 Bad Request: request rejected')).toBe(false)
    // 点名图片但无任何拒绝语义、也无显式状态码 → 不引导
    expect(isImageUnsupportedError('image size: 1024x768')).toBe(false)
  })
})

// ── 跨进程接线契约（源码扫描） ────────────────────────────────────────

describe('image wiring contract (source scans)', () => {
  it('引擎：暂存字段 + prepareTurn 消费 + ensureImageData 接在 buildRequest 前', () => {
    const engine = read('src/renderer/src/agent/AgentEngine.ts')
    expect(engine).toContain('setTurnImages = (blocks: ImageBlock[])')
    expect(engine).toContain('stagedTurnImages')
    expect(engine).toContain('const wireMessages = await this.ensureImageData(requestMessages)')
    expect(engine).toContain('messages: wireMessages,')
    expect(engine).toContain('prepareImageForModel(b.path)')
    expect(engine).toContain('`[image unavailable: ${b.path}]`')
  })

  it('vision:false：历史图片与 tool_result 截图也在请求副本上降级（切模型后同样生效）', () => {
    const engine = read('src/renderer/src/agent/AgentEngine.ts')
    // prepareTurn 只挡当轮暂存；历史图在 ensureImageData 的发送前补齐这一站降级
    expect(engine).toContain('const visionOff = this.opts.vision === false')
    expect(engine).toContain('imagePlaceholderOf(b.path)')
    expect(engine).toContain('[screenshot omitted: vision disabled]')
    // 降级必须只落在副本上：ensureImageData 的返回是 ...m 的新包装，
    // 且不得出现 this.messages 的赋值（该函数体内）
    const body = engine.slice(engine.indexOf('private ensureImageData'), engine.indexOf('private prepareLoopRequest'))
    expect(body).not.toMatch(/this\.messages\s*=/)
    expect(body).toContain('return { ...m, contentBlocks: blocks }')
  })

  it('EXIF：摆正像素后再缩放（预处理与附件转码两条臂都按 orientation）', () => {
    const fileOps = read('src/main/services/file-ops.ts')
    // 附件副本（compressImage / compressBase64）转码即丢 EXIF，必须自摆正
    expect(fileOps).toContain('s(sourcePath).rotate().jpeg({ quality: 65 })')
    expect(fileOps).toContain('s(buffer).rotate().jpeg({ quality: 65 })')
    // 预处理：显示方向宽高 + 先 rotate 再 resize
    expect(fileOps).toContain('const orientation = meta.orientation ?? 1')
    expect(fileOps).toContain('const swaps = orientation >= 5 && orientation <= 8')
    expect(fileOps).toContain('const dispWidth = (swaps ? meta.height : meta.width) ?? 0')
    expect(fileOps).toContain('s(raw ?? sourcePath).rotate()')
    expect(fileOps.indexOf('s(raw ?? sourcePath).rotate()')).toBeLessThan(fileOps.indexOf('pipe = pipe.resize('))
    // 原字节直发只对「无需摆正」的图成立：带旋转标签的图重编码会抹掉 EXIF
    expect(fileOps).toMatch(/orientation === 1 &&\s*info\.size <= IMAGE_MODEL_MAX_BYTES/)
  })

  it('facade → session-manager：setTurnImages 过桥', () => {
    const facade = read('src/renderer/src/hooks/useConversationEngine.ts')
    expect(facade).toContain("agentSessionEngineCall(convId, 'setTurnImages', [blocks])")
    const manager = read('src/main/agent/session-manager.ts')
    expect(manager).toContain("case 'setTurnImages': engine.setTurnImages(args[0] as ImageBlock[])")
  })

  it('控制器：图片无条件铸块；vision 门在引擎 prepareTurn（主进程按会话模型物化）', () => {
    const controller = read('src/renderer/src/hooks/useChatController.ts')
    // 渲染端不判 vision：它眼里的激活模型可能不是这条会话钉住的模型
    expect(controller).not.toContain('options.vision')
    expect(controller).toContain('imageMediaTypeForPath(p)')
    const engine = read('src/renderer/src/agent/AgentEngine.ts')
    expect(engine).toContain('this.opts.vision === false')
    expect(engine).toContain('dropped ${images.length} ${where} image(s)')
    const manager = read('src/main/agent/session-manager.ts')
    // 建会话与刷新两条 options 袋都带 vision（updateOptions 整体替换，漏一处即漂移）
    expect(manager.match(/vision: profile\.vision/g)?.length).toBe(2)
    const inputArea = read('src/renderer/src/components/chat/InputArea.tsx')
    expect(inputArea).toContain('selectedFiles.filter((p) => isImageFilePath(p))')
  })

  it('vision 物化链：normalize + materialize + 设置开关 + 两 locale', () => {
    const store = read('src/main/storage/settings-store.ts')
    expect(store).toContain('vision: m.vision === false ? false : undefined')
    expect(store).toMatch(/llmHookEnabled: m\.llmHookEnabled,\s*\n\s*vision: m\.vision,/)
    const settingsUi = read('src/renderer/src/components/settings/LlmSettings.tsx')
    expect(settingsUi).toContain("t('settingsDrawer.vision')")
    expect(settingsUi).toContain('{ vision: v ? undefined : false }')
    for (const locale of ['zh', 'en'] as const) {
      const loc = read(`src/renderer/src/i18n/locales/${locale}.ts`)
      expect(loc).toMatch(/vision: /)
      expect(loc).toMatch(/visionHint:/)
    }
  })

  it('主进程：预处理服务 + IPC 三层 + main-host', () => {
    const fileOps = read('src/main/services/file-ops.ts')
    expect(fileOps).toContain('export async function svcPrepareImageForModel')
    expect(fileOps).toContain('IMAGE_MODEL_MAX_EDGE = 1568')
    expect(fileOps).toContain('IMAGE_MODEL_MAX_BYTES = 5 * 1024 * 1024')
    expect(fileOps).toContain('img-out')
    // 尺寸门先看文件头、大图流式哈希：几百 MB 的原图不得整体进堆
    expect(fileOps).toContain('await s(sourcePath).metadata()')
    expect(fileOps).toContain('async function sha1File')
    expect(fileOps).toContain('for await (const chunk of createReadStream(filePath))')
    // 阴性：metadata 之前不整份 readFile（P3 回归就是这一句被写回去）
    expect(fileOps).not.toMatch(/const raw = await readFile\(sourcePath\)\s*\n\s*const s = await getSharp/)
    const handler = read('src/main/ipc/file-ops.handler.ts')
    expect(handler).toContain('IPC_CHANNELS.UTIL_PREPARE_IMAGE_FOR_MODEL')
    const preload = read('src/preload/index.ts')
    expect(preload).toContain('prepareImageForModel')
    const mainHost = read('src/main/agent/main-host.ts')
    expect(mainHost).toContain('fileOps.svcPrepareImageForModel(sourcePath)')
  })

  it('落库与压缩：两处 save 路径都剥 data；directCut 挂 archiveStaleImages', () => {
    const db = read('src/main/storage/conversation.db.ts')
    expect(db.match(/stripImageBlockData\(/g)?.length).toBe(3) // 定义 + 两条 save 路径
    const compactor = read('src/renderer/src/agent/engine/context-compactor.ts')
    expect(compactor).toContain('const archivedImages = await this.archiveStaleImages(working)')
    expect(compactor).toContain("strategies.push('images')")
    // 占位文案与 vision:false 降级共用一条：必须带「文件还在盘上、可用 ocr」提示，
    // 只说路径的占位会被模型读成「本会话没有视觉通道」。
    expect(compactor).toContain('imageArchiveTextOf(b.path, ocrByPath.get(b.path) ?? null)')
    expect(compactor).toContain('use ocr to read it')
  })

  it('OCR 归档接线：引擎经宿主 ocrImage 取文本（缓存 + 时限），compactor 只消费注入的 reader', () => {
    const engine = read('src/renderer/src/agent/AgentEngine.ts')
    expect(engine).toContain('imageOcrText: (path) => this.imageOcrTextForArchive(path)')
    expect(engine).toContain('getHost().ocrImage(path)')
    expect(engine).toContain('IMAGE_ARCHIVE_OCR_TIMEOUT_MS')
    expect(engine).toContain('this.imageOcrCache')
    // 宿主 seam 已含 ocrImage（这两处任一漂移都要在 tsc/此处先红）
    const hostTypes = read('src/renderer/src/agent/host/types.ts')
    expect(hostTypes).toContain("'ocrImage',")
    const mainHost = read('src/main/agent/main-host.ts')
    expect(mainHost).toContain('ocrImage: (filePath, opts) => fileOps.svcOcrImage(filePath, opts)')
  })

  it('llm-requests dump：base64 折叠只落 dump 侧，确定性标记保可 diff', () => {
    const dump = read('src/main/llm/request-dump.ts')
    expect(dump).toContain('collapseImageBase64(req.body)')
    expect(dump).toContain('collapseImageBase64')
    expect(dump).toMatch(/elided/)
    expect(dump).toContain('images=')
  })

  it('UI：用户消息 image block 走 LocalImage（local-file:// 与 data: 双形态）', () => {
    const group = read('src/renderer/src/components/chat/MessageGroup.tsx')
    expect(group).toContain("block.type === 'image'")
    // 路径必须过 localFileUrl（含 #/?/% 的路径手拼 file:// 会读错文件或 403）
    expect(group).toContain('localFileUrl(img.path)')
    expect(group).not.toContain('`file://${img.path}`')
    expect(group).toContain('hasDisplayableContent')
    expect(group).toMatch(/b\.type === 'image' \|\|/)
  })

  it('拒图引导：桌面 ErrorDisplay 走 i18n 两 locale，扩展 ErrorCard 共用同一判据', () => {
    const display = read('src/renderer/src/components/chat/ErrorDisplay.tsx')
    expect(display).toContain('isImageUnsupportedError(message)')
    expect(display).toContain("t('chatView.errorDisplay.imageUnsupportedHint')")
    for (const locale of ['zh', 'en'] as const) {
      const loc = read(`src/renderer/src/i18n/locales/${locale}.ts`)
      expect(loc).toContain('imageUnsupportedHint:')
    }
    // 扩展面板没有 i18n 层，文案直写中文；判据与桌面同源（shared/image-errors）
    const blocks = read('src/extension/ui/MessageBlocks.tsx')
    expect(blocks).toContain("from '../../shared/image-errors'")
    expect(blocks).toContain('isImageUnsupportedError(message)')
    expect(blocks).toContain('className="pm-error-hint"')
    expect(read('src/extension/ui/styles.css')).toContain('.pm-error-hint {')
  })

  it('气泡去重只在显示侧：存储文本仍为图片保留 [file:]（非 vision 模型回落 ocr）', () => {
    // 桌面：用户文本块先剥同路径标记再进 FileRefChip；纯图片消息连空容器一起省
    const group = read('src/renderer/src/components/chat/MessageGroup.tsx')
    expect(group).toContain('stripImageFileRefs(textBlock.text, userImagePaths)')
    expect(group).toContain('!shownText.trim() && !msg.autoSummary')
    // 扩展面板同一语义（镜像只收 path，文本里的同路径标记同样剥掉）
    const transcript = read('src/extension/ui/Transcript.tsx')
    expect(transcript).toContain('stripImageFileRefs(text, attachments.map((b) => b.path))')
    expect(read('tsconfig.extension.json')).toContain('src/shared/image-refs.ts')
    // 构建侧一字不动：图片照旧拼进 [file:] 文本，剥的只是渲染副本
    expect(read('src/renderer/src/components/chat/InputArea.tsx')).toContain('selectedFiles.map((p) => `[file:${p}]`)')
  })

  it('预览尺寸帽（2026-11-28 三刀 user「有点大」）：调用方 style 必须能覆盖 LocalImage 默认', () => {
    // 合并顺序就是契约：默认在前、...(rest.style) 在后。首版反序把 MessageGroup
    // 传的尺寸帽全吞掉，气泡图片一律渲染到默认 50vh——「有点大」的根因。
    const localImage = read('src/renderer/src/components/chat/LocalImage.tsx')
    expect(localImage.indexOf("maxHeight: '50vh'")).toBeGreaterThan(-1)
    expect(localImage.indexOf('...(rest.style || {})')).toBeGreaterThan(localImage.indexOf("maxHeight: '50vh'"))
    // 气泡里两类图（用户附件 / tool_result 截图）统一 160/160 缩略图帽
    const group = read('src/renderer/src/components/chat/MessageGroup.tsx')
    const caps = group.match(/maxWidth: 160, maxHeight: 160/g) || []
    expect(caps.length).toBe(2)
    // 扩展面板镜像同帽（styles.css 的 .pm-user-image）
    const css = read('src/extension/ui/styles.css')
    expect(css).toContain('max-width: 160px;')
    expect(css).toContain('max-height: 160px;')
  })

  it('重发链路：原消息的图片路径一路带到 sendMessageAndPin (2026-11-29)', () => {
    // 存储文本仍带 [file:] 标记；重发若只带 text，新回合会得到一串指向
    // 「本回合并不包含」的图片指针。路径必须从气泡自己的 image block 取。
    const group = read('src/renderer/src/components/chat/MessageGroup.tsx')
    expect(group).toContain('const userImagePaths = isUser')
    expect(group).toContain('onResendUserMessage(messageText, userImagePaths.length > 0 ? userImagePaths : undefined)')
    const segment = read('src/renderer/src/components/chat/SegmentView.tsx')
    expect(segment).toContain('onResendUserMessage?: (text: string, images?: string[]) => void')
    expect(segment).toContain('onResendUserMessage={onResendUserMessage}')
    const view = read('src/renderer/src/components/layout/ChatView.tsx')
    expect(view).toContain('onResendUserMessage={handleResendUserMessage}')
    const handler = view.slice(
      view.indexOf('const handleResendUserMessage'),
      view.indexOf('// ── Windowed rendering ──'),
    )
    // 恰好一次发送，且带 images——回退成 text-only 的写法当场红
    expect(handler.match(/sendMessageAndPin\([^)]*\)/g)).toEqual(['sendMessageAndPin(text, images)'])
  })

  it('输入区把图片降级显式说出来（2026-12-01）：vision 关闭 / 超张数各有文案', () => {
    // 展示层只解释「会发生什么」；发送决策仍在引擎（gateTurnImages）。
    const inputArea = read('src/renderer/src/components/chat/InputArea.tsx')
    expect(inputArea).toContain('const attachVisionOff = activeProfileId')
    expect(inputArea).toContain('?.vision === false')
    expect(inputArea).toContain('imageAttachmentCount > MAX_TURN_IMAGES')
    expect(inputArea).toContain('data-image-attach-hint')
    expect(inputArea).toContain("t('chatView.imageVisionOffHint')")
    expect(inputArea).toContain("t('chatView.imageCapHint', { max: MAX_TURN_IMAGES })")
    for (const locale of ['zh', 'en'] as const) {
      const loc = read(`src/renderer/src/i18n/locales/${locale}.ts`)
      expect(loc).toMatch(/imageVisionOffHint:/)
      expect(loc).toMatch(/imageCapHint:.*\{\{max\}\}/)
    }
  })
})
