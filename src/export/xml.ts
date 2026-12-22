const ref = (ch: string): string => `&#${ch.codePointAt(0)};`;

/** XML 1.0 text and attribute escaping. Characters the format cannot hold are replaced, and counted so the export can say so. */
export class XmlText {
  /** Characters replaced with U+FFFD so far. */
  replaced = 0;

  private clean(s: string): string {
    let out = '';
    // Iterating by code point makes a lone surrogate its own item, so it is caught below.
    for (const ch of s) {
      const c = ch.codePointAt(0)!;
      const ok = c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0x10000 && c <= 0x10ffff);
      if (ok) out += ch;
      else {
        out += '\ufffd';
        this.replaced++;
      }
    }
    return out;
  }

  /**
   * Element content. CR, NEL and LS are written as references: parsers turn a literal CR into LF, and parsers that
   * follow XML 1.1 line-end rules (xmldom does) turn a literal NEL or LS into LF. References are never normalised.
   */
  text(s: string): string {
    return this.clean(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\r\u0085\u2028]/g, ref);
  }

  /** Double-quoted attribute value. Tab and newlines are references because parsers turn literal ones into spaces. */
  attr(s: string): string {
    return this.clean(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
      .replace(/[\t\n\r\u0085\u2028]/g, ref);
  }
}

export const replacedNote = (n: number): string[] =>
  n > 0 ? [`${n} characters that XML 1.0 cannot hold (control characters, unpaired surrogates) were replaced with U+FFFD.`] : [];
