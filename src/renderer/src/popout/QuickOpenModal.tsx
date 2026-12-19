// ── Project-window Quick Open (⌘/Ctrl+P, P0-5) ──
// Lists workspace files through the existing findFiles channel and filters
// them with the pure fuzzy scorer (shared/preview/quick-open.ts). Selection
// opens the file in this window's preview pane (edit mode by immersive
// default). Keyboard: ↑/↓ move, Enter open, Esc close.

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Input, Modal, Spin, type InputRef } from 'antd'
import { filterQuickOpen } from '../../../shared/preview/quick-open'
import { usePreviewPaneStore } from '../stores/previewPaneStore'
import { useTranslation } from '../i18n/useTranslation'

const QUICK_OPEN_LIMIT = 50
const QUICK_OPEN_FIND_MAX = 1000

interface Props {
  open: boolean
  workspaceDir?: string
  conversationId?: string
  onClose: () => void
}

export function QuickOpenModal({ open, workspaceDir, conversationId, onClose }: Props): React.ReactElement {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [files, setFiles] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<InputRef | null>(null)

  useEffect(() => {
    if (!open || !workspaceDir) return
    let cancelled = false
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loading starts synchronously for the freshly opened palette; stale rows from another workspace must not remain clickable
    setLoading(true)
    setError(null)
    void window.electronAPI
      .findFiles({ dir: workspaceDir, type: 'f', maxDepth: 10, maxResults: QUICK_OPEN_FIND_MAX })
      .then((res) => {
        if (cancelled) return
        if (!res.ok) {
          setFiles([])
          setError(res.error || t('previewPane.quickOpenEmpty'))
        } else {
          setFiles(res.paths ?? [])
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setFiles([])
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, workspaceDir, t])

  useEffect(() => {
    if (!open) return
    inputRef.current?.focus()
  }, [open])

  const results = useMemo(
    () => (workspaceDir ? filterQuickOpen(files, query, workspaceDir, QUICK_OPEN_LIMIT) : []),
    [files, query, workspaceDir],
  )
  const safeIndex = results.length > 0 ? Math.min(index, results.length - 1) : -1

  const reset = (): void => {
    setQuery('')
    setIndex(0)
  }
  const handleClose = (): void => {
    reset()
    onClose()
  }
  const choose = (path: string): void => {
    usePreviewPaneStore.getState().openFile(conversationId ?? null, path)
    reset()
    onClose()
  }
  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (results.length > 0) setIndex((safeIndex + 1) % results.length)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (results.length > 0) setIndex((safeIndex - 1 + results.length) % results.length)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const entry = results[safeIndex]
      if (entry) choose(entry.path)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      handleClose()
    }
  }

  let body: React.ReactNode
  if (!workspaceDir) {
    body = <div className="pm-quick-open-empty">{t('previewPane.quickOpenNoWorkspace')}</div>
  } else if (loading) {
    body = (
      <div className="pm-quick-open-empty">
        <Spin size="small" />
      </div>
    )
  } else if (error) {
    body = <div className="pm-quick-open-empty" style={{ color: 'var(--pm-error)' }}>{error}</div>
  } else if (results.length === 0) {
    body = <div className="pm-quick-open-empty">{t('previewPane.quickOpenEmpty')}</div>
  } else {
    body = (
      <div className="pm-quick-open-list" role="listbox" aria-label={t('previewPane.quickOpenOpen')}>
        {results.map((entry, i) => (
          <button
            key={entry.path}
            type="button"
            role="option"
            aria-selected={i === safeIndex}
            data-quick-open-item
            className="pm-quick-open-item"
            data-on={i === safeIndex}
            onMouseEnter={() => setIndex(i)}
            onClick={() => choose(entry.path)}
          >
            <span className="pm-quick-open-name">{entry.relative.split('/').pop()}</span>
            <span className="pm-quick-open-dir">{entry.relative}</span>
          </button>
        ))}
      </div>
    )
  }

  return (
    <Modal
      open={open}
      title={t('previewPane.quickOpenOpen')}
      footer={null}
      closable={false}
      onCancel={handleClose}
      afterOpenChange={(visible) => { if (visible) inputRef.current?.focus() }}
      width={560}
      styles={{ body: { paddingTop: 8 } }}
    >
      <style>{`
.pm-quick-open-list { display: flex; flex-direction: column; max-height: 420px; overflow: auto; gap: 1px; }
.pm-quick-open-item { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; width: 100%;
  border: none; background: transparent; cursor: pointer; text-align: left; padding: 5px 8px; border-radius: 6px; }
.pm-quick-open-item[data-on='true'], .pm-quick-open-item:hover { background: var(--pm-hover); }
.pm-quick-open-name { font-size: 12px; color: var(--pm-text); font-weight: 500; }
.pm-quick-open-dir { font-size: 11px; color: var(--pm-text-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.pm-quick-open-empty { display: flex; align-items: center; justify-content: center; padding: 20px 8px; font-size: 12px; color: var(--pm-text-muted); }
`}</style>
      <div data-pm-quick-open>
        <Input
          ref={inputRef}
          autoFocus
          value={query}
          placeholder={t('previewPane.quickOpenPlaceholder')}
          aria-label={t('previewPane.quickOpenPlaceholder')}
          onChange={(e) => {
            setQuery(e.target.value)
            setIndex(0)
          }}
          onKeyDown={onKeyDown}
          allowClear
        />
        <div style={{ marginTop: 8 }}>{body}</div>
      </div>
    </Modal>
  )
}
