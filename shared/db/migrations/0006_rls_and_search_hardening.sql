-- Security + search hardening (journaled; applied by `npm run db:migrate`).
--
-- Brings any database created from the journaled migrations up to the intent
-- of the original hand-written schema (see migrations/reference/0000_initial.sql):
-- grants, RLS + per-user policies, ownership/maintenance triggers, and the
-- vector-search functions. It also fixes issues found in that original design:
--   * core.search_results is a security_invoker view (RLS of the caller applies)
--   * core.match_nodes / core.semantic_search always scope to auth.uid()
--     instead of trusting a caller-supplied filter_user_id
--   * the embedding index is HNSW instead of ivfflat
--   * sds.mos_sync edge rows reference the concept node, not the edge id
--
-- Every statement is idempotent so this is safe to run against a database that
-- already has some or all of these objects (e.g. one built from 0000_initial.sql
-- by hand), and safe to paste into the Supabase SQL editor.

CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint

-- ==========================================
-- Grants (same as 0001_grant_schema_access.sql). RLS below is what limits
-- `authenticated` to its own rows; `anon` gets nothing.
-- ==========================================
GRANT USAGE ON SCHEMA sds, mos, core TO service_role, authenticated;
--> statement-breakpoint
GRANT ALL ON ALL TABLES IN SCHEMA sds, mos, core TO service_role;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sds, mos, core TO authenticated;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA sds, mos, core GRANT ALL ON TABLES TO service_role;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA sds, mos, core GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated;
--> statement-breakpoint

-- ==========================================
-- Triggers: updated_at, full-text search vector, edge ownership
-- ==========================================
CREATE OR REPLACE FUNCTION sds.update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_sessions_updated_at
  BEFORE UPDATE ON sds.sessions
  FOR EACH ROW EXECUTE FUNCTION sds.update_updated_at();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_responses_updated_at
  BEFORE UPDATE ON sds.responses
  FOR EACH ROW EXECUTE FUNCTION sds.update_updated_at();
--> statement-breakpoint

ALTER TABLE mos.nodes ADD COLUMN IF NOT EXISTS search_vector TSVECTOR;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_nodes_search ON mos.nodes USING gin (search_vector);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION mos.update_search_vector()
RETURNS TRIGGER AS $$
BEGIN
  NEW.search_vector := to_tsvector('english',
    COALESCE(NEW.title, '') || ' ' ||
    COALESCE(NEW.content, '') || ' ' ||
    COALESCE(NEW.summary, ''));
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_nodes_search_vector
  BEFORE INSERT OR UPDATE ON mos.nodes
  FOR EACH ROW EXECUTE FUNCTION mos.update_search_vector();
--> statement-breakpoint
-- Backfill only rows that have never been indexed (avoids bumping updated_at
-- on every node when this migration is re-applied).
UPDATE mos.nodes SET title = title WHERE search_vector IS NULL;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION mos.enforce_edge_ownership()
RETURNS TRIGGER AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM mos.nodes WHERE id = NEW.source_id AND user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'source node does not belong to user';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mos.nodes WHERE id = NEW.target_id AND user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'target node does not belong to user';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_edge_ownership
  BEFORE INSERT OR UPDATE ON mos.edges
  FOR EACH ROW EXECUTE FUNCTION mos.enforce_edge_ownership();
--> statement-breakpoint

-- ==========================================
-- Row Level Security
-- `(SELECT auth.uid())` is evaluated once per statement instead of per row.
-- ==========================================
ALTER TABLE sds.prompts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE sds.sessions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE sds.responses ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE sds.evaluations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE sds.mos_sync ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE mos.nodes ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE mos.edges ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE core.embeddings ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

-- Prompts: shared catalogue, read-only for signed-in users (seeded via service role)
DROP POLICY IF EXISTS prompts_select ON sds.prompts;
--> statement-breakpoint
CREATE POLICY prompts_select ON sds.prompts FOR SELECT TO authenticated USING (true);
--> statement-breakpoint

-- Sessions: full CRUD scoped to owner
DROP POLICY IF EXISTS sessions_select ON sds.sessions;
--> statement-breakpoint
CREATE POLICY sessions_select ON sds.sessions FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS sessions_insert ON sds.sessions;
--> statement-breakpoint
CREATE POLICY sessions_insert ON sds.sessions FOR INSERT TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS sessions_update ON sds.sessions;
--> statement-breakpoint
CREATE POLICY sessions_update ON sds.sessions FOR UPDATE TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS sessions_delete ON sds.sessions;
--> statement-breakpoint
CREATE POLICY sessions_delete ON sds.sessions FOR DELETE TO authenticated
  USING (user_id = (SELECT auth.uid()));
--> statement-breakpoint

-- Responses: scoped via session ownership
DROP POLICY IF EXISTS responses_select ON sds.responses;
--> statement-breakpoint
CREATE POLICY responses_select ON sds.responses FOR SELECT TO authenticated
  USING (session_id IN (SELECT id FROM sds.sessions WHERE user_id = (SELECT auth.uid())));
--> statement-breakpoint
DROP POLICY IF EXISTS responses_insert ON sds.responses;
--> statement-breakpoint
CREATE POLICY responses_insert ON sds.responses FOR INSERT TO authenticated
  WITH CHECK (session_id IN (SELECT id FROM sds.sessions WHERE user_id = (SELECT auth.uid())));
--> statement-breakpoint
DROP POLICY IF EXISTS responses_update ON sds.responses;
--> statement-breakpoint
CREATE POLICY responses_update ON sds.responses FOR UPDATE TO authenticated
  USING (session_id IN (SELECT id FROM sds.sessions WHERE user_id = (SELECT auth.uid())))
  WITH CHECK (session_id IN (SELECT id FROM sds.sessions WHERE user_id = (SELECT auth.uid())));
--> statement-breakpoint
DROP POLICY IF EXISTS responses_delete ON sds.responses;
--> statement-breakpoint
CREATE POLICY responses_delete ON sds.responses FOR DELETE TO authenticated
  USING (session_id IN (SELECT id FROM sds.sessions WHERE user_id = (SELECT auth.uid())));
--> statement-breakpoint

-- Evaluations: scoped via response -> session ownership (immutable: no UPDATE policy)
DROP POLICY IF EXISTS evaluations_select ON sds.evaluations;
--> statement-breakpoint
CREATE POLICY evaluations_select ON sds.evaluations FOR SELECT TO authenticated
  USING (response_id IN (
    SELECT r.id FROM sds.responses r
    JOIN sds.sessions s ON s.id = r.session_id
    WHERE s.user_id = (SELECT auth.uid())));
--> statement-breakpoint
DROP POLICY IF EXISTS evaluations_insert ON sds.evaluations;
--> statement-breakpoint
CREATE POLICY evaluations_insert ON sds.evaluations FOR INSERT TO authenticated
  WITH CHECK (response_id IN (
    SELECT r.id FROM sds.responses r
    JOIN sds.sessions s ON s.id = r.session_id
    WHERE s.user_id = (SELECT auth.uid())));
--> statement-breakpoint
DROP POLICY IF EXISTS evaluations_delete ON sds.evaluations;
--> statement-breakpoint
CREATE POLICY evaluations_delete ON sds.evaluations FOR DELETE TO authenticated
  USING (response_id IN (
    SELECT r.id FROM sds.responses r
    JOIN sds.sessions s ON s.id = r.session_id
    WHERE s.user_id = (SELECT auth.uid())));
--> statement-breakpoint

-- mos_sync: read-only for the owner; written by the service role during sync
DROP POLICY IF EXISTS mos_sync_select ON sds.mos_sync;
--> statement-breakpoint
CREATE POLICY mos_sync_select ON sds.mos_sync FOR SELECT TO authenticated
  USING (session_id IN (SELECT id FROM sds.sessions WHERE user_id = (SELECT auth.uid())));
--> statement-breakpoint

-- MOS nodes / edges: direct ownership
DROP POLICY IF EXISTS nodes_select ON mos.nodes;
--> statement-breakpoint
CREATE POLICY nodes_select ON mos.nodes FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS nodes_insert ON mos.nodes;
--> statement-breakpoint
CREATE POLICY nodes_insert ON mos.nodes FOR INSERT TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS nodes_update ON mos.nodes;
--> statement-breakpoint
CREATE POLICY nodes_update ON mos.nodes FOR UPDATE TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS nodes_delete ON mos.nodes;
--> statement-breakpoint
CREATE POLICY nodes_delete ON mos.nodes FOR DELETE TO authenticated
  USING (user_id = (SELECT auth.uid()));
--> statement-breakpoint

DROP POLICY IF EXISTS edges_select ON mos.edges;
--> statement-breakpoint
CREATE POLICY edges_select ON mos.edges FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS edges_insert ON mos.edges;
--> statement-breakpoint
CREATE POLICY edges_insert ON mos.edges FOR INSERT TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS edges_update ON mos.edges;
--> statement-breakpoint
CREATE POLICY edges_update ON mos.edges FOR UPDATE TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS edges_delete ON mos.edges;
--> statement-breakpoint
CREATE POLICY edges_delete ON mos.edges FOR DELETE TO authenticated
  USING (user_id = (SELECT auth.uid()));
--> statement-breakpoint

-- Embeddings: direct ownership (written by MOS on node create/update)
DROP POLICY IF EXISTS embeddings_select ON core.embeddings;
--> statement-breakpoint
CREATE POLICY embeddings_select ON core.embeddings FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS embeddings_insert ON core.embeddings;
--> statement-breakpoint
CREATE POLICY embeddings_insert ON core.embeddings FOR INSERT TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));
--> statement-breakpoint
DROP POLICY IF EXISTS embeddings_update ON core.embeddings;
--> statement-breakpoint
CREATE POLICY embeddings_update ON core.embeddings FOR UPDATE TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));
--> statement-breakpoint

-- ==========================================
-- Vector index: HNSW (no training step, better recall than ivfflat on small,
-- growing tables)
-- ==========================================
DROP INDEX IF EXISTS core.idx_embeddings_vector;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_embeddings_vector_hnsw ON core.embeddings
  USING hnsw (embedding vector_cosine_ops);
--> statement-breakpoint

-- ==========================================
-- Search view + RPC functions
-- ==========================================
-- security_invoker: the view runs with the caller's privileges, so RLS on
-- core.embeddings / mos.nodes / sds.* applies instead of the view owner's.
DROP VIEW IF EXISTS core.search_results;
--> statement-breakpoint
CREATE VIEW core.search_results WITH (security_invoker = on) AS
  SELECT
    e.id AS embedding_id, e.entity_type, e.entity_id, e.embedding, e.user_id,
    n.title AS display_title,
    COALESCE(n.summary, LEFT(n.content, 200)) AS snippet,
    n.type AS node_type,
    NULL::INTEGER AS session_score
  FROM core.embeddings e
  JOIN mos.nodes n ON e.entity_id = n.id AND e.entity_type = 'mos_node'
  WHERE e.model = 'text-embedding-3-small'
  UNION ALL
  SELECT
    e.id, e.entity_type, e.entity_id, e.embedding, e.user_id,
    p.title AS display_title,
    LEFT(r.architecture_text, 200) AS snippet,
    NULL AS node_type,
    ev.overall_score AS session_score
  FROM core.embeddings e
  JOIN sds.sessions s ON e.entity_id = s.id AND e.entity_type = 'sds_session'
  JOIN sds.prompts p ON s.prompt_id = p.id
  LEFT JOIN sds.responses r ON r.session_id = s.id AND r.is_final = true
  LEFT JOIN sds.evaluations ev ON ev.response_id = r.id
  WHERE e.model = 'text-embedding-3-small';
--> statement-breakpoint
REVOKE ALL ON core.search_results FROM anon;
--> statement-breakpoint
GRANT SELECT ON core.search_results TO authenticated, service_role;
--> statement-breakpoint

-- The old signatures accepted filter_user_id DEFAULT NULL, letting a caller
-- choose whose data to search. The replacements always scope to auth.uid().
DROP FUNCTION IF EXISTS core.match_nodes(vector, float, int, uuid);
--> statement-breakpoint
DROP FUNCTION IF EXISTS core.match_nodes(vector, float, int);
--> statement-breakpoint
CREATE FUNCTION core.match_nodes(
  query_embedding vector(1536),
  match_threshold FLOAT DEFAULT 0.5,
  match_count INT DEFAULT 20
)
RETURNS TABLE (
  id UUID,
  user_id UUID,
  type TEXT,
  slug TEXT,
  title TEXT,
  content TEXT,
  summary TEXT,
  metadata JSONB,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ,
  similarity FLOAT
)
LANGUAGE sql STABLE SECURITY INVOKER
AS $$
  SELECT
    n.id, n.user_id, n.type, n.slug, n.title, n.content, n.summary, n.metadata,
    n.created_at, n.updated_at,
    (1 - (e.embedding <=> query_embedding))::FLOAT AS similarity
  FROM core.embeddings e
  JOIN mos.nodes n ON e.entity_id = n.id AND e.entity_type = 'mos_node'
  WHERE e.model = 'text-embedding-3-small'
    AND e.user_id = (SELECT auth.uid())
    AND n.user_id = (SELECT auth.uid())
    AND (1 - (e.embedding <=> query_embedding)) > match_threshold
  ORDER BY e.embedding <=> query_embedding
  LIMIT match_count;
$$;
--> statement-breakpoint

DROP FUNCTION IF EXISTS core.semantic_search(vector, float, int, uuid);
--> statement-breakpoint
DROP FUNCTION IF EXISTS core.semantic_search(vector, float, int);
--> statement-breakpoint
CREATE FUNCTION core.semantic_search(
  query_embedding vector(1536),
  match_threshold FLOAT DEFAULT 0.2,
  match_count INT DEFAULT 20
)
RETURNS TABLE (
  entity_type TEXT,
  entity_id UUID,
  display_title TEXT,
  snippet TEXT,
  node_type TEXT,
  session_score INTEGER,
  similarity FLOAT
)
LANGUAGE sql STABLE SECURITY INVOKER
AS $$
  SELECT
    sr.entity_type, sr.entity_id, sr.display_title, sr.snippet,
    sr.node_type, sr.session_score,
    (1 - (sr.embedding <=> query_embedding))::FLOAT AS similarity
  FROM core.search_results sr
  WHERE sr.user_id = (SELECT auth.uid())
    AND (1 - (sr.embedding <=> query_embedding)) > match_threshold
  ORDER BY sr.embedding <=> query_embedding
  LIMIT match_count;
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION core.match_nodes(vector, float, int) FROM PUBLIC, anon;
--> statement-breakpoint
REVOKE ALL ON FUNCTION core.semantic_search(vector, float, int) FROM PUBLIC, anon;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION core.match_nodes(vector, float, int) TO authenticated, service_role;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION core.semantic_search(vector, float, int) TO authenticated, service_role;
--> statement-breakpoint

-- ==========================================
-- Data repair: SDS sync used to store the edge id in mos_sync.mos_node_id for
-- 'edge' rows. Point those rows at the edge's target (concept) node instead.
-- ==========================================
UPDATE sds.mos_sync ms
SET mos_node_id = e.target_id
FROM mos.edges e
WHERE ms.source_type = 'edge'
  AND ms.mos_node_id = e.id;
--> statement-breakpoint

-- Ask PostgREST to pick up the new function signatures.
NOTIFY pgrst, 'reload schema';
