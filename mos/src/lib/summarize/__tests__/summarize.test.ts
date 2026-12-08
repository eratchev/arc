import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockChat = vi.fn();

vi.mock('@arc/llm', () => ({
  chat: (...args: unknown[]) => mockChat(...args),
}));

vi.mock('@/lib/graph/engine', () => ({
  getNodeWithEdges: vi.fn(),
  getConnections: vi.fn(),
}));

vi.mock('@/lib/search/hybrid', () => ({
  hybridSearch: vi.fn(),
}));

import { summarizeNode, whatDoIKnow, generateCribSheet } from '../index';
import { getNodeWithEdges, getConnections } from '@/lib/graph/engine';
import { hybridSearch } from '@/lib/search/hybrid';
import type { Node, Edge } from '@arc/types';
import type { NodeWithEdges } from '@/lib/graph/engine';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeNode(overrides: Partial<Node> = {}): Node {
  return {
    id: 'n1',
    user_id: 'u1',
    type: 'concept',
    slug: 'caching',
    title: 'Caching',
    content: 'Content about caching.',
    summary: null,
    metadata: {},
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeEdge(overrides: Partial<Edge> = {}): Edge {
  return {
    id: 'e1',
    user_id: 'u1',
    source_id: 'n1',
    target_id: 'n2',
    edge_type: 'related_to',
    custom_label: null,
    weight: 1.0,
    summary: null,
    metadata: {},
    created_at: '2024-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeNodeWithEdges(overrides: Partial<NodeWithEdges> = {}): NodeWithEdges {
  return {
    node: makeNode(),
    edges: [],
    connectedNodes: [],
    ...overrides,
  };
}

const mockSupabase = {} as Parameters<typeof whatDoIKnow>[0];

// ---------------------------------------------------------------------------
// LLM access goes through the shared @arc/llm chat abstraction
// ---------------------------------------------------------------------------

describe('LLM calls (via summarizeNode)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('delegates to @arc/llm chat with a system and user prompt', async () => {
    mockChat.mockResolvedValue('A summary of caching.');
    const result = await summarizeNode(makeNodeWithEdges());
    expect(result).toBe('A summary of caching.');
    expect(mockChat).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('Caching'));
  });

  it('throws when the LLM returns no text', async () => {
    mockChat.mockResolvedValue('   ');
    await expect(summarizeNode(makeNodeWithEdges())).rejects.toThrow('LLM returned no text content.');
  });

  it('propagates provider errors', async () => {
    mockChat.mockRejectedValue(new Error('provider down'));
    await expect(summarizeNode(makeNodeWithEdges())).rejects.toThrow('provider down');
  });
});

// ---------------------------------------------------------------------------
// summarizeNode
// ---------------------------------------------------------------------------

describe('summarizeNode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls the LLM with node and edge context', async () => {
    mockChat.mockResolvedValue('Summary text.');

    const nwe = makeNodeWithEdges({
      edges: [makeEdge()],
      connectedNodes: [makeNode({ id: 'n2', title: 'Redis', slug: 'redis' })],
    });

    await summarizeNode(nwe);

    expect(mockChat).toHaveBeenCalledOnce();
    const userPrompt = mockChat.mock.calls[0][1] as string;
    expect(userPrompt).toContain('Caching');
    expect(userPrompt).toContain('Redis');
  });
});

// ---------------------------------------------------------------------------
// whatDoIKnow
// ---------------------------------------------------------------------------

describe('whatDoIKnow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns early message when no nodes found', async () => {
    vi.mocked(hybridSearch).mockResolvedValue([]);
    const result = await whatDoIKnow(mockSupabase, 'u1', 'distributed tracing');
    expect(result).toContain('distributed tracing');
    expect(result).toContain("don't have any nodes");
    expect(mockChat).not.toHaveBeenCalled();
  });

  it('calls the LLM with search results when nodes found', async () => {
    vi.mocked(hybridSearch).mockResolvedValue([
      { node: makeNode(), score: 0.9, source: 'hybrid' },
    ]);
    mockChat.mockResolvedValue('Here is what you know about caching.');

    const result = await whatDoIKnow(mockSupabase, 'u1', 'caching');

    expect(mockChat).toHaveBeenCalledOnce();
    const userPrompt = mockChat.mock.calls[0][1] as string;
    expect(userPrompt).toContain('caching');
    expect(userPrompt).toContain('Caching');
    expect(result).toBe('Here is what you know about caching.');
  });
});

// ---------------------------------------------------------------------------
// generateCribSheet
// ---------------------------------------------------------------------------

describe('generateCribSheet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('throws when node not found', async () => {
    vi.mocked(getNodeWithEdges).mockResolvedValue(null);
    await expect(generateCribSheet(mockSupabase, 'u1', 'n-missing')).rejects.toThrow(
      'Node n-missing not found.',
    );
  });

  it('calls the LLM with graph context and returns crib sheet', async () => {
    const root = makeNodeWithEdges();
    const neighbor = makeNodeWithEdges({ node: makeNode({ id: 'n2', title: 'Redis', slug: 'redis' }) });

    vi.mocked(getNodeWithEdges)
      .mockResolvedValueOnce(root)    // root node
      .mockResolvedValueOnce(neighbor); // direct neighbor detail

    vi.mocked(getConnections).mockResolvedValue([
      { edge: makeEdge(), node: makeNode({ id: 'n2', title: 'Redis', slug: 'redis' }), depth: 1 },
    ]);

    mockChat.mockResolvedValue('## Overview\nCaching is important.');

    const result = await generateCribSheet(mockSupabase, 'u1', 'n1');

    expect(mockChat).toHaveBeenCalledOnce();
    const userPrompt = mockChat.mock.calls[0][1] as string;
    expect(userPrompt).toContain('Central Node');
    expect(userPrompt).toContain('Caching');
    expect(result).toContain('## Overview');
  });

  it('includes extended network section when depth-2 nodes exist', async () => {
    const root = makeNodeWithEdges();

    vi.mocked(getNodeWithEdges).mockResolvedValue(root);
    vi.mocked(getConnections).mockResolvedValue([
      { edge: makeEdge(), node: makeNode({ id: 'n2', title: 'Redis', slug: 'redis' }), depth: 1 },
      { edge: makeEdge({ id: 'e2' }), node: makeNode({ id: 'n3', title: 'Memcached', slug: 'memcached' }), depth: 2 },
    ]);

    mockChat.mockResolvedValue('Crib sheet content.');

    await generateCribSheet(mockSupabase, 'u1', 'n1');

    const userPrompt = mockChat.mock.calls[0][1] as string;
    expect(userPrompt).toContain('Extended Network');
    expect(userPrompt).toContain('Memcached');
  });
});
