import { describe, it, expect } from 'vitest';
import { extractMarkdown } from '../src/extract/markdown.js';
import type { ScanFile } from '../src/scan.js';

function md(path: string, content: string): ScanFile {
  return { path, content, hash: 'h', size: content.length, language: 'markdown' };
}

const DOC = `---
title: "# not a heading"
---
# Guide

Intro with [the spec](./spec.md#top) and [site](https://example.com/x) and ![img](./a.png).

## Setup
Call \`UserService\` or see \`src/auth/user.ts\`. Also [[Notes]] and [[Other|alias]].

\`\`\`
# not a heading either
[x](./in-fence.md)
\`\`\`

## Setup
Second one with \`fn\` (too short) and [anchor](#setup).

### Deep
text
# Next
end
`;

describe('extractMarkdown', () => {
  const r = extractMarkdown(md('docs/guide.md', DOC));
  const byId = new Map(r.entities.map((e) => [e.id, e]));

  it('creates a file entity and one section per heading, skipping front matter and code fences', () => {
    expect(r.entities.filter((e) => e.kind === 'file').map((e) => e.language)).toEqual(['markdown']);
    expect(r.entities.filter((e) => e.kind === 'section').map((e) => e.name)).toEqual(['Guide', 'Setup', 'Setup', 'Deep', 'Next']);
  });

  it('disambiguates duplicate heading slugs and records ranges and hierarchy', () => {
    const s1 = byId.get('section:docs/guide.md#setup')!;
    const s2 = byId.get('section:docs/guide.md#setup~2')!;
    expect([s1.line_start, s1.line_end]).toEqual([8, 15]);
    expect([s2.line_start, s2.line_end]).toEqual([16, 20]);
    expect(s1.metadata).toMatchObject({ level: 2, parentId: 'section:docs/guide.md#guide' });
    expect(byId.get('section:docs/guide.md#deep')!.metadata.parentId).toBe('section:docs/guide.md#setup~2');
    expect(byId.get('section:docs/guide.md#next')!.metadata.parentId).toBe('file:docs/guide.md');
  });

  it('extracts relative links, wikilinks and code names, and ignores URLs, images, anchors and fences', () => {
    const rows = r.refs.map((x) => [x.sourceId, x.targetText, x.metadata.form, x.line]);
    expect(rows).toContainEqual(['section:docs/guide.md#guide', './spec.md', 'link', 6]);
    expect(rows).toContainEqual(['section:docs/guide.md#setup', 'UserService', 'code-name', 9]);
    expect(rows).toContainEqual(['section:docs/guide.md#setup', 'src/auth/user.ts', 'code-path', 9]);
    expect(rows).toContainEqual(['section:docs/guide.md#setup', 'Notes', 'wikilink', 9]);
    expect(rows).toContainEqual(['section:docs/guide.md#setup', 'Other', 'wikilink', 9]);
    const targets = r.refs.map((x) => x.targetText);
    for (const bad of ['https://example.com/x', './a.png', './in-fence.md', 'fn', '#setup', '']) expect(targets).not.toContain(bad);
  });

  it('marks name-only mentions as heuristic and links as not', () => {
    expect(r.refs.find((x) => x.targetText === 'UserService')!.metadata.heuristic).toBe(true);
    expect(r.refs.find((x) => x.targetText === './spec.md')!.metadata.heuristic).toBe(false);
    for (const x of r.refs) expect(x.type).toBe('references');
  });

  it('strips control characters from heading names', () => {
    const x = extractMarkdown(md('a.md', '# Hi \u001b[31mred\n'));
    expect(x.entities.find((e) => e.kind === 'section')!.name).toBe('Hi [31mred');
  });

  it('is deterministic and handles an empty file', () => {
    expect(extractMarkdown(md('docs/guide.md', DOC))).toEqual(r);
    expect(extractMarkdown(md('e.md', '')).entities).toHaveLength(1);
  });
});
