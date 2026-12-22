import { describe, it, expect } from 'vitest';
import { createPythonIndex } from '../src/resolve-python.js';
import { initPython } from '../src/extract/python-node.js';
import { extractFile } from '../src/extract/index.js';
import { deriveResolverConfig, resolveGraph } from '../src/resolve.js';
import type { RawRef } from '../src/contracts.js';
import type { Entity } from '../src/schema.js';

await initPython();

const LANG: Record<string, string> = { py: 'python', pyi: 'python', ts: 'typescript', md: 'markdown' };

function build(files: Record<string, string>) {
  const paths = Object.keys(files).sort();
  const entities: Entity[] = [];
  const refs: RawRef[] = [];
  const scanned = paths.map((path) => ({ path, content: files[path]!, language: LANG[path.split('.').pop()!] ?? 'text' }));
  for (const f of scanned) {
    const ex = extractFile({ ...f, hash: 'h', size: f.content.length });
    entities.push(...ex.entities);
    refs.push(...ex.refs);
  }
  const config = deriveResolverConfig(scanned);
  return resolveGraph({ projectName: 'proj', filePaths: paths, entities, refs, config }).graph;
}
type G = ReturnType<typeof build>;
const edges = (g: G, type: string) =>
  g.relationships.filter((r) => r.relationship_type === type).map((r) => `${r.source_entity_id} -> ${r.target_entity_id}`).sort();

describe('python module index', () => {
  const idx = createPythonIndex(['app/__init__.py', 'app/core.py', 'app/util/__init__.py', 'app/util/text.py', 'main.py', 'src/lib/mod.py', 'stubs/s.pyi', 'ns/a.py']);
  const imp = (module: string, from: string, specifiers: string[] = [], level = 0) => idx.resolve({ level, module, specifiers }, from);

  it('finds a module file and a package __init__', () => {
    expect(imp('app.core', 'main.py')).toEqual([{ kind: 'internal', path: 'app/core.py', specifiers: [], viaSubmodule: false }]);
    expect(imp('app.util', 'main.py')).toEqual([{ kind: 'internal', path: 'app/util/__init__.py', specifiers: [], viaSubmodule: false }]);
  });

  it('points from-import of a submodule at the submodule too', () => {
    expect(imp('app.util', 'main.py', ['text', 'Thing'])).toEqual([
      { kind: 'internal', path: 'app/util/__init__.py', specifiers: ['text', 'Thing'], viaSubmodule: false },
      { kind: 'internal', path: 'app/util/text.py', specifiers: ['text'], viaSubmodule: true },
    ]);
  });

  it('resolves relative imports by level', () => {
    expect(imp('core', 'app/util/text.py', [], 2)).toEqual([{ kind: 'internal', path: 'app/core.py', specifiers: [], viaSubmodule: false }]);
    expect(imp('text', 'app/util/__init__.py', [], 1)).toEqual([{ kind: 'internal', path: 'app/util/text.py', specifiers: [], viaSubmodule: false }]);
    // Only a submodule is named, so there is no edge to the package's own __init__.
    expect(imp('', 'app/core.py', ['util'], 1)).toEqual([
      { kind: 'internal', path: 'app/util/__init__.py', specifiers: ['util'], viaSubmodule: true },
    ]);
  });

  it('reports a relative import that climbs past the top', () => {
    expect(imp('x', 'main.py', [], 2)).toEqual([{ kind: 'unresolved', reason: 'relative-beyond-top-level', target: '..x' }]);
  });

  it('reports a missing relative module', () => {
    expect(imp('nope', 'app/core.py', [], 1)).toEqual([{ kind: 'unresolved', reason: 'module-not-found', target: '.nope' }]);
  });

  it('separates stdlib, third-party and a broken local import', () => {
    expect(imp('os.path', 'main.py')).toEqual([{ kind: 'external', name: 'os', builtin: true, specifiers: [] }]);
    expect(imp('requests', 'main.py', ['get'])).toEqual([{ kind: 'external', name: 'requests', builtin: false, specifiers: ['get'] }]);
    expect(imp('app.missing', 'main.py')).toEqual([{ kind: 'unresolved', reason: 'module-not-found', target: 'app.missing' }]);
  });

  it('finds modules under src/ and stubs, and treats a folder without __init__ as a namespace package', () => {
    expect(imp('lib.mod', 'main.py')).toEqual([{ kind: 'internal', path: 'src/lib/mod.py', specifiers: [], viaSubmodule: false }]);
    expect(imp('stubs.s', 'main.py')).toEqual([{ kind: 'internal', path: 'stubs/s.pyi', specifiers: [], viaSubmodule: false }]);
    expect(imp('ns', 'main.py', ['a'])).toEqual([{ kind: 'internal', path: 'ns/a.py', specifiers: ['a'], viaSubmodule: true }]);
    expect(imp('ns', 'main.py', ['zzz'])).toEqual([{ kind: 'unresolved', reason: 'module-not-found', target: 'ns.zzz' }]);
  });

  it('lets a namespace folder neither shadow the stdlib nor vanish', () => {
    const i = createPythonIndex(['t/typing/a.py', 't/ns/b.py', 't/x.py']);
    // Regression: tests/typing/ swallowed every `import typing` in its siblings, leaving no edge at all.
    expect(i.resolve({ level: 0, module: 'typing', specifiers: [] }, 't/x.py')).toEqual([{ kind: 'external', name: 'typing', builtin: true, specifiers: [] }]);
    expect(i.resolve({ level: 0, module: 'typing', specifiers: ['Any'] }, 't/x.py')).toEqual([{ kind: 'external', name: 'typing', builtin: true, specifiers: ['Any'] }]);
    expect(i.resolve({ level: 0, module: 'ns', specifiers: [] }, 't/x.py')).toEqual([{ kind: 'unresolved', reason: 'namespace-package', target: 'ns' }]);
    // A submodule of the stdlib-named folder is still found when asked for by name.
    expect(i.resolve({ level: 0, module: 'typing', specifiers: ['a'] }, 't/x.py')).toEqual([
      { kind: 'internal', path: 't/typing/a.py', specifiers: ['a'], viaSubmodule: true },
    ]);
  });

  it('prefers the importing package root over the repo root', () => {
    const i = createPythonIndex(['pkg/__init__.py', 'pkg/m.py', 'other/m.py', 'other/x.py']);
    // other/x.py is not in a package, so its root is 'other': `import m` is other/m.py, not pkg/m.py.
    expect(i.resolve({ level: 0, module: 'm', specifiers: [] }, 'other/x.py')).toEqual([
      { kind: 'internal', path: 'other/m.py', specifiers: [], viaSubmodule: false },
    ]);
  });
});

describe('python graph', () => {
  it('turns runtime and TYPE_CHECKING imports into imports and type-depends-on', () => {
    const g = build({
      'app/__init__.py': '',
      'app/models.py': 'class User: ...\n',
      'app/service.py': 'from typing import TYPE_CHECKING\nimport os\nfrom .models import User\nif TYPE_CHECKING:\n    from .types import Alias\n',
      'app/types.py': 'Alias = int\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:app/service.py -> external-module:os', 'file:app/service.py -> external-module:typing', 'file:app/service.py -> file:app/models.py']);
    expect(edges(g, 'type-depends-on')).toEqual(['file:app/service.py -> file:app/types.py']);
    const os = g.entities.find((e) => e.id === 'external-module:os')!;
    expect(os.metadata.builtin).toBe(true);
  });

  it('does not give an external module the importer path', () => {
    const g = build({ 'a.py': 'import requests\n' });
    const ext = g.entities.find((e) => e.id === 'external-module:requests')!;
    expect(ext.file_path).toBeUndefined();
    expect(ext.metadata.builtin).toBe(false);
  });

  it('reports a broken local import, but not a name that may live in the package file', () => {
    const g = build({ 'pkg/__init__.py': '', 'pkg/a.py': 'from . import gone\nfrom ... import up\nimport pkg.nope\n' });
    const reasons = g.unresolved.map((u) => `${u.target_text}:${u.reason}`).sort();
    expect(reasons).toEqual(['...:relative-beyond-top-level', 'pkg.nope:module-not-found']);
    expect(edges(g, 'imports')).toContain('file:pkg/a.py -> file:pkg/__init__.py');
    expect(edges(g, 'imports')).not.toContain('file:pkg/a.py -> file:pkg/nope.py');
  });

  it('marks function-scope imports dynamic so they stay out of cycles', () => {
    const g = build({ 'a.py': 'def f():\n    import b\n', 'b.py': 'import a\n' });
    const e = g.relationships.find((r) => r.source_entity_id === 'file:a.py' && r.target_entity_id === 'file:b.py')!;
    expect(e.metadata.dynamic).toBe(true);
    const back = g.relationships.find((r) => r.source_entity_id === 'file:b.py')!;
    expect(back.metadata.dynamic).not.toBe(true);
  });

  it('resolves extends through from-imports, module imports and aliases', () => {
    const g = build({
      'pkg/__init__.py': '',
      'pkg/base.py': 'class Base: ...\nclass Other: ...\n',
      'pkg/a.py': 'from .base import Base\nclass A(Base): ...\n',
      'pkg/b.py': 'from . import base\nclass B(base.Other): ...\n',
      'pkg/c.py': 'import pkg.base as pb\nclass C(pb.Base): ...\n',
      'pkg/d.py': 'from .base import Base as Root\nclass D(Root, object): ...\n',
    });
    expect(edges(g, 'extends')).toEqual([
      'class:pkg/a.py#A -> class:pkg/base.py#Base',
      'class:pkg/b.py#B -> class:pkg/base.py#Other',
      'class:pkg/c.py#C -> class:pkg/base.py#Base',
      'class:pkg/d.py#D -> class:pkg/base.py#Base',
    ]);
    expect(g.unresolved).toEqual([]);
  });

  it('does not bind the package name of an unaliased dotted import to the submodule', () => {
    // `import pkg.base` binds `pkg` (the package), so `pkg.Base` is not base.py's Base.
    const g = build({
      'pkg/__init__.py': '',
      'pkg/base.py': 'class Base: ...\n',
      'u.py': 'import pkg.base\nclass C(pkg.Base): ...\n',
    });
    expect(edges(g, 'extends')).toEqual([]);
    expect(g.unresolved.map((x) => `${x.target_text}:${x.reason}`)).toEqual(['pkg.Base:symbol-not-found']);
  });

  it('drops builtin and external bases and reports an unknown base', () => {
    const g = build({
      'a.py': 'import abc\nfrom enum import Enum\nclass A(Exception, abc.ABC): ...\nclass E(Enum): ...\nclass Z(Mystery): ...\n',
    });
    expect(edges(g, 'extends')).toEqual([]);
    expect(g.unresolved.map((u) => `${u.target_text}:${u.reason}`)).toEqual(['Mystery:symbol-not-found']);
  });

  it('resolves a same-file base and leaves TypeScript behaviour alone in a mixed repo', () => {
    const g = build({
      'a.py': 'class P: ...\nclass C(P): ...\n',
      'x.ts': "import { y } from './y';\nexport class K extends y {}\n",
      'y.ts': 'export class y {}\n',
    });
    expect(edges(g, 'extends')).toEqual(['class:a.py#C -> class:a.py#P', 'class:x.ts#K -> class:y.ts#y']);
    expect(edges(g, 'imports')).toEqual(['file:x.ts -> file:y.ts']);
  });
});

describe('python calls', () => {
  const files = {
    'app/__init__.py': '',
    'app/util.py': 'def slug(x): return x\ndef other(): ...\n',
    'app/svc.py': [
      'import os',
      'import json as j',
      'from . import util',
      'from .util import slug as s, other',
      'def local(): ...',
      'class Svc:',
      '    def run(self):',
      '        s("a")', // alias of a function in another file
      '        util.other()', // module import, then member
      '        self.step()', // a sibling method
      '        local()', // function in the same file
      '        os.getcwd()', // external module: dropped
      '        print("x")', // builtin: dropped
      '        missing()', // unknown: dropped
      '        j.dumps({})', // alias of an external module: dropped
      '    def step(self):',
      '        other()', // from-import in the other file
      '        local()',
      'def shadowed(local):',
      '    local()', // a parameter, not the function above
    ].join('\n'),
  };

  it('links each call to the function or method it reaches, and to nothing else', () => {
    const g = build(files);
    expect(edges(g, 'calls')).toEqual([
      'method:app/svc.py#Svc.run -> function:app/svc.py#local',
      'method:app/svc.py#Svc.run -> function:app/util.py#other',
      'method:app/svc.py#Svc.run -> function:app/util.py#slug',
      'method:app/svc.py#Svc.run -> method:app/svc.py#Svc.step',
      'method:app/svc.py#Svc.step -> function:app/svc.py#local',
      'method:app/svc.py#Svc.step -> function:app/util.py#other',
    ]);
  });

  it('resolves a call through modules that import each other in every direction, without re-walking the cycle', () => {
    // Twelve modules each import a name from all the others. Walking every path would take about 12! steps.
    const n = 12;
    const files: Record<string, string> = { 'pkg/__init__.py': '' };
    for (let i = 0; i < n; i++) {
      const imports = Array.from({ length: n }, (_, j) => j)
        .filter((j) => j !== i)
        .map((j) => `from .m${j} import f${j}`);
      files[`pkg/m${i}.py`] = [...imports, `def f${i}(): ...`, i === 0 ? 'def run():\n    f7()' : ''].join('\n');
    }
    const g = build(files);
    expect(edges(g, 'calls')).toEqual(['function:pkg/m0.py#run -> function:pkg/m7.py#f7']);
  }, 10_000);

  it('keeps the heuristic confidence and the call lines on the edge, and reports no unresolved call', () => {
    const g = build(files);
    const e = g.relationships.find((r) => r.relationship_type === 'calls' && r.target_entity_id === 'function:app/util.py#slug')!;
    expect(e.confidence).toBe(0.6);
    expect(e.weight).toBe(0.7);
    expect(g.unresolved.filter((u) => u.relationship_type === 'calls')).toEqual([]);
  });
});

describe('python package imports', () => {
  it('makes no cycle of a child that imports its sibling submodule from the package', () => {
    const g = build({
      'pkg/__init__.py': 'from .core import Core\n',
      'pkg/core.py': 'from . import types\nclass Core: ...\n',
      'pkg/types.py': 'X = 1\n',
    });
    expect(edges(g, 'imports')).toEqual(['file:pkg/__init__.py -> file:pkg/core.py', 'file:pkg/core.py -> file:pkg/types.py']);
  });
});

describe('python re-exports', () => {
  it('follows a name through an __init__ that imported it', () => {
    const g = build({
      'pkg/__init__.py': 'from .base import Base\n',
      'pkg/base.py': 'class Base: ...\n',
      'app.py': 'from pkg import Base\nclass A(Base): ...\n',
    });
    expect(edges(g, 'extends')).toEqual(['class:app.py#A -> class:pkg/base.py#Base']);
  });

  it('does not loop on circular re-exports', () => {
    const g = build({
      'p/__init__.py': 'from .a import X\n',
      'p/a.py': 'from . import X\n',
      'u.py': 'from p import X\nclass C(X): ...\n',
    });
    expect(edges(g, 'extends')).toEqual([]);
    expect(g.unresolved.map((x) => x.reason)).toEqual(['symbol-not-found']);
  });
});
