import { describe, it, expect, vi, beforeEach } from 'vitest';

let authUser: { id: string } | null = { id: 'u1' };

const { mockCreateNode, mockSyncNodeEmbedding } = vi.hoisted(() => ({
  mockCreateNode: vi.fn(),
  mockSyncNodeEmbedding: vi.fn(),
}));

vi.mock('@/lib/graph/engine', () => ({
  createNode: (...args: unknown[]) => mockCreateNode(...args),
}));

vi.mock('@/lib/search/embedNode', () => ({
  syncNodeEmbedding: (...args: unknown[]) => mockSyncNodeEmbedding(...args),
}));

vi.mock('@/lib/supabase/server', () => ({
  createServerClient: vi.fn().mockImplementation(async () => ({
    auth: {
      getUser: vi.fn().mockImplementation(() =>
        Promise.resolve({ data: { user: authUser }, error: null }),
      ),
    },
  })),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: vi.fn().mockImplementation((body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    })),
  },
}));

import { POST } from '../route';

function makeRequest(body: unknown) {
  return { json: () => Promise.resolve(body) } as unknown as import('next/server').NextRequest;
}

describe('POST /api/nodes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authUser = { id: 'u1' };
  });

  it('creates the node and writes its embedding', async () => {
    const node = { id: 'n1', title: 'Caching', type: 'concept' };
    mockCreateNode.mockResolvedValue(node);

    const res = await POST(makeRequest({ title: 'Caching', type: 'concept' }));

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ node });
    expect(mockSyncNodeEmbedding).toHaveBeenCalledWith(expect.anything(), node);
  });

  it('returns 400 without title/type and does not embed', async () => {
    const res = await POST(makeRequest({ title: 'x' }));
    expect(res.status).toBe(400);
    expect(mockSyncNodeEmbedding).not.toHaveBeenCalled();
  });
});
