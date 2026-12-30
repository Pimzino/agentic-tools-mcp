import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  assertFixedStorageLayout,
  getWorkingDirectorySchema,
  resolveWorkingDirectory,
  validateStorageRoot
} from '../dist/utils/storage-config.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'agentic-storage-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('fixed-root mode defaults to the root and accepts only that exact path', async (t) => {
  const root = await fixture(t);
  const config = { useGlobalDirectory: false, storageRoot: root };
  assert.equal(await resolveWorkingDirectory(undefined, config), root);
  assert.equal(await resolveWorkingDirectory(root, config), root);
  assert.equal(await validateStorageRoot(config), root);
  assert.equal(getWorkingDirectorySchema(config).parse(undefined), root);

  for (const provided of ['relative', '../outside', join(root, 'child'), '']) {
    await assert.rejects(() => resolveWorkingDirectory(provided, config));
  }
});

test('fixed-root mode rejects symlink escapes and missing roots', async (t) => {
  const root = await fixture(t);
  const outside = await fixture(t);
  const config = { useGlobalDirectory: false, storageRoot: root };
  const link = join(root, 'link');
  await symlink(outside, link, 'dir');
  await assert.rejects(() => resolveWorkingDirectory(link, config));

  const missing = join(root, 'missing');
  await assert.rejects(() => validateStorageRoot({ ...config, storageRoot: missing }));
  await mkdir(join(root, 'child'));
  await assert.rejects(() => resolveWorkingDirectory(join(root, 'child'), config));

  const storageLink = join(root, '.agentic-tools-mcp');
  await symlink(outside, storageLink, 'dir');
  await assert.rejects(() => assertFixedStorageLayout(root, config));
});

test('project-specific STDIO mode retains the supplied directory', async (t) => {
  const root = await fixture(t);
  const config = { useGlobalDirectory: false };
  assert.equal(await resolveWorkingDirectory(root, config), root);
  await assert.rejects(() => resolveWorkingDirectory(undefined, config));
  assert.equal(resolve(root), root);
});
