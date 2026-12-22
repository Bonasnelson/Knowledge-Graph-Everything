import { Service } from './backend/service.js';
import { hostClient, serve } from './backend/rpc.js';
import { bridgeFetch } from './lib/bridge-fetch.js';
import { loadPdfJs } from './lib/pdf.js';
import { createAnthropicClient } from '../../../src/llm/anthropic.js';

// The desktop engine: the same Service, but files come from the app and model requests go through it, so the
// real key (held by the app) never reaches this worker. The SDK needs some key to build a request; the app
// drops this placeholder and adds the real one.
const PLACEHOLDER_KEY = 'held-by-the-desktop-app';

const port = self as unknown as Parameters<typeof serve>[1];
const host = hostClient(port);
serve(
  new Service({
    pdfjs: loadPdfJs,
    readNative: (path) => host.readFile(path),
    makeClient: async ({ model }) => createAnthropicClient({ apiKey: PLACEHOLDER_KEY, model, browser: true, fetch: bridgeFetch(host) }),
  }),
  port,
);
