import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { NativeSessionMetadata } from './native-sessions.js';

export function openCodeSessionDatabase(env: NodeJS.ProcessEnv): string | undefined {
  // Custom databases are resolved by OpenCode itself through ACP.
  if (env.OPENCODE_DB) return undefined;
  const root = env.XDG_DATA_HOME || path.join(env.HOME || env.USERPROFILE || homedir(), '.local', 'share');
  return path.isAbsolute(root) ? path.join(root, 'opencode', 'opencode.db') : undefined;
}

export function readOpenCodeSessionDirectory(filename: string, version: string | undefined): NativeSessionMetadata[] | undefined {
  // This version's stored IDs and directories were verified with ACP session/load.
  if (version !== '1.18.9') return undefined;
  try {
    const db = new DatabaseSync(filename, { readOnly: true });
    try {
      return db.prepare(`SELECT id, directory, title, time_updated FROM session
        WHERE parent_id IS NULL AND time_archived IS NULL ORDER BY time_updated DESC, id`).all().flatMap(row => {
        if (typeof row.id !== 'string' || !row.id || typeof row.directory !== 'string' || !path.isAbsolute(row.directory)) return [];
        return [{
          nativeId: row.id, cwd: path.normalize(row.directory), title: typeof row.title === 'string' && row.title || 'OpenCode',
          state: 'unknown', canResume: true, historyAvailable: true, fork: true,
          ...(typeof row.time_updated === 'number' ? { updatedAt: row.time_updated } : {}),
        }];
      });
    } finally {
      db.close();
    }
  } catch {
    // A missing or changed index can still be listed by the native protocol.
    return undefined;
  }
}
