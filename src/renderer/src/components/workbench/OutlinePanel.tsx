// ── 符号大纲面板（2026-12-31 第一刀）──
//
// 沉浸左卡第三面板（文件 | 搜索 | 符号）：当前预览文件的符号大纲 + 每符号
// 「查引用」。数据链：window.electronAPI.codeIndexOutline（主进程 @lezer 现解析，
// 大纲永远新鲜）+ codeIndexEnsure（开面板时顺带触发项目索引构建——跳转/引用
// 依赖它）+ codeIndexReferences（rg 候选 + 角色过滤）。
//
// 模板 = SearchPanel（同款整卡形态、防抖、诚实截断话术、点击 reveal 到行）。
// 行点击 → openInPreviewPane(path, {mode:'line'})——跳转管线复用，零新导航机制。

import React, { useEffect, useState } from 'react'
import { Spin, Tooltip } from 'antd'
import { ArrowLeftOutlined } from '@ant-design/icons'
import { openInPreviewPane, usePreviewPaneStore, previewTabKey, workspaceRootForPath } from '../../stores/previewPaneStore'
import { useTranslation } from '../../i18n/useTranslation'
import type { OutlineNode, OutlineResult, ReferencesResult } from '../../../../shared/types/code-index'

const OUTLINE_DEBOUNCE_MS = 250
const STATUS_POLL_MS = 1000

interface Props {
  workspaceDir: string
}

interface OutlineGen {
  result: OutlineResult | null
  error: string | null
}

const OUTLINE_CSS = `
.pm-outline-row { display: flex; align-items: center; gap: 6px; width: 100%; text-align: left;
  border: none; background: transparent; cursor: pointer; padding: 3px 8px; border-radius: 6px; }
.pm-outline-row:hover { background: var(--pm-hover); }
.pm-outline-kind { flex: none; font-size: 11px; line-height: 14px; padding: 0 5px; border-radius: 4px;
  background: var(--pm-tile-soft); color: var(--pm-text-faint); }
.pm-outline-name { font-size: 11px; color: var(--pm-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-outline-sig { font-size: 11px; color: var(--pm-text-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.pm-outline-line { flex: none; font-family: Menlo, Consolas, monospace; font-size: 11px; color: var(--pm-text-faint); }
.pm-outline-refs-btn { flex: none; border: none; background: transparent; cursor: pointer; padding: 1px 5px;
  border-radius: 4px; font-size: 11px; color: var(--pm-text-faint); }
.pm-outline-refs-btn:hover { background: var(--pm-tile-soft); color: var(--pm-link); }
.pm-outline-back { display: flex; align-items: center; gap: 4px; border: none; background: transparent;
  cursor: pointer; padding: 3px 6px; border-radius: 6px; font-size: 11px; color: var(--pm-text-muted); }
.pm-outline-back:hover { background: var(--pm-hover); color: var(--pm-text); }
.pm-outline-ref-path { font-size: 11px; font-weight: 600; color: var(--pm-text-muted);
  padding: 6px 8px 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-outline-ref-row { display: block; width: 100%; text-align: left; border: none; background: transparent;
  cursor: pointer; padding: 3px 8px 3px 14px; border-radius: 6px; }
.pm-outline-ref-row:hover { background: var(--pm-hover); }
.pm-outline-ref-text { display: block; font-size: 11px; line-height: 1.5; color: var(--pm-text-muted);
  font-family: Menlo, Consolas, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-outline-ref-meta { font-size: 11px; color: var(--pm-text-faint); }
`

function kindLabel(t: (key: string, params?: Record<string, string | number>) => string, kind: string): string {
  try {
    return t(`outline.kind.${kind}`)
  } catch {
    return kind
  }
}

function OutlineBody({ workspaceDir }: Props): React.ReactElement {
  const { t } = useTranslation()
  const activeConversationId = usePreviewPaneStore((s) => s.activeConversationId)
  const convKey = previewTabKey(activeConversationId)
  const activePath = usePreviewPaneStore((s) => s.activeByConversation[convKey] ?? null)
  // Multi-workspace: a file in an additional workspace resolves under THAT
  // root's code index, not the active workspace's.
  const codeIndexRoot = (activePath ? workspaceRootForPath(activePath) : null) ?? workspaceDir
  const [gen, setGen] = useState<OutlineGen>({ result: null, error: null })
  const [indexState, setIndexState] = useState<string | null>(null)
  const [refsView, setRefsView] = useState<{ word: string; result: ReferencesResult | null; loading: boolean; error: string | null } | null>(null)

  // 开面板/换项目：顺带 ensure 项目索引（跳转与引用查询依赖），限时 8s，
  // 未完成则状态条进入轮询直到 ready。
  useEffect(() => {
    if (!workspaceDir) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const poll = (): void => {
      void window.electronAPI
        .codeIndexStatus(workspaceDir)
        .then((st) => {
          if (cancelled) return
          setIndexState(st.state)
          if (st.state === 'scanning') timer = setTimeout(poll, STATUS_POLL_MS)
        })
        .catch(() => {
          /* 状态查询失败不吵用户 */
        })
    }
    void window.electronAPI
      .codeIndexEnsure(workspaceDir)
      .then((st) => {
        if (cancelled) return
        setIndexState(st.state)
        if (st.state === 'scanning') timer = setTimeout(poll, STATUS_POLL_MS)
      })
      .catch(() => {
        /* 同上 */
      })
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [workspaceDir])

  // 当前文件切换：防抖拉大纲；切文件退出引用视图
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 文件切换必须同步清掉上一个文件的视图状态：旧文件的引用结果在新文件名下多挂一拍比一次额外渲染更糟（SearchPanel busy 翻转、PreviewContent load() 同款豁免）
    setRefsView(null)
    if (!codeIndexRoot || !activePath) {
      setGen({ result: null, error: null })
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void window.electronAPI
        .codeIndexOutline(codeIndexRoot, activePath)
        .then((res) => {
          if (!cancelled) setGen({ result: res, error: null })
        })
        .catch((err: unknown) => {
          if (!cancelled) setGen({ result: null, error: err instanceof Error ? err.message : String(err) })
        })
    }, OUTLINE_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [codeIndexRoot, activePath])

  const requestRefs = (node: OutlineNode): void => {
    if (!codeIndexRoot || !activePath) return
    setRefsView({ word: node.name, result: null, loading: true, error: null })
    void window.electronAPI
      .codeIndexReferences(codeIndexRoot, activePath, node.line, node.col)
      .then((res) => {
        setRefsView({ word: node.name, result: res, loading: false, error: null })
      })
      .catch((err: unknown) => {
        setRefsView({ word: node.name, result: null, loading: false, error: err instanceof Error ? err.message : String(err) })
      })
  }

  const relPath = (p: string): string =>
    workspaceDir && p.startsWith(workspaceDir + '/') ? p.slice(workspaceDir.length + 1) : p

  // containerId → 缩进深度（链路走 id→node 映射；提取序 = 文档序，父必先于子）
  const nodeById = new Map<number, OutlineNode>()
  for (const n of gen.result?.nodes ?? []) nodeById.set(n.id, n)
  const depthOf = (n: OutlineNode): number => {
    let depth = 0
    let cur = n.containerId
    const guard = new Set<number>()
    while (cur > 0 && nodeById.has(cur) && !guard.has(cur)) {
      guard.add(cur)
      depth++
      cur = nodeById.get(cur)!.containerId
      if (depth > 20) break
    }
    return depth
  }

  if (!activePath) {
    return (
      <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, fontSize: 12, color: 'var(--pm-text-muted)' }}>
        {t('outline.noFile')}
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <style>{OUTLINE_CSS}</style>
      <div
        style={{
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '4px 8px',
          borderBottom: '1px solid var(--pm-separator-faint)',
          minHeight: 28,
        }}
      >
        {refsView ? (
          <>
            <button type="button" className="pm-outline-back" onClick={() => setRefsView(null)}>
              <ArrowLeftOutlined style={{ fontSize: 11 }} />
              {t('outline.backToOutline')}
            </button>
            <span style={{ fontSize: 11, color: 'var(--pm-text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {t('outline.refsTitle', { word: refsView.word })}
            </span>
          </>
        ) : (
          <>
            <span
              style={{ fontSize: 11, color: 'var(--pm-text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }}
              title={relPath(activePath)}
            >
              {relPath(activePath)}
            </span>
            {indexState === 'scanning' && (
              <span style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, fontSize: 11, color: 'var(--pm-text-faint)' }}>
                <Spin size="small" /> {t('outline.indexing')}
              </span>
            )}
          </>
        )}
      </div>
      <div className="auto-hide-scroll" style={{ overflow: 'auto', minHeight: 0, padding: '4px 4px', fontSize: 11 }}>
        {refsView ? (
          refsView.loading ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px', color: 'var(--pm-text-muted)' }}>
              <Spin size="small" /> {t('outline.refsLoading')}
            </div>
          ) : refsView.error ? (
            <div style={{ color: 'var(--pm-error)', padding: '4px 8px', whiteSpace: 'pre-wrap' }}>{refsView.error}</div>
          ) : !refsView.result || refsView.result.total === 0 ? (
            <div style={{ color: 'var(--pm-text-muted)', padding: '4px 8px' }}>
              {refsView.result && refsView.result.rawTotal > 0
                ? t('outline.refsOnlyNoise', { raw: refsView.result.rawTotal })
                : t('outline.refsEmpty', { word: refsView.word })}
            </div>
          ) : (
            <>
              <div style={{ color: 'var(--pm-text-faint)', padding: '2px 8px' }}>
                {t('outline.refsCount', { count: refsView.result.total })}
                {refsView.result.skippedFiles > 0 ? ` · ${t('outline.refsSkipped', { count: refsView.result.skippedFiles })}` : ''}
              </div>
              {refsView.result.groups.map((g) => (
                <div key={g.path}>
                  <div className="pm-outline-ref-path" title={g.path}>
                    {relPath(g.path)}
                  </div>
                  {g.hits.map((h, i) => (
                    <button
                      key={`${h.line}:${i}`}
                      type="button"
                      className="pm-outline-ref-row"
                      onClick={() => openInPreviewPane(g.path, { mode: 'line', line: h.line })}
                    >
                      <span className="pm-outline-ref-text">
                        <span className="pm-outline-ref-meta">{`:${h.line} `}</span>
                        {h.text}
                      </span>
                    </button>
                  ))}
                </div>
              ))}
            </>
          )
        ) : gen.error ? (
          <div style={{ color: 'var(--pm-error)', padding: '4px 8px', whiteSpace: 'pre-wrap' }}>{gen.error}</div>
        ) : gen.result && gen.result.lang === null ? (
          <div style={{ color: 'var(--pm-text-muted)', padding: '4px 8px' }}>{t('outline.unsupported')}</div>
        ) : !gen.result || gen.result.nodes.length === 0 ? (
          <div style={{ color: 'var(--pm-text-muted)', padding: '4px 8px' }}>{t('outline.empty')}</div>
        ) : (
          gen.result.nodes.map((n) => (
            <div key={n.id} style={{ display: 'flex', alignItems: 'center', paddingLeft: 4 + depthOf(n) * 12, minWidth: 0 }}>
              <button
                type="button"
                className="pm-outline-row"
                title={n.signature ?? n.name}
                onClick={() => openInPreviewPane(activePath, { mode: 'line', line: n.line })}
                style={{ flex: 1, minWidth: 0 }}
              >
                <span className="pm-outline-kind">{kindLabel(t, n.kind)}</span>
                <span className="pm-outline-name">{n.name}</span>
                <span className="pm-outline-line">{`:${n.line}`}</span>
              </button>
              <Tooltip title={t('outline.findRefs')}>
                <button type="button" className="pm-outline-refs-btn" aria-label={t('outline.findRefs')} onClick={() => requestRefs(n)}>
                  {t('outline.findRefsShort')}
                </button>
              </Tooltip>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

export function OutlinePanel({ workspaceDir }: Props): React.ReactElement {
  return (
    <div
      data-pm-outline-panel
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        background: 'var(--pm-bg)',
      }}
    >
      <OutlineBody key={workspaceDir} workspaceDir={workspaceDir} />
    </div>
  )
}
