import React from 'react'
import { tCurrent } from '../i18n'

// ── Crash fallback ──
// The whole app (AppLayout included) sits under ONE boundary, so any render
// crash lands here. Until 2026-12-22 that was a monospace dump of the raw
// stack with a single Reload button: the stack was the headline, the user had
// no way to hand it to anyone (no copy, no pointer to the log folder), and
// nothing said whether their conversations were gone.
//
// The fallback deliberately avoids React context and antd: a crash can
// originate in the providers themselves (a context hook throwing here would
// take down the only boundary), and cssinjs/antd bring their own render
// paths. Translations therefore come from the non-React `tCurrent`, and the
// controls are plain elements styled with the theme variables (with UA-safe
// fallbacks for the frames before the variable sheet is installed).

/** Everything a bug report needs, as one block of text. */
export function crashDiagnosticText(error: Error | null, info: React.ErrorInfo | null): string {
  const lines = [
    `PulseMind renderer crash @ ${new Date().toISOString()}`,
    `UA: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown'}`,
    '',
    error?.message ?? '(no error message)',
    '',
    error?.stack ?? '(no stack)',
  ]
  if (info?.componentStack) lines.push('', 'Component stack:', info.componentStack)
  return lines.join('\n')
}

/** Copy text to the clipboard; falls back to a hidden textarea when the async
 *  Clipboard API is unavailable (a non-secure context, a policy). */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.setAttribute('readonly', '')
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      return ok
    } catch {
      return false
    }
  }
}

const BTN: React.CSSProperties = {
  padding: '7px 14px',
  borderRadius: 8,
  border: '1px solid var(--pm-border)',
  background: 'var(--pm-elevated)',
  color: 'var(--pm-text)',
  fontSize: 13,
  cursor: 'pointer',
}

function ErrorBoundaryFallback({ error, info }: { error: Error | null; info: React.ErrorInfo | null }): React.ReactElement {
  const [copied, setCopied] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  const [stackOpen, setStackOpen] = React.useState(false)
  const [logsHint, setLogsHint] = React.useState<string | null>(null)
  const diagnostic = React.useMemo(() => crashDiagnosticText(error, info), [error, info])

  const copyDiagnostics = async (): Promise<void> => {
    const ok = await copyTextToClipboard(diagnostic)
    setCopied(ok ? 'copied' : 'failed')
    if (ok) window.setTimeout(() => setCopied('idle'), 2000)
  }

  const openLogs = async (): Promise<void> => {
    // The bridge can be missing when the crash predates preload, or when the
    // window is a popout whose host is gone — every step is guarded.
    try {
      const api = (window as unknown as {
        electronAPI?: { getDataPaths?: () => Promise<{ dataDir: string }>; openFolder?: (p: string) => Promise<unknown> }
      }).electronAPI
      const paths = await api?.getDataPaths?.()
      await api?.openFolder?.(`${paths?.dataDir ?? ''}/logs`)
    } catch {
      setLogsHint(tCurrent('errorBoundary.openLogsFailed'))
    }
  }

  return (
    <div
      role="alert"
      data-pm-crash-fallback=""
      style={{
        maxWidth: 680,
        margin: '12vh auto 0',
        padding: '0 24px',
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', Roboto, 'Microsoft YaHei', sans-serif",
        color: 'var(--pm-text, #1a1a1a)',
      }}
    >
      <h2 style={{ margin: '0 0 8px', fontSize: 18, fontWeight: 600, color: 'var(--pm-text, #1a1a1a)' }}>
        {tCurrent('errorBoundary.title')}
      </h2>
      <p style={{ margin: '0 0 16px', fontSize: 14, lineHeight: 1.7, color: 'var(--pm-text-secondary, #555)' }}>
        {tCurrent('errorBoundary.hint')}
      </p>

      {/* The message is the part a user can recognise ("quota", "network");
          the stack is one click away for whoever files the report. */}
      <div
        className="pm-selectable"
        style={{
          padding: 12,
          background: 'var(--pm-error-bg, #fff2f0)',
          border: '1px solid var(--pm-error-border, #ffccc7)',
          borderRadius: 8,
          fontSize: 13,
          lineHeight: 1.6,
          color: 'var(--pm-error-bright, #a8071a)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {error?.message ?? ''}
      </div>

      {error?.stack && (
        <div style={{ margin: '8px 0 16px' }}>
          <button
            type="button"
            onClick={() => setStackOpen((v) => !v)}
            style={{ ...BTN, padding: '3px 10px', fontSize: 12, background: 'transparent', borderColor: 'transparent', color: 'var(--pm-link, #1677ff)' }}
          >
            {stackOpen ? tCurrent('errorBoundary.hideStack') : tCurrent('errorBoundary.showStack')}
          </button>
          {stackOpen && (
            <pre
              className="pm-selectable"
              style={{
                margin: '8px 0 0',
                padding: 12,
                background: 'var(--pm-fill, #f5f5f5)',
                borderRadius: 8,
                fontSize: 12,
                lineHeight: 1.5,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                color: 'var(--pm-text-secondary, #555)',
              }}
            >
              {error.stack}
            </pre>
          )}
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{ ...BTN, background: 'var(--pm-ink, #000)', borderColor: 'var(--pm-ink, #000)', color: 'var(--pm-ink-contrast, #fff)', fontWeight: 600 }}
        >
          {tCurrent('errorBoundary.reload')}
        </button>
        <button type="button" onClick={() => void copyDiagnostics()} style={BTN} data-pm-crash-copy={copied}>
          {copied === 'copied' ? tCurrent('errorBoundary.copied') : tCurrent('errorBoundary.copyDiagnostics')}
        </button>
        <button type="button" onClick={() => void openLogs()} style={BTN}>
          {tCurrent('errorBoundary.openLogs')}
        </button>
      </div>
      {copied === 'failed' && (
        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--pm-error-status, #cf1322)' }}>{tCurrent('common.copyFailed')}</div>
      )}
      {logsHint && <div style={{ marginTop: 8, fontSize: 12, color: 'var(--pm-error-status, #cf1322)' }}>{logsHint}</div>}
    </div>
  )
}

interface ErrorBoundaryProps {
  children: React.ReactNode
}

interface ErrorBoundaryState {
  hasError: boolean
  error: Error | null
  info: React.ErrorInfo | null
}

class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props)
    this.state = { hasError: false, error: null, info: null }
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    console.error('PulseMind Error:', error, errorInfo)
    this.setState({ info: errorInfo })
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return <ErrorBoundaryFallback error={this.state.error} info={this.state.info} />
    }
    return this.props.children
  }
}

export default ErrorBoundary
