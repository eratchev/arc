import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockSingle = vi.fn();
const mockEvalInsert = vi.fn();
const mockSessionUpdate = vi.fn();
const afterCallbacks: (() => Promise<void> | void)[] = [];

const { mockEvaluate, mockCreateEvaluator, mockSync } = vi.hoisted(() => ({
  mockEvaluate: vi.fn(),
  mockCreateEvaluator: vi.fn(),
  mockSync: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createServerClient: vi.fn().mockImplementation(async () => ({
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: { id: 'u1' } },
        error: null,
      }),
    },
    schema: vi.fn().mockReturnValue({
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'responses') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            single: mockSingle,
          };
        }
        if (table === 'evaluations') {
          return {
            insert: (row: unknown) => ({
              select: () => ({ single: () => mockEvalInsert(row) }),
            }),
          };
        }
        // sessions update
        return {
          update: (patch: unknown) => ({ eq: () => mockSessionUpdate(patch) }),
        };
      }),
    }),
  })),
}));

vi.mock('@arc/llm', () => ({
  createEvaluator: mockCreateEvaluator,
  EVAL_PROMPT_VERSION: 2,
}));

vi.mock('@/lib/connectors/mos-sync', () => ({
  syncSessionToMOS: mockSync,
}));

vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => {
    afterCallbacks.push(cb);
  },
  NextResponse: {
    json: vi.fn().mockImplementation((body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    })),
  },
}));

import { POST } from '../route';

function makeRequest(body: unknown, jsonFn?: () => Promise<unknown>) {
  return {
    json: jsonFn ?? vi.fn().mockResolvedValue(body),
  } as unknown as import('next/server').NextRequest;
}

const evaluationResult = {
  raw_response: 'raw',
  overall_score: 80,
  component_score: 75,
  scaling_score: 70,
  reliability_score: 85,
  tradeoff_score: 90,
  components_found: ['cache'],
  components_missing: [],
  scaling_gaps: [],
  suggestions: [],
};

async function runAfterCallbacks() {
  for (const cb of afterCallbacks.splice(0)) await cb();
}

const responseFixture = {
  id: 'r1',
  architecture_text: 'design text',
  mermaid_diagram: null,
  notes: null,
  sessions: {
    id: 's1',
    user_id: 'u1',
    prompt_id: 'p1',
    mode: '60_min',
    started_at: '2024-01-01T00:00:00Z',
    ended_at: null,
    time_spent_sec: null,
    prompts: {
      title: 'Design a URL shortener',
      description: 'Build a scalable URL shortener',
      constraints: ['handle 1B requests/day'],
      expected_components: ['cache', 'database'],
    },
  },
};

describe('POST /api/evaluate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    afterCallbacks.length = 0;
    mockEvaluate.mockResolvedValue(evaluationResult);
    mockCreateEvaluator.mockReturnValue({ name: 'claude', model: 'claude-test', evaluate: mockEvaluate });
    mockEvalInsert.mockResolvedValue({ data: { id: 'ev1' }, error: null });
    mockSessionUpdate.mockResolvedValue({ data: null, error: null });
    mockSync.mockResolvedValue(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('returns 400 when the body is not valid JSON', async () => {
    const res = await POST(makeRequest(undefined, () => Promise.reject(new SyntaxError('bad json'))));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid JSON body' });
  });

  it('returns 400 when responseId is not a string', async () => {
    const res = await POST(makeRequest({ responseId: 42 }));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'responseId required' });
  });

  it('returns 400 when responseId is missing', async () => {
    const res = await POST(makeRequest({}));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'responseId required' });
  });

  it('returns 404 when response is not found', async () => {
    mockSingle.mockResolvedValue({ data: null, error: null });
    const res = await POST(makeRequest({ responseId: 'r1' }));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Response not found' });
  });

  it('returns 404 when session join is null', async () => {
    mockSingle.mockResolvedValue({
      data: { ...responseFixture, sessions: null },
      error: null,
    });
    const res = await POST(makeRequest({ responseId: 'r1' }));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Session not found' });
  });

  it('returns 404 when prompt join is null', async () => {
    mockSingle.mockResolvedValue({
      data: { ...responseFixture, sessions: { ...responseFixture.sessions, prompts: null } },
      error: null,
    });
    const res = await POST(makeRequest({ responseId: 'r1' }));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Prompt not found' });
  });

  it('returns success on valid evaluation', async () => {
    mockSingle.mockResolvedValue({ data: responseFixture, error: null });
    const res = await POST(makeRequest({ responseId: 'r1' }));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
  });

  it('returns 500 when the evaluator cannot be created (e.g. missing API key)', async () => {
    mockSingle.mockResolvedValue({ data: responseFixture, error: null });
    mockCreateEvaluator.mockImplementation(() => {
      throw new Error('ANTHROPIC_API_KEY is required');
    });
    const res = await POST(makeRequest({ responseId: 'r1' }));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Evaluator not configured' });
  });

  it('returns 502 when the LLM evaluation fails', async () => {
    mockSingle.mockResolvedValue({ data: responseFixture, error: null });
    mockEvaluate.mockRejectedValue(new Error('timeout'));
    const res = await POST(makeRequest({ responseId: 'r1' }));
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'Evaluation failed' });
    expect(mockEvalInsert).not.toHaveBeenCalled();
  });

  it('returns 500 when the evaluation cannot be stored', async () => {
    mockSingle.mockResolvedValue({ data: responseFixture, error: null });
    mockEvalInsert.mockResolvedValue({ data: null, error: { message: 'rls' } });
    const res = await POST(makeRequest({ responseId: 'r1' }));
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Failed to store evaluation' });
    expect(afterCallbacks).toHaveLength(0);
  });

  it('stores the prompt version with the evaluation', async () => {
    mockSingle.mockResolvedValue({ data: responseFixture, error: null });
    await POST(makeRequest({ responseId: 'r1' }));
    expect(mockEvalInsert).toHaveBeenCalledWith(
      expect.objectContaining({ response_id: 'r1', eval_prompt_version: 2, overall_score: 80 }),
    );
  });

  it('defers MOS sync until after the response and passes the stored evaluation id', async () => {
    mockSingle.mockResolvedValue({ data: responseFixture, error: null });
    const res = await POST(makeRequest({ responseId: 'r1' }));

    expect(res.status).toBe(200);
    expect(mockSync).not.toHaveBeenCalled();
    expect(afterCallbacks).toHaveLength(1);

    await runAfterCallbacks();

    expect(mockSync).toHaveBeenCalledOnce();
    const [session, evaluation] = mockSync.mock.calls[0];
    expect(session).toMatchObject({ id: 's1', user_id: 'u1', status: 'evaluated' });
    expect(evaluation).toMatchObject({ id: 'ev1', overall_score: 80, components_found: ['cache'] });
  });

  it('logs instead of throwing when the deferred MOS sync fails', async () => {
    mockSingle.mockResolvedValue({ data: responseFixture, error: null });
    mockSync.mockRejectedValue(new Error('sync broke'));
    await POST(makeRequest({ responseId: 'r1' }));
    await expect(runAfterCallbacks()).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith('MOS sync failed:', expect.any(Error));
  });
});
