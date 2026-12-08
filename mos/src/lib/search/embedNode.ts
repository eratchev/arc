import type { SupabaseClient } from '@supabase/supabase-js';
import type { Node } from '@arc/types';
import {
  contentHash,
  createEmbeddingProvider,
  isEmbeddingConfigured,
  type EmbeddingProvider,
} from '@arc/embeddings';

export type EmbedNodeOutcome = 'embedded' | 'unchanged' | 'skipped' | 'failed';

/** The text that represents a node for semantic search. */
export function nodeEmbeddingText(node: Pick<Node, 'title' | 'summary' | 'content'>): string {
  return [node.title, node.summary, node.content].filter(Boolean).join('\n\n');
}

/**
 * Keep `core.embeddings` in step with a node so `core.match_nodes` can find it.
 *
 * Re-embeds only when the node's text hash changed. Never throws: embedding is
 * best-effort, and a node save must not fail because the provider is
 * unconfigured or unavailable (search falls back to keyword matching).
 */
export async function syncNodeEmbedding(
  supabase: SupabaseClient,
  node: Pick<Node, 'id' | 'user_id' | 'title' | 'summary' | 'content'>,
  provider?: EmbeddingProvider,
): Promise<EmbedNodeOutcome> {
  if (!provider && !isEmbeddingConfigured()) return 'skipped';

  try {
    const embedder = provider ?? createEmbeddingProvider('openai');
    const text = nodeEmbeddingText(node);
    const hash = contentHash(text);
    // Fresh builder per query: postgrest-js builders carry mutable URL state.
    const embeddings = () => supabase.schema('core').from('embeddings');

    const { data: existing, error: readError } = await embeddings()
      .select('content_hash')
      .eq('entity_type', 'mos_node')
      .eq('entity_id', node.id)
      .eq('model', embedder.model)
      .maybeSingle();
    if (readError) throw readError;
    if (existing?.content_hash === hash) return 'unchanged';

    const embedding = await embedder.embed(text);

    const { error: writeError } = await embeddings().upsert(
      {
        user_id: node.user_id,
        entity_type: 'mos_node',
        entity_id: node.id,
        content_hash: hash,
        embedding,
        model: embedder.model,
        provider: embedder.provider,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'entity_type,entity_id,model' },
    );
    if (writeError) throw writeError;

    return 'embedded';
  } catch (err) {
    console.warn(`Embedding node ${node.id} failed; it will only match keyword search:`, err);
    return 'failed';
  }
}
