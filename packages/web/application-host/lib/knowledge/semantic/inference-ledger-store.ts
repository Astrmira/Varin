import { mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openKnowledgeDatabase, probeKnowledgeFormat } from '../database.js';
import { knowledgeDatabaseExistsSync } from '../database-files.js';
import type { HarnessEmbedResult } from '@varin/protocol';
import type { SemanticInferenceFact, SemanticInferenceFactFilter } from './inference-ledger-contract.js';

export type LedgerEntry = SemanticInferenceFact & {
  type: 'semantic-inference' | 'semantic-inference-attempt';
  token: string;
  result?: HarnessEmbedResult;
};

const format = 1;
const applicationId = 0x56494c47; // VILG
const formatOf = (db: DatabaseSync) => Number(db.prepare('PRAGMA user_version').get()!.user_version);
const identityOf = (db: DatabaseSync) => Number(db.prepare('PRAGMA application_id').get()!.application_id);
const hasTables = (db: DatabaseSync) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' LIMIT 1").get());
const ledgerFile = (directory: string) => join(directory, 'ledger.sqlite');
const legacyFile = (directory: string) => join(directory, 'ledger.tdb');

function checkFormat(db: DatabaseSync): number {
  const current = formatOf(db);
  const identity = identityOf(db);
  if (current === format && identity === applicationId) return current;
  if (current === 0 && identity === 0 && !hasTables(db)) return 0;
  throw new Error(`Unsupported semantic inference ledger format (${identity}:${current})`);
}

export function probeSemanticInferenceLedger(directory: string) {
  const file = ledgerFile(directory);
  if (statSync(file, { throwIfNoEntry: false })?.size) {
    try {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        if (checkFormat(db) === format) return { file, status: 'current' as const, current: format };
      } finally { db.close(); }
    } catch (error) {
      return { file, status: 'blocked' as const, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const legacy = legacyFile(directory);
  if (!knowledgeDatabaseExistsSync(legacy)) return null;
  const source = probeKnowledgeFormat(legacy);
  return { file: legacy, ...(source.status === 'blocked' ? source
    : { status: 'upgrade' as const, current: 'TriviumDB', target: 'SQLite' }) };
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function insert(db: DatabaseSync, entry: LedgerEntry) {
  db.prepare(`INSERT INTO receipts(token, operation_key, workspace_id, state, admission_number, created_at, is_current, body)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(entry.token, entry.key, entry.identity.operation.workspaceId, entry.state, entry.admissionNumber,
      entry.createdAt, Number(entry.type === 'semantic-inference'), JSON.stringify(entry));
}

const publishFormat = (db: DatabaseSync) => db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${format}; COMMIT`);

function migrate(db: DatabaseSync, file: string, decode: (payload: unknown) => LedgerEntry, markerToken: (payload: unknown) => string) {
  // The original writer view replays committed WAL records. It also excludes a
  // concurrent legacy writer and retains the existing TDB upgrade diagnostics.
  const source = openKnowledgeDatabase(file, { dim: 1, syncMode: 'full', loadTextIndex: false,
    autoBuildQuiver: false, payloadCacheMb: 0 });
  try {
    const markers: string[] = [];
    for (const id of source.allNodeIds()) {
      const payload: unknown = source.getPayload(id);
      if ((payload as { type?: string } | null)?.type === 'semantic-inference-retirement') markers.push(markerToken(payload));
      else insert(db, decode(payload));
    }
    const retire = db.prepare('INSERT INTO retirements SELECT token FROM receipts WHERE token = ?');
    for (const token of markers) {
      // A marker whose receipt was already collected carries no remaining work.
      retire.run(token);
    }
    publishFormat(db);
  } finally { source.close(); }
}

export function openInferenceLedgerStore(directory: string, decode: (payload: unknown) => LedgerEntry,
  markerToken: (payload: unknown) => string) {
  const file = ledgerFile(directory);
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  try {
    const version = checkFormat(db);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
    if (version === 0) {
      db.exec('BEGIN IMMEDIATE');
      // Retest the marker under the same write reservation used for importing.
      if (checkFormat(db) === 0) {
        db.exec(`CREATE TABLE receipts (
          token TEXT PRIMARY KEY, operation_key TEXT NOT NULL, workspace_id TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('unknown', 'terminal')), admission_number INTEGER NOT NULL,
          created_at TEXT NOT NULL, is_current INTEGER NOT NULL CHECK (is_current IN (0, 1)), body TEXT NOT NULL
        ) STRICT;
        CREATE UNIQUE INDEX current_receipt ON receipts(operation_key) WHERE is_current = 1;
        CREATE INDEX receipts_by_scope ON receipts(workspace_id, state, created_at, operation_key, admission_number);
        CREATE INDEX receipts_by_state ON receipts(state, created_at, operation_key, admission_number);
        CREATE TABLE retirements (token TEXT PRIMARY KEY REFERENCES receipts(token) ON DELETE CASCADE) STRICT;`);
        const legacy = legacyFile(directory);
        if (knowledgeDatabaseExistsSync(legacy)) migrate(db, legacy, decode, markerToken);
        else publishFormat(db);
      } else db.exec('COMMIT');
    }
  } catch (error) {
    // SQLite rolls back an incomplete import when closing the connection.
    db.close();
    throw error;
  }
  const read = (row: Record<string, unknown> | undefined) => row ? decode(JSON.parse(row.body as string)) : null;
  const byKey = db.prepare('SELECT body FROM receipts WHERE operation_key = ? AND is_current = 1');
  const byToken = db.prepare('SELECT body FROM receipts WHERE token = ?');
  const updateBody = db.prepare('UPDATE receipts SET body = ?, state = ? WHERE token = ?');
  const remove = db.prepare('DELETE FROM receipts WHERE token = ?');

  return {
    byKey: (key: string) => read(byKey.get(key)),
    byToken: (token: string) => read(byToken.get(token)),
    admit(entry: LedgerEntry, previous: LedgerEntry | null) {
      transaction(db, () => {
        if (previous) db.prepare('UPDATE receipts SET is_current = 0, body = ? WHERE token = ?')
          .run(JSON.stringify({ ...previous, type: 'semantic-inference-attempt' }), previous.token);
        insert(db, entry);
      });
    },
    settle(entry: LedgerEntry) { updateBody.run(JSON.stringify(entry), entry.state, entry.token); },
    markRetired(workspaceId: string) {
      db.prepare('INSERT OR IGNORE INTO retirements SELECT token FROM receipts WHERE workspace_id = ?').run(workspaceId);
    },
    retirements: () => db.prepare('SELECT token FROM retirements').all().map(row => row.token as string),
    entries(filter: SemanticInferenceFactFilter = {}) {
      const scope = filter.scopeId === undefined ? [] : [filter.scopeId];
      const state = filter.state === undefined ? [] : [filter.state];
      const conditions = [scope.length && 'workspace_id = ?', state.length && 'state = ?'].filter(Boolean);
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      return db.prepare(`SELECT body FROM receipts ${where} ORDER BY created_at, operation_key, admission_number`)
        .iterate(...scope, ...state);
    },
    decodeRow: (row: Record<string, unknown>) => read(row)!,
    remove(tokens: string[]) {
      if (!tokens.length) return 0;
      return transaction(db, () => tokens.reduce((count, token) => count + Number(remove.run(token).changes), 0));
    },
    close: () => db.close(),
  };
}
