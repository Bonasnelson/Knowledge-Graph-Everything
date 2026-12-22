import type { Extraction } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { extractJson } from './json.js';
import { extractMarkdown } from './markdown.js';
import { extractPython } from './python.js';
import { extractTypeScript } from './typescript.js';
import { extractYaml } from './yaml.js';

/** Pick the extractor for a scanned file by language. */
export function extractFile(file: ScanFile): Extraction {
  switch (file.language) {
    case 'typescript':
    case 'javascript':
      return extractTypeScript(file);
    case 'python':
      return extractPython(file);
    case 'markdown':
      return extractMarkdown(file);
    case 'json':
      return extractJson(file);
    case 'yaml':
      return extractYaml(file);
    default:
      return { entities: [], refs: [], error: `no extractor for ${file.language}` };
  }
}
