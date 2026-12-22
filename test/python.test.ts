import { describe, expect, it } from 'vitest';
import { extractPython } from '../src/extract/python.js';
import { initPython } from '../src/extract/python-node.js';
import { extractFile } from '../src/extract/index.js';
import { isTestPath } from '../src/extract/common.js';
import type { Extraction, RawRef } from '../src/contracts.js';
import type { ScanFile } from '../src/scan.js';

function file(path: string, content: string): ScanFile {
  return { path, content, hash: 'h', size: content.length, language: 'python' };
}

const deps = (refs: RawRef[]) => refs.filter((r) => r.type === 'imports' || r.type === 'type-depends-on');
const row = (r: RawRef) => [r.line, r.type, r.targetText, r.metadata.specifiers];

// The parser is loaded once, before the suites below build their fixtures at collection time.
await initPython();

describe('python extractor', () => {
  describe('imports', () => {
    const SRC = [
      'import os, a.b as c', // 1
      'from x.y import (p, q as r)', // 2
      'from . import sib', // 3
      'from ..up import thing', // 4
      'from .pkg.mod import *', // 5
      'from __future__ import annotations', // 6
      'import json', // 7
    ].join('\n');
    const out = extractPython(file('src/m.py', SRC));

    it('gives one runtime ref per imported module, with the module text as written', () => {
      expect(deps(out.refs).map(row)).toEqual([
        [1, 'imports', 'a.b', []], // refs on one line are ordered by target text
        [1, 'imports', 'os', []],
        [2, 'imports', 'x.y', ['p', 'q']],
        [3, 'imports', '.', ['sib']],
        [4, 'imports', '..up', ['thing']],
        [5, 'imports', '.pkg.mod', ['*']],
        [7, 'imports', 'json', []],
      ]);
    });

    it('records the relative level and the bindings the import creates', () => {
      const by = (t: string) => deps(out.refs).find((r) => r.targetText === t)!;
      expect(by('..up').metadata).toMatchObject({ level: 2, module: 'up', form: 'from' });
      expect(by('.').metadata).toMatchObject({ level: 1, module: '' });
      expect(by('x.y').metadata.bindings).toEqual([
        { local: 'p', imported: 'p' },
        { local: 'r', imported: 'q' },
      ]);
      expect(by('a.b').metadata).toMatchObject({ level: 0, form: 'import', bindings: [{ local: 'c', imported: '*' }] });
      expect(by('os').metadata.bindings).toEqual([{ local: 'os', imported: '*' }]);
    });

    it('does not turn the __future__ compiler directive into a dependency', () => {
      expect(out.refs.some((r) => r.targetText === '__future__')).toBe(false);
    });

    it('attaches every import to the file and keeps line evidence', () => {
      const first = deps(out.refs)[0]!;
      expect(first.sourceId).toBe('file:src/m.py');
      expect(first.evidence).toBe('import os, a.b as c');
    });
  });

  describe('type-checking imports', () => {
    const SRC = [
      'import typing', // 1
      'from typing import TYPE_CHECKING', // 2
      'if TYPE_CHECKING:', // 3
      '    from models import User', // 4
      '    import heavy', // 5
      'else:', // 6
      '    from fallback import User', // 7
      'if typing.TYPE_CHECKING:', // 8
      '    from other import Thing', // 9
      'if DEBUG:', // 10
      '    from dbg import tools', // 11
      'from models import Real', // 12
    ].join('\n');
    const out = extractPython(file('a.py', SRC));

    it('marks imports under TYPE_CHECKING as type-depends-on and never as imports', () => {
      expect(deps(out.refs).map(row)).toEqual([
        [1, 'imports', 'typing', []],
        [2, 'imports', 'typing', ['TYPE_CHECKING']],
        [4, 'type-depends-on', 'models', ['User']],
        [5, 'type-depends-on', 'heavy', []],
        [7, 'imports', 'fallback', ['User']],
        [9, 'type-depends-on', 'other', ['Thing']],
        [11, 'imports', 'dbg', ['tools']],
        [12, 'imports', 'models', ['Real']],
      ]);
    });
  });

  describe('imports inside functions and dynamic imports', () => {
    const SRC = [
      'import importlib', // 1
      'def lazy():', // 2
      '    import heavy', // 3
      '    mod = importlib.import_module("plugins.one")', // 4
      '    other = __import__("plugins.two")', // 5
      '    bad = importlib.import_module(name)', // 6
      '    f = importlib.import_module(f"plugins.{x}")', // 7
      '    rel = importlib.import_module(".x", "pkg")', // 8
    ].join('\n');
    const out = extractPython(file('a.py', SRC));

    it('flags function-level imports as dynamic so cycle analysis can skip them', () => {
      const heavy = deps(out.refs).find((r) => r.targetText === 'heavy')!;
      expect(heavy.type).toBe('imports');
      expect(heavy.metadata).toMatchObject({ dynamic: true, scope: 'function' });
      const top = deps(out.refs).find((r) => r.targetText === 'importlib')!;
      expect(top.metadata.dynamic).toBeUndefined();
    });

    it('records import_module and __import__ with a literal name, and only those', () => {
      const dyn = deps(out.refs).filter((r) => r.metadata.form === 'dynamic');
      expect(dyn.map((r) => [r.line, r.targetText, r.metadata.dynamic])).toEqual([
        [4, 'plugins.one', true],
        [5, 'plugins.two', true],
      ]);
    });
  });

  describe('entities', () => {
    const SRC = [
      'MAX_RETRIES = 3', // 1
      'SECRET_TOKEN = "hunter2hunter2"', // 2
      'cache = {}', // 3
      '', // 4
      'class Base(Parent, pkg.Mixin, Generic[T], metaclass=Meta):', // 5
      '    """Doc."""', // 6
      '    class Inner:', // 7
      '        pass', // 8
      '    def run(self):', // 9
      '        def nested(): pass', // 10
      '        return 1', // 11
      '    @property', // 12
      '    def size(self): return 1', // 13
      '    @size.setter', // 14
      '    def size(self, v): pass', // 15
      '    async def go(self): pass', // 16
      '    def _hidden(self): pass', // 17
      '', // 18
      '@decorator', // 19
      'def helper(x):', // 20
      '    return x', // 21
      'async def fetch(): pass', // 22
      'def _private(): pass', // 23
      'if sys.platform == "win32":', // 24
      '    def plat(): pass', // 25
      'else:', // 26
      '    def plat(): pass', // 27
    ].join('\n');
    const out = extractPython(file('pkg/mod.py', SRC));
    const byId = (id: string) => out.entities.find((e) => e.id === id)!;

    it('creates a file entity plus classes, methods, functions and constants with hand-checked ids', () => {
      expect(out.entities.map((e) => e.id)).toEqual([
        'file:pkg/mod.py',
        'variable:pkg/mod.py#MAX_RETRIES',
        'variable:pkg/mod.py#SECRET_TOKEN',
        'class:pkg/mod.py#Base',
        'class:pkg/mod.py#Base.Inner',
        'method:pkg/mod.py#Base.run',
        'method:pkg/mod.py#Base.size',
        'method:pkg/mod.py#Base.go',
        'method:pkg/mod.py#Base._hidden',
        'function:pkg/mod.py#helper',
        'function:pkg/mod.py#fetch',
        'function:pkg/mod.py#_private',
        'function:pkg/mod.py#plat',
        'function:pkg/mod.py#plat~2',
      ]);
    });

    it('does not enter function bodies and skips lower-case module variables', () => {
      expect(out.entities.some((e) => e.name === 'nested' || e.name === 'cache')).toBe(false);
    });

    it('merges a property getter and its setter into one method that spans both', () => {
      const size = byId('method:pkg/mod.py#Base.size');
      expect([size.line_start, size.line_end]).toEqual([12, 15]);
    });

    it('sets lines, parent, visibility and export names', () => {
      const helper = byId('function:pkg/mod.py#helper');
      expect([helper.line_start, helper.line_end]).toEqual([19, 21]);
      expect(helper.metadata).toMatchObject({ parentId: 'file:pkg/mod.py', exported: true, exportNames: ['helper'] });
      expect(helper.visibility).toBe('public');
      const priv = byId('function:pkg/mod.py#_private');
      expect(priv.visibility).toBe('private');
      expect(priv.metadata.exported).toBe(false);
      const run = byId('method:pkg/mod.py#Base.run');
      expect(run.metadata.parentId).toBe('class:pkg/mod.py#Base');
      expect(run.metadata.exported).toBe(false);
      expect(byId('method:pkg/mod.py#Base._hidden').visibility).toBe('private');
      expect(byId('class:pkg/mod.py#Base.Inner').metadata.parentId).toBe('class:pkg/mod.py#Base');
    });

    it('never stores a constant\'s value in evidence', () => {
      const e = byId('variable:pkg/mod.py#SECRET_TOKEN');
      expect(JSON.stringify(e)).not.toContain('hunter2');
      expect(e.metadata.evidence).toBe('SECRET_TOKEN');
    });

    it('emits extends for each positional base and ignores keyword arguments', () => {
      const ext = out.refs.filter((r) => r.type === 'extends');
      expect(ext.map((r) => [r.sourceId, r.targetText, r.line])).toEqual([
        ['class:pkg/mod.py#Base', 'Generic', 5],
        ['class:pkg/mod.py#Base', 'Parent', 5],
        ['class:pkg/mod.py#Base', 'pkg.Mixin', 5],
      ]);
    });

    it('sets the language and line count on the file entity', () => {
      const f = byId('file:pkg/mod.py');
      expect(f.language).toBe('python');
      expect(f.line_end).toBe(27);
      expect(f.metadata.syntaxErrors).toBe(0);
    });
  });

  describe('bad input', () => {
    it('keeps what it can read from a file with a syntax error and counts the errors', () => {
      const out = extractPython(file('bad.py', 'import os\ndef (:\nimport sys\nclass Ok: pass\n'));
      expect(out.error).toBeUndefined();
      const f = out.entities.find((e) => e.kind === 'file')!;
      expect(f.metadata.syntaxErrors as number).toBeGreaterThan(0);
      expect(deps(out.refs).map((r) => r.targetText)).toContain('os');
      expect(out.entities.some((e) => e.id === 'class:bad.py#Ok')).toBe(true);
    });

    it('handles an empty file and a file of only comments', () => {
      for (const src of ['', '# nothing here\n']) {
        const out = extractPython(file('e.py', src));
        expect(out.entities.map((e) => e.kind)).toEqual(['file']);
        expect(out.refs).toEqual([]);
        expect(out.error).toBeUndefined();
      }
    });

    it('reports the same lines for CRLF and LF sources', () => {
      const lf = extractPython(file('a.py', 'import a\n\nimport b\n'));
      const crlf = extractPython(file('a.py', 'import a\r\n\r\nimport b\r\n'));
      expect(deps(crlf.refs).map(row)).toEqual(deps(lf.refs).map(row));
      expect(deps(lf.refs).map((r) => r.line)).toEqual([1, 3]);
    });

    it('survives a very long chain of nested blocks without recursing on depth', () => {
      const depth = 400;
      let src = '';
      for (let i = 0; i < depth; i++) src += ' '.repeat(i) + 'if x:\n';
      src += ' '.repeat(depth) + 'import deep\n';
      let out: Extraction | undefined;
      expect(() => (out = extractPython(file('deep.py', src)))).not.toThrow();
      expect(out!.error === undefined ? deps(out!.refs).map((r) => r.targetText) : []).toEqual(['deep']);
    });

    it('is deterministic: the same file gives the same output twice', () => {
      const src = 'import b\nimport a\nclass C(B): pass\n';
      expect(extractPython(file('a.py', src))).toEqual(extractPython(file('a.py', src)));
    });
  });

  describe('calls', () => {
    const calls = (src: string) =>
      extractPython(file('a.py', src))
        .refs.filter((r) => r.type === 'calls')
        .map((r) => [r.sourceId, r.targetText, r.line]);

    it('records plain, dotted and self calls made inside a function or method, attributed to it', () => {
      const src = [
        'class C:', // 1
        '    def step(self):', // 2
        '        helper()', // 3
        '        self.other()', // 4
        '        mod.sub.go()', // 5
        '    def other(self): pass', // 6
        'def top():', // 7
        '    self.nope()', // 8
      ].join('\n');
      expect(calls(src)).toEqual([
        ['method:a.py#C.step', 'helper', 3],
        ['method:a.py#C.step', 'this.other', 4],
        ['method:a.py#C.step', 'mod.sub.go', 5],
        ['function:a.py#top', 'self.nope', 8],
      ]);
    });

    it('ignores calls outside any function, and callees that are a call result or a subscript', () => {
      const src = ['helper()', 'class C:', '    x = make()', 'def f():', '    super().init()', '    items[0]()', '    a().b()'].join('\n');
      // `super()` and `a()` are real calls and stay; the calls made on their results and on items[0] are not names.
      expect(calls(src).map((c) => c[1])).toEqual(['super', 'a']);
    });

    it('does not record a name that a parameter, assignment, loop, with, except, import or inner def rebinds', () => {
      const src = [
        'def a(helper): helper()', // parameter
        'def b(*helper): helper()', // splat parameter
        'def c(helper=1): helper()', // default parameter
        'def d():', // assignment
        '    helper = pick()',
        '    helper()',
        'def e():', // loop target
        '    for helper in xs: helper()',
        'def f():', // with ... as
        '    with open(p) as helper: helper()',
        'def g():', // except ... as
        '    try: pass',
        '    except E as helper: helper()',
        'def h():', // function-level import
        '    from m import helper',
        '    helper()',
        'def i():', // inner def
        '    def helper(): pass',
        '    helper()',
        'def j(): return [helper() for helper in xs]', // comprehension variable
        'def k(): return (lambda helper: helper())', // lambda parameter
        'def m():',
        '    if (helper := get()): helper()', // walrus
      ].join('\n');
      // Only the calls that produce the rebinding values (pick, open, get) survive; none of them is `helper`.
      expect(calls(src).map((c) => c[1])).toEqual(['pick', 'open', 'get']);
    });

    it('leaves default-value calls out and attributes a nested function call to the enclosing function', () => {
      const src = ['def f(x=seed()):', '    def inner():', '        work()', '    inner()'].join('\n');
      expect(calls(src)).toEqual([
        ['function:a.py#f', 'work', 3],
      ]);
    });

    it('merges repeated calls to one target into one ref with the first line and all lines', () => {
      const src = ['def f():', '    go()', '    x = 1', '    go()'].join('\n');
      const out = extractPython(file('a.py', src)).refs.filter((r) => r.type === 'calls');
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ targetText: 'go', line: 2, metadata: { lines: [2, 4] } });
      expect(out[0]!.evidence).toBe('go()');
    });

    it('lets the body of an overloaded or property-merged definition keep all its calls on one entity', () => {
      const src = ['@property', 'def v(self): return one()', '@v.setter', 'def v(self, x): two()'].join('\n');
      const refs = calls(src);
      expect(refs.map((r) => r[1])).toEqual(['one', 'two']);
      expect(new Set(refs.map((r) => r[0])).size).toBe(1);
    });
  });

  describe('wiring', () => {
    it('extractFile dispatches python files to this extractor', () => {
      const out = extractFile(file('a.py', 'import os\n'));
      expect(deps(out.refs).map((r) => r.targetText)).toEqual(['os']);
    });

    it('treats test_*.py, *_test.py and conftest.py as test files', () => {
      expect(isTestPath('pkg/test_users.py')).toBe(true);
      expect(isTestPath('pkg/users_test.py')).toBe(true);
      expect(isTestPath('pkg/conftest.py')).toBe(true);
      expect(isTestPath('pkg/contest.py')).toBe(false);
      expect(isTestPath('pkg/latest_users.py')).toBe(false);
    });
  });
});
