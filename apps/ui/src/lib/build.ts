import { buildFromFiles, pastedTextFile, PASTED_TEXT_PATH, type BuildFromFilesResult, type ScanFile } from '../../../../src/core/index.js';
import { InputError, readInputs, type InputFile, type InputResult, type ReadInputsOptions } from './input.js';

// The two steps the page runs: read what was picked (or pasted) into scan files, then build the graph from them.
// They are separate so the optional model step can sit between them and attach its answers to the documents.

/** Read the picked files and the pasted text. Throws an InputError, with a message for the person, when there is nothing to build from. */
export async function collectFiles(inputs: readonly InputFile[], pastedText: string | undefined, options: ReadInputsOptions = {}): Promise<InputResult> {
  const hasPaste = pastedText !== undefined && pastedText.trim() !== '';
  if (inputs.length === 0 && !hasPaste) {
    throw new InputError(pastedText !== undefined && pastedText.length > 0 ? 'The pasted text is empty.' : 'Nothing to read yet. Drop files or a folder, or paste some text.');
  }

  const read = await readInputs(inputs, options);
  const files = read.files;
  if (hasPaste) {
    const text = await pastedTextFile(pastedText!);
    const had = files.some((f) => f.path === PASTED_TEXT_PATH);
    read.files = [...files.filter((f) => f.path !== PASTED_TEXT_PATH), text];
    if (had) read.notes.push(`A picked file named ${PASTED_TEXT_PATH} was replaced by the pasted text.`);
  }
  if (read.files.length === 0) {
    throw new InputError(`None of the ${inputs.length} picked file${inputs.length === 1 ? '' : 's'} could be read. See the list of skipped files for the reasons.`);
  }
  return read;
}

/** Extract, resolve and validate. Runs in the worker; takes the files `collectFiles` returned, optionally with model answers attached. */
export function buildFromScanFiles(files: readonly ScanFile[], projectName: string): BuildFromFilesResult {
  return buildFromFiles(files, { projectName, documents: true });
}
