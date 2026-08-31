import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createListMemoriesTool } from '../src/features/agent-memories/tools/memories/list.ts';
import type { Memory } from '../src/features/agent-memories/models/memory.ts';
import type { MemoryStorage } from '../src/features/agent-memories/storage/storage.ts';

describe('list_memories', () => {
  it('includes each memory id in the output so get_memory can be used', async () => {
    const knownId = 'mem-known-id-abc123';
    const memory: Memory = {
      id: knownId,
      title: 'Sample Title',
      content: 'Sample content body for the memory.',
      metadata: {},
      createdAt: '2025-01-15T12:00:00.000Z',
      updatedAt: '2025-01-15T12:00:00.000Z',
      category: 'notes'
    };

    const storage = {
      getMemories: mock.fn(async () => [memory]),
      getStatistics: mock.fn(async () => ({
        totalMemories: 1,
        memoriesByAgent: {},
        memoriesByCategory: { notes: 1 },
        oldestMemory: memory.createdAt,
        newestMemory: memory.createdAt
      }))
    } as unknown as MemoryStorage;

    const tool = createListMemoriesTool(storage);
    const result = await tool.handler({});
    const text = result.content.map((c) => c.text).join('\n');

    assert.ok(
      text.includes(knownId),
      `expected list_memories output to include memory id "${knownId}", got:\n${text}`
    );
    assert.ok(
      text.includes(`ID: ${knownId}`),
      `expected an explicit "ID: ${knownId}" field, got:\n${text}`
    );
  });
});
