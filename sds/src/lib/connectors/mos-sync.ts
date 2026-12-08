import { createClient, type SupabaseClient } from '@supabase/supabase-js';

type SyncSourceType = 'session' | 'concept' | 'edge';

/** Record an SDS -> MOS mapping; a no-op if it already exists. */
async function recordSync(
  admin: SupabaseClient,
  sessionId: string,
  mosNodeId: string,
  sourceType: SyncSourceType,
  sourceKey: string,
): Promise<void> {
  const { error } = await admin
    .schema('sds')
    .from('mos_sync')
    .upsert(
      {
        session_id: sessionId,
        mos_node_id: mosNodeId,
        source_type: sourceType,
        source_key: sourceKey,
      },
      { onConflict: 'session_id,source_type,source_key', ignoreDuplicates: true },
    );
  if (error) throw error;
}

/**
 * Return the id of the user's concept node for `slug`, creating it if needed.
 * An existing node is left untouched so titles, types and metadata the user
 * edited in MOS are never overwritten by a sync.
 */
async function findOrCreateConceptNode(
  admin: SupabaseClient,
  userId: string,
  slug: string,
  title: string,
): Promise<string> {
  const { data: inserted, error: insertError } = await admin
    .schema('mos')
    .from('nodes')
    .upsert(
      {
        user_id: userId,
        type: 'concept',
        slug,
        title,
        metadata: { source: 'sds', auto_created: true },
      },
      { onConflict: 'user_id,slug', ignoreDuplicates: true },
    )
    .select('id');
  if (insertError) throw insertError;
  if (inserted && inserted.length > 0) return inserted[0].id as string;

  const { data: existing, error: lookupError } = await admin
    .schema('mos')
    .from('nodes')
    .select('id')
    .eq('user_id', userId)
    .eq('slug', slug)
    .maybeSingle();
  if (lookupError) throw lookupError;
  if (!existing) throw new Error(`Concept node ${slug} neither inserted nor found`);
  return existing.id as string;
}

/**
 * Sync an evaluated SDS session into the MOS knowledge graph.
 * Uses the service role client to bypass RLS (system operation).
 *
 * Called after evaluation completes. Idempotent via sds.mos_sync UNIQUE constraint.
 * Throws on any database error so the caller can log a failed sync.
 */
export async function syncSessionToMOS(session: {
  id: string;
  user_id: string;
  prompt_id: string;
  mode: string;
  status: string;
  started_at: string;
  ended_at: string | null;
  time_spent_sec: number | null;
}, evaluation: {
  id: string;
  overall_score: number;
  component_score: number;
  scaling_score: number;
  reliability_score: number;
  tradeoff_score: number;
  components_found: string[];
}) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    console.warn('MOS sync skipped: missing SUPABASE_SERVICE_ROLE_KEY');
    return null;
  }

  const admin = createClient(url, serviceKey);

  const sessionSlug = `sds-session-${session.id}`;

  // 1. Upsert session note node in MOS
  const { data: sessionNode, error: sessionError } = await admin
    .schema('mos')
    .from('nodes')
    .upsert(
      {
        user_id: session.user_id,
        type: 'note',
        slug: sessionSlug,
        title: `SDS Session: ${session.id.slice(0, 8)}`,
        content: [
          `System Design Session — ${session.mode} mode`,
          `Overall score: ${evaluation.overall_score}/100`,
          `Components: ${evaluation.component_score}/100`,
          `Scaling: ${evaluation.scaling_score}/100`,
          `Reliability: ${evaluation.reliability_score}/100`,
          `Trade-offs: ${evaluation.tradeoff_score}/100`,
        ].join('\n'),
        metadata: {
          subtype: 'interview',
          sds_session_id: session.id,
          sds_evaluation_id: evaluation.id,
          prompt_id: session.prompt_id,
          overall_score: evaluation.overall_score,
        },
      },
      { onConflict: 'user_id,slug' },
    )
    .select('id')
    .single();

  if (sessionError) throw sessionError;
  if (!sessionNode) throw new Error(`Session node ${sessionSlug} was not returned`);

  await recordSync(admin, session.id, sessionNode.id, 'session', session.id);

  // 2. Upsert concept nodes for each component found
  const conceptNodeIds: string[] = [];
  for (const component of evaluation.components_found) {
    const conceptSlug = component
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');

    if (!conceptSlug) continue;

    const conceptNodeId = await findOrCreateConceptNode(
      admin,
      session.user_id,
      conceptSlug,
      component,
    );
    conceptNodeIds.push(conceptNodeId);

    await recordSync(admin, session.id, conceptNodeId, 'concept', conceptSlug);

    // 3. Create practiced_at edge
    const edgeKey = `${sessionSlug}::${conceptSlug}`;

    // Check if edge sync already exists
    const { data: existingSync, error: existingSyncError } = await admin
      .schema('sds')
      .from('mos_sync')
      .select('id')
      .eq('session_id', session.id)
      .eq('source_type', 'edge')
      .eq('source_key', edgeKey)
      .maybeSingle();
    if (existingSyncError) throw existingSyncError;

    if (!existingSync) {
      const weight = evaluation.component_score / 100;

      const { error: edgeError } = await admin
        .schema('mos')
        .from('edges')
        .insert({
          user_id: session.user_id,
          source_id: sessionNode.id,
          target_id: conceptNodeId,
          edge_type: 'practiced_at',
          weight,
          metadata: {
            sds_session_id: session.id,
            component_score: evaluation.component_score,
          },
        })
        .select('id')
        .single();

      if (edgeError) throw edgeError;

      // mos_node_id references mos.nodes, so edge rows point at the concept
      // node the edge leads to; the edge itself is identified by source_key.
      await recordSync(admin, session.id, conceptNodeId, 'edge', edgeKey);
    }
  }

  return { sessionNodeId: sessionNode.id, conceptNodeIds };
}
