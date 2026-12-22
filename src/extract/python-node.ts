import { createRequire } from 'node:module';
import { setPythonParser } from './python.js';

// The package is CommonJS and its typings are an ES module, so load it through require and keep the types.
const require = createRequire(import.meta.url);
const tsw = require('@vscode/tree-sitter-wasm') as typeof import('@vscode/tree-sitter-wasm');

let initializing: Promise<void> | undefined;

/** Load the WebAssembly runtime and the Python grammar from node_modules once. The extractor itself is synchronous. */
export function initPython(): Promise<void> {
  initializing ??= (async () => {
    await tsw.Parser.init();
    const language = await tsw.Language.load(require.resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter-python.wasm'));
    const p = new tsw.Parser();
    p.setLanguage(language);
    setPythonParser(p);
  })().catch((err: unknown) => {
    initializing = undefined; // allow a retry after a failed load
    throw err;
  });
  return initializing;
}
