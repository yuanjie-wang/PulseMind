import React, { type ReactNode, useState, useEffect } from 'react'
import { Dropdown, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import { XMarkdown } from '@ant-design/x-markdown'
import { CodeBlock } from './CodeBlock'
import { LocalImage, IMAGE_EXTS, getExt } from './LocalImage'
import { MARKDOWN_TASK_LIST_COMPONENTS } from './MarkdownTaskList'
import { useLatexConfig } from './lazy-latex'
import { stringToHue } from '../../../../shared/hash-color'
import { normalizePathInput } from '../../../../shared/path-input'
import { openInPreviewPane } from '../../stores/previewPaneStore'
import { PRESS_ROW_CLASS } from '../common/press'
import { useTranslation } from '../../i18n/useTranslation'
import { notifyFailure } from '../../utils/notify'

// Match [file:/path/to/file] or [folder:/path/to/folder], optionally with |timestamp
const FILE_REF_RE = /\[(file|folder):([^\]]+?)(?:\|([^\]]*))?\]/g

// Match markdown image syntax with file:// protocol: ![](file:///path) or ![](file://path)
const MD_IMAGE_FILE_RE = /!\[[^\]]*\]\(file:\/{1,3}([^)]+)\)/g

// Match markdown file links: [text](file:///path) or [text](file://path)
const MD_FILE_LINK_RE = /(?<!!)\[([^\]]*?)\]\(file:\/{1,3}([^)]+)\)/g

// Match markdown http/https links: [text](http://...) or [text](https://...)
const MD_HTTP_LINK_RE = /(?<!!)\[([^\]]*?)\]\((https?:\/\/[^)]+)\)/g

function getBaseName(path: string): string {
  return path.replace(/^.*[/\\]/, '') || path
}

function getFileExtension(path: string): string {
  // Cross-platform: find last segment after / or \
  const sep = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const basename = sep >= 0 ? path.slice(sep + 1) : path
  const dot = basename.lastIndexOf('.')
  return dot > 0 ? basename.slice(dot + 1).toLowerCase() : ''
}

/** Hash first 2 chars of extension → hue in [0, 360). */
function extToHue(ext: string): number {
  return stringToHue(ext.slice(0, 2))
}

/** The chip's watermark letter: the extension's hue, muted. Lightness and alpha
 *  ride the sheet (`--pm-chip-letter-*`) so the same hue reads as a watermark on
 *  white and on a dark card; the hue itself is data and stays here. */
function extToColor(ext: string): string {
  return `hsla(${extToHue(ext)}, 30%, var(--pm-chip-letter-l), var(--pm-chip-letter-a))`
}

/** The chip's paper, tinted by the extension's hue: white → the hue at 95% in
 *  light, the card grey → the hue at 16% in dark. Only the hue and the two
 *  saturations live here — everything a mode flip moves is in the sheet, which
 *  is why neither chip needs to subscribe to the mode. */
function chipGradients(hue: number): { bg: string; hover: string } {
  return {
    bg: `linear-gradient(to right, var(--pm-chip-from), hsl(${hue}, 30%, var(--pm-chip-tint-l)))`,
    hover: `linear-gradient(to right, var(--pm-chip-from-hover), hsl(${hue}, 25%, var(--pm-chip-tint-l-hover)))`,
  }
}

function openInOs(path: string): void {
  window.electronAPI.openFolder(path).catch(() => {
    // Fallback: ignore silently — file may not exist
  })
}

function openUrl(url: string): void {
  window.electronAPI.openExternal(url).catch(() => {})
}

function getDomain(url: string): string {
  try {
    const u = new URL(url)
    return u.hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

// ── Pre-process: replace [file:...] / [folder:...] with <file-chip> HTML tags ──

/** Strip backticks / ** / * that wrap [file:...] or [folder:...] */
function unwrapRef(text: string): string {
  return text.replace(/(?:`+|_{0,2}\*{1,2})?(\[(?:file|folder):[^\]]+\])(?:`+|_{0,2}\*{1,2})?/g, '$1')
}

/** Exported for the preview pane's markdown renderer — same chip pipeline. */
export function preprocessText(text: string): string {  const unwrapped = unwrapRef(text)

  // Step 1: convert ![](file://path) → <local-image> (images) or [file:path] (files)
  const withFileRefs = unwrapped.replace(MD_IMAGE_FILE_RE, (...args) => {
    const rawPath = args[1].trim()
    const ext = getExt(rawPath)
    const path = rawPath.startsWith('/') || /^[A-Za-z]:[/\\]/.test(rawPath) ? rawPath : `/${rawPath}`
    if (ext && IMAGE_EXTS.has(ext)) {
      // Use custom <local-image> tag to bypass markdown parser's file:// filtering
      return `<local-image data-path="local-file://${path}"></local-image>`
    }
    return `[file:${path}]`
  })

  // Step 1.5: [text](file:///path) → file/folder chip (always, including images)
  const withMdLinks = withFileRefs.replace(MD_FILE_LINK_RE, (...args) => {
    const rawPath = args[2].trim()
    const path = rawPath.startsWith('/') || /^[A-Za-z]:[/\\]/.test(rawPath) ? rawPath : `/${rawPath}`
    const isFolder = !getFileExtension(path)
    return `[${isFolder ? 'folder' : 'file'}:${path}]`
  })

  // Step 1.6: [text](http(s)://url) → <web-chip> (WebChip for http/https links)
  const withWebLinks = withMdLinks.replace(MD_HTTP_LINK_RE, (...args) => {
    const label = args[1].trim()
    const url = args[2]
    const domain = getDomain(url)
    const labelAttr = label.replace(/"/g, '&quot;')
    const urlAttr = url.replace(/"/g, '&quot;')
    return `<web-chip data-url="${urlAttr}" data-domain="${domain}" data-label="${labelAttr}">${labelAttr}</web-chip>`
  })

  // Step 2: existing [file:...] / [folder:...] → <file-chip> HTML
  return withWebLinks.replace(FILE_REF_RE, (...args) => {
    const type = args[1]
    // A chip is a handle on a REAL file: its path is what `getFileStat` below
    // and `openFolder` on click will read. Transcripts written before the UOS
    // fix (2026-11-10) stored the file manager's `file:/home/…` URI verbatim as
    // `[file:file:/home/…]`, and a raw `file:` string is not absolute, so both
    // consumers joined it onto the workspace and got ENOENT. Stripping here is
    // render-side only — nothing is rewritten on disk.
    const path = normalizePathInput(args[2])
    const time = args[3]
    const name = getBaseName(path)
    const nameAttr = name.replace(/"/g, '&quot;')
    const pathAttr = path.replace(/"/g, '&quot;')
    const ext = type === 'file' ? getFileExtension(path) : 'folder'
    const letter = type === 'file' && ext ? ext[0].toUpperCase() : 'F'
    const timeAttr = time ? ` data-time="${time}"` : ''
    return `<file-chip data-type="${type}" data-path="${pathAttr}" data-ext="${ext}" data-letter="${letter}"${timeAttr}>${nameAttr}</file-chip>`
  })
}

// ── React component for <file-chip> ──────────────────────────────────

export function FileChipComponent(attrs: Record<string, any>): React.ReactElement {
  const path = (attrs.dataPath || attrs['data-path'] || '') as string
  const ext = (attrs.dataExt || attrs['data-ext'] || '') as string
  const letter = (attrs.dataLetter || attrs['data-letter'] || 'F') as string
  const dataType = (attrs.dataType || attrs['data-type'] || 'file') as string
  const dataTime = (attrs.dataTime || attrs['data-time']) as string | undefined
  const [birthtime, setBirthtime] = useState<string | null>(null)

  // Fetch file birthtime
  useEffect(() => {
    if (!path) return
    window.electronAPI.getFileStat(path).then(stat => {
      if (stat?.birthtime) {
        const d = new Date(stat.birthtime)
        const t = d.toLocaleString(undefined, {
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit'
        })
        setBirthtime(t)
      }
    }).catch(() => {})
  }, [path])

  const letterColor = extToColor(ext)
  const { bg: bgGradient, hover: hoverBgGradient } = chipGradients(extToHue(ext))
  const name = getBaseName(path)
  const timeText = birthtime || dataTime
  const { t } = useTranslation()

  // ── 右键菜单（2026-12-16 P0 右键四刀）：chip 是聊天里所有路径的第一入口，
  // 右键把「打开/定位/复制路径」带到鼠标处。打开与单击同语义（file→预览
  // pane，folder→系统文件管理器）；reveal/copyPath 的措辞与文件页签右键同源
  // （previewPane.* 两键），同一动作全 app 一句话。revealItem 主进程有 stat
  // 门，文件已被删会 throw——toast 要看得见（2026-12-12 纪律）。
  const chipMenu: MenuProps = {
    items: [
      {
        key: 'open',
        label: t('fileChip.open'),
        onClick: () => {
          if (dataType === 'folder') openInOs(path)
          else openInPreviewPane(path)
        }
      },
      { type: 'divider' },
      {
        key: 'reveal',
        label: t('previewPane.openFileLocation'),
        onClick: () => {
          window.electronAPI.revealItem(path).catch((err: unknown) => {
            notifyFailure('chip.reveal', err, t('previewPane.openInOsFailed'))
          })
        }
      },
      {
        key: 'copyPath',
        label: t('previewPane.copyPath'),
        onClick: () => {
          navigator.clipboard.writeText(path).catch((err: unknown) => {
            notifyFailure('chip.copyPath', err, t('common.copyFailed'))
          })
        }
      }
    ]
  }

  return (
    <Dropdown menu={chipMenu} trigger={['contextMenu']}>
    <Tooltip title={path}>
      <span
        className={PRESS_ROW_CLASS}
        // chip 菜单自己开：气泡上也挂了右键菜单，不截断传播会双开（rc-trigger
        // 只 preventDefault 不 stopPropagation，见气泡侧注释）。
        onContextMenu={(e) => e.stopPropagation()}
        onClick={() => {
          // Files open the in-app preview pane (PLAN-preview-pane); folders
          // still go to the system file manager.
          if (dataType === 'folder') openInOs(path)
          else openInPreviewPane(path)
        }}
        style={{
          display: 'inline-flex',
          position: 'relative',
          width: 250,
          maxWidth: '100%',
          height: 80,
          borderRadius: 8,
          background: bgGradient,
          cursor: 'pointer',
          margin: '2px 4px',
          userSelect: 'none',
          verticalAlign: 'middle',
          // filter/opacity carried so pm-press-row's darken stays eased — an
          // inline transition overrides the class's own (press.ts).
          transition: 'background 0.15s, filter 0.09s ease, opacity 0.09s ease',
          border: '1px solid var(--pm-chip-border)'
        }}
        onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = hoverBgGradient }}
        onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = bgGradient }}
      >
        {/* Left side: filename + optional time */}
        <span style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          flex: 1,
          minWidth: 0,
          height: '100%',
          padding: '0 8px 0 12px',
          position: 'relative',
          zIndex: 2
        }}>
          <span style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontSize: 13,
            fontWeight: 900,
            color: 'var(--pm-ink)'
          }}>
            {name}
          </span>
          {timeText && (
            <span style={{
              fontSize: 11,
              color: 'var(--pm-text-muted)',
              marginTop: 2
            }}>
              {timeText}
            </span>
          )}
        </span>
        {/* Letter: bottom-right aligned */}
        <span style={{
          position: 'absolute',
          right: 8,
          bottom: 4,
          fontSize: 56,
          fontWeight: 900,
          color: letterColor,
          lineHeight: 1,
          fontFamily: 'monospace',
          transform: 'rotate(20deg) scaleX(1.2)',
          zIndex: 1,
        }}>
          {letter}
        </span>
      </span>
    </Tooltip>
    </Dropdown>
  )
}

// ── React component for <web-chip> ────────────────────────────────────

function WebChip(attrs: Record<string, any>): React.ReactElement {
  const url = (attrs.dataUrl || attrs['data-url'] || '') as string
  const domain = (attrs.dataDomain || attrs['data-domain'] || '') as string
  const label = (attrs.dataLabel || attrs['data-label'] || '') as string
  const letter = 'W'
  const letterColor = extToColor('web')
  const { bg: bgGradient, hover: hoverBgGradient } = chipGradients(extToHue('web'))
  const { t } = useTranslation()

  // 右键菜单（同 FileChipComponent）：浏览器打开与单击同语义；「复制链接」
  // 是外链此前完全没有的复制入口。stopPropagation 同前——防父气泡菜单双开。
  const chipMenu: MenuProps = {
    items: [
      { key: 'open', label: t('fileChip.openInBrowser'), onClick: () => openUrl(url) },
      { type: 'divider' },
      {
        key: 'copyLink',
        label: t('fileChip.copyLink'),
        onClick: () => {
          navigator.clipboard.writeText(url).catch((err: unknown) => {
            notifyFailure('chip.copyLink', err, t('common.copyFailed'))
          })
        }
      }
    ]
  }

  return (
    <Dropdown menu={chipMenu} trigger={['contextMenu']}>
    <Tooltip title={url}>
      <span
        className={PRESS_ROW_CLASS}
        onContextMenu={(e) => e.stopPropagation()}
        onClick={() => openUrl(url)}
        style={{
          display: 'inline-flex',
          position: 'relative',
          width: 250,
          maxWidth: '100%',
          height: 80,
          borderRadius: 8,
          background: bgGradient,
          cursor: 'pointer',
          margin: '2px 4px',
          userSelect: 'none',
          verticalAlign: 'middle',
          // Same carried transition as the file chip above.
          transition: 'background 0.15s, filter 0.09s ease, opacity 0.09s ease',
          border: '1px solid var(--pm-chip-border)'
        }}
        onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = hoverBgGradient }}
        onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = bgGradient }}
      >
        <span style={{
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          flex: 1,
          minWidth: 0,
          height: '100%',
          padding: '0 8px 0 12px',
          position: 'relative',
          zIndex: 2
        }}>
          <span style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            fontSize: 13,
            fontWeight: 900,
            color: 'var(--pm-ink)'
          }}>
            {domain}
          </span>
          {label && label !== domain && (
            <span style={{
              fontSize: 11,
              color: 'var(--pm-text-muted)',
              marginTop: 2,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap'
            }}>
              {label}
            </span>
          )}
        </span>
        <span style={{
          position: 'absolute',
          right: 8,
          bottom: 4,
          fontSize: 56,
          fontWeight: 900,
          color: letterColor,
          lineHeight: 1,
          fontFamily: 'monospace',
          transform: 'rotate(20deg) scaleX(1.2)',
          zIndex: 1,
        }}>
          {letter}
        </span>
      </span>
    </Tooltip>
    </Dropdown>
  )
}

// ── XMarkdown components map (includes file-chip) ─────────────────────

const XMD_COMPONENTS: Record<string, React.ComponentType<any>> = {
  code: CodeBlock,
  img: LocalImage,
  'file-chip': FileChipComponent,
  'local-image': LocalImage,
  'web-chip': WebChip,
  ...MARKDOWN_TASK_LIST_COMPONENTS,
}

// ── FileRefChip ───────────────────────────────────────────────────────

interface FileRefChipProps {
  text: string
  /** Optional renderer for plain text (no file refs). Defaults to XMarkdown. */
  textRenderer?: (text: string) => ReactNode
  /** Extra style forwarded to the internal XMarkdown root div. */
  xmarkdownStyle?: React.CSSProperties
  /** Marked config forwarded to the internal XMarkdown; defaults to lazy LaTeX config. */
  config?: React.ComponentProps<typeof XMarkdown>['config']
}

export function FileRefChip({ text, textRenderer, xmarkdownStyle, config }: FileRefChipProps): React.ReactElement {
  const lazyConfig = useLatexConfig(text, config)
  // Check if text contains any file/folder references or ![](file://...) patterns.
  // Use match() instead of test(): with the global flag, test() carries lastIndex
  // state between calls, whereas match() always starts from index 0.
  const hasRefs = !!text.match(FILE_REF_RE) || !!text.match(MD_IMAGE_FILE_RE) || !!text.match(MD_FILE_LINK_RE) || !!text.match(MD_HTTP_LINK_RE)

  // No refs — render as before
  if (!hasRefs) {
    return textRenderer ? <>{textRenderer(text)}</> : <span style={{ whiteSpace: 'pre-wrap' }}>{text}</span>
  }

  // Has refs — pre-process text and render through XMarkdown with file-chip component
  const html = preprocessText(text)
  return (
    <XMarkdown
      content={html}
      components={XMD_COMPONENTS}
      config={lazyConfig}
      style={xmarkdownStyle}
    />
  )
}
