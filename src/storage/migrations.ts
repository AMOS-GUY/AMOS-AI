import type { Migration } from "./migrate.ts";

/**
 * The AMOS schema, in order. Append only, and never edit a released entry: its `sha256` is checked
 * at every start. M0 created installation metadata; M1a phase 3 adds conversations, tasks,
 * messages and task events (ADR-037); M1a phase 4 adds model requests and the append-only budget
 * ledger (migration 3, ADR-038). Approval and audit tables arrive with the phases that use them.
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
  {
    id: 3,
    name: "model_requests_budget_ledger",
    sql: `
CREATE TABLE model_requests (
  id TEXT PRIMARY KEY
    CHECK (length(id) = 40 AND id GLOB 'req_*' AND substr(id, 5) NOT GLOB '*[^0-9a-f-]*'),
  task_id TEXT NOT NULL REFERENCES tasks (id),
  provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 128),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 256),
  location TEXT NOT NULL CHECK (location IN ('local', 'cloud')),
  owner_session TEXT NOT NULL
    CHECK (length(owner_session) = 36 AND owner_session NOT GLOB '*[^0-9a-f-]*'),
  owner_pid INTEGER NOT NULL CHECK (owner_pid > 0),
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'finished')),
  outcome TEXT CHECK (outcome IS NULL OR
    outcome IN ('completed', 'failed', 'cancelled', 'interrupted')),
  error_kind TEXT CHECK (error_kind IS NULL OR
    (length(error_kind) BETWEEN 1 AND 32 AND error_kind NOT GLOB '*[^a-z_]*')),
  estimated_input_tokens INTEGER NOT NULL CHECK (estimated_input_tokens BETWEEN 1 AND 8000),
  conservative_input_tokens INTEGER NOT NULL
    CHECK (conservative_input_tokens BETWEEN estimated_input_tokens AND 8000),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens BETWEEN 1 AND 1500),
  usage_origin TEXT CHECK (usage_origin IS NULL OR usage_origin IN ('reported', 'unavailable')),
  reported_input_tokens INTEGER
    CHECK (reported_input_tokens IS NULL OR reported_input_tokens BETWEEN 0 AND 1000000000),
  reported_output_tokens INTEGER
    CHECK (reported_output_tokens IS NULL OR reported_output_tokens BETWEEN 0 AND 1000000000),
  usage_anomaly TEXT CHECK (usage_anomaly IS NULL OR
    usage_anomaly IN ('out_of_range', 'output_over_limit', 'input_below_estimate')),
  price_input_uusd_per_mtok INTEGER CHECK (price_input_uusd_per_mtok IS NULL OR
    price_input_uusd_per_mtok BETWEEN 0 AND 1000000000),
  price_output_uusd_per_mtok INTEGER CHECK (price_output_uusd_per_mtok IS NULL OR
    price_output_uusd_per_mtok BETWEEN 0 AND 1000000000),
  price_effective_from TEXT CHECK (price_effective_from IS NULL OR
    price_effective_from GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]'),
  reserved_uusd INTEGER,
  settled_uusd INTEGER CHECK (settled_uusd IS NULL OR settled_uusd >= 0),
  created_at TEXT NOT NULL
    CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'),
  period_day TEXT NOT NULL CHECK (period_day = substr(created_at, 1, 10)),
  period_month TEXT NOT NULL CHECK (period_month = substr(created_at, 1, 7)),
  finished_at TEXT CHECK (finished_at IS NULL OR
    finished_at GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'),
  latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
  -- in flight: no outcome, no usage, no finish time; finished: all three.
  CHECK ((state = 'in_flight') = (outcome IS NULL AND usage_origin IS NULL AND finished_at IS NULL)),
  CHECK (state = 'in_flight' OR (outcome IS NOT NULL AND usage_origin IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK ((COALESCE(usage_origin, '') = 'reported')
    = (reported_input_tokens IS NOT NULL AND reported_output_tokens IS NOT NULL)),
  CHECK (reported_input_tokens IS NULL OR usage_origin = 'reported'),
  CHECK (reported_output_tokens IS NULL OR usage_origin = 'reported'),
  -- cloud requests carry a price snapshot and a reservation; local requests never carry money.
  CHECK (
    (location = 'cloud'
      AND price_input_uusd_per_mtok IS NOT NULL AND price_output_uusd_per_mtok IS NOT NULL
      AND price_effective_from IS NOT NULL AND price_effective_from <= period_day
      AND reserved_uusd = max(1, (conservative_input_tokens * price_input_uusd_per_mtok
                                  + 1500 * price_output_uusd_per_mtok + 999999) / 1000000))
    OR
    (location = 'local'
      AND price_input_uusd_per_mtok IS NULL AND price_output_uusd_per_mtok IS NULL
      AND price_effective_from IS NULL AND reserved_uusd IS NULL AND settled_uusd IS NULL)),
  -- a settled cost exists exactly for finished cloud requests with reported usage.
  CHECK ((settled_uusd IS NOT NULL)
    = (location = 'cloud' AND COALESCE(usage_origin, '') = 'reported'))
) STRICT;
CREATE INDEX model_requests_by_task ON model_requests (task_id, created_at);
CREATE INDEX model_requests_in_flight ON model_requests (state) WHERE state = 'in_flight';

CREATE TRIGGER model_requests_start_in_flight BEFORE INSERT ON model_requests
  WHEN NEW.state IS NOT 'in_flight'
BEGIN
  SELECT RAISE(ABORT, 'a model request starts in_flight');
END;
CREATE TRIGGER model_requests_finished_is_final BEFORE UPDATE ON model_requests
  WHEN OLD.state = 'finished'
BEGIN
  SELECT RAISE(ABORT, 'a finished model request cannot change');
END;
CREATE TRIGGER model_requests_fixed_columns BEFORE UPDATE ON model_requests
  WHEN NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id
    OR NEW.provider_id IS NOT OLD.provider_id OR NEW.model IS NOT OLD.model
    OR NEW.location IS NOT OLD.location OR NEW.owner_session IS NOT OLD.owner_session
    OR NEW.owner_pid IS NOT OLD.owner_pid
    OR NEW.estimated_input_tokens IS NOT OLD.estimated_input_tokens
    OR NEW.conservative_input_tokens IS NOT OLD.conservative_input_tokens
    OR NEW.max_output_tokens IS NOT OLD.max_output_tokens
    OR NEW.price_input_uusd_per_mtok IS NOT OLD.price_input_uusd_per_mtok
    OR NEW.price_output_uusd_per_mtok IS NOT OLD.price_output_uusd_per_mtok
    OR NEW.price_effective_from IS NOT OLD.price_effective_from
    OR NEW.reserved_uusd IS NOT OLD.reserved_uusd
    OR NEW.created_at IS NOT OLD.created_at OR NEW.period_day IS NOT OLD.period_day
    OR NEW.period_month IS NOT OLD.period_month
BEGIN
  SELECT RAISE(ABORT, 'model request identity, price snapshot and reservation are fixed');
END;
-- The settled cost is recomputed here from the reported tokens and the price snapshot taken at
-- reservation: a wrong amount from application code is refused, and a later price change cannot
-- alter a reserved request.
CREATE TRIGGER model_requests_settled_cost BEFORE UPDATE ON model_requests
  WHEN NEW.settled_uusd IS NOT NULL AND NEW.settled_uusd IS NOT
    (NEW.reported_input_tokens * NEW.price_input_uusd_per_mtok
     + NEW.reported_output_tokens * NEW.price_output_uusd_per_mtok + 999999) / 1000000
BEGIN
  SELECT RAISE(ABORT, 'settled cost does not match reported usage at the reserved price');
END;
CREATE TRIGGER model_requests_no_delete BEFORE DELETE ON model_requests
BEGIN
  SELECT RAISE(ABORT, 'model_requests rows are never deleted');
END;

CREATE TABLE budget_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL REFERENCES model_requests (id),
  task_id TEXT NOT NULL REFERENCES tasks (id),
  period_day TEXT NOT NULL CHECK (period_day GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]'),
  period_month TEXT NOT NULL CHECK (period_month = substr(period_day, 1, 7)),
  at TEXT NOT NULL
    CHECK (at GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]:[0-5][0-9].[0-9][0-9][0-9]Z'),
  kind TEXT NOT NULL CHECK (kind IN ('reserve', 'settle')),
  basis TEXT CHECK (basis IS NULL OR basis IN ('reported', 'unverified')),
  amount_uusd INTEGER NOT NULL CHECK (amount_uusd BETWEEN -9000000000000 AND 9000000000000),
  UNIQUE (request_id, kind),
  CHECK ((kind = 'reserve' AND basis IS NULL AND amount_uusd > 0)
      OR (kind = 'settle' AND basis IS NOT NULL AND (basis = 'reported' OR amount_uusd = 0)))
) STRICT;
CREATE INDEX budget_ledger_by_task ON budget_ledger (task_id);
CREATE INDEX budget_ledger_by_day ON budget_ledger (period_day);
CREATE INDEX budget_ledger_by_month ON budget_ledger (period_month);
CREATE INDEX budget_ledger_by_at ON budget_ledger (at);

-- A reserve row must match its in-flight cloud request exactly: same task, period, time and amount.
-- Local requests can therefore never be charged to a cloud budget.
CREATE TRIGGER budget_ledger_reserve_matches_request BEFORE INSERT ON budget_ledger
  WHEN NEW.kind = 'reserve' AND NOT EXISTS (
    SELECT 1 FROM model_requests m
    WHERE m.id = NEW.request_id AND m.location = 'cloud' AND m.state = 'in_flight'
      AND m.task_id = NEW.task_id AND m.period_day = NEW.period_day
      AND m.created_at = NEW.at AND m.reserved_uusd = NEW.amount_uusd)
BEGIN
  SELECT RAISE(ABORT, 'reserve row does not match an in-flight cloud request');
END;
-- A settle row follows the finished request: the reported difference, or 0 when unverified, and
-- always in the reservation's task and period (ADR-033), even after midnight.
CREATE TRIGGER budget_ledger_settle_matches_request BEFORE INSERT ON budget_ledger
  WHEN NEW.kind = 'settle' AND NOT EXISTS (
    SELECT 1 FROM model_requests m
    JOIN budget_ledger r ON r.request_id = m.id AND r.kind = 'reserve'
    WHERE m.id = NEW.request_id AND m.location = 'cloud' AND m.state = 'finished'
      AND m.task_id = NEW.task_id AND m.period_day = NEW.period_day
      AND ((NEW.basis = 'reported' AND m.usage_origin = 'reported'
            AND NEW.amount_uusd = m.settled_uusd - r.amount_uusd)
        OR (NEW.basis = 'unverified' AND m.usage_origin = 'unavailable' AND NEW.amount_uusd = 0)))
BEGIN
  SELECT RAISE(ABORT, 'settle row does not match the finished request and its reservation');
END;
CREATE TRIGGER budget_ledger_no_update BEFORE UPDATE ON budget_ledger
BEGIN
  SELECT RAISE(ABORT, 'budget_ledger is append-only');
END;
CREATE TRIGGER budget_ledger_no_delete BEFORE DELETE ON budget_ledger
BEGIN
  SELECT RAISE(ABORT, 'budget_ledger is append-only');
END;
`,
    sha256: "73957ac32feb8b912bf09460d40253774c8ba1231019c354b63cea236833649c",
  },
];
