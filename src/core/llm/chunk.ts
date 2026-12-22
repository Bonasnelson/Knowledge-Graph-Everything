export interface Chunk {
  text: string;
  /** 1-based line of the document where this chunk starts. */
  startLine: number;
}

/**
 * Split text into pieces of at most `maxChars`, at a blank line when there is one, else at a line, else
 * inside a very long line. Pieces joined with a newline give back the text (a hard-split line is the
 * one exception: its pieces join with nothing). Whitespace-only text gives no chunks.
 */
export function chunkText(text: string, maxChars: number): Chunk[] {
  if (text.trim() === '') return [];
  const max = Math.max(1, Math.floor(maxChars));
  const lines = text.split('\n');
  const chunks: Chunk[] = [];
  let cur: string[] = [];
  let curStart = 1;
  let curLen = 0;
  let lastBlank = -1; // index in `cur` of the last blank line, a good place to cut

  const flush = (count: number): void => {
    if (count <= 0) return;
    const taken = cur.slice(0, count);
    chunks.push({ text: taken.join('\n'), startLine: curStart });
    cur = cur.slice(count);
    curStart += count;
    curLen = cur.reduce((n, l) => n + l.length + 1, 0);
    lastBlank = -1;
    cur.forEach((l, i) => {
      if (l.trim() === '') lastBlank = i;
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length > max) {
      flush(cur.length);
      const lineNo = i + 1;
      for (let at = 0; at < line.length; at += max) chunks.push({ text: line.slice(at, at + max), startLine: lineNo });
      curStart = lineNo + 1;
      continue;
    }
    while (cur.length > 0 && curLen + line.length > max) {
      // Cut after the last blank line when there is one, else before this line.
      flush(lastBlank >= 0 ? lastBlank + 1 : cur.length);
    }
    if (cur.length === 0) curStart = i + 1;
    cur.push(line);
    curLen += line.length + 1;
    if (line.trim() === '') lastBlank = cur.length - 1;
  }
  flush(cur.length);
  return chunks.filter((c) => c.text.trim() !== '');
}
