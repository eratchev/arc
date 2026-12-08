import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Node } from '@arc/types';

let embeddingConfigured = true;
vi.mock('@arc/embeddings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arc/embeddings')>();
  return {
    contentHash: actual.contentHash,
    isEmbeddingConfigured: () => embeddingConfigured,
    createEmbeddingProvider: vi.fn(),
  };
});

import { contentHash } from '@arc/embeddings';
import { nodeEmbeddingText, syncNodeEmbedding } from '../embedNode';

const node: Node = {
  id: 'n1',
  user_id: 'u1',
  type: 'concept',
  slug: 'caching',
  title: 'Caching',
  content: 'Read-through cache in front of Postgres.',
  summary: 'Cache layer',
  metadata: {},
  created_at: '2024-01-01T00:00:00Z',
  updated_at: '2024-01-01T00:00:00Z',
};

function makeProvider() {
  return {
    model: 'text-embedding-3-small',
    provider: 'openai',
    embed: vi.fn().mockResolvedValue([0.1, 0.2]),
    embedBatch: vi.fn(),
  };
}

function makeClient(existingHash: string | null, upsertError: unknown = null) {
  const maybeSingle = vi.fn().mockResolvedValue({
    data: existingHash ? { content_hash: existingHash } : null,
    error: null,
  });
  const readChain: Record<string, unknown> = { maybeSingle };
  readChain.select = vi.fn().mockReturnValue(readChain);
  readChain.eq = vi.fn().mockReturnValue(readChain);
  const upsert = vi.fn().mockResolvedValue({ data: null, error: upsertError });
  const from = vi.fn().mockReturnValue({ ...readChain, upsert });
  const schema = vi.fn().mockReturnValue({ from });
  return {
    client: { schema } as unknown as Parameters<typeof syncNodeEmbedding>[0],
    schema,
    upsert,
  };
}

describe('nodeEmbeddingText', () => {
  it('joins title, summary and content, skipping empty fields', () => {
    expect(nodeEmbeddingText({ title: 'T', summary: null, content: 'C' })).toBe('T\n\nC');
  });
});

describe('syncNodeEmbedding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    embeddingConfigured = true;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('skips without touching the database when no provider is configured', async () => {
    embeddingConfigured = false;
    const { client, schema } = makeClient(null);
    await expect(syncNodeEmbedding(client, node)).resolves.toBe('skipped');
    expect(schema).not.toHaveBeenCalled();
  });

  it('does not re-embed when the content hash is unchanged', async () => {
    const provider = makeProvider();
    const { client, upsert } = makeClient(contentHash(nodeEmbeddingText(node)));

    await expect(syncNodeEmbedding(client, node, provider)).resolves.toBe('unchanged');
    expect(provider.embed).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('embeds and upserts into core.embeddings when content changed', async () => {
    const provider = makeProvider();
    const { client, schema, upsert } = makeClient('stale-hash');

    await expect(syncNodeEmbedding(client, node, provider)).resolves.toBe('embedded');

    expect(schema).toHaveBeenCalledWith('core');
    expect(provider.embed).toHaveBeenCalledWith(nodeEmbeddingText(node));
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'u1',
        entity_type: 'mos_node',
        entity_id: 'n1',
        content_hash: contentHash(nodeEmbeddingText(node)),
        embedding: [0.1, 0.2],
        model: 'text-embedding-3-small',
        provider: 'openai',
      }),
      { onConflict: 'entity_type,entity_id,model' },
    );
  });

  it('returns failed and logs instead of throwing when the provider errors', async () => {
    const provider = makeProvider();
    provider.embed.mockRejectedValue(new Error('rate limited'));
    const { client } = makeClient(null);

    await expect(syncNodeEmbedding(client, node, provider)).resolves.toBe('failed');
    expect(console.warn).toHaveBeenCalled();
  });

  it('returns failed when the upsert errors', async () => {
    const { client } = makeClient(null, { message: 'rls' });
    await expect(syncNodeEmbedding(client, node, makeProvider())).resolves.toBe('failed');
  });
});
