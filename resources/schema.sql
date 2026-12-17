-- ═══════════════════════════════════════════════════════════
--  SLM FORGE / LOGMARK — Enterprise Database Schema
--  Target: PostgreSQL / Supabase
--  Run this script in your SQL Editor to initialize tables.
-- ═══════════════════════════════════════════════════════════

-- 1. Users Table
CREATE TABLE IF NOT EXISTS users (
  email TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  org TEXT,
  password_hash TEXT NOT NULL,
  role TEXT DEFAULT 'user',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  last_login TIMESTAMPTZ
);

-- 2. Licenses Table
CREATE TABLE IF NOT EXISTS licenses (
  email TEXT PRIMARY KEY,
  app_access TEXT DEFAULT 'forge',
  status TEXT DEFAULT 'active',
  granted_by TEXT,
  granted_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. SLM Profiles Table
CREATE TABLE IF NOT EXISTS slm_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version TEXT DEFAULT '1.0.0',
  status TEXT DEFAULT 'published',
  published_at TIMESTAMPTZ DEFAULT NOW(),
  system_prompt TEXT,
  avatar TEXT,
  kb_chunks_count INTEGER DEFAULT 0,
  widget_enabled BOOLEAN DEFAULT FALSE,
  widget_forms_json JSONB DEFAULT '[]'::jsonb,
  widget_webhook_url TEXT
);

-- 4. Access Control Table
CREATE TABLE IF NOT EXISTS access_control (
  id SERIAL PRIMARY KEY,
  user_email TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  assigned_by TEXT,
  assigned_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT fk_user FOREIGN KEY (user_email) REFERENCES users(email) ON DELETE CASCADE,
  CONSTRAINT fk_profile FOREIGN KEY (profile_id) REFERENCES slm_profiles(id) ON DELETE CASCADE,
  CONSTRAINT unique_assignment UNIQUE (user_email, profile_id)
);

-- 5. Pending Registrations Table
CREATE TABLE IF NOT EXISTS pending_registrations (
  email TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  org TEXT,
  registered_at TIMESTAMPTZ DEFAULT NOW(),
  status TEXT DEFAULT 'pending'
);

-- 6. System Audit Logs Table
CREATE TABLE IF NOT EXISTS system_audit_logs (
  id SERIAL PRIMARY KEY,
  actor_email TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT,
  metadata TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- 7. Evaluation Logs Table (Constitutional AI / RLAIF metrics)
-- Stores per-query evaluation results: faithfulness, accuracy, critique
CREATE TABLE IF NOT EXISTS eval_logs (
  id BIGSERIAL PRIMARY KEY,
  profile_id TEXT NOT NULL,
  timestamp TIMESTAMPTZ DEFAULT NOW(),
  user_question TEXT,
  slm_answer TEXT,
  gold_answer TEXT,
  context TEXT,
  match_tier INTEGER DEFAULT 2,
  question_type TEXT DEFAULT 'uncovered',
  faithfulness_score INTEGER DEFAULT 0,
  accuracy_score INTEGER,
  completeness_score INTEGER DEFAULT 0,
  overall_score INTEGER DEFAULT 0,
  critique TEXT,
  model_key TEXT
);
CREATE INDEX IF NOT EXISTS idx_eval_logs_profile ON eval_logs(profile_id);
CREATE INDEX IF NOT EXISTS idx_eval_logs_timestamp ON eval_logs(timestamp);
CREATE INDEX IF NOT EXISTS idx_eval_logs_tier ON eval_logs(match_tier);
CREATE INDEX IF NOT EXISTS idx_eval_logs_qtype ON eval_logs(question_type);

-- 8. Gold Standard Q&A Table (Constitution / ground-truth per profile)
-- Stores taxonomy-balanced Q&A pairs generated from RAG knowledge base
CREATE TABLE IF NOT EXISTS gold_standard_qa (
  id BIGSERIAL PRIMARY KEY,
  profile_id TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  question_type TEXT DEFAULT 'factual',
  evidence_quote TEXT,
  chunk_index INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_gsqa_profile ON gold_standard_qa(profile_id);

-- 9. Insert Default Super Admin (Venkatesh)
INSERT INTO users (email, name, org, password_hash, role)
VALUES ('hello@logmark-ai.com', 'Logmark Executive', 'Logmark', 'QWRtaW5ATG9nbWFyazIwMjU=', 'admin')
ON CONFLICT (email) DO NOTHING;

INSERT INTO licenses (email, app_access, status, granted_by)
VALUES ('hello@logmark-ai.com', 'forge,studio,orchestrator', 'active', 'system')
ON CONFLICT (email) DO NOTHING;

-- 10. Insert Default System Admin
INSERT INTO users (email, name, org, password_hash, role)
VALUES ('admin@logmark.com', 'SLM Forge Admin', 'Logmark', 'TG9nbWFya0BBZG1pbjIwMjU=', 'admin')
ON CONFLICT (email) DO NOTHING;

INSERT INTO licenses (email, app_access, status, granted_by)
VALUES ('admin@logmark.com', 'forge,studio,orchestrator', 'active', 'system')
ON CONFLICT (email) DO NOTHING;

-- 11. RLHF Feedback Table (Human Reward & Penalty Signals)
-- Captures end-user thumbs up/down on every chat response.
-- signal = +1 (reward / thumbs up), -1 (penalty / thumbs down)
-- correction_text = what the user typed as the correct answer (optional)
-- promoted_to_gold = true when admin clicks "Add to Gold DB"
CREATE TABLE IF NOT EXISTS rlhf_feedback (
  id                BIGSERIAL PRIMARY KEY,
  profile_id        TEXT NOT NULL,
  session_id        TEXT,
  question          TEXT NOT NULL,
  slm_answer        TEXT NOT NULL,
  signal            INTEGER NOT NULL CHECK (signal IN (-1, 1)),
  correction_text   TEXT,
  promoted_to_gold  BOOLEAN DEFAULT FALSE,
  created_at        TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rlhf_profile    ON rlhf_feedback(profile_id);
CREATE INDEX IF NOT EXISTS idx_rlhf_signal     ON rlhf_feedback(signal);
CREATE INDEX IF NOT EXISTS idx_rlhf_promoted   ON rlhf_feedback(promoted_to_gold);
CREATE INDEX IF NOT EXISTS idx_rlhf_timestamp  ON rlhf_feedback(created_at);

-- 12. Assistant Dependency Edges (Knowledge Mesh)
-- Nodes = slm_profiles, edges = delegation relationships.
-- When a parent assistant's own KB misses, retrieval is delegated to its
-- children in priority order (lower number = higher priority). KBs are
-- referenced by id, never duplicated.
CREATE TABLE IF NOT EXISTS assistant_edges (
  id SERIAL PRIMARY KEY,
  parent_id TEXT NOT NULL,
  child_id TEXT NOT NULL,
  priority INTEGER DEFAULT 0,
  created_by TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT fk_edge_parent FOREIGN KEY (parent_id) REFERENCES slm_profiles(id) ON DELETE CASCADE,
  CONSTRAINT fk_edge_child FOREIGN KEY (child_id) REFERENCES slm_profiles(id) ON DELETE CASCADE,
  CONSTRAINT unique_edge UNIQUE (parent_id, child_id),
  CONSTRAINT no_self_edge CHECK (parent_id <> child_id)
);
CREATE INDEX IF NOT EXISTS idx_edges_parent ON assistant_edges(parent_id);
CREATE INDEX IF NOT EXISTS idx_edges_child ON assistant_edges(child_id);
