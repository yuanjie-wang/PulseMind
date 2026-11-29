/**
 * Skill 预览目录树与工作区树样式统一（2026-11-28，PLAN-0.5.3 一，用户：
 * 「把预览 skill 时的目录树的 UI 样式给换了，和侧边栏工作区的保持一致」）：
 *
 * SkillBrowser 的中间列原来是一棵 antd 普通 Tree + 全 inline 样式（缺省
 * 24px 缩进、14px 字号、自带 File/Folder 图标槽），与侧边栏工作区的
 * DirectoryTree（FILE_TREE_BASE_CSS：10px 缩进、18px switcher/icon、12px
 * 字号）视觉完全两套。现抽共享基座 file-tree-style.ts 的
 * FILE_TREE_BASE_CSS（根类 `.pm-tree`），两侧同挂；WorkspaceTree 视觉
 * 零变化（workbench-workspace-tree / workspace-tree-virtual /
 * session-file-changes 三份钉子必须全绿）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(__dirname, '..')
const browser = readFileSync(join(root, 'src/renderer/src/components/settings/SkillBrowser.tsx'), 'utf8')
const baseStyle = readFileSync(join(root, 'src/renderer/src/components/workbench/file-tree-style.ts'), 'utf8')
const wsTree = readFileSync(join(root, 'src/renderer/src/components/workbench/WorkspaceTree.tsx'), 'utf8')

describe('SkillBrowser 目录树换用工作区同款视觉', () => {
  it('是 DirectoryTree（不是普通 Tree），挂 pm-tree 类与 12px 字号', () => {
    expect(browser).toContain('const { DirectoryTree } = Tree')
    expect(browser).toContain('<DirectoryTree')
    expect(browser).not.toMatch(/<Tree[\s\n]/)
    expect(browser).toContain('className="pm-tree"')
    expect(browser).toContain('style={{ fontSize: 12 }}')
    expect(browser).toContain('defaultExpandAll')
  })

  it('引用共享基座 FILE_TREE_BASE_CSS，图标交给 DirectoryTree 自管', () => {
    expect(browser).toContain("from '../workbench/file-tree-style'")
    expect(browser).toContain('<style>{FILE_TREE_BASE_CSS}</style>')
    // 普通 Tree 的 showIcon + 每节点 icon 字段已退役（DirectoryTree 自带
    // 文件/文件夹开合图标）。
    expect(browser).not.toContain('showIcon')
    expect(browser).not.toContain('FileOutlined')
    expect(browser).not.toContain('FolderOutlined')
    expect(browser).not.toContain('icon: isLeaf')
  })

  it('共享基座含工作区同款的五条基础视觉规则（根类 .pm-tree）', () => {
    expect(baseStyle).toContain('.pm-tree.ant-tree .ant-tree-indent .ant-tree-indent-unit { width: 10px; }')
    expect(baseStyle).toContain('.pm-tree.ant-tree .ant-tree-switcher { width: 18px; margin-inline-end: 0; }')
    expect(baseStyle).toContain('.pm-tree.ant-tree .ant-tree-switcher::before { width: 18px; }')
    expect(baseStyle).toContain('.pm-tree .ant-tree-node-content-wrapper > .ant-tree-iconEle { flex: none; width: 18px; }')
    expect(baseStyle).toContain('.pm-tree .ant-tree-title { flex: 1; min-width: 0; display: flex; align-items: center; }')
  })

  it('WorkspaceTree 同挂 pm-tree（base + 专属段拼接），专属 CSS 不搬迁', () => {
    // 三个树实例都带双类；专属段（actions/hover/mask/改动着色）留在原地。
    expect(wsTree.match(/className="pm-ws-tree pm-tree"/g)?.length).toBe(3)
    expect(wsTree).toContain("from './file-tree-style'")
    expect(wsTree).toContain('{FILE_TREE_BASE_CSS}{TREE_CSS}')
    expect(wsTree).toContain('className="pm-ws-actions"')
    expect(wsTree).toContain('.ant-tree-treenode:hover .pm-ws-actions')
    expect(wsTree).toContain('.pm-ws-name.pm-ws-created')
    // 基础视觉规则的旧 .pm-ws-tree 形态不允许残留（搬走就是搬走）。
    expect(wsTree).not.toContain('.pm-ws-tree.ant-tree .ant-tree-indent .ant-tree-indent-unit')
    expect(wsTree).not.toContain('.pm-ws-tree.ant-tree .ant-tree-switcher')
    expect(wsTree).not.toContain(".pm-ws-tree .ant-tree-node-content-wrapper > .ant-tree-iconEle")
    expect(wsTree).not.toContain('.pm-ws-tree .ant-tree-title')
  })
})
