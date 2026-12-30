import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAgenticToolsHttpServer } from '../dist/http-server.js';

const token = 'dummy-test-token';
const host = 'agentic-tools-mcp:3000';

async function startServer(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agentic-http-test-'));
  const server = await createAgenticToolsHttpServer({
    storageConfig: { useGlobalDirectory: false, storageRoot: root },
    bearerToken: token,
    allowedHosts: [host],
    rateLimit: { maxRequests: 1000, windowMs: 60000 },
    ...options
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  t.after(async () => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(root, { recursive: true, force: true });
  });
  return { root, server, port };
}

function request(port, path, body, headers = {}, method = 'POST') {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        Host: host,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers
      }
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

function mcpMessage(response, id) {
  const messages = response.data.split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const message = messages.find((candidate) => candidate.id === id);
  assert.ok(message, `missing JSON-RPC response for id ${id}: ${response.data}`);
  return message;
}

function initialize(id = 1) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'regression-test', version: '1.0.0' }
    }
  };
}

function toolCall(id, name, args = {}) {
  return {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args }
  };
}

function rawRequest(port, bytes) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const chunks = [];
    socket.on('connect', () => socket.write(bytes));
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const response = Buffer.concat(chunks).toString('latin1');
      const match = /^HTTP\/1\.1 (\d+)/.exec(response);
      resolve({ status: match ? Number(match[1]) : 0, response });
    });
    socket.on('error', reject);
  });
}

test('health is public but MCP requires valid bearer authentication', async (t) => {
  const { port } = await startServer(t);
  const health = await request(port, '/health', undefined, { Authorization: '' }, 'GET');
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.data), { status: 'ok' });

  for (const headers of [
    { Authorization: '' },
    { Authorization: 'Bearer wrong-token' },
    { Authorization: 'Basic dummy-test-token' },
    { Authorization: 'Bearer' },
    { Authorization: `Bearer ${token} extra` }
  ]) {
    const response = await request(port, '/mcp', initialize(), headers);
    assert.equal(response.status, 401);
    assert.equal(response.headers['www-authenticate'], 'Bearer realm="agentic-tools-mcp"');
  }

  const query = await request(port, `/mcp?access_token=${token}`, initialize());
  assert.equal(query.status, 404);
  const alternate = await request(port, '/mcp/', initialize());
  assert.equal(alternate.status, 404);
  const method = await request(port, '/mcp', undefined, {}, 'PUT');
  assert.equal(method.status, 405);
  assert.equal(method.headers.allow, 'GET, POST, DELETE');

  const badHost = await request(port, '/mcp', initialize(), { Host: 'attacker.example' });
  assert.equal(badHost.status, 403);
  const badOrigin = await request(port, '/mcp', initialize(), { Origin: 'https://attacker.example' });
  assert.equal(badOrigin.status, 403);
});

test('duplicate and non-UTF8 authorization headers are rejected', async (t) => {
  const { port } = await startServer(t);
  const duplicate = Buffer.from(
    `POST /mcp HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${token}\r\nAuthorization: Bearer ${token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
    'latin1'
  );
  assert.equal((await rawRequest(port, duplicate)).status, 401);

  const nonUtf8 = Buffer.concat([
    Buffer.from(`POST /mcp HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${token}-`, 'latin1'),
    Buffer.from([0xff]),
    Buffer.from('\r\nContent-Length: 0\r\nConnection: close\r\n\r\n', 'latin1')
  ]);
  const response = await rawRequest(port, nonUtf8);
  assert.ok(response.status === 400 || response.status === 401, response.response);
});

test('rotated tokens are enforced and MCP initialization/list/call work', async (t) => {
  const { port } = await startServer(t, { bearerToken: 'rotated-dummy-token' });
  const oldToken = await request(port, '/mcp', initialize(), { Authorization: `Bearer ${token}` });
  assert.equal(oldToken.status, 401);

  const auth = { Authorization: 'Bearer rotated-dummy-token' };
  const initialized = await request(port, '/mcp', initialize(), auth);
  assert.equal(initialized.status, 200);
  assert.equal(mcpMessage(initialized, 1).result.serverInfo.name, '@pimzino/agentic-tools-mcp');

  const notification = await request(port, '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, auth);
  assert.equal(notification.status, 202);

  const listed = await request(port, '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, auth);
  assert.equal(listed.status, 200);
  const tools = mcpMessage(listed, 2).result.tools;
  assert.ok(tools.some((tool) => tool.name === 'create_project'));
  assert.ok(tools.some((tool) => tool.name === 'create_memory'));

  const created = await request(port, '/mcp', toolCall(3, 'create_project', {
    name: 'shared-project',
    description: 'shared persistence test'
  }), auth);
  assert.equal(created.status, 200);
  assert.notEqual(mcpMessage(created, 3).result.isError, true);

  const projects = await request(port, '/mcp', toolCall(4, 'list_projects'), auth);
  assert.match(mcpMessage(projects, 4).result.content[0].text, /shared-project/);
});

test('fixed-root concurrent writes are serialized and data survives restart', async (t) => {
  const { root, port } = await startServer(t);
  const names = Array.from({ length: 8 }, (_, index) => `concurrent-${index}`);
  const responses = await Promise.all(names.map((name, index) => request(
    port,
    '/mcp',
    toolCall(index + 1, 'create_project', { name, description: name })
  )));
  responses.forEach((response, index) => {
    assert.equal(response.status, 200);
    assert.notEqual(mcpMessage(response, index + 1).result.isError, true);
  });

  const stored = JSON.parse(await readFile(join(root, '.agentic-tools-mcp', 'tasks', 'tasks.json'), 'utf8'));
  assert.equal(stored.projects.length, names.length);
  assert.deepEqual(new Set(stored.projects.map((project) => project.name)), new Set(names));

  const { server } = await startServer(t, { storageConfig: { useGlobalDirectory: false, storageRoot: root } });
  const portAfterRestart = server.address().port;
  const projects = await request(portAfterRestart, '/mcp', toolCall(20, 'list_projects'));
  assert.match(mcpMessage(projects, 20).result.content[0].text, /concurrent-7/);
});

test('HTTP fixed-root mode rejects caller path escapes', async (t) => {
  const { port } = await startServer(t);
  const response = await request(port, '/mcp', toolCall(1, 'create_project', {
    workingDirectory: 'relative-path',
    name: 'must-not-be-created',
    description: 'invalid path'
  }));
  assert.equal(response.status, 200);
  const message = mcpMessage(response, 1);
  assert.ok(message.error || message.result?.isError === true);
});

test('body and rate limits fail closed', async (t) => {
  const limitedBody = await startServer(t, { maxRequestBodySize: 512 });
  const large = await request(limitedBody.port, '/mcp', initialize());
  assert.equal(large.status, 200);
  const oversized = await request(limitedBody.port, '/mcp', {
    ...initialize(2),
    params: { ...initialize(2).params, padding: 'x'.repeat(1024) }
  });
  assert.equal(oversized.status, 413);

  const limitedRate = await startServer(t, { rateLimit: { maxRequests: 2, windowMs: 60000 } });
  const first = await request(limitedRate.port, '/mcp', {});
  const second = await request(limitedRate.port, '/mcp', {});
  const third = await request(limitedRate.port, '/mcp', {});
  assert.equal(first.status, 400);
  assert.equal(second.status, 400);
  assert.equal(third.status, 429);
  assert.equal(third.headers['retry-after'], '60');
});
