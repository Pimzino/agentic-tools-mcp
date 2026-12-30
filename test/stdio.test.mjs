import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import test from 'node:test';

test('STDIO transport remains compatible with MCP clients', async (t) => {
  const env = { ...process.env };
  delete env.AGENTIC_TOOLS_MCP_STORAGE_ROOT;
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: process.cwd(),
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGTERM');
  });

  const lines = readline.createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  async function nextMessage() {
    let timeout;
    try {
      const result = await Promise.race([
        iterator.next(),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`STDIO response timed out: ${stderr}`)), 5000);
        })
      ]);
      assert.equal(result.done, false, stderr);
      return JSON.parse(result.value);
    } finally {
      clearTimeout(timeout);
    }
  }

  function send(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'stdio-regression', version: '1.0.0' }
    }
  });
  const initialized = await nextMessage();
  assert.equal(initialized.id, 1);
  assert.equal(initialized.result.serverInfo.name, '@pimzino/agentic-tools-mcp');

  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listed = await nextMessage();
  assert.equal(listed.id, 2);
  assert.ok(listed.result.tools.some((tool) => tool.name === 'list_projects'));
});
