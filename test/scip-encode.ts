// A hand-written protobuf writer for SCIP fixtures, so tests do not need an indexer. Field numbers follow scip.proto.
type Bytes = number[];

const varint = (n: number): Bytes => {
  const out: Bytes = [];
  while (n >= 128) {
    out.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
};
const tag = (field: number, wire: number): Bytes => varint(field * 8 + wire);
export const num = (field: number, n: number): Bytes => [...tag(field, 0), ...varint(n)];
export const msg = (field: number, body: Bytes): Bytes => [...tag(field, 2), ...varint(body.length), ...body];
export const str = (field: number, s: string): Bytes => msg(field, [...Buffer.from(s, 'utf8')]);
export const fixed64 = (field: number): Bytes => [...tag(field, 1), 0, 0, 0, 0, 0, 0, 0, 0];
export const fixed32 = (field: number): Bytes => [...tag(field, 5), 0, 0, 0, 0];

export const ROLE = { definition: 1, import: 2, read: 8 };

/** Line numbers here are 0-based, as in SCIP; the importer reports 1-based lines. */
export const occ = (line: number, symbol: string, roles = 0): Bytes => msg(2, [...msg(1, [...varint(line), 0, 1]), ...str(2, symbol), ...(roles === 0 ? [] : num(3, roles))]);
/** `referenceOnly` are relations that are not implementations (is_reference, field 2). */
export const info = (symbol: string, implementsSymbols: string[] = [], referenceOnly: string[] = []): Bytes =>
  msg(3, [
    ...str(1, symbol),
    ...implementsSymbols.flatMap((s) => msg(4, [...str(1, s), ...num(3, 1)])),
    ...referenceOnly.flatMap((s) => msg(4, [...str(1, s), ...num(2, 1)])),
  ]);
export const doc = (path: string, parts: Bytes[]): Bytes => msg(2, [...str(1, path), ...parts.flat()]);
export const index = (docs: Bytes[], tool = 'scip-test'): Uint8Array =>
  Uint8Array.from([...msg(1, [...num(1, 0), ...msg(2, str(1, tool))]), ...docs.flat()]);
