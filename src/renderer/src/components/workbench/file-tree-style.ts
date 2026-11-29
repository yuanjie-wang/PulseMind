// ── Shared base visuals for the app's antd DirectoryTree file explorers ──
// Extracted from WorkspaceTree's TREE_CSS (2026-11-28, PLAN-0.5.3 一): the
// per-level indent step, the tight caret→icon gap and the flexing title are
// the house style every file tree ships with — consumers overlay their own
// view-specific CSS on top (workspace hover actions, search hits, change
// inks stay in WorkspaceTree's TREE_CSS). A tree opts in by adding the root
// class `pm-tree` to its className (alongside any view class, e.g.
// `pm-ws-tree pm-tree`).
//
// The selectors carry antd's own classes alongside the root class on purpose
// — they have to out-specify the component styles antd injects at runtime,
// which is also why there is no !important.
export const FILE_TREE_BASE_CSS = `
/* Per-level indent step (2026-10-29, user: 目录树的缩进距离有点宽; 2026-10-31
   user: 每级再收窄到 10px). antd derives the Tree's indentSize from titleHeight
   = controlHeightSM — 24px per level, a wide staircase beside 12px labels. The
   selector carries the tree class twice over (root + indent + unit) to
   out-specify the runtime-injected component style. */
.pm-tree.ant-tree .ant-tree-indent .ant-tree-indent-unit { width: 10px; }
/* Long names truncate to … instead of stretching past the column (2026-10-31,
   user). The break has to happen at the wrapper: without the blockNode prop on
   the Tree (required alongside this rule) the content wrapper is content-sized,
   so a name span's own ellipsis rules never come into play. blockNode is antd's
   intended switch (wrapper flex:auto plus full-row stretch, which also gives
   the selected/hover wash the editor-explorer full-row shape); min-width: 0 +
   overflow: hidden here complete the shrinkable flex chain down to the name. */
.pm-tree .ant-tree-node-content-wrapper { display: flex; align-items: center; min-width: 0; overflow: hidden; padding-inline-start: 0; }
/* Tighter caret→icon gap (2026-10-31, user: 缩小折叠箭头和 icon 之间的间距).
   Stock antd spends ~25px between the two glyphs: the switcher is a 24px cell
   with the caret centered (~7px right slack) plus a 4px margin-inline-end antd
   derives from (switcherSize − controlInteractiveSize)/2, the content wrapper
   opens with paddingInline 8px, and the icon rides another 24px centered cell
   (~6px left slack). 18px cells on both sides, no margin, and no wrapper inset
   bring the gap to ~7px while the caret keeps a full-height 18px hit target —
   its hover pill (::before) follows the same width. */
.pm-tree.ant-tree .ant-tree-switcher { width: 18px; margin-inline-end: 0; }
.pm-tree.ant-tree .ant-tree-switcher::before { width: 18px; }
.pm-tree .ant-tree-node-content-wrapper > .ant-tree-iconEle { flex: none; width: 18px; }
.pm-tree .ant-tree-title { flex: 1; min-width: 0; display: flex; align-items: center; }
`
