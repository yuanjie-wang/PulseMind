// ── Script steering（2026-12-08 首用成功率刀 2/3：中段转向 + 回合小结）──
// script 工具 always-on 且与原子工具共存时，模型几乎从不主动选脚本——训练先
// 验（一步一工具是 RL 分布内动作）、盲写全有全无、批量化是 search 之后才暴露
// 的（开局静态提示命不中那个时刻）、省 token 的收益模型自己感知不到。
//
// 本模块只观测、只教学，绝不阻断（loop-guard 同一哲学：hint 骑在工具结果尾
// 部——那是模型必读且缓存契约最便宜的位子）：
//
//   - record()：每个计入的工具调用在结果尾部落一行。第 2 次同族调用落「转向
//     提示」（每族每回合最多一次，之后只落计数行）——它出现在模型刚发现任务
//     很批量化的一拍，比系统提示里的静态规则强一个量级。
//   - summaryNote()：回合收尾时（prepareTurn 在 reset 前调）若独立工具调用
//     达阈值，铸一段给下一回合 state block 的一次性小结——「上回合 N 次调用，
//     批量场景改用一个 script 打包」。
//
// 计入口径 = script facade 覆盖的原子面（workspace/shell/git/browser/mcp）。
// script 本身标记 scriptCalls（小结里如实报），其余（meta 工具、office/ocr/
// webfetch/page_*——facade 没有这些域）一律不计：计数只对「本可打包」的调用
// 负责，口径脏了提示就成了噪音。

export type ScriptFamily = 'workspace' | 'shell' | 'git' | 'browser' | 'mcp'

/** 同族第 2 次调用触发转向提示——第 2 次（不是第 3 次）：发现批量化的一拍
 *  越早，省下的往返越多。 */
export const STEER_FAMILY_HINT_AT = 2

/** 回合小结阈值。设得比族提示高：常规「read→edit→测试→diff」的合法流水
 *  有 4 次上下，5 以上才值得占用下一回合的 state block。 */
export const STEER_REVIEW_MIN_CALLS = 5

/** 工具名 → script facade 域。MCP 工具是动态名，由调用方经 mcpToolOwner
 *  判定后走 isMcp 参数。 */
const FAMILY_OF_TOOL: Record<string, ScriptFamily> = {
  read: 'workspace',
  write: 'workspace',
  edit: 'workspace',
  list_dir: 'workspace',
  search: 'workspace',
  find: 'workspace',
  exec: 'shell',
  exec_logs: 'shell',
  exec_kill: 'shell',
  exec_list: 'shell',
  git_status: 'git',
  git_diff: 'git',
  git_log: 'git',
  git_commit: 'git',
  git_restore: 'git',
  browser: 'browser',
}

/** 按工具的转向提示（比按族的具体——模型要的是「下一行代码长什么样」）。 */
const HINT_BY_TOOL: Record<string, string> = {
  read: "批量读取收进一个 script：agent.workspace.read 循环/Promise.all（或 agent.recipes.readAll(paths) 一次取回）",
  write: "批量写入收进一个 script：agent.workspace.write 循环",
  edit: "批量编辑收进一个 script：agent.workspace.edit 循环（同改多文件用 agent.recipes.batchReplace）",
  list_dir: "目录遍历+逐文件处理收进一个 script：agent.workspace.listDir 循环，只 return 提炼结果",
  search: "搜索后过滤/统计收进一个 script：agent.workspace.searchContent 在脚本内接 JS 过滤",
  find: "文件名批量查找收进一个 script：agent.workspace.findFiles + 循环处理",
  exec: "多条命令/轮询收进一个 script：agent.shell.exec 串行 await（长任务 background+logs，或 agent.recipes.pollUntil）",
  exec_logs: "后台任务轮询收进一个 script：agent.shell.logs + agent.sleep 循环（或 agent.recipes.pollUntil）",
  git_status: "多个 git 查询收进一个 script：agent.git.status/diff/log 一次拿全，只 return 结论",
  git_diff: "多个 git 查询收进一个 script：agent.git.status/diff/log 一次拿全，只 return 结论",
  git_log: "多个 git 查询收进一个 script：agent.git.status/diff/log 一次拿全，只 return 结论",
  browser: "多步页面操作收进一个 script：agent.browsers 在一个调用里串 await，快照只取需要的字段",
}

const HINT_BY_FAMILY: Record<ScriptFamily, string> = {
  workspace: "批量文件操作收进一个 script：agent.workspace 循环/Promise.all（配方：agent.recipes.*）",
  shell: "多条命令/轮询收进一个 script：agent.shell 串行 await（长任务 background+logs）",
  git: "多个 git 查询收进一个 script：agent.git.* 一次拿全",
  browser: "多步页面操作收进一个 script：agent.browsers 在一个调用里串 await",
  mcp: "多个 MCP 调用收进一个 script：agent.mcp.call 循环或 Promise.all（同一张授权卡覆盖）",
}

export interface SteerLine {
  /** 追加到工具结果尾部的一行；无（首个计入调用 / 不计入的工具）为 null。 */
  line: string | null
  family: ScriptFamily | null
}

export class TurnToolSteer {
  private total = 0
  private perFamily: Partial<Record<ScriptFamily, number>> = {}
  private hinted = new Set<ScriptFamily>()
  private scriptCalls = 0

  reset(): void {
    this.total = 0
    this.perFamily = {}
    this.hinted.clear()
    this.scriptCalls = 0
  }

  /** 每次工具结果落账时调一次（addToolResult，经 tool_use 块拿名字）。 */
  record(toolName: string, isMcp: boolean): SteerLine {
    if (toolName === 'script') {
      this.scriptCalls++
      return { line: null, family: null }
    }
    const family: ScriptFamily | null = isMcp ? 'mcp' : FAMILY_OF_TOOL[toolName] ?? null
    if (!family) return { line: null, family: null }
    this.total++
    const n = (this.perFamily[family] ?? 0) + 1
    this.perFamily[family] = n
    if (n >= STEER_FAMILY_HINT_AT && !this.hinted.has(family)) {
      this.hinted.add(family)
      return { line: `[tool-steer] 本回合第 ${this.total} 次工具调用 —— ${HINT_BY_TOOL[toolName] ?? HINT_BY_FAMILY[family]}`, family }
    }
    if (this.total >= 2) return { line: `[tool-steer] 本回合第 ${this.total} 次工具调用`, family }
    return { line: null, family }
  }

  /** 回合收尾铸给下一回合 state block 的小结；未达阈值返回 null。
   *  调用方（prepareTurn）在 reset **之前**调——计数还热着。 */
  summaryNote(): string | null {
    if (this.total < STEER_REVIEW_MIN_CALLS) return null
    const parts = (Object.entries(this.perFamily) as Array<[ScriptFamily, number]>).map(([f, n]) => `${f} ${n}`).join(' / ')
    const script = this.scriptCalls > 0 ? `；script 已用 ${this.scriptCalls} 次` : ''
    return `## Tool Batching\n- 上一回合发了 ${this.total} 次独立工具调用（${parts}${script}）。下回合遇到批量读写/多命令编排/多查询聚合，优先收进一个 script 调用：串行 await、独立调用 Promise.all、中间数据留在脚本里，只 return 提炼结果（空 code 自检看能力清单；agent.help('domain.method') 查签名；agent.recipes.* 是常用编排的填参形态）。`
  }
}
