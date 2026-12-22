// Plain-text helpers shared by every document reader. Pure: no Node built-ins, so the browser can use them.

// Control characters other than tab and newline. They cannot be part of readable text and would upset later stages.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufeff]/g;
// Lines the Markdown reader would take as a heading or a code fence. Documents are plain text, so they are not.
const MARKUP = /^( {0,3})(#{1,6}(?=[ \t]|$)|`{3,}|~{3,})/;

/** Decode bytes as UTF-8 or UTF-16 (by byte order mark). Bad bytes become U+FFFD, never an error. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  return new TextDecoder('utf-8').decode(bytes);
}

/** One line ending style, and no control characters. */
export function cleanText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL, '');
}

/** Stop a line of ordinary text from being read as a Markdown heading or code fence. */
export function escapeMarkup(line: string): string {
  return line.replace(MARKUP, '$1\\$2');
}

/** A .txt file as document text: cleaned, with markup-looking lines kept as plain text. */
export function plainTextToDocument(bytes: Uint8Array): string {
  return cleanText(decodeText(bytes))
    .split('\n')
    .map(escapeMarkup)
    .join('\n');
}
