import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id            TEXT PRIMARY KEY,
  intent        TEXT NOT NULL,
  branch        TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  base_commit   TEXT NOT NULL,
  status        TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  agent_id       TEXT,
  parent_task_id TEXT
);

CREATE TABLE IF NOT EXISTS touches (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  glob    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assumes (
  task_id            TEXT NOT NULL REFERENCES tasks(id),
  file               TEXT NOT NULL,
  symbol             TEXT NOT NULL,
  signature_at_start TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS land_queue (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL REFERENCES tasks(id),
  status      TEXT NOT NULL,
  enqueued_at INTEGER NOT NULL,
  started_at  INTEGER,
  finished_at INTEGER,
  result      TEXT,
  error       TEXT
);

CREATE TABLE IF NOT EXISTS land_lock (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  holder_pid  INTEGER,
  holder_task TEXT,
  acquired_at INTEGER,
  heartbeat   INTEGER
);
`;

export function openDb(commonDir: string): DatabaseSync {
  const dir = join(commonDir, 'acorde');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'acorde.db'));
  // busy_timeout FIRST: every later statement (including the WAL switch) must
  // wait out transient contention instead of throwing SQLITE_BUSY
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(SCHEMA);
  migrate(db);
  db.prepare('INSERT OR IGNORE INTO land_lock (id, holder_pid) VALUES (1, NULL)').run();
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')").run();
  return db;
}

// additive migrations only: databases created by older versions gain the new
// nullable columns in place; CREATE TABLE IF NOT EXISTS never alters them
function migrate(db: DatabaseSync): void {
  const taskCols = new Set(
    (db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!taskCols.has('agent_id')) db.exec('ALTER TABLE tasks ADD COLUMN agent_id TEXT');
  if (!taskCols.has('parent_task_id')) db.exec('ALTER TABLE tasks ADD COLUMN parent_task_id TEXT');
}

export function getMeta(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}
