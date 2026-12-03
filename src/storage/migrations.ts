import type { Migration } from "./migrate.ts";

/**
 * The AMOS schema, in order. Append only, and never edit a released entry: its `sha256` is checked
 * at every start. M0 created installation metadata; M1a phase 3 adds conversations, tasks,
 * messages and task events (ADR-037). Usage, budget, approval and audit tables arrive with the
 * phases that use them.
 *
 * Migration 2 notes:
 *  - ids are checked for their prefix, length and lowercase-hex body (src/core/ids.ts);
 *  - timestamps must be exactly `Date#toISOString()` output (UTC, ADR-033);
 *  - `reason` columns hold short codes (`input_too_large`), never free text;
 *  - a message belongs to a task of the same conversation (composite foreign key), a task has at
 *    most one user message (ADR-023), the `secret` label cannot be stored (D4), and content is
 *    capped at 256 KiB of UTF-8 (D10);
 *  - partial assistant output is `complete = 0` with finish reason `cancelled` or `error` (D7);
 *  - messages cannot be updated, and task events can be neither updated nor deleted. These
 *    triggers stop ordinary application code, not someone editing the file directly (ADR-037).
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    id: 1,
    name: "app_meta",
    sql: `CREATE TABLE app_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
          ) STRICT`,
    sha256: "a8c3d709e345c1d9604badbf0838b6c590006c51f64c2c4707f6e8140b14c0f8",
  },
  {
    id: 2,
    name: "conversations_tasks_messages",
    sql: `
CREATE TABLE conversations (
  id TEXT PRIMARY KEY
    CHECK (length(id) = 41 AND id GLOB 'conv_*' AND substr(id, 6) NOT GLOB '*[^0-9a-f-]*'),
  created_at TEXT NOT NULL
    CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z')
) STRICT;

CREATE TABLE tasks (
  id TEXT PRIMARY KEY
    CHECK (length(id) = 41 AND id GLOB 'task_*' AND substr(id, 6) NOT GLOB '*[^0-9a-f-]*'),
  conversation_id TEXT NOT NULL REFERENCES conversations (id),
  status TEXT NOT NULL CHECK (status IN
    ('queued', 'running', 'awaiting_approval', 'interrupted', 'completed', 'failed', 'cancelled')),
  reason TEXT CHECK (reason IS NULL OR
    (length(reason) BETWEEN 1 AND 64 AND reason NOT GLOB '*[^a-z0-9_]*')),
  last_completed_step INTEGER CHECK (last_completed_step IS NULL OR last_completed_step >= 0),
  created_at TEXT NOT NULL
    CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'),
  updated_at TEXT NOT NULL
    CHECK (updated_at GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'),
  UNIQUE (id, conversation_id)
) STRICT;
CREATE INDEX tasks_by_status ON tasks (status);
CREATE INDEX tasks_by_conversation ON tasks (conversation_id, created_at);

CREATE TABLE messages (
  id TEXT PRIMARY KEY
    CHECK (length(id) = 40 AND id GLOB 'msg_*' AND substr(id, 5) NOT GLOB '*[^0-9a-f-]*'),
  conversation_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 0),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL CHECK (length(CAST(content AS BLOB)) <= 262144),
  label TEXT NOT NULL CHECK (label IN ('public', 'personal', 'local_only')),
  provider_id TEXT CHECK (provider_id IS NULL OR length(provider_id) BETWEEN 1 AND 128),
  model TEXT CHECK (model IS NULL OR length(model) BETWEEN 1 AND 256),
  finish_reason TEXT CHECK (finish_reason IS NULL OR
    finish_reason IN ('stop', 'length', 'content_filter', 'cancelled', 'error')),
  complete INTEGER NOT NULL CHECK (complete IN (0, 1)),
  created_at TEXT NOT NULL
    CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'),
  FOREIGN KEY (task_id, conversation_id) REFERENCES tasks (id, conversation_id),
  UNIQUE (conversation_id, seq),
  CHECK (
    (role = 'user' AND provider_id IS NULL AND model IS NULL AND finish_reason IS NULL
      AND complete = 1)
    OR (role = 'assistant' AND provider_id IS NOT NULL AND model IS NOT NULL AND (
      (complete = 1 AND finish_reason IN ('stop', 'length', 'content_filter'))
      OR (complete = 0 AND finish_reason IN ('cancelled', 'error') AND length(content) > 0)))
  )
) STRICT;
CREATE UNIQUE INDEX messages_one_user_message_per_task ON messages (task_id) WHERE role = 'user';
CREATE INDEX messages_by_task ON messages (task_id);
CREATE TRIGGER messages_are_immutable BEFORE UPDATE ON messages
BEGIN
  SELECT RAISE(ABORT, 'messages are immutable');
END;

CREATE TABLE task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  at TEXT NOT NULL
    CHECK (at GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'),
  kind TEXT NOT NULL CHECK (kind IN ('created', 'status')),
  from_status TEXT CHECK (from_status IS NULL OR from_status IN
    ('queued', 'running', 'awaiting_approval', 'interrupted', 'completed', 'failed', 'cancelled')),
  to_status TEXT NOT NULL CHECK (to_status IN
    ('queued', 'running', 'awaiting_approval', 'interrupted', 'completed', 'failed', 'cancelled')),
  reason TEXT CHECK (reason IS NULL OR
    (length(reason) BETWEEN 1 AND 64 AND reason NOT GLOB '*[^a-z0-9_]*')),
  details TEXT CHECK (details IS NULL OR
    (json_valid(details) AND length(CAST(details AS BLOB)) <= 4096)),
  CHECK ((kind = 'created' AND from_status IS NULL) OR (kind = 'status' AND from_status IS NOT NULL))
) STRICT;
CREATE INDEX task_events_by_task ON task_events (task_id, id);
CREATE TRIGGER task_events_no_update BEFORE UPDATE ON task_events
BEGIN
  SELECT RAISE(ABORT, 'task_events is append-only');
END;
CREATE TRIGGER task_events_no_delete BEFORE DELETE ON task_events
BEGIN
  SELECT RAISE(ABORT, 'task_events is append-only');
END;
`,
    sha256: "5f331b3b321bb258fc3abd24ccfb06fcca8f4fa41cf6fc76a9fbfe5394e207b5",
  },
];
