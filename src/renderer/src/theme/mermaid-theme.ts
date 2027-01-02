// Mermaid's built-in diagram theme, tuned to the app's visual language.
//
// Mermaid's own `default` theme paints lavender (#ECECFF) nodes, dark border
// strokes and an all-`monospace` label face — it reads as a foreign embed next
// to the neutral/ink PulseMind surfaces. Switched to `theme: 'base'` with an
// explicit palette instead: neutral paper cards with a hairline border, the
// app's own text ink, muted edges, system sans labels and the app's spacing.
// Both modes are chosen in JS from the live theme mode (like Prism's
// oneLight/oneDark in CodeHighlight), because mermaid's palette is not
// reachable from CSS variables.
//
// Only presentation lives here — no per-user setting. Values mirror the
// light/dark columns in theme/palette.ts so a diagram sits visually inside the
// chat prose rather than on top of it.
import type { MermaidConfig } from 'mermaid'
import type { ThemeMode } from './palette'
import { FONT_FAMILY } from './tokens'

const LIGHT_VARIABLES: Record<string, string> = {
  fontFamily: FONT_FAMILY,
  fontSize: '13px',
  background: '#ffffff',
  // Nodes / generic fills
  primaryColor: '#f7f8fa',
  primaryTextColor: '#262626',
  primaryBorderColor: '#d9dde3',
  secondaryColor: '#eef1f5',
  secondaryTextColor: '#262626',
  secondaryBorderColor: '#d9dde3',
  tertiaryColor: '#f2f4f7',
  tertiaryTextColor: '#262626',
  tertiaryBorderColor: '#d9dde3',
  mainBkg: '#f7f8fa',
  nodeBorder: '#d9dde3',
  nodeTextColor: '#262626',
  textColor: '#262626',
  titleColor: '#262626',
  lineColor: '#a8adb5',
  defaultLinkColor: '#a8adb5',
  arrowheadColor: '#a8adb5',
  edgeLabelBackground: '#ffffff',
  clusterBkg: '#fafbfc',
  clusterBorder: '#e6e9ee',
  // Sequence diagrams
  actorBkg: '#f7f8fa',
  actorBorder: '#d9dde3',
  actorTextColor: '#262626',
  actorLineColor: '#d9dde3',
  signalColor: '#555555',
  signalTextColor: '#262626',
  labelBoxBkgColor: '#f7f8fa',
  labelBoxBorderColor: '#d9dde3',
  labelTextColor: '#262626',
  loopTextColor: '#262626',
  noteBkgColor: '#fffbe6',
  noteBorderColor: '#ffe58f',
  noteTextColor: '#ad6f00',
  activationBkgColor: '#eef1f5',
  activationBorderColor: '#c9ced6',
  sequenceNumberColor: '#ffffff',
  // Class / state / misc labels
  classText: '#262626',
  labelColor: '#262626',
  // Gantt
  sectionBkgColor: '#f7f8fa',
  altSectionBkgColor: '#ffffff',
  sectionBkgColor2: '#f7f8fa',
  taskBkgColor: '#eef1f5',
  taskBorderColor: '#d9dde3',
  taskTextColor: '#262626',
  taskTextOutsideColor: '#262626',
  taskTextLightColor: '#262626',
  activeTaskBkgColor: '#e6ecf5',
  activeTaskBorderColor: '#c9ced6',
  doneTaskBkgColor: '#f2f4f7',
  doneTaskBorderColor: '#d9dde3',
  critBkgColor: '#fff2f0',
  critBorderColor: '#ffccc7',
  gridColor: '#e6e9ee',
  todayLineColor: '#cf1322',
  // Pie
  pieStrokeColor: '#ffffff',
  pieStrokeWidth: '1px',
  pieOuterStrokeColor: '#e6e9ee',
  pieOuterStrokeWidth: '1px',
  pie1: '#5b8def',
  pie2: '#6bbf8a',
  pie3: '#e8a33d',
  pie4: '#d96b6b',
  pie5: '#9b7bd4',
  pie6: '#5fb8c4',
  pie7: '#b8bcc4',
}

const DARK_VARIABLES: Record<string, string> = {
  fontFamily: FONT_FAMILY,
  fontSize: '13px',
  background: '#1f1f1f',
  primaryColor: '#262729',
  primaryTextColor: '#e6e6e6',
  primaryBorderColor: '#4a4b4d',
  secondaryColor: '#333436',
  secondaryTextColor: '#e6e6e6',
  secondaryBorderColor: '#4a4b4d',
  tertiaryColor: '#1a1a1a',
  tertiaryTextColor: '#e6e6e6',
  tertiaryBorderColor: '#3a3b3d',
  mainBkg: '#262729',
  nodeBorder: '#4a4b4d',
  nodeTextColor: '#e6e6e6',
  textColor: '#e6e6e6',
  titleColor: '#e6e6e6',
  lineColor: '#777b82',
  defaultLinkColor: '#777b82',
  arrowheadColor: '#777b82',
  edgeLabelBackground: '#1f1f1f',
  clusterBkg: '#191919',
  clusterBorder: '#333333',
  actorBkg: '#262729',
  actorBorder: '#4a4b4d',
  actorTextColor: '#e6e6e6',
  actorLineColor: '#4a4b4d',
  signalColor: '#b0b3b8',
  signalTextColor: '#e6e6e6',
  labelBoxBkgColor: '#262729',
  labelBoxBorderColor: '#4a4b4d',
  labelTextColor: '#e6e6e6',
  loopTextColor: '#e6e6e6',
  noteBkgColor: '#2b2413',
  noteBorderColor: '#5c4a1f',
  noteTextColor: '#e8c47c',
  activationBkgColor: '#333436',
  activationBorderColor: '#5a5b5d',
  sequenceNumberColor: '#1f1f1f',
  classText: '#e6e6e6',
  labelColor: '#e6e6e6',
  sectionBkgColor: '#262729',
  altSectionBkgColor: '#1f1f1f',
  sectionBkgColor2: '#262729',
  taskBkgColor: '#333436',
  taskBorderColor: '#4a4b4d',
  taskTextColor: '#e6e6e6',
  taskTextOutsideColor: '#e6e6e6',
  taskTextLightColor: '#e6e6e6',
  activeTaskBkgColor: '#3d4046',
  activeTaskBorderColor: '#5a5b5d',
  doneTaskBkgColor: '#2a2b2d',
  doneTaskBorderColor: '#4a4b4d',
  critBkgColor: '#3a2020',
  critBorderColor: '#6b3434',
  gridColor: '#333333',
  todayLineColor: '#ff6b6b',
  pieStrokeColor: '#1f1f1f',
  pieStrokeWidth: '1px',
  pieOuterStrokeColor: '#333333',
  pieOuterStrokeWidth: '1px',
  pie1: '#6f9cf5',
  pie2: '#7fcf9c',
  pie3: '#f0b45c',
  pie4: '#e88a8a',
  pie5: '#b19ae0',
  pie6: '#7ccbd6',
  pie7: '#8a8f96',
}

// Soft node corners + rounded edge-label chips; mermaid's own defaults are
// square. Geometry properties on SVG shapes work in Chromium; older engines
// simply keep the squares.
const THEME_CSS = '.node rect, .cluster rect, .actor, .task { rx: 8px; ry: 8px; } .edgeLabel rect { rx: 4px; ry: 4px; }'

const FLOWCHART = {
  curve: 'basis',
  padding: 14,
  nodeSpacing: 34,
  rankSpacing: 46,
  useMaxWidth: true,
}

const SEQUENCE = {
  useMaxWidth: true,
  actorMargin: 46,
  messageMargin: 32,
  boxMargin: 8,
  noteMargin: 8,
}

export const MERMAID_CONFIG: Record<ThemeMode, MermaidConfig> = {
  light: {
    theme: 'base',
    fontFamily: FONT_FAMILY,
    themeVariables: LIGHT_VARIABLES,
    themeCSS: THEME_CSS,
    flowchart: FLOWCHART,
    sequence: SEQUENCE,
  },
  dark: {
    theme: 'base',
    fontFamily: FONT_FAMILY,
    themeVariables: DARK_VARIABLES,
    themeCSS: THEME_CSS,
    flowchart: FLOWCHART,
    sequence: SEQUENCE,
  },
}
