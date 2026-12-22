// What the desktop app's page offers the engine in the worker. Tauri commands cannot be called from inside a
// Worker, so the worker asks the page (rpc.ts carries the calls) and the page forwards them to the native side.

export interface LlmRequest {
  /** Only the path of the model API; the app picks the host and adds the key. */
  path: string;
  headers: [string, string][];
  body: string;
}
export interface LlmReply {
  status: number;
  contentType: string;
  body: string;
}

export interface HostApi {
  /** The bytes of a file in the folder the person picked. */
  readFile(path: string): Promise<Uint8Array>;
  llmRequest(request: LlmRequest): Promise<LlmReply>;
}
