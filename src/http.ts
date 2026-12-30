#!/usr/bin/env node

import { createAgenticToolsHttpServer } from './http-server.js';
import { parseCommandLineArgs } from './utils/storage-config.js';

function parseList(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function parsePort(value: string | undefined): number {
  const port = Number(value ?? '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return port;
}

async function main(): Promise<void> {
  const storageConfig = parseCommandLineArgs();
  if (!storageConfig.storageRoot) {
    throw new Error('HTTP mode requires AGENTIC_TOOLS_MCP_STORAGE_ROOT');
  }

  const bearerToken = process.env.AGENTIC_TOOLS_MCP_BEARER_TOKEN;
  if (!bearerToken) {
    throw new Error('AGENTIC_TOOLS_MCP_BEARER_TOKEN is required');
  }

  const port = parsePort(process.env.PORT);
  const hostname = process.env.HOST ?? '0.0.0.0';
  const server = await createAgenticToolsHttpServer({
    storageConfig,
    bearerToken,
    allowedHosts: parseList(process.env.AGENTIC_TOOLS_MCP_ALLOWED_HOSTS),
    allowedOrigins: parseList(process.env.AGENTIC_TOOLS_MCP_ALLOWED_ORIGINS),
    maxRequestBodySize: process.env.AGENTIC_TOOLS_MCP_MAX_BODY_BYTES
      ? Number(process.env.AGENTIC_TOOLS_MCP_MAX_BODY_BYTES)
      : undefined,
    rateLimit: {
      maxRequests: process.env.AGENTIC_TOOLS_MCP_RATE_LIMIT
        ? Number(process.env.AGENTIC_TOOLS_MCP_RATE_LIMIT)
        : 120,
      windowMs: process.env.AGENTIC_TOOLS_MCP_RATE_LIMIT_WINDOW_MS
        ? Number(process.env.AGENTIC_TOOLS_MCP_RATE_LIMIT_WINDOW_MS)
        : 60000
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, () => {
      server.off('error', reject);
      resolve();
    });
  });

  console.error(`Agentic Tools MCP HTTP server listening on ${hostname}:${port}`);

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error('Failed to start MCP HTTP server:', error instanceof Error ? error.message : 'Unknown error');
  process.exit(1);
});
