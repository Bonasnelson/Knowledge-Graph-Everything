// Why a document could not be read. The build turns these into skipped files with a reason; they never stop it.
export type DocumentErrorCode = 'corrupt' | 'encrypted' | 'too-large' | 'unsupported' | 'unavailable';

export class DocumentError extends Error {
  constructor(
    readonly code: DocumentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DocumentError';
  }
}
