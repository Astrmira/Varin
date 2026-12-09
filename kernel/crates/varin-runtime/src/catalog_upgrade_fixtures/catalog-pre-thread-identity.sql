CREATE TABLE bot_thread_bindings(thread_id TEXT PRIMARY KEY REFERENCES threads(id),bot_id TEXT NOT NULL);
INSERT INTO bot_thread_bindings(thread_id,bot_id) SELECT thread_id,bot_id FROM direct_bot_threads;
DROP VIEW direct_bot_threads;
ALTER TABLE threads ADD COLUMN hidden_kind TEXT;
UPDATE threads SET hidden_kind=(SELECT kind FROM thread_creations WHERE thread_id=threads.id
    AND kind IN ('code_retrieval','summary','memory'));
ALTER TABLE thread_creations RENAME TO new_thread_creations;
CREATE TABLE thread_creations(thread_id TEXT PRIMARY KEY REFERENCES threads(id),initial_branch_id TEXT,
    domain TEXT,bot_id TEXT,identity_known INTEGER NOT NULL);
INSERT INTO thread_creations SELECT c.thread_id,c.initial_branch_id,
    CASE c.kind WHEN 'conversation' THEN 'public' WHEN 'bot_session' THEN 'public' WHEN 'bot_group' THEN 'public'
        WHEN 'code_retrieval' THEN 'child' WHEN 'unknown' THEN NULL ELSE c.kind END,
    b.bot_id,c.kind<>'unknown' FROM new_thread_creations c LEFT JOIN bot_thread_bindings b USING(thread_id);
DROP TABLE new_thread_creations;
ALTER TABLE branches DROP COLUMN deleted_at_ms;
DROP TABLE model_reference_conversations;
