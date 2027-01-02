// ── code_index 聚合桶折叠（2027-01-02 Netty 反馈刀）──
//
// group_by=dir 在大型项目容易产出几十个桶（Netty 反馈 29 个）。桶数超过上限时
// 保留命中数 top N，其余合并成一行 `(other K buckets)`；纯函数，service 与单测
// 共用同一份折叠规则。

import type { CodeGraphGroup } from '../../shared/types/code-graph'

export const GRAPH_GROUP_MAX_BUCKETS = 10

export interface FoldedGroups {
  groups: CodeGraphGroup[]
  /** 被折进合并桶的原桶数（未折叠时为 0） */
  folded: number
}

/** 桶已按 count 降序（同数按 key）排好；超过 max 时 top max + 其余合并。 */
export function foldGroupBuckets(groups: CodeGraphGroup[], max = GRAPH_GROUP_MAX_BUCKETS): FoldedGroups {
  if (groups.length <= max) return { groups, folded: 0 }
  const kept = groups.slice(0, max)
  const rest = groups.slice(max)
  const merged: CodeGraphGroup = {
    key: `(other ${rest.length} bucket${rest.length === 1 ? '' : 's'})`,
    count: rest.reduce((n, g) => n + g.count, 0),
    files: rest.reduce((n, g) => n + g.files, 0),
    unresolved: rest.reduce((n, g) => n + g.unresolved, 0),
    sample: rest[0]?.sample ?? '',
  }
  return { groups: [...kept, merged], folded: rest.length }
}
