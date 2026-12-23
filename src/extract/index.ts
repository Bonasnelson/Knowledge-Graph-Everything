import type { Extraction } from '../contracts.js';
import type { ScanFile } from '../scan.js';
import { makeFileEntity } from './common.js';
import { extractGo } from './go.js';
import { extractCSharp } from './csharp.js';
import { extractJava } from './java.js';
import { extractPhp } from './php.js';
import { extractRust } from './rust.js';
import { extractJson } from './json.js';
import { extractMarkdown } from './markdown.js';
import { extractPython } from './python.js';
import { extractDocument } from './text-graph.js';
import { extractTypeScript } from './typescript.js';
import { extractYaml } from './yaml.js';

export interface ExtractOptions {
  /** Also read markdown as a document (terms and mentions). Off: markdown is extracted as before. */
  documents?: boolean;
}

/** Pick the extractor for a scanned file by language. */
export function extractFile(file: ScanFile, options: ExtractOptions = {}): Extraction {
  switch (file.language) {
    case 'text':
    case 'pdf':
    case 'docx':
      return extractDocument(file);
    case 'typescript':
    case 'javascript':
      return extractTypeScript(file);
    case 'python':
      return extractPython(file);
    case 'go':
      return extractGo(file);
    case 'java':
      return extractJava(file);
    case 'php':
      return extractPhp(file);
    case 'csharp':
      return extractCSharp(file);
    case 'rust':
      return extractRust(file);
    case 'cargo':
    case 'gomod':
      return { entities: [makeFileEntity(file)], refs: [] };
    case 'markdown':
      return options.documents === true ? extractDocument(file) : extractMarkdown(file);
    case 'json':
      return extractJson(file);
    case 'yaml':
      return extractYaml(file);
    default:
      return { entities: [], refs: [], error: `no extractor for ${file.language}` };
  }
}
