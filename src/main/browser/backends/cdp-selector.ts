// ── Playwright-compatible selector resolution for raw-CDP guests ──
// The app-view adapter runs in the page through Runtime.evaluate. This file
// holds one self-contained JS resolver injected into that evaluation so CSS,
// XPath, Playwright internal:* engines (role/text/label/attr/testid), `>>`
// chains and `nth=` all resolve with DOM-side semantics. Nothing is persisted
// on the page (no marker attributes / globals), so forged DOM attributes can
// never hijack addressing; snapshot refs are resolved separately from the
// service-side AX map.

/** JS source (classic script, synchronous). Exposes `__pmResolveSelector`
 *  returning an array of matching Elements. */
export const SELECTOR_HELPERS_JS = String.raw`
function __pmNorm(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
function __pmParseMatcher(raw) {
  raw = String(raw == null ? '' : raw).trim();
  if (!raw) return { test: function(v){ return __pmNorm(v) === ''; } };
  if (raw[0] === '/') {
    var last = raw.lastIndexOf('/');
    if (last > 0) {
      var src = raw.slice(1, last);
      var flags = raw.slice(last + 1);
      var re;
      try { re = new RegExp(src, flags); } catch (e) { re = new RegExp(src.replace(/[.*+?^$()|[\]\\]/g, '\\$&'), flags.replace('g','')); }
      return { test: function(v){ return re.test(String(v == null ? '' : v)); } };
    }
  }
  var q = raw[0];
  if (q === '"' || q === "'") {
    var i = 1, out = '';
    while (i < raw.length) {
      var ch = raw[i];
      if (ch === '\\' && i + 1 < raw.length) {
        var nx = raw[i + 1];
        out += nx === 'n' ? '\n' : nx === 't' ? '\t' : nx;
        i += 2; continue;
      }
      if (ch === q) { i++; break; }
      out += ch; i++;
    }
    var suffix = raw.slice(i);
    var ci = suffix.indexOf('i') >= 0;
    var exactWhole = suffix.indexOf('s') >= 0;
    var needle = out;
    if (ci) {
      var ln = needle.toLowerCase();
      return { test: function(v){ return String(v == null ? '' : v).toLowerCase().includes(ln); } };
    }
    if (exactWhole || suffix === '') {
      return { test: function(v){ return String(v == null ? '' : v).trim() === needle.trim(); } };
    }
    return { test: function(v){ return String(v == null ? '' : v).includes(needle); } };
  }
  var lower = raw.toLowerCase();
  return { test: function(v){ return String(v == null ? '' : v).toLowerCase().includes(lower); } };
}
function __pmUnquote(v) {
  var s = String(v == null ? '' : v).trim();
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) return s.slice(1, -1);
  return s;
}
function __pmSplitChain(selector) {
  var parts = [], buf = '', quote = null, depth = 0, i;
  for (i = 0; i < selector.length; i++) {
    var ch = selector[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && i + 1 < selector.length) { buf += selector[++i]; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; buf += ch; continue; }
    if (ch === '[' || ch === '(') { depth++; buf += ch; continue; }
    if (ch === ']' || ch === ')') { if (depth > 0) depth--; buf += ch; continue; }
    if (depth === 0 && ch === '>' && selector[i + 1] === '>' && selector[i - 1] !== '=') {
      parts.push(buf); buf = ''; i++; continue;
    }
    buf += ch;
  }
  parts.push(buf);
  return parts.map(function(s){ return s.trim(); }).filter(function(s){ return s.length > 0; });
}
function __pmParseBrackets(rest) {
  // rest like [name="x"i][checked=true]
  var opts = [], i = 0;
  while (i < rest.length) {
    while (i < rest.length && rest[i] !== '[') i++;
    if (i >= rest.length) break;
    i++;
    var start = i, quote = null;
    while (i < rest.length) {
      var ch = rest[i];
      if (quote) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) quote = null;
        i++; continue;
      }
      if (ch === '"' || ch === "'") { quote = ch; i++; continue; }
      if (ch === '/' && rest[i - 1] === '=') {
        // regex literal value; find closing unescaped slash
        i++;
        while (i < rest.length) {
          if (rest[i] === '\\') { i += 2; continue; }
          if (rest[i] === '/') { i++; break; }
          i++;
        }
        while (i < rest.length && /[a-z]/i.test(rest[i])) i++;
        continue;
      }
      if (ch === ']') break;
      i++;
    }
    var seg = rest.slice(start, i).trim();
    if (seg) {
      var eq = seg.indexOf('=');
      if (eq > 0) opts.push({ key: seg.slice(0, eq).trim(), value: seg.slice(eq + 1).trim() });
      else opts.push({ key: seg, value: '' });
    }
    i++;
  }
  return opts;
}
function __pmTextOf(el) {
  if (!el) return '';
  var t = el.textContent;
  return __pmNorm(t);
}
function __pmRoleTokens(el) {
  var explicit = (el.getAttribute('role') || '').toLowerCase().trim();
  if (explicit) return explicit.split(/\s+/);
  var tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    var type = (el.getAttribute('type') || 'text').toLowerCase();
    var hasList = el.hasAttribute('list');
    if (type === 'checkbox') return ['checkbox'];
    if (type === 'radio') return ['radio'];
    if (type === 'submit' || type === 'button' || type === 'reset' || type === 'file' || type === 'image') return ['button'];
    if (type === 'range') return ['slider'];
    if (type === 'number') return ['spinbutton'];
    if (type === 'search') return hasList ? ['combobox', 'searchbox'] : ['searchbox'];
    if (type === 'color' || type === 'date' || type === 'datetime-local' || type === 'month' || type === 'time' || type === 'week' || type === 'hidden') return [];
    return hasList ? ['combobox', 'textbox'] : ['textbox'];
  }
  if (tag === 'textarea') return ['textbox'];
  if (tag === 'select') { var size = parseInt(el.getAttribute('size') || '0', 10); return (el.multiple || size > 1) ? ['listbox'] : ['combobox']; }
  if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? ['link'] : ['generic'];
  if (tag === 'button' || tag === 'summary') return ['button'];
  if (tag === 'img') return ['img'];
  if (tag === 'svg') return ['img'];
  if (tag === 'canvas') return ['img'];
  if (/^h[1-6]$/.test(tag)) return ['heading'];
  if (tag === 'ul' || tag === 'ol' || tag === 'menu') return ['list'];
  if (tag === 'li') return ['listitem'];
  if (tag === 'nav') return ['navigation'];
  if (tag === 'main') return ['main'];
  if (tag === 'header') return ['banner'];
  if (tag === 'footer') return ['contentinfo'];
  if (tag === 'aside') return ['complementary'];
  if (tag === 'section') return __pmAccessibleName(el) ? ['region'] : ['generic'];
  if (tag === 'article') return ['article'];
  if (tag === 'form') return ['form'];
  if (tag === 'fieldset' || tag === 'details' || tag === 'optgroup') return ['group'];
  if (tag === 'dialog') return ['dialog'];
  if (tag === 'p') return ['paragraph'];
  if (tag === 'blockquote') return ['blockquote'];
  if (tag === 'table') return ['table'];
  if (tag === 'tr') return ['row'];
  if (tag === 'td') return ['cell'];
  if (tag === 'th') return ['columnheader', 'rowheader'];
  if (tag === 'option') return ['option'];
  if (tag === 'progress') return ['progressbar'];
  if (tag === 'meter') return ['meter'];
  if (tag === 'output') return ['status'];
  if (tag === 'figure') return ['figure'];
  if (tag === 'iframe') return ['iframe'];
  if (tag === 'html') return ['document'];
  if (tag === 'body') return ['generic'];
  if (tag === 'hr') return ['separator'];
  if (tag === 'dl') return ['list', 'generic'];
  if (tag === 'dt') return ['term', 'generic'];
  if (tag === 'dd') return ['definition', 'generic'];
  return ['generic'];
}
function __pmAccessibleName(el) {
  if (!el || el.nodeType !== 1) return '';
  var labelledby = el.getAttribute('aria-labelledby');
  if (labelledby) {
    var parts = labelledby.split(/\s+/).map(function(id){ var r = el.ownerDocument.getElementById(id); return r ? __pmTextOf(r) : ''; }).filter(Boolean);
    if (parts.length) return __pmNorm(parts.join(' '));
  }
  var label = el.getAttribute('aria-label');
  if (label && label.trim()) return __pmNorm(label);
  var tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    var type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'submit' || type === 'button' || type === 'reset') {
      var v = el.getAttribute('value');
      if (v) return __pmNorm(v);
      if (type === 'submit') return 'Submit';
      if (type === 'reset') return 'Reset';
    }
    if (type === 'image') { var alt = el.getAttribute('alt'); if (alt) return __pmNorm(alt); }
  }
  if (tag === 'img') { var alt = el.getAttribute('alt'); if (alt != null) return __pmNorm(alt); }
  // associated <label>
  if (el.labels && el.labels.length) {
    var ltext = Array.from(el.labels).map(function(l){ return __pmTextOf(l); }).filter(Boolean).join(' ');
    if (ltext) return __pmNorm(ltext);
  }
  var title = el.getAttribute('title');
  if (tag === 'button' || tag === 'a' || tag === 'input' || tag === 'select' || tag === 'textarea') {
    var txt = __pmTextOf(el);
    if (txt) return txt;
    if (title && title.trim()) return __pmNorm(title);
    if (tag === 'input') { var val = el.value || ''; if (val.trim()) return __pmNorm(val); }
  }
  if (title && title.trim() && __pmRoleTokens(el).indexOf('button') >= 0) return __pmNorm(title);
  return '';
}
function __pmCheckedState(el) {
  var aria = el.getAttribute('aria-checked');
  if (aria === 'true') return true;
  if (aria === 'mixed') return 'mixed';
  if (aria === 'false') return false;
  if ('checked' in el && typeof el.checked === 'boolean') return el.checked;
  if (el.hasAttribute('checked')) return true;
  return null;
}
function __pmIsDisabled(el) {
  if (el.disabled === true) return true;
  if (el.getAttribute('aria-disabled') === 'true') return true;
  try { if (el.matches(':disabled')) return true; } catch (e) {}
  return false;
}
function __pmRootElements(roots) {
  if (!roots) return Array.from(document.querySelectorAll('*'));
  var out = [];
  for (var r of roots) {
    if (!r) continue;
    out.push(r);
    var desc = r.querySelectorAll('*');
    for (var i = 0; i < desc.length; i++) out.push(desc[i]);
  }
  // de-dup preserving order
  var seen = new Set();
  return out.filter(function(e){ if (seen.has(e)) return false; seen.add(e); return true; });
}
function __pmFromRoots(roots, selector) {
  if (!roots) return Array.from(document.querySelectorAll(selector));
  var out = [], seen = new Set();
  for (var r of roots) {
    if (!r || !r.querySelectorAll) continue;
    var list = r.querySelectorAll(selector);
    for (var i = 0; i < list.length; i++) { if (!seen.has(list[i])) { seen.add(list[i]); out.push(list[i]); } }
  }
  return out;
}
function __pmResolveStep(step, roots) {
  var els = roots || null;
  // Playwright internal engines
  if (step.indexOf('internal:') === 0) {
    var rest = step.slice('internal:'.length);
    var eq = rest.indexOf('=');
    var engine = eq >= 0 ? rest.slice(0, eq) : rest;
    var value = eq >= 0 ? rest.slice(eq + 1) : '';
    if (engine === 'role') {
      var m = /^([^\[]+)([\s\S]*)$/.exec(value);
      if (!m) return [];
      var wanted = m[1].trim().toLowerCase();
      var opts = __pmParseBrackets(m[2]);
      var optMap = {};
      opts.forEach(function(o){ optMap[o.key] = __pmUnquote(o.value); });
      var nameMatcher = opts.some(function(o){ return o.key === 'name'; })
        ? __pmParseMatcher(opts.filter(function(o){ return o.key === 'name'; })[0].value)
        : null;
      var candidates = __pmRootElements(els);
      return candidates.filter(function(el) {
        var roles = __pmRoleTokens(el).map(function(r){ return r.toLowerCase(); });
        if (roles.indexOf(wanted) < 0) return false;
        if (nameMatcher && !nameMatcher.test(__pmAccessibleName(el))) return false;
        if (optMap.checked != null) {
          var want = optMap.checked === 'true';
          var cur = __pmCheckedState(el);
          if (want) { if (cur !== true) return false; }
          else { if (cur === true) return false; }
        }
        if (optMap.disabled != null) {
          var wantDis = optMap.disabled === 'true';
          if (__pmIsDisabled(el) !== wantDis) return false;
        }
        if (optMap.level != null) {
          var lvl = el.getAttribute('aria-level');
          if (lvl == null) { var hm = /^h([1-6])$/.exec(el.tagName.toLowerCase()); if (hm) lvl = hm[1]; }
          if (String(lvl) !== String(optMap.level)) return false;
        }
        if (optMap.selected != null) {
          var sel = el.getAttribute('aria-selected') === 'true' || el.selected === true;
          if (sel !== (optMap.selected === 'true')) return false;
        }
        return true;
      });
    }
    if (engine === 'text') {
      var matcher = __pmParseMatcher(value);
      var all = __pmRootElements(els);
      var matches = all.filter(function(el) {
        var tag = el.tagName.toLowerCase();
        if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return false;
        return matcher.test(__pmTextOf(el));
      });
      var matchSet = new Set(matches);
      // Playwright prefers the smallest element carrying the text: drop any
      // match that has a matched descendant.
      return matches.filter(function(el) {
        var descendants = el.querySelectorAll('*');
        for (var i = 0; i < descendants.length; i++) {
          if (matchSet.has(descendants[i])) return false;
        }
        return true;
      });
    }
    if (engine === 'label') {
      var lm = __pmParseMatcher(value);
      var controls = __pmRootElements(els).filter(function(el) {
        var tag = el.tagName.toLowerCase();
        return tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button' || tag === 'output' || tag === 'meter' || tag === 'progress';
      });
      return controls.filter(function(el) {
        var tags = [];
        if (el.labels && el.labels.length) {
          for (var i = 0; i < el.labels.length; i++) tags.push(__pmTextOf(el.labels[i]));
        }
        var al = el.getAttribute('aria-label'); if (al) tags.push(__pmNorm(al));
        var lb = el.getAttribute('aria-labelledby');
        if (lb) {
          lb.split(/\s+/).forEach(function(id){ var r = el.ownerDocument.getElementById(id); if (r) tags.push(__pmTextOf(r)); });
        }
        return tags.some(function(t){ return t && lm.test(t); });
      });
    }
    if (engine === 'attr' || engine === 'testid') {
      var isTest = engine === 'testid';
      var rawAttr = value.trim();
      if (isTest && rawAttr.indexOf('=') < 0) {
        var testVal = __pmUnquote(rawAttr);
        return __pmRootElements(els).filter(function(el) {
          return el.getAttribute('data-testid') === testVal;
        });
      }
      var mm = /^\s*\[?([\w:-]+)\s*=\s*([\s\S]+?)\]?\s*$/.exec(value);
      if (!mm) return [];
      var attrName = mm[1];
      var attrVal = mm[2];
      var am = __pmParseMatcher(attrVal);
      return __pmRootElements(els).filter(function(el) {
        if (!el.hasAttribute(attrName)) return false;
        var actual = el.getAttribute(attrName);
        if (isTest) return String(actual) === String(attrVal.replace(/^["']|["']$/g, ''));
        return am.test(actual);
      });
    }
    return [];
  }
  // Aliases used by raw sugar/string forms
  if (step.indexOf('role=') === 0) return __pmResolveStep('internal:role=' + step.slice(5), els);
  if (step.indexOf('text=') === 0) return __pmResolveStep('internal:text=' + step.slice(5), els);
  if (step.indexOf('label=') === 0) return __pmResolveStep('internal:label=' + step.slice(6), els);
  if (step.indexOf('placeholder=') === 0) return __pmResolveStep('internal:attr=[placeholder=' + step.slice(12) + ']', els);
  if (step.indexOf('testid=') === 0) return __pmResolveStep('internal:testid=' + step.slice(7), els);
  if (step.indexOf('xpath=') === 0 || step.indexOf('/') === 0 || step.indexOf('..') === 0) {
    var xp = step.indexOf('xpath=') === 0 ? step.slice(6) : step;
    var xres = [];
    var scopes = els || [document];
    scopes.forEach(function(ctx) {
      try {
        var result = document.evaluate(xp, ctx, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        for (var i = 0; i < result.snapshotLength; i++) {
          var n = result.snapshotItem(i);
          if (n && n.nodeType === 1) xres.push(n);
        }
      } catch (e) {}
    });
    var xseen = new Set();
    return xres.filter(function(e){ if (xseen.has(e)) return false; xseen.add(e); return true; });
  }
  var css = step.indexOf('css=') === 0 ? step.slice(4) : step;
  // Support :visible pseudo (common Playwright extension) by fallback filtering.
  if (css.indexOf(':visible') >= 0) {
    css = css.replace(/:visible/g, '');
    var vis = __pmFromRoots(els, css).filter(function(el){ var r = el.getBoundingClientRect(); return r.width > 0 || r.height > 0; });
    return vis;
  }
  try { return __pmFromRoots(els, css); } catch (e) { return []; }
}
function __pmResolveSelector(selector, initialRoots) {
  var parts = __pmSplitChain(String(selector || ''));
  var current = initialRoots || null;
  var hasResult = false;
  for (var p = 0; p < parts.length; p++) {
    var step = parts[p];
    if (step.indexOf('nth=') === 0) {
      var rawN = parseInt(step.slice(4), 10);
      if (!current || isNaN(rawN)) { current = []; hasResult = true; continue; }
      var idx = rawN < 0 ? current.length + rawN : rawN;
      current = (idx >= 0 && idx < current.length) ? [current[idx]] : [];
      hasResult = true;
      continue;
    }
    current = __pmResolveStep(step, hasResult ? (current || []) : null);
    hasResult = true;
  }
  return current || [];
}
`

export function buildSelectorEval(selector: string, tail: string): string {
  return `(() => { ${SELECTOR_HELPERS_JS}; const __pmEls = __pmResolveSelector(${JSON.stringify(selector)}); return (${tail}); })()`
}

export function resolveCountExpression(selector: string): string {
  return buildSelectorEval(selector, '__pmEls.length')
}

/** Element object expression (objectId when returnByValue=false). */
export function resolveElementExpression(selector: string, index = 0): string {
  return buildSelectorEval(
    selector,
    `(() => { const __pmEl = __pmEls[${index}]; return __pmEl || null; })()`,
  )
}

/** Script text for `Runtime.callFunctionOn` on a resolved element object. */
export function callOnElement(fnBody: string): string {
  return `function(...args) { ${fnBody} }`
}

export const ELEMENT_VISIBLE_FN = String.raw`function() {
  if (!this || !this.isConnected) return false;
  var r = this.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  var cs = window.getComputedStyle(this);
  if (!cs || cs.visibility === 'hidden' || cs.display === 'none') return false;
  return true;
}`

export const ELEMENT_RECT_FN = String.raw`function() {
  if (!this || !this.isConnected) return null;
  try { this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (e) { try { this.scrollIntoView(); } catch (e2) {} }
  var r = this.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}`
