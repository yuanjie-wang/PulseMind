// ── 任务终端面板（2027-01-02 刀四）──
// 工作区底部的一条命令运行面：输入任意命令或点 package.json 的脚本 chip，
// 走既有 renderer 终端 IPC（主进程原生确认门保持不绕过），输出流式落进
// 主题化面板。不是 PTY：一次运行一条命令，支持停止 / 清空 / 历史 ↑↓。

import React, { useEffect, useRef, useState } from 'react'
import { Button, Input, Tooltip } from 'antd'
import { ClearOutlined, CodeOutlined, DownOutlined, PlayCircleOutlined, StopOutlined, UpOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import {
  TASK_HISTORY_STORAGE_KEY,
  TASK_PANEL_OPEN_STORAGE_KEY,
  appendTaskOutput,
  joinWorkspacePath,
  parsePackageScripts,
  parseTaskHistory,
  pushTaskHistory,
  startTaskCommand,
  type PackageScript,
  type TaskBridge,
  type TaskExitInfo,
  type TaskOutputLine,
  type TaskRunHandle,
} from './task-console'

type TaskStatus = 'idle' | 'running' | 'done' | 'failed' | 'cancelled' | 'error'

const MONO_FONT = "'SF Mono', 'Menlo', 'Consolas', monospace"

function readPanelOpen(): boolean {
  try {
    return localStorage.getItem(TASK_PANEL_OPEN_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function readHistory(): string[] {
  try {
    return parseTaskHistory(localStorage.getItem(TASK_HISTORY_STORAGE_KEY))
  } catch {
    return []
  }
}

interface TaskPanelProps {
  workspaceDir: string
}

export function TaskPanel({ workspaceDir }: TaskPanelProps): React.ReactElement {
  const { t } = useTranslation()
  const [open, setOpen] = useState(readPanelOpen)
  // Scope the script list to its workspaceDir: switching workspaces renders []
  // immediately without a synchronous setState in the effect body.
  const [scriptState, setScriptState] = useState<{ dir: string; scripts: PackageScript[] }>({
    dir: workspaceDir,
    scripts: [],
  })
  const scripts = scriptState.dir === workspaceDir ? scriptState.scripts : []
  const [command, setCommand] = useState('')
  const [history, setHistory] = useState<string[]>(readHistory)
  const [lines, setLines] = useState<TaskOutputLine[]>([])
  const [status, setStatus] = useState<TaskStatus>('idle')
  const [exitInfo, setExitInfo] = useState<TaskExitInfo | null>(null)
  const handleRef = useRef<TaskRunHandle | null>(null)
  const sawErrorRef = useRef(false)
  const historyCursorRef = useRef(-1)
  const outputRef = useRef<HTMLPreElement | null>(null)

  useEffect(() => {
    let cancelled = false
    const api = window.electronAPI
    if (!api || typeof api.readFile !== 'function') return
    void api
      .readFile(joinWorkspacePath(workspaceDir, 'package.json'))
      .then((raw) => {
        if (!cancelled) setScriptState({ dir: workspaceDir, scripts: parsePackageScripts(raw) })
      })
      .catch(() => {
        if (!cancelled) setScriptState({ dir: workspaceDir, scripts: [] })
      })
    return () => {
      cancelled = true
    }
  }, [workspaceDir])

  // Leaving the workspace (or unmounting) stops the run and unsubscribes: an
  // invisible command with no panel would otherwise keep an orphan alive.
  useEffect(() => {
    return () => {
      const handle = handleRef.current
      handleRef.current = null
      if (handle) {
        void handle.stop()
        handle.dispose()
      }
    }
  }, [workspaceDir])

  useEffect(() => {
    const el = outputRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines, status])

  const toggleOpen = (): void => {
    setOpen((prev) => {
      const next = !prev
      try {
        localStorage.setItem(TASK_PANEL_OPEN_STORAGE_KEY, next ? '1' : '0')
      } catch {
        /* storage unavailable */
      }
      return next
    })
  }

  const stopActive = (): void => {
    const active = handleRef.current
    if (!active) return
    void active.stop()
  }

  const runCommand = (raw?: string): void => {
    const cmd = (raw ?? command).trim()
    if (!cmd || status === 'running') return
    const previous = handleRef.current
    if (previous) {
      void previous.stop()
      previous.dispose()
      handleRef.current = null
    }
    setOpen(true)
    try {
      localStorage.setItem(TASK_PANEL_OPEN_STORAGE_KEY, '1')
    } catch {
      /* storage unavailable */
    }
    setLines([])
    setExitInfo(null)
    sawErrorRef.current = false
    setStatus('running')
    const nextHistory = pushTaskHistory(history, cmd)
    setHistory(nextHistory)
    historyCursorRef.current = -1
    try {
      localStorage.setItem(TASK_HISTORY_STORAGE_KEY, JSON.stringify(nextHistory))
    } catch {
      /* storage unavailable */
    }
    const bridge = window.electronAPI as unknown as TaskBridge
    const handle = startTaskCommand(bridge, {
      command: cmd,
      cwd: workspaceDir,
      onEvent: (event) => {
        if (event.type === 'output') {
          setLines((prev) => appendTaskOutput(prev, event.stream, event.data))
        } else if (event.type === 'error') {
          sawErrorRef.current = true
          setStatus('error')
          setLines((prev) => appendTaskOutput(prev, 'system', `[error] ${event.message}\n`))
        } else if (event.type === 'exit') {
          setExitInfo({ code: event.code, signal: event.signal, stopped: event.stopped })
          setStatus(
            sawErrorRef.current
              ? 'error'
              : event.stopped
                ? 'cancelled'
                : event.code === 0
                  ? 'done'
                  : 'failed',
          )
          const active = handleRef.current
          if (active) active.dispose()
          handleRef.current = null
        }
      },
    })
    handleRef.current = handle
  }

  const moveHistory = (delta: 1 | -1): void => {
    if (history.length === 0) return
    const cur = historyCursorRef.current
    const next = delta === 1 ? (cur < 0 ? 0 : Math.min(cur + 1, history.length - 1)) : cur - 1
    if (next < 0) {
      historyCursorRef.current = -1
      setCommand('')
    } else {
      historyCursorRef.current = next
      setCommand(history[next])
    }
  }

  const running = status === 'running'
  const statusText = (): string => {
    if (status === 'running') return t('taskPanel.running')
    if (status === 'done') return t('taskPanel.done')
    if (status === 'cancelled') return t('taskPanel.cancelled')
    if (status === 'error') return t('taskPanel.error')
    if (status === 'failed') {
      return exitInfo?.code != null
        ? t('taskPanel.failedCode', { code: String(exitInfo.code) })
        : t('taskPanel.failed')
    }
    return ''
  }

  return (
    <div
      data-pm-task-panel
      data-open={open ? 'true' : 'false'}
      style={{
        flexShrink: 0,
        display: 'flex',
        flexDirection: 'column',
        height: open ? 220 : 28,
        borderTop: '1px solid var(--pm-separator-faint)',
        background: 'var(--pm-bg)',
        minHeight: 0,
      }}
    >
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={t('taskPanel.title')}
        data-pm-task-toggle
        onClick={toggleOpen}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            toggleOpen()
          }
        }}
        style={{
          height: 28,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '0 10px',
          cursor: 'pointer',
          color: 'var(--pm-text-quiet)',
          fontSize: 12,
          userSelect: 'none',
        }}
      >
        <CodeOutlined style={{ fontSize: 12 }} />
        <span style={{ color: 'var(--pm-text-strong)', fontWeight: 500 }}>{t('taskPanel.title')}</span>
        <span data-pm-task-status style={{ color: 'var(--pm-text-muted)' }}>
          {statusText()}
        </span>
        <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center' }}>
          {open ? <DownOutlined style={{ fontSize: 11 }} /> : <UpOutlined style={{ fontSize: 11 }} />}
        </span>
      </div>

      {open && (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {scripts.length > 0 && (
            <div
              data-pm-task-scripts
              style={{ display: 'flex', flexWrap: 'wrap', gap: 6, padding: '0 10px 6px', flexShrink: 0 }}
            >
              {scripts.map((script) => (
                <Button
                  key={script.name}
                  size="small"
                  data-pm-task-script={script.name}
                  disabled={running}
                  title={`${script.name}: ${script.command}`}
                  icon={<PlayCircleOutlined />}
                  onClick={() => runCommand(script.command)}
                >
                  {script.name}
                </Button>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '0 10px 6px', flexShrink: 0 }}>
            <Input
              size="small"
              data-pm-task-input
              value={command}
              placeholder={t('taskPanel.placeholder')}
              aria-label={t('taskPanel.placeholder')}
              style={{ flex: 1, fontFamily: MONO_FONT, fontSize: 12 }}
              onChange={(e) => {
                historyCursorRef.current = -1
                setCommand(e.target.value)
              }}
              onPressEnter={() => runCommand()}
              onKeyDown={(e) => {
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  moveHistory(1)
                } else if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  moveHistory(-1)
                }
              }}
            />
            <Tooltip title={t('taskPanel.runHint')}>
              <Button
                size="small"
                type="primary"
                data-pm-task-run
                icon={<PlayCircleOutlined />}
                disabled={running || command.trim().length === 0}
                onClick={() => runCommand()}
              >
                {t('taskPanel.run')}
              </Button>
            </Tooltip>
            <Button
              size="small"
              danger
              data-pm-task-stop
              icon={<StopOutlined />}
              disabled={!running}
              onClick={stopActive}
            >
              {t('taskPanel.stop')}
            </Button>
            <Button
              size="small"
              data-pm-task-clear
              icon={<ClearOutlined />}
              disabled={lines.length === 0 && status === 'idle'}
              onClick={() => {
                setLines([])
                setStatus('idle')
                setExitInfo(null)
              }}
            >
              {t('taskPanel.clear')}
            </Button>
          </div>

          <pre
            ref={outputRef}
            data-pm-task-output
            style={{
              flex: 1,
              minHeight: 0,
              margin: 0,
              padding: '6px 10px 8px',
              overflow: 'auto',
              fontFamily: MONO_FONT,
              fontSize: 12,
              lineHeight: 1.5,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              background: 'var(--pm-preview-code-bg)',
              color: 'var(--pm-text-strong)',
            }}
          >
            {lines.length === 0 ? (
              <span style={{ color: 'var(--pm-text-muted)' }}>{t('taskPanel.empty')}</span>
            ) : (
              lines.map((line, index) => (
                <span
                  key={index}
                  data-pm-task-stream={line.stream}
                  style={{
                    color:
                      line.stream === 'stderr'
                        ? 'var(--pm-error)'
                        : line.stream === 'system'
                          ? 'var(--pm-text-muted)'
                          : undefined,
                  }}
                >
                  {line.text}
                </span>
              ))
            )}
          </pre>
        </div>
      )}
    </div>
  )
}

export default TaskPanel
