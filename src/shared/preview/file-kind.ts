// ── Preview file-kind detection (PLAN-preview-pane §设计1) ──
// Pure extension→kind mapping shared by the preview pane renderers and the
// auto-open heuristics. Single source of truth for "which files can the pane
// render": IMAGE_EXTS here is the canonical set (LocalImage.tsx imports it).

export type FileKind = 'markdown' | 'text' | 'image' | 'html' | 'csv' | 'office' | 'binary'

export const IMAGE_EXTS: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'tiff', 'tif', 'avif', 'heic', 'heif',
])

const MARKDOWN_EXTS: ReadonlySet<string> = new Set(['md', 'markdown', 'mdx'])
const HTML_EXTS: ReadonlySet<string> = new Set(['html', 'htm'])
const CSV_EXTS: ReadonlySet<string> = new Set(['csv', 'tsv'])
const OFFICE_EXTS: ReadonlySet<string> = new Set([
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pdf',
])

// Code sources and config/plain-text formats the highlighter family can show.
const TEXT_EXTS: ReadonlySet<string> = new Set([
  'txt', 'text', 'log', 'out', 'err',
  'json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'geojson', 'har',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'config', 'properties', 'props', 'prefs', 'env',
  'rc', 'desktop', 'service', 'socket', 'reg', 'tf', 'tfvars', 'hcl', 'nomad',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cpp', 'hpp', 'cc', 'hh', 'cs',
  'php', 'sql', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
  'css', 'scss', 'sass', 'less', 'styl',
  'vue', 'svelte', 'astro',
  'xml', 'plist', 'xcconfig', 'pbxproj', 'xcscheme', 'storyboard', 'xib',
  'graphql', 'gql', 'proto', 'lua', 'r', 'dart', 'scala', 'clj', 'ex', 'exs',
  'erl', 'hrl', 'fs', 'fsx', 'vb', 'zig', 'nim', 'jl', 'groovy', 'gradle', 'sbt',
  'cmake', 'mk', 'mak', 'asm', 's', 'v', 'sv', 'vhd', 'vhdl', 'tcl',
  'erb', 'hbs', 'ejs', 'pug', 'jade',
  'patch', 'diff', 'tex', 'bib', 'rst', 'adoc', 'asciidoc', 'org',
  'lock', 'sum', 'mod', 'work',
  'pem', 'crt', 'key', 'pub',
])

// Extension-less names the pane still previews as text.
const TEXT_FILENAMES: ReadonlySet<string> = new Set([
  'makefile', 'dockerfile', 'procfile', 'brewfile', 'rakefile', 'gemfile', 'license', 'licence',
  'notice', 'readme', 'changelog', 'authors', 'contributors',
  '.gitignore', '.gitattributes', '.gitconfig', '.gitmodules', '.editorconfig', '.npmrc', '.npmignore',
  '.nvmrc', '.prettierrc', '.prettierignore', '.eslintrc', '.eslintignore', '.stylelintrc',
  '.browserslistrc', '.yarnrc', '.env', '.envrc', '.babelrc', '.dockerignore', '.htaccess', '.htpasswd',
  '.tool-versions',
])

/** Last path segment (both separators), query/hash stripped. */
export function baseName(path: string): string {
  const clean = path.replace(/[?#].*$/, '')
  const sep = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return sep >= 0 ? clean.slice(sep + 1) : clean
}

/** Lowercased final extension ('' when absent), query/hash stripped. */
export function extensionOf(path: string): string {
  const name = baseName(path)
  const dot = name.lastIndexOf('.')
  // dot > 0 keeps dotfiles like ".env" extension-less instead of ext "env"
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** Kind for a path by extension / well-known filename. Unknown → 'binary'. */
export function detectFileKind(path: string): FileKind {
  const name = baseName(path).toLowerCase()
  if (TEXT_FILENAMES.has(name)) return 'text'
  const ext = extensionOf(name)
  if (!ext) return 'binary'
  if (MARKDOWN_EXTS.has(ext)) return 'markdown'
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (HTML_EXTS.has(ext)) return 'html'
  if (CSV_EXTS.has(ext)) return 'csv'
  if (OFFICE_EXTS.has(ext)) return 'office'
  if (TEXT_EXTS.has(ext)) return 'text'
  return 'binary'
}

/** Content-sniff heuristic for the unknown-extension fallback: a UTF-8 decode
 *  of a binary file almost always carries NUL bytes, invalid-UTF-8 replacement
 *  characters or a dense run of C0 control characters. UTF-16 text also carries
 *  NUL bytes — the preview read decodes UTF-8 only, so rendering it would be
 *  garbage anyway. */
export function looksLikeText(text: string): boolean {
  if (text.length === 0) return true
  const sample = text.length > 8192 ? text.slice(0, 8192) : text
  if (sample.includes('\u0000')) return false
  let bad = 0
  for (let i = 0; i < sample.length; i++) {
    const code = sample.charCodeAt(i)
    if (code === 0xfffd) {
      bad++
      continue
    }
    // Allow tab/LF/VT/FF/CR and ESC (ANSI coloured logs); anything else below
    // 0x20 in quantity means binary.
    if (code < 0x09 || (code > 0x0d && code < 0x20 && code !== 0x1b)) bad++
  }
  return bad / sample.length < 0.05
}

/** Kind with the content-sniff fallback applied: an unknown extension (or no
 *  extension) whose already-loaded text passes looksLikeText() previews as
 *  plain text. Path-only callers keep using detectFileKind. */
export function resolveFileKind(path: string, loadedText: string | null | undefined): FileKind {
  const kind = detectFileKind(path)
  if (kind !== 'binary' || typeof loadedText !== 'string') return kind
  return looksLikeText(loadedText) ? 'text' : 'binary'
}

/** Kinds the pane can render inline this milestone (D6). */
export function isPreviewable(kind: FileKind): boolean {
  return kind === 'markdown' || kind === 'text' || kind === 'image' || kind === 'html' || kind === 'csv'
}

/** Should a successful `write` auto-open the pane (D3: previewable only). */
export function shouldAutoOpen(path: string): boolean {
  return isPreviewable(detectFileKind(path))
}

/** Resolve a tool-input file path to an absolute preview target. Tool inputs
 *  may be workspace-relative (the executor resolves them main-side); the
 *  renderer must resolve the same way before readFile/openFile. Absolute,
 *  drive-letter and ~ paths pass through. */
export function resolvePreviewPath(rawPath: string, workspaceDir: string | null | undefined): string {
  const raw = rawPath.trim()
  if (!raw) return raw
  if (/^([A-Za-z]:[\\/]|\/|~)/.test(raw)) return raw
  if (!workspaceDir) return raw
  return `${workspaceDir.replace(/[\\/]+$/, '')}/${raw.replace(/^[\\/]+/, '')}`
}
