import { timingSafeEqual } from 'node:crypto';
import {
  createServer as createNodeHttpServer,
  IncomingMessage,
  Server,
  ServerResponse
} from 'node:http';
import { TextDecoder } from 'node:util';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer as createMcpServer } from './server.js';
import { StorageConfig, validateStorageRoot } from './utils/storage-config.js';

export const DEFAULT_MAX_REQUEST_BODY_SIZE = 1024 * 1024;

export interface HttpServerOptions {
  storageConfig: StorageConfig;
  bearerToken: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  maxRequestBodySize?: number;
  rateLimit?: {
    maxRequests: number;
    windowMs: number;
  };
}

const DEFAULT_ALLOWED_HOSTS = [
  'agentic-tools-mcp:3000',
  'localhost:3000',
  '127.0.0.1:3000',
  '[::1]:3000'
];

class FixedWindowRateLimiter {
  private readonly requests = new Map<string, { startedAt: number; count: number }>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number
  ) {}

  allow(key: string): boolean {
    const now = Date.now();
    for (const [candidate, entry] of this.requests) {
      if (now - entry.startedAt >= this.windowMs) {
        this.requests.delete(candidate);
      }
    }

    if (this.requests.size >= 1024 && !this.requests.has(key)) {
      const oldestKey = this.requests.keys().next().value;
      if (oldestKey !== undefined) {
        this.requests.delete(oldestKey);
      }
    }

    let entry = this.requests.get(key);
    if (!entry) {
      entry = { startedAt: now, count: 0 };
      this.requests.set(key, entry);
    }

    if (entry.count >= this.maxRequests) {
      return false;
    }
    entry.count += 1;
    return true;
  }
}

function rawHeaderValues(req: IncomingMessage, name: string): string[] {
  const values: string[] = [];
  const lowerName = name.toLowerCase();
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if (req.rawHeaders[index].toLowerCase() === lowerName) {
      values.push(req.rawHeaders[index + 1]);
    }
  }
  return values;
}

function isValidUtf8Header(value: string): boolean {
  try {
    const bytes = Buffer.from(value, 'latin1');
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return Buffer.from(decoded, 'utf8').equals(bytes);
  } catch {
    return false;
  }
}

function tokensEqual(provided: string, expected: string): boolean {
  const providedBytes = Buffer.from(provided, 'utf8');
  const expectedBytes = Buffer.from(expected, 'utf8');
  return providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes);
}

function authenticate(req: IncomingMessage, expectedToken: string): boolean {
  const values = rawHeaderValues(req, 'authorization');
  if (values.length !== 1 || !isValidUtf8Header(values[0])) {
    return false;
  }

  const match = /^Bearer ([A-Za-z0-9._~+/=-]+)$/i.exec(values[0]);
  return match !== null && tokensEqual(match[1], expectedToken);
}

function sendJson(
  res: ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {}
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(JSON.stringify({ error: message }));
}

function validPositiveInteger(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new Error('HTTP limits must be positive integers');
  }
  return resolved;
}

async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: HttpServerOptions,
  maxRequestBodySize: number
): Promise<void> {
  const server = await createMcpServer(options.storageConfig);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: false,
    maxRequestBodySize,
    keepAliveMs: 15000
  });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await Promise.allSettled([transport.close(), server.close()]);
  };
  res.on('close', () => {
    void close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch {
    await close();
    if (!res.headersSent) {
      sendJson(res, 500, 'MCP request failed');
    } else {
      res.end();
    }
  }
}

/**
 * Create the authenticated Streamable HTTP server. STDIO remains in index.ts.
 */
export async function createAgenticToolsHttpServer(
  options: HttpServerOptions
): Promise<Server> {
  if (!options.storageConfig.storageRoot) {
    throw new Error('HTTP mode requires a fixed storage root');
  }
  if (!options.bearerToken || !/^[A-Za-z0-9._~+/=-]+$/.test(options.bearerToken)) {
    throw new Error('A valid AGENTIC_TOOLS_MCP_BEARER_TOKEN is required');
  }

  await validateStorageRoot(options.storageConfig);

  const allowedHosts = options.allowedHosts ?? DEFAULT_ALLOWED_HOSTS;
  const allowedOrigins = options.allowedOrigins ?? [];
  const maxRequestBodySize = validPositiveInteger(
    options.maxRequestBodySize,
    DEFAULT_MAX_REQUEST_BODY_SIZE
  );
  const rateLimit = options.rateLimit ?? { maxRequests: 120, windowMs: 60000 };
  const limiter = new FixedWindowRateLimiter(
    validPositiveInteger(rateLimit.maxRequests, 120),
    validPositiveInteger(rateLimit.windowMs, 60000)
  );

  const server = createNodeHttpServer((req, res) => {
    void (async () => {
      const hostValues = rawHeaderValues(req, 'host');
      if (
        hostValues.length !== 1 ||
        !isValidUtf8Header(hostValues[0]) ||
        !allowedHosts.includes(hostValues[0])
      ) {
        sendJson(res, 403, 'Invalid Host header');
        return;
      }

      const originValues = rawHeaderValues(req, 'origin');
      if (
        originValues.length > 1 ||
        (originValues.length === 1 &&
          (!isValidUtf8Header(originValues[0]) || !allowedOrigins.includes(originValues[0])))
      ) {
        sendJson(res, 403, 'Invalid Origin header');
        return;
      }

      const rawUrl = req.url ?? '/';
      const queryIndex = rawUrl.indexOf('?');
      const path = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);

      if (path === '/health') {
        if (queryIndex !== -1 || req.method !== 'GET') {
          sendJson(res, 404, 'Not found');
          return;
        }
        try {
          await validateStorageRoot(options.storageConfig);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store'
          });
          res.end(JSON.stringify({ status: 'ok' }));
        } catch {
          sendJson(res, 503, 'Storage unavailable');
        }
        return;
      }

      if (path !== '/mcp') {
        sendJson(res, 404, 'Not found');
        return;
      }

      if (!authenticate(req, options.bearerToken)) {
        sendJson(res, 401, 'Unauthorized', {
          'WWW-Authenticate': 'Bearer realm="agentic-tools-mcp"'
        });
        return;
      }

      if (queryIndex !== -1) {
        sendJson(res, 404, 'Not found');
        return;
      }

      if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'DELETE') {
        sendJson(res, 405, 'Method not allowed', { Allow: 'GET, POST, DELETE' });
        return;
      }

      const clientKey = req.socket.remoteAddress ?? 'unknown';
      if (!limiter.allow(clientKey)) {
        sendJson(res, 429, 'Too many requests', { 'Retry-After': '60' });
        return;
      }

      await handleMcpRequest(req, res, options, maxRequestBodySize);
    })().catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, 'Request failed');
      } else {
        res.end();
      }
    });
  });

  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  return server;
}
