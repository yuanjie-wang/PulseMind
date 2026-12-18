// @vitest-environment jsdom
// PLAN-webview-pivot wave 3: selector resolver injected into Runtime.evaluate.
// The helper JS must reproduce Playwright's selector surface on the guest's
// real DOM without writing any marker/global into the page.

import { beforeEach, describe, expect, it } from 'vitest'
import {
  ELEMENT_RECT_FN,
  ELEMENT_VISIBLE_FN,
  SELECTOR_HELPERS_JS,
  buildSelectorEval,
  callOnElement,
  resolveCountExpression,
  resolveElementExpression,
} from '../src/main/browser/backends/cdp-selector'

function runExpr(expr: string): unknown {
  // The generated source is a self-contained expression, exactly what
  // Runtime.evaluate receives in the guest.
  return new Function(`return (${expr})`)()
}

function matches(selector: string): Element[] {
  const out = new Function(`${SELECTOR_HELPERS_JS}; return __pmResolveSelector(${JSON.stringify(selector)})`)() as Element[]
  return Array.from(out)
}

beforeEach(() => {
  document.body.innerHTML = `
    <main>
      <h1>Main <em>Title</em></h1>
      <input id="h1" type="text" />
      <button id="b1" aria-label="点我" onclick="window.__clicked=1">点我</button>
      <button id="disabled" disabled>禁用</button>
      <button id="title-only" title="提示"></button>
      <label for="email">邮箱地址</label>
      <input id="email" placeholder="姓名" />
      <label>隐式标签 <input id="implicit" type="checkbox" checked /></label>
      <input id="mixed" type="checkbox" aria-checked="mixed" />
      <input id="search" type="search" list="dl" />
      <input id="num" type="number" />
      <select id="sel"><option value="a">选项A</option><option value="b" selected>选项B</option></select>
      <select id="multi" multiple><option value="x">X</option></select>
      <textarea id="ta" aria-label="备注" list="dl"></textarea>
      <div id="labelled-by" aria-labelledby="lbl">ignored</div>
      <span id="lbl">外部标签</span>
      <input id="aria-lbl-input" aria-labelledby="lbl" />
      <div data-testid="tid" data-k="v">测试</div>
      <input type="submit" /><input type="reset" /><input type="button" value="值按钮" />
      <input type="hidden" /><input type="date" /><input type="file" aria-label="上传" />
      <img alt="图片" /><img /><svg></svg><canvas></canvas>
      <h2>二级</h2><h3>三级</h3>
      <ul><li>一</li><li>二</li><li>三</li></ul>
      <dl><dt>词</dt><dd>释</dd></dl>
      <table><tr><th>头</th><td>格</td></tr></table>
      <nav></nav><aside></aside><section></section><section aria-label="区"></section>
      <article></article><form></form><fieldset></fieldset><details></details>
      <dialog></dialog><p></p><blockquote></blockquote><hr /><output></output><figure></figure>
      <iframe></iframe>
      <a href="#x">链接</a><a>无链接</a><summary>摘要</summary><progress></progress><meter></meter>
      <div id="hidden" style="display:none">隐藏</div>
      <div id="vis" data-x="Hello">可见文本</div>
      <script>var shouldNotMatch = 1</script><style>.x { color: red }</style>
      <noscript>ns</noscript><template>tpl</template>
    </main>
  `
})

function fakeRect(el: Element, width = 10, height = 10, left = 1, top = 2): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    value: () => ({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height }),
    configurable: true,
  })
}

describe('CSS / Playwright sugar selectors', () => {
  it('resolves plain CSS, css= alias and chains with nth=', () => {
    expect(matches('#b1').map((e) => e.id)).toEqual(['b1'])
    expect(matches('css=#b1').map((e) => e.id)).toEqual(['b1'])
    expect(matches('button >> nth=0').map((e) => e.id)).toEqual(['b1'])
    expect(matches('button >> nth=-1').map((e) => e.id)).toEqual(['title-only'])
    expect(matches('ul li').map((e) => e.textContent)).toEqual(['一', '二', '三'])
    expect(matches('ul >> nth=0 >> li >> nth=1').map((e) => e.textContent)).toEqual(['二'])
    expect(matches('ul >> nth=99')).toEqual([])
    expect(matches('button >> nth=bogus')).toEqual([])
  })

  it('filters :visible and survives malformed CSS', () => {
    fakeRect(document.getElementById('vis')!, 5, 5)
    fakeRect(document.getElementById('b1')!, 0, 0)
    expect(matches('div:visible').map((e) => e.id)).toEqual(['vis'])
    expect(matches('button:visible')).toEqual([])
    expect(matches('div[')).toEqual([])
  })

  it('evaluates count/element expressions with the selected elements', () => {
    expect(runExpr(resolveCountExpression('#b1'))).toBe(1)
    const el = runExpr(resolveElementExpression('ul li', 1)) as Element
    expect(el.textContent).toBe('二')
    expect(runExpr(resolveElementExpression('ul li', 9))).toBeNull()
    expect(runExpr(buildSelectorEval('ul li', '__pmEls.map(function(e) { return e.textContent; })'))).toEqual(['一', '二', '三'])
  })
})

describe('role engine', () => {
  it('maps implicit and explicit roles and matches accessible names', () => {
    expect(matches('role=button[name="点我"]').map((e) => e.id)).toEqual(['b1'])
    expect(matches('internal:role=button[name="点我"]').map((e) => e.id)).toEqual(['b1'])
    expect(matches('role=button[name="禁用"]').map((e) => e.id)).toEqual(['disabled'])
    expect(matches('role=button[name="提示"]').map((e) => e.id)).toEqual(['title-only'])
    expect(matches('role=textbox').map((e) => e.id)).toEqual(['h1', 'email', 'ta', 'aria-lbl-input'])
    expect(matches('role=searchbox').map((e) => e.id)).toEqual(['search'])
    expect(matches('role=combobox').map((e) => e.id)).toEqual(['search', 'sel'])
    expect(matches('role=listbox').map((e) => e.id)).toEqual(['multi'])
    expect(matches('role=checkbox').map((e) => e.id)).toEqual(['implicit', 'mixed'])
    expect(matches('role=spinbutton').map((e) => e.id)).toEqual(['num'])
    expect(matches('role=slider')).toEqual([])
    expect(matches('role=navigation')).toHaveLength(1)
    expect(matches('role=region').map((e) => e.getAttribute('aria-label'))).toEqual(['区'])
    expect(matches('role=main')).toHaveLength(1)
    expect(matches('role=document')).toHaveLength(1)
  })

  it('matches heading levels, links, controls and generic roles', () => {
    expect(matches('role=heading[level=1]').map((e) => e.tagName)).toEqual(['H1'])
    expect(matches('role=heading[level="2"]').map((e) => e.tagName)).toEqual(['H2'])
    expect(matches('role=link').map((e) => e.textContent)).toEqual(['链接'])
    expect(matches('role=img')).toHaveLength(4) // img, img, svg, canvas
    expect(matches('role=list')).toHaveLength(2) // ul + dl (dl exposes list and generic)
    expect(matches('role=listitem')).toHaveLength(3)
    expect(matches('role=term')).toHaveLength(1)
    expect(matches('role=definition')).toHaveLength(1)
    expect(matches('role=table')).toHaveLength(1)
    expect(matches('role=columnheader')).toHaveLength(1)
    expect(matches('role=rowheader')).toHaveLength(1)
    expect(matches('role=cell')).toHaveLength(1)
    expect(matches('role=separator')).toHaveLength(1)
    expect(matches('role=status')).toHaveLength(1)
    expect(matches('role=progressbar')).toHaveLength(1)
    expect(matches('role=meter')).toHaveLength(1)
    expect(matches('role=figure')).toHaveLength(1)
    expect(matches('role=iframe')).toHaveLength(1)
    expect(matches('role=blockquote')).toHaveLength(1)
    expect(matches('role=dialog')).toHaveLength(1)
    expect(matches('role=group')).toHaveLength(2) // fieldset + details
    expect(matches('role=banner')).toHaveLength(0)
    expect(matches('role=contentinfo')).toHaveLength(0)
    expect(matches('role=complementary')).toHaveLength(1)
    expect(matches('role=article')).toHaveLength(1)
    expect(matches('role=form')).toHaveLength(1)
    expect(matches('role=paragraph')).toHaveLength(1)
    expect(matches('role=generic')).not.toHaveLength(0)
    expect(matches('role=button').map((e) => e.id)).toContain('b1')
  })

  it('filters checked/disabled/selected states and accessible names from labels', () => {
    expect(matches('role=checkbox[checked=true]').map((e) => e.id)).toEqual(['implicit'])
    expect(matches('role=checkbox[checked=true]').map((e) => e.id)).not.toContain('mixed')
    expect(matches('role=checkbox[checked=false]').map((e) => e.id)).toEqual(['mixed'])
    expect(matches('role=button[disabled=true]').map((e) => e.id)).toEqual(['disabled'])
    expect(matches('role=button[disabled=false]').map((e) => e.id)).not.toContain('disabled')
    expect(matches('role=option[selected=true]').map((e) => e.textContent)).toEqual(['选项B'])
    expect(matches('role=option[selected=false]').map((e) => e.textContent)).toEqual(['选项A', 'X'])
    expect(matches('role=textbox[name="邮箱地址"]').map((e) => e.id)).toEqual(['email'])
    expect(matches('role=checkbox[name="隐式标签"]').map((e) => e.id)).toEqual(['implicit'])
    expect(matches('role=textbox[name="备注"]').map((e) => e.id)).toEqual(['ta'])
  })

  it('handles empty/malformed role selectors and accessible-name edge cases', () => {
    expect(matches('role=')).toEqual([])
    expect(matches('role=button[name=/点.*/]').map((e) => e.id)).toEqual(['b1'])
    // malformed regex falls back to escaped literal
    expect(matches('role=button[name=/点[/]').map((e) => e.id)).toEqual([])
    const labelled = document.getElementById('labelled-by')!
    labelled.setAttribute('role', 'button')
    labelled.setAttribute('aria-labelledby', 'lbl')
    expect(matches('role=button[name="外部标签"]').map((e) => e.id)).toEqual(['labelled-by'])
    labelled.setAttribute('aria-labelledby', 'missing')
    expect(matches('role=button[name="外部标签"]')).toEqual([])
    // aria-label whitespace fallback to title
    const titled = document.getElementById('title-only')!
    titled.setAttribute('aria-label', '   ')
    expect(matches('role=button[name="提示"]').map((e) => e.id)).toEqual(['title-only'])
  })
})

describe('text / label / attr / testid / xpath engines', () => {
  it('matches text= and internal:text= preferring the smallest carrier', () => {
    expect(matches('text=可见文本').map((e) => e.id)).toEqual(['vis'])
    expect(matches('internal:text="可见文本"').map((e) => e.id)).toEqual(['vis'])
    expect(matches('role=textbox')).not.toContainEqual(document.querySelector('#hidden'))
    expect(matches('text=隐藏').map((e) => e.id)).toEqual(['hidden'])
    expect(matches('text=/可.*本/').map((e) => e.id)).toEqual(['vis'])
    expect(matches('text=not-found')).toEqual([])
    // script/style/noscript/template are excluded from text matching
    expect(matches('text=shouldNotMatch')).not.toContainEqual(document.querySelector('script'))
    expect(matches('text=ns')).not.toContainEqual(document.querySelector('noscript'))
    expect(matches('text=tpl')).not.toContainEqual(document.querySelector('template'))
    // exact quoted with trailing s? parseMatcher supports quotes with suffix
    expect(matches('text="Main Title"').length).toBeGreaterThan(0)
    expect(matches('text=\'可见文本\'').map((e) => e.id)).toEqual(['vis'])
    // quote escapes
    expect(matches('text="a\\"b"')).toEqual([])
  })

  it('matches label= against associated labels and ARIA labels', () => {
    expect(matches('label=邮箱地址').map((e) => e.id)).toEqual(['email'])
    expect(matches('label=隐式标签').map((e) => e.id)).toEqual(['implicit'])
    expect(matches('label=外部标签').map((e) => e.id)).toEqual(['aria-lbl-input'])
    expect(matches('label=备注').map((e) => e.id)).toEqual(['ta'])
    expect(matches('label=不存在')).toEqual([])
  })

  it('matches attr/testid aliases and handles malformed engine values', () => {
    expect(matches('testid=tid').map((e) => e.getAttribute('data-testid'))).toEqual(['tid'])
    expect(matches('internal:testid=[data-k=v]').map((e) => e.getAttribute('data-testid'))).toEqual(['tid'])
    expect(matches('internal:testid=[data-testid="tid"]').map((e) => e.tagName)).toEqual(['DIV'])
    expect(matches('placeholder=姓名').map((e) => e.id)).toEqual(['email'])
    expect(matches('internal:attr=[data-x="Hello"]').map((e) => e.id)).toEqual(['vis'])
    expect(matches('internal:attr=[data-x="hello"i]').map((e) => e.id)).toEqual(['vis'])
    expect(matches('internal:attr=[missing]')).toEqual([])
    expect(matches('internal:attr=broken')).toEqual([])
  })

  it('matches XPath variants and ignores invalid XPath', () => {
    expect(matches('xpath=//*[@id="vis"]').map((e) => e.id)).toEqual(['vis'])
    expect(matches('//*[@id="b1"]').map((e) => e.id)).toEqual(['b1'])
    expect(matches('..')).toHaveLength(0) // relative from document has no element parent
    expect(matches('xpath=///[invalid')).toEqual([])
  })
})

describe('selector isolation and element helper scripts', () => {
  it('does not leave globals or DOM markers in the page', () => {
    const before = document.body.innerHTML
    matches('role=button[name="点我"]')
    expect(document.body.innerHTML).toBe(before)
    expect((window as unknown as Record<string, unknown>).__pmResolveSelector).toBeUndefined()
    expect((window as unknown as Record<string, unknown>).__pmEls).toBeUndefined()
    expect(document.body.querySelector('[data-pm-ref]')).toBeNull()
  })

  it('ELEMENT_VISIBLE_FN checks connection, size, visibility and display', () => {
    const el = document.getElementById('vis')!
    fakeRect(el, 10, 10)
    const fn = new Function(`return (${ELEMENT_VISIBLE_FN}).call(this)`)
    expect(fn.call(el)).toBe(true)
    fakeRect(el, 0, 10)
    expect(fn.call(el)).toBe(false)
    fakeRect(el, 10, 10)
    el.style.visibility = 'hidden'
    expect(fn.call(el)).toBe(false)
    el.style.visibility = ''
    el.style.display = 'none'
    expect(fn.call(el)).toBe(false)
    expect(fn.call(null)).toBe(false)
  })

  it('ELEMENT_RECT_FN returns viewport rect and tolerates missing scrollIntoView', () => {
    const el = document.getElementById('vis')!
    fakeRect(el, 10, 20, 3, 4)
    document.getElementById('vis')!.scrollIntoView = () => {
      throw new Error('first call fails')
    }
    const fn = new Function(`return (${ELEMENT_RECT_FN}).call(this)`)
    expect(fn.call(el)).toEqual({ x: 3, y: 4, width: 10, height: 20 })
    expect(fn.call(null)).toBeNull()
    expect(callOnElement('return 1')).toContain('function(')
  })
})
