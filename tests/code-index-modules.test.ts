import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { discoverModules, moduleKeyForPath } from '../src/main/code-index/modules'

const dirs: string[] = []
function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pm-modules-'))
  dirs.push(dir)
  return dir
}
function write(root: string, rel: string, text: string): void {
  const p = join(root, rel)
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, text)
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('code-index module discovery (2027-01-02)', () => {
  it('Maven: discovers root/submodules, resolves artifactId deps to module keys, ignores plugin deps', () => {
    const root = fixture()
    write(root, 'pom.xml', '<project><artifactId>root</artifactId><modules><module>a</module><module>b</module></modules></project>\n')
    write(root, 'a/pom.xml', '<project><parent><artifactId>root</artifactId></parent><artifactId>lib-a</artifactId></project>\n')
    write(
      root,
      'b/pom.xml',
      `<project><artifactId>app-b</artifactId>
        <dependencies><dependency><artifactId>lib-a</artifactId></dependency></dependencies>
        <build><plugins><plugin><dependencies><dependency><artifactId>plugin-only</artifactId></dependency></dependencies></plugin></plugins></build>
      </project>\n`,
    )
    const mods = discoverModules(root).map((m) => ({ key: m.key, kind: m.kind, artifact: m.artifactId, deps: m.dependsOn }))
    expect(mods).toEqual([
      { key: '.', kind: 'maven', artifact: 'root', deps: [] },
      { key: 'a', kind: 'maven', artifact: 'lib-a', deps: [] },
      { key: 'b', kind: 'maven', artifact: 'app-b', deps: ['a'] },
    ])
  })

  it('Gradle: resolves project(:path) refs; excludes node_modules/target dirs', () => {
    const root = fixture()
    write(root, 'settings.gradle', "include ':core', ':app'\n")
    write(root, 'core/build.gradle', 'plugins { id "java" }\n')
    write(root, 'app/build.gradle', "dependencies { implementation project(':core')\n implementation project(path: ':core') }\n")
    write(root, 'node_modules/pkg/build.gradle', "dependencies { implementation project(':core') }\n")
    write(root, 'target/build.gradle', '')
    const mods = discoverModules(root)
    expect(mods.map((m) => m.key)).toEqual(['app', 'core'])
    expect(mods.find((m) => m.key === 'app')?.dependsOn).toEqual(['core'])
  })

  it('moduleKeyForPath uses the deepest manifest ancestor and falls back to top-level dir', () => {
    const root = fixture()
    write(root, 'pom.xml', '<project><artifactId>root</artifactId></project>\n')
    write(root, 'mod/pom.xml', '<project><artifactId>mod</artifactId></project>\n')
    write(root, 'mod/src/A.java', 'class A {}\n')
    const mods = discoverModules(root)
    expect(moduleKeyForPath(root, join(root, 'mod/src/A.java'), mods)).toBe('mod')
    expect(moduleKeyForPath(root, join(root, 'top/file.java'), mods)).toBe('.')
    const modsNoRoot = mods.filter((m) => m.key !== '.')
    expect(moduleKeyForPath(root, join(root, 'top/file.java'), modsNoRoot)).toBe('top')
  })
})
