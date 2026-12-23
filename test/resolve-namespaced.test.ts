import { describe, expect, it } from 'vitest';
import { createNamespaceIndex, isBuiltinNamespace, isNamespacedPath } from '../src/resolve-namespaced.js';

const idx = createNamespaceIndex([
  { path: 'src/com/acme/Api.java', namespace: 'com.acme', types: ['Api'] },
  { path: 'src/com/acme/Util.java', namespace: 'com.acme', types: ['Util', 'Helper'] },
  { path: 'src/com/acme/sub/Deep.java', namespace: 'com.acme.sub', types: ['Deep'] },
  { path: 'src/Root.java', namespace: '', types: ['Root'] },
  // A second declaration of the same type must not take the first one over.
  { path: 'src/other/Api.java', namespace: 'com.acme', types: ['Api'] },
]);

describe('createNamespaceIndex', () => {
  it('lists the files of a namespace in path order', () => {
    expect(idx.files('com.acme')).toEqual(['src/com/acme/Api.java', 'src/com/acme/Util.java', 'src/other/Api.java']);
    expect(idx.files('com.nope')).toEqual([]);
  });

  it('classifies a type import by namespace and name, first path wins on a duplicate', () => {
    expect(idx.classify('com.acme.Api', false)).toEqual({ kind: 'type', path: 'src/com/acme/Api.java' });
    expect(idx.classify('com.acme.Helper', false)).toEqual({ kind: 'type', path: 'src/com/acme/Util.java' });
  });

  it('finds a type in the default namespace by its bare name', () => {
    expect(idx.classify('Root', false)).toEqual({ kind: 'type', path: 'src/Root.java' });
  });

  it('classifies a member of a repo type (nested class, static member) as that type\'s file', () => {
    expect(idx.classify('com.acme.Api.Inner', false)).toEqual({ kind: 'member', path: 'src/com/acme/Api.java' });
    expect(idx.classify('com.acme.Util.max', false)).toEqual({ kind: 'member', path: 'src/com/acme/Util.java' });
  });

  it('classifies a wildcard import of a repo namespace as that namespace, and of any other as external', () => {
    expect(idx.classify('com.acme.sub', true)).toEqual({ kind: 'namespace', files: ['src/com/acme/sub/Deep.java'] });
    expect(idx.classify('java.util', true)).toEqual({ kind: 'external', name: 'java.util' });
  });

  it('reports a missing type of a namespace we own, instead of calling it external', () => {
    expect(idx.classify('com.acme.Gone', false)).toEqual({ kind: 'missing', namespace: 'com.acme' });
  });

  it('names the package, not the class, for an external import', () => {
    expect(idx.classify('java.util.List', false)).toEqual({ kind: 'external', name: 'java.util' });
    expect(idx.classify('Lonely', false)).toEqual({ kind: 'external', name: 'Lonely' });
  });

  it('reach takes the longest type prefix and hands back the rest', () => {
    expect(idx.reach('com.acme.Api.Inner.deep')).toEqual({ path: 'src/com/acme/Api.java', name: 'Api', rest: ['Inner', 'deep'] });
    expect(idx.reach('com.acme.nothing')).toBeUndefined();
  });
});

describe('language helpers', () => {
  it('recognises the files that use namespaces', () => {
    expect(['a.java', 'a.cs', 'a.php'].map(isNamespacedPath)).toEqual([true, true, true]);
    expect(['a.go', 'a.javascript', 'a.ts'].map(isNamespacedPath)).toEqual([false, false, false]);
  });

  it('knows the standard namespaces of Java and C# but not lookalikes', () => {
    expect(isBuiltinNamespace('A.java', 'java.util')).toBe(true);
    expect(isBuiltinNamespace('A.java', 'javax')).toBe(true);
    expect(isBuiltinNamespace('A.java', 'javafoo.bar')).toBe(false);
    expect(isBuiltinNamespace('A.java', 'org.apache')).toBe(false);
    expect(isBuiltinNamespace('A.cs', 'System.Linq')).toBe(true);
    expect(isBuiltinNamespace('A.cs', 'Systemic')).toBe(false);
    expect(isBuiltinNamespace('A.php', 'System')).toBe(false);
  });
});
