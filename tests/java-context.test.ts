import { describe, expect, it } from 'vitest'
import { collectJavaVarTypes, countJavaCallArgs, javaSignatureParams, refineJavaCandidates, type JavaCandidate } from '../src/main/code-index/java-context'

const cand = (over: Partial<JavaCandidate>): JavaCandidate => ({
  name: 'formatNow',
  kind: 'method',
  line: 1,
  col: 0,
  path: '/p/DateUtils.java',
  containerName: 'DateUtils',
  signature: null,
  ...over,
})

describe('Java 调用上下文消歧（纯语法）', () => {
  it('静态调用按接收者类收窄 + 参数个数选重载', () => {
    const text = 'class A { void f() { DateUtils.formatNow(); } }'
    const pool = [
      cand({ line: 101, signature: 'public static String formatNow()' }),
      cand({ line: 111, signature: 'public static String formatNow(String pattern)' }),
      cand({ line: 5, containerName: 'Other', name: 'formatNow', signature: 'void formatNow()' }),
    ]
    const one = refineJavaCandidates(text, text.indexOf('formatNow'), 'formatNow', pool)
    expect(one.map((c) => c.line)).toEqual([101])
    const withArg = 'class A { void f() { DateUtils.formatNow("x"); } }'
    const two = refineJavaCandidates(withArg, withArg.indexOf('formatNow'), 'formatNow', pool)
    expect(two.map((c) => c.line)).toEqual([111])
  })

  it('实例调用按局部变量/参数/字段声明推断接收者类型', () => {
    const text = `class A {
  private Foo f;
  void run(Bar b) {
    Foo local = new Foo();
    local.hello();
    b.hello();
    this.f.hello();
  }
}`
    const pool = [
      cand({ path: '/p/Foo.java', line: 3, name: 'hello', containerName: 'Foo', signature: 'void hello()' }),
      cand({ path: '/p/Bar.java', line: 7, name: 'hello', containerName: 'Bar', signature: 'void hello()' }),
    ]
    const local = refineJavaCandidates(text, text.indexOf('local.hello') + 'local.'.length, 'hello', pool)
    expect(local.map((c) => c.containerName)).toEqual(['Foo'])
    const param = refineJavaCandidates(text, text.indexOf('b.hello') + 2, 'hello', pool)
    expect(param.map((c) => c.containerName)).toEqual(['Bar'])
    const field = refineJavaCandidates(text, text.indexOf('f.hello') + 2, 'hello', pool)
    expect(field.map((c) => c.containerName)).toEqual(['Foo'])
  })

  it('var x = new Foo() 也能推断接收者类型；未知接收者不错误过滤', () => {
    const text = `class A { void run() { var box = new ToolBox<String>(); box.open(); unknown.open(); } }`
    const pool = [
      cand({ path: '/p/Box.java', line: 2, name: 'open', containerName: 'ToolBox', signature: 'void open()' }),
      cand({ path: '/p/Crate.java', line: 9, name: 'open', containerName: 'Crate', signature: 'void open()' }),
    ]
    const typed = refineJavaCandidates(text, text.indexOf('box.open') + 4, 'open', pool)
    expect(typed.map((c) => c.containerName)).toEqual(['ToolBox'])
    const unknown = refineJavaCandidates(text, text.indexOf('unknown.open') + 8, 'open', pool)
    expect(unknown.length).toBe(2)
  })

  it('new Foo() 构造器优先；类型引用排除构造函数伪方法', () => {
    const pool = [
      cand({ name: 'DateUtils', kind: 'class', line: 21, containerName: null, signature: 'public final class DateUtils' }),
      cand({ name: 'DateUtils', kind: 'method', line: 49, containerName: 'DateUtils', signature: 'private DateUtils()' }),
    ]
    const newText = 'class A { Object x = new DateUtils(); }'
    const ctor = refineJavaCandidates(newText, newText.indexOf('new DateUtils') + 4, 'DateUtils', pool)
    expect(ctor.length).toBe(1)
    expect(ctor[0].line).toBe(49)

    const typeText = 'class A { DateUtils d; }'
    const typ = refineJavaCandidates(typeText, typeText.indexOf('DateUtils') + 2, 'DateUtils', pool)
    expect(typ.map((c) => c.kind)).toEqual(['class'])
  })

  it('无显式构造器时 new Foo() 回落到类声明；类型作为成员访问接收者不显示构造器', () => {
    const pool = [
      cand({ name: 'Empty', kind: 'class', line: 1, containerName: null, signature: 'class Empty' }),
      cand({ name: 'Empty', kind: 'method', line: 9, containerName: 'Empty', signature: 'private Empty()' }),
    ]
    const newText = 'class A { Object x = new Empty(); }'
    const cls = refineJavaCandidates(newText, newText.indexOf('new Empty') + 4, 'Empty', [
      pool[0],
      cand({ name: 'Empty', kind: 'method', line: 2, containerName: 'Other', signature: 'void Empty()' }),
    ])
    expect(cls.map((c) => c.kind)).toEqual(['class'])
    const recv = 'class A { void f() { DateUtils.formatNow(); } }'
    const r = refineJavaCandidates(
      recv,
      recv.indexOf('DateUtils') + 2,
      'DateUtils',
      pool.map((c) => ({ ...c, name: 'DateUtils' })),
    )
    expect(r.map((c) => c.kind)).toEqual(['class'])
  })

  it('裸调用优先同文件方法；同文件无声明时保留跨文件候选', () => {
    const text = 'class A { void run() { helper(); } void helper() {} }'
    const pool = [
      cand({ path: '/p/A.java', line: 1, name: 'helper', containerName: 'A', signature: 'void helper()' }),
      cand({ path: '/p/B.java', line: 2, name: 'helper', containerName: 'B', signature: 'void helper()' }),
    ]
    const same = refineJavaCandidates(text, text.indexOf('helper()') + 1, 'helper', pool, { currentPath: '/p/A.java' })
    expect(same.map((c) => c.path)).toEqual(['/p/A.java'])
    const onlyOther = refineJavaCandidates(text, text.indexOf('helper()') + 1, 'helper', [pool[1]], { currentPath: '/p/A.java' })
    expect(onlyOther.map((c) => c.path)).toEqual(['/p/B.java'])
  })

  it('参数个数解析：嵌套调用/字符串/泛型/注解', () => {
    const text = 'class A { void f() { foo(bar(1, 2), "a,b", new Map<String, Integer>()); } }'
    const open = text.indexOf('foo(') + 3
    expect(countJavaCallArgs(text, open)).toBe(3)
    expect(countJavaCallArgs('x()', 1)).toBe(0)
    expect(countJavaCallArgs('x(/* c */)', 1)).toBe(0)
    expect(javaSignatureParams('@PostMapping("/x") public String foo(@RequestParam String x)')).toEqual({ count: 1, varargs: false })
    expect(javaSignatureParams('void log(String fmt, Object... args)')).toEqual({ count: 2, varargs: true })
    expect(javaSignatureParams('public final class DateUtils')).toBeNull()
  })

  it('varargs 匹配任意 >= 固定参数个数；参数表解析不了时不误杀', () => {
    const text = 'class A { void f() { log("a", 1, 2); } }'
    const pool = [
      cand({ path: '/p/L.java', line: 1, name: 'log', containerName: 'L', signature: 'void log(String fmt, Object... args)' }),
      cand({ path: '/p/O.java', line: 2, name: 'log', containerName: 'O', signature: 'void log(String fmt)' }),
    ]
    const picked = refineJavaCandidates(text, text.indexOf('log(') + 1, 'log', pool)
    expect(picked.map((c) => c.path)).toEqual(['/p/L.java'])
  })

  it('collectJavaVarTypes 识别字段/参数/局部变量/泛型与数组，排除方法名', () => {
    const map = collectJavaVarTypes(`package p;
public class A<T extends Foo> {
  private Map<String, List<Integer>> cache;
  final String[] names = null;
  public Result run(@RequestParam(value = "x") final Foo f, Bar[] bs) {
    Result r;
    var inferred = new ToolBox<X>();
    return null;
  }
}`)
    expect(map.get('cache')).toBe('Map')
    expect(map.get('names')).toBe('String')
    expect(map.get('f')).toBe('Foo')
    expect(map.get('bs')).toBe('Bar')
    expect(map.get('r')).toBe('Result')
    expect(map.get('inferred')).toBe('ToolBox')
    expect(map.has('run')).toBe(false)
  })

  it('候选只有一个或找不到词边界时原样返回（幂等）', () => {
    const pool = [cand({ line: 1 }), cand({ line: 2 })]
    expect(refineJavaCandidates('x', 0, 'x', [pool[0]])).toEqual([pool[0]])
    expect(refineJavaCandidates('DateUtils.formatNow()', 3, 'formatNow', pool)).toEqual(pool)
  })
})
