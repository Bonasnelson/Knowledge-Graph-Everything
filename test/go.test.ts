import { describe, expect, it } from 'vitest';
import { extractGo } from '../src/extract/go.js';
import { initGo } from '../src/extract/go-node.js';
import { extractFile } from '../src/extract/index.js';
import { isTestPath } from '../src/extract/common.js';
import type { RawRef } from '../src/contracts.js';
import type { ScanFile } from '../src/scan.js';

function file(path: string, content: string): ScanFile {
  return { path, content, hash: 'h', size: content.length, language: 'go' };
}

// The parser is loaded once, before the suites below build their fixtures at collection time.
await initGo();

const ofType = (refs: RawRef[], type: string) => refs.filter((r) => r.type === type);

describe('go extractor', () => {
  describe('entities', () => {
    const SRC = [
      'package svc', // 1
      '', // 2
      'type Server struct {', // 3
      '\tname string', // 4
      '}', // 5
      'type Handler interface{ Serve() }', // 6
      'type ID int', // 7
      'type Alias = string', // 8
      'type (', // 9
      '\tA struct{}', // 10
      '\tb int', // 11
      ')', // 12
      'const MaxN = 3', // 13
      'const hidden = 1', // 14
      'var (', // 15
      '\tDefault = New()', // 16
      '\tlocal int', // 17
      ')', // 18
      'func New() *Server { return nil }', // 19
      'func (s *Server) Serve() {}', // 20
      'func (Server) Plain() {}', // 21
      'func (b *Box[T]) Get() T { var z T; return z }', // 22
      'func helper() {}', // 23
      'func init() {}', // 24
      'func init() {}', // 25
    ].join('\n');
    const out = extractGo(file('svc/server.go', SRC));
    const byId = new Map(out.entities.map((e) => [e.id, e]));

    it('creates the file, types, functions, methods and exported constants with hand-checked ids', () => {
      expect(out.entities.map((e) => e.id).sort()).toEqual(
        [
          'file:svc/server.go',
          'class:svc/server.go#Server',
          'interface:svc/server.go#Handler',
          'type:svc/server.go#ID',
          'type:svc/server.go#Alias',
          'class:svc/server.go#A',
          'type:svc/server.go#b',
          'variable:svc/server.go#MaxN',
          'variable:svc/server.go#Default',
          'function:svc/server.go#New',
          'method:svc/server.go#Server.Serve',
          'method:svc/server.go#Server.Plain',
          'method:svc/server.go#Box.Get',
          'function:svc/server.go#helper',
          'function:svc/server.go#init',
          'function:svc/server.go#init~2',
        ].sort(),
      );
    });

    it('marks capitalised names exported and the rest private', () => {
      expect(byId.get('class:svc/server.go#Server')!.visibility).toBe('public');
      expect(byId.get('class:svc/server.go#Server')!.metadata.exported).toBe(true);
      expect(byId.get('function:svc/server.go#helper')!.visibility).toBe('private');
      expect(byId.get('function:svc/server.go#helper')!.metadata.exported).toBe(false);
      expect(byId.get('type:svc/server.go#b')!.metadata.exported).toBe(false);
    });

    it('keeps the package name and the receiver type, with line ranges', () => {
      expect(byId.get('file:svc/server.go')!.metadata.package).toBe('svc');
      expect(byId.get('method:svc/server.go#Box.Get')!.metadata.receiver).toBe('Box');
      expect(byId.get('method:svc/server.go#Server.Serve')!.metadata.receiver).toBe('Server');
      const s = byId.get('class:svc/server.go#Server')!;
      expect([s.line_start, s.line_end]).toEqual([3, 5]);
      expect(byId.get('method:svc/server.go#Server.Serve')!.line_start).toBe(20);
    });

    it('does not store a constant value and skips unexported constants and variables', () => {
      expect(byId.get('variable:svc/server.go#MaxN')!.metadata.evidence).toBe('MaxN');
      expect(byId.has('variable:svc/server.go#hidden')).toBe(false);
      expect(byId.has('variable:svc/server.go#local')).toBe(false);
    });

    it('attaches declarations to the file, and a method to its type when the type is in the same file', () => {
      const parent = (id: string) => byId.get(id)!.metadata.parentId;
      expect(parent('function:svc/server.go#New')).toBe('file:svc/server.go');
      expect(parent('class:svc/server.go#Server')).toBe('file:svc/server.go');
      expect(parent('method:svc/server.go#Server.Serve')).toBe('class:svc/server.go#Server');
      expect(parent('method:svc/server.go#Box.Get')).toBe('file:svc/server.go'); // Box is declared in another file
    });
  });

  describe('imports', () => {
    const SRC = [
      'package svc', // 1
      'import (', // 2
      '\t"fmt"', // 3
      '\tstr "strings"', // 4
      '\t_ "embed"', // 5
      '\t. "m/dot"', // 6
      '\t"example.com/app/internal/util"', // 7
      '\t"gopkg.in/yaml.v3"', // 8
      '\t"example.com/app/v2"', // 9
      ')', // 10
      'import "os"', // 11
      'type T struct { c util.Config }', // 12
      'func f() { util.Do(); str.ToUpper(""); fmt.Println(); util.Do(); _ = yaml.Marshal }', // 13
    ].join('\n');
    const out = extractGo(file('svc/a.go', SRC));
    const imports = ofType(out.refs, 'imports');
    const by = (t: string) => imports.find((r) => r.targetText === t)!;

    it('gives one imports ref per spec with the path as written, in source order', () => {
      expect(imports.map((r) => [r.line, r.targetText])).toEqual([
        [3, 'fmt'],
        [4, 'strings'],
        [5, 'embed'],
        [6, 'm/dot'],
        [7, 'example.com/app/internal/util'],
        [8, 'gopkg.in/yaml.v3'],
        [9, 'example.com/app/v2'],
        [11, 'os'],
      ]);
    });

    it('records alias, blank and dot imports', () => {
      expect(by('strings').metadata).toMatchObject({ alias: 'str', form: 'import' });
      expect(by('embed').metadata).toMatchObject({ blank: true });
      expect(by('m/dot').metadata).toMatchObject({ dot: true });
      expect(by('fmt').metadata.alias).toBeUndefined();
    });

    it('records the names used through each import, from calls and from types, once each', () => {
      expect(by('example.com/app/internal/util').metadata.uses).toEqual(['Config', 'Do']);
      expect(by('strings').metadata.uses).toEqual(['ToUpper']);
      expect(by('fmt').metadata.uses).toEqual(['Println']);
      expect(by('os').metadata.uses).toEqual([]);
    });

    it('guesses the package name from a versioned or dotted path', () => {
      expect(by('gopkg.in/yaml.v3').metadata.uses).toEqual(['Marshal']);
      expect(by('example.com/app/v2').metadata.name).toBe('app');
    });

    it('keeps line evidence on the import', () => {
      expect(by('os').evidence).toBe('import "os"');
    });
  });

  describe('embedding', () => {
    const SRC = [
      'package p', // 1
      'type S struct {', // 2
      '\tutil.Base', // 3
      '\t*Logger', // 4
      '\tGen[int]', // 5
      '\tname string', // 6
      '\tt time.Time', // 7
      '}', // 8
      'type I interface {', // 9
      '\tio.Reader', // 10
      '\tOther', // 11
      '\tM()', // 12
      '\t~int | string', // 13
      '}', // 14
    ].join('\n');
    const out = extractGo(file('p/s.go', SRC));
    const ext = ofType(out.refs, 'extends').map((r) => [r.sourceId, r.targetText, r.line]);

    it('records embedded struct and interface members as extends and never named fields', () => {
      expect(ext).toEqual([
        ['class:p/s.go#S', 'util.Base', 3],
        ['class:p/s.go#S', 'Logger', 4],
        ['class:p/s.go#S', 'Gen', 5],
        ['interface:p/s.go#I', 'io.Reader', 10],
        ['interface:p/s.go#I', 'Other', 11],
      ]);
    });
  });

  describe('calls', () => {
    const calls = (src: string) =>
      ofType(extractGo(file('a.go', src)).refs, 'calls').map((r) => [r.sourceId, r.targetText, r.line]);

    it('records plain, package-qualified and receiver calls, attributed to the function or method', () => {
      const src = [
        'package a', // 1
        'func (s *S) Run() {', // 2
        '\thelper()', // 3
        '\ts.step()', // 4
        '\tutil.Do()', // 5
        '\tgo worker()', // 6
        '\tdefer cleanup()', // 7
        '}', // 8
        'func Top() { s.nope() }', // 9
      ].join('\n');
      expect(calls(src)).toEqual([
        ['method:a.go#S.Run', 'helper', 3],
        ['method:a.go#S.Run', 'this.step', 4],
        ['method:a.go#S.Run', 'util.Do', 5],
        ['method:a.go#S.Run', 'worker', 6],
        ['method:a.go#S.Run', 'cleanup', 7],
        ['function:a.go#Top', 's.nope', 9],
      ]);
    });

    it('does not record calls outside functions or callees that are a call result or an index', () => {
      const src = ['package a', 'var X = make()', 'func f() {', '\tfs[0]()', '\tg()()', '}'].join('\n');
      expect(calls(src).map((c) => c[1])).toEqual(['g']);
    });

    it('does not record a name that a parameter, result, declaration, loop, closure or type switch rebinds', () => {
      const src = [
        'package a',
        'func a(helper func()) { helper() }', // parameter
        'func b() (helper func()) { helper() }', // named result
        'func c() { helper := pick(); helper() }', // short declaration
        'func d() { var helper = get(); helper() }', // var
        'func e() { for _, helper := range xs { helper() } }', // range
        'func f() { run(func(helper func()) { helper() }) }', // closure parameter
        'func g(v any) { switch helper := v.(type) { case int: helper() } }', // type switch
        'func (helper *T) h() { helper() }', // receiver
      ].join('\n');
      // Only the calls that make the rebinding values (pick, get, run) and nothing named helper survive.
      expect(calls(src).map((c) => c[1])).toEqual(['pick', 'get', 'run']);
    });

    it('merges repeated calls into one ref with the first line and all lines', () => {
      const src = ['package a', 'func f() {', '\tgo_()', '\tx := 1', '\tgo_()', '}'].join('\n');
      const out = ofType(extractGo(file('a.go', src)).refs, 'calls');
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ targetText: 'go_', line: 3, metadata: { lines: [3, 5] }, evidence: 'go_()' });
    });
  });

  describe('build constraints', () => {
    const constraint = (src: string) => extractGo(file('a.go', src)).entities[0]!.metadata.buildConstraint;

    it('records the //go:build line that precedes the package clause', () => {
      expect(constraint('//go:build linux && amd64\n\npackage a\n')).toBe('linux && amd64');
      expect(constraint('// Copyright\n//go:build !windows\n// +build !windows\n\npackage a\n')).toBe('!windows');
    });

    it('ignores a constraint line that is not before the package clause, or that is not a directive', () => {
      expect(constraint('package a\n\n//go:build linux\n')).toBeUndefined();
      expect(constraint('/* c */\n//go:build linux\npackage a\n')).toBeUndefined();
      expect(constraint('// go:build linux\npackage a\n')).toBeUndefined();
      expect(constraint('package a\n')).toBeUndefined();
    });
  });

  describe('containers', () => {
    // The graph's `contains` edge may only leave a class, interface or enum; a method of a named slice or func type
    // would otherwise be contained by a `type` entity and fail validation on a real repository.
    it('attaches a method of a non-struct named type to the file', () => {
      const out = extractGo(file('a.go', 'package a\n\ntype Names []string\n\nfunc (n Names) Len() int { return len(n) }\n'));
      const m = out.entities.find((e) => e.id === 'method:a.go#Names.Len')!;
      expect(m.metadata.parentId).toBe('file:a.go');
    });

    it('still attaches a method of an interface-free struct to its class', () => {
      const out = extractGo(file('a.go', 'package a\n\ntype S struct{}\n\nfunc (s S) M() {}\n'));
      expect(out.entities.find((e) => e.id === 'method:a.go#S.M')!.metadata.parentId).toBe('class:a.go#S');
    });
  });

  describe('robustness', () => {
    it('reports syntax errors and still extracts what it can', () => {
      const out = extractGo(file('a.go', 'package a\nfunc ok() {}\nfunc broken( {\n'));
      expect(out.entities.some((e) => e.id === 'function:a.go#ok')).toBe(true);
      expect(out.entities[0]!.metadata.syntaxErrors).toBeGreaterThan(0);
    });

    it('gives only the file entity for an empty file', () => {
      const out = extractGo(file('a.go', ''));
      expect(out.entities.map((e) => e.id)).toEqual(['file:a.go']);
      expect(out.refs).toEqual([]);
    });

    it('is deterministic: the same file gives the same output twice', () => {
      const src = 'package a\nimport "b"\nimport "a"\nfunc f() { b.X(); a.Y() }\n';
      expect(extractGo(file('a.go', src))).toEqual(extractGo(file('a.go', src)));
    });

    it('survives deeply nested blocks', () => {
      const depth = 300;
      const src = 'package a\nfunc f() {\n' + '{'.repeat(depth) + 'x()' + '}'.repeat(depth) + '\n}\n';
      expect(() => extractGo(file('a.go', src))).not.toThrow();
    });
  });

  describe('wiring', () => {
    it('extractFile dispatches go files to this extractor', () => {
      const out = extractFile(file('a.go', 'package a\nimport "os"\n'));
      expect(ofType(out.refs, 'imports').map((r) => r.targetText)).toEqual(['os']);
    });

    it('treats _test.go files as test files', () => {
      expect(isTestPath('pkg/server_test.go')).toBe(true);
      expect(isTestPath('pkg/server.go')).toBe(false);
      expect(isTestPath('pkg/latest.go')).toBe(false);
    });
  });
});
