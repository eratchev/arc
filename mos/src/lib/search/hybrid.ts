import type { SupabaseClient } from '@supabase/supabase-js';
import type { Node } from '@arc/types';
import { createEmbeddingProvider, isEmbeddingConfigured } from '@arc/embeddings';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SearchOptions {
  query: string;
  userId: string;
  limit?: number;
}

export interface SearchResult {
  node: Node;
  score: number;
  source: 'vector' | 'keyword' | 'hybrid';
}

/**
 * Row shape returned by `core.match_nodes` (see migration
 * 0006_rls_and_search_hardening.sql). The function scopes results to
 * auth.uid() itself, so no user filter is passed from the client.
 */
interface VectorMatchRow {
  id: string;
  user_id: string;
  type: string;
  slug: string;
  title: string;
  content: string | null;
  summary: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  similarity: number;
}

// ---------------------------------------------------------------------------
// Vector search
// ---------------------------------------------------------------------------

async function vectorSearch(
  supabase: SupabaseClient,
  queryEmbedding: number[],
  limit: number,
): Promise<SearchResult[]> {
  const { data, error } = await supabase.schema('core').rpc('match_nodes', {
    query_embedding: queryEmbedding,
    match_threshold: 0.5,
    match_count: limit,
  });

  if (error) throw error;

  return ((data ?? []) as VectorMatchRow[]).map((row) => ({
    node: {
      id: row.id,
      user_id: row.user_id,
      type: row.type,
      slug: row.slug,
      title: row.title,
      content: row.content,
      summary: row.summary,
      metadata: row.metadata,
      created_at: row.created_at,
      updated_at: row.updated_at,
    } as Node,
    score: row.similarity,
    source: 'vector' as const,
  }));
}

// ---------------------------------------------------------------------------
// Keyword search (full-text via tsvector column)
// ---------------------------------------------------------------------------

/**
 * Keyword search using the trigger-maintained `search_vector` tsvector column
 * on mos.nodes.
 */
async function keywordSearch(
  supabase: SupabaseClient,
  query: string,
  userId: string,
  limit: number,
): Promise<SearchResult[]> {
  const { data, error } = await supabase
    .schema('mos')
    .from('nodes')
    .select()
    .eq('user_id', userId)
    .textSearch('search_vector', query, { type: 'websearch' })
    .limit(limit);

  if (error) throw error;

  // Assign decreasing scores based on result order (keyword relevance rank)
  return ((data ?? []) as Node[]).map((node, i) => ({
    node,
    score: 1 - i / Math.max(limit, 1),
    source: 'keyword' as const,
  }));
}

// ---------------------------------------------------------------------------
// Hybrid search (vector + keyword, merged with weighted scoring)
// ---------------------------------------------------------------------------

const VECTOR_WEIGHT = 0.7;
const KEYWORD_WEIGHT = 0.3;

/**
 * Hybrid search combining vector similarity and keyword full-text search.
 *
 * - Embeds the query using the configured embedding provider
 * - Runs vector search via the `match_nodes` RPC function
 * - Runs keyword search via Postgres full-text search
 * - Merges and deduplicates results with weighted scoring
 *
 * Falls back to keyword-only search if no embedding provider is configured,
 * or (with a logged warning) if embedding or the vector RPC fails.
 */
export async function hybridSearch(
  supabase: SupabaseClient,
  options: SearchOptions,
): Promise<SearchResult[]> {
  const { query, userId, limit = 20 } = options;

  let vectorResults: SearchResult[] = [];
  if (isEmbeddingConfigured()) {
    try {
      const embeddings = createEmbeddingProvider('openai');
      const queryEmbedding = await embeddings.embed(query);
      vectorResults = await vectorSearch(supabase, queryEmbedding, limit);
    } catch (err) {
      console.warn('Vector search failed; using keyword-only results:', err);
    }
  }

  const keywordResults = await keywordSearch(supabase, query, userId, limit);

  return mergeResults(vectorResults, keywordResults, limit);
}

/**
 * Keyword-only search. Use this as a fallback when no embedding API is
 * configured or when you want fast, lexical matching.
 */
export async function searchNodes(
  supabase: SupabaseClient,
  options: SearchOptions,
): Promise<SearchResult[]> {
  const { query, userId, limit = 20 } = options;
  return keywordSearch(supabase, query, userId, limit);
}

// ---------------------------------------------------------------------------
// Merge logic
// ---------------------------------------------------------------------------

export function mergeResults(
  vectorResults: SearchResult[],
  keywordResults: SearchResult[],
  limit: number,
): SearchResult[] {
  const scoreMap = new Map<string, { node: Node; vectorScore: number; keywordScore: number }>();

  for (const r of vectorResults) {
    scoreMap.set(r.node.id, {
      node: r.node,
      vectorScore: r.score,
      keywordScore: 0,
    });
  }

  for (const r of keywordResults) {
    const existing = scoreMap.get(r.node.id);
    if (existing) {
      existing.keywordScore = r.score;
    } else {
      scoreMap.set(r.node.id, {
        node: r.node,
        vectorScore: 0,
        keywordScore: r.score,
      });
    }
  }

  const merged: SearchResult[] = [];
  for (const [, entry] of scoreMap) {
    const hasVector = entry.vectorScore > 0;
    const hasKeyword = entry.keywordScore > 0;
    const combinedScore =
      entry.vectorScore * VECTOR_WEIGHT + entry.keywordScore * KEYWORD_WEIGHT;

    merged.push({
      node: entry.node,
      score: combinedScore,
      source: hasVector && hasKeyword ? 'hybrid' : hasVector ? 'vector' : 'keyword',
    });
  }

  merged.sort((a, b) => b.score - a.score);
  return merged.slice(0, limit);
}
