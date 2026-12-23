import { createRequire } from 'node:module';
import type { Parser as TsParser } from '@vscode/tree-sitter-wasm';
import { setCSharpParser } from './csharp.js';
import { setJavaParser } from './java.js';
import { setPhpParser } from './php.js';
import { setRustParser } from './rust.js';

// The package is CommonJS and its typings are an ES module, so load it through require and keep the types.
const require = createRequire(import.meta.url);
const tsw = require('@vscode/tree-sitter-wasm') as typeof import('@vscode/tree-sitter-wasm');

const loading = new Map<string, Promise<void>>();

/** Load the WebAssembly runtime and one grammar from node_modules, once. The extractors themselves are synchronous. */
function load(grammar: string, give: (p: TsParser) => void): Promise<void> {
  let p = loading.get(grammar);
  if (!p) {
    p = (async () => {
      await tsw.Parser.init();
      const language = await tsw.Language.load(require.resolve(`@vscode/tree-sitter-wasm/wasm/tree-sitter-${grammar}.wasm`));
      const parser = new tsw.Parser();
      parser.setLanguage(language);
      give(parser);
    })().catch((err: unknown) => {
      loading.delete(grammar); // allow a retry after a failed load
      throw err;
    });
    loading.set(grammar, p);
  }
  return p;
}

export const initJava = (): Promise<void> => load('java', setJavaParser);
export const initPhp = (): Promise<void> => load('php', setPhpParser);
export const initRust = (): Promise<void> => load('rust', setRustParser);
export const initCSharp = (): Promise<void> => load('c-sharp', setCSharpParser);
