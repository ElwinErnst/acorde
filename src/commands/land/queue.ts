import type { DatabaseSync } from 'node:sqlite';

export const BEAT_MS = 5_000;
export const STALE_MS = 30_000;
export const POLL_MS = 500;

// `kill` is an injectable seam for tests. EPERM means the pid exists but
// belongs to another OS user: that holder is alive and must never be stolen.
export function pidAlive(
  pid: number,
  kill: (pid: number, signal: number) => void = (p, s) => process.kill(p, s),
): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isBusy(err: unknown): boolean {
  return err instanceof Error && /database is locked|SQLITE_BUSY/i.test(err.message);
}

// Phase 1 of the two-phase lock: a short BEGIN IMMEDIATE transaction that
// takes the single land_lock row. The long merge+tests work runs OUTSIDE it.
export function tryAcquire(db: DatabaseSync, taskId: string): boolean {
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (err) {
    // another process is mid-transaction: we simply did not get it this round
    if (isBusy(err)) return false;
    throw err;
  }
  try {
    const row = db.prepare('SELECT holder_pid, heartbeat FROM land_lock WHERE id = 1').get() as {
      holder_pid: number | null;
      heartbeat: number | null;
    };
    const now = Date.now();
    const stale =
      row.holder_pid !== null &&
      (!pidAlive(row.holder_pid) || (row.heartbeat !== null && now - row.heartbeat > STALE_MS));
    if (row.holder_pid !== null && !stale) {
      db.exec('ROLLBACK');
      return false;
    }
    db.prepare(
      'UPDATE land_lock SET holder_pid = ?, holder_task = ?, acquired_at = ?, heartbeat = ? WHERE id = 1',
    ).run(process.pid, taskId, now, now);
    db.exec('COMMIT');
    return true;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    if (isBusy(err)) return false;
    throw err;
  }
}

export function beat(db: DatabaseSync): void {
  try {
    db.prepare('UPDATE land_lock SET heartbeat = ? WHERE id = 1 AND holder_pid = ?').run(
      Date.now(),
      process.pid,
    );
  } catch (err) {
    // a missed beat under momentary contention is fine; the threshold is generous
    if (!isBusy(err)) throw err;
  }
}

export function release(db: DatabaseSync): void {
  for (let attempt = 0; ; attempt++) {
    try {
      db.prepare(
        'UPDATE land_lock SET holder_pid = NULL, holder_task = NULL, acquired_at = NULL, heartbeat = NULL WHERE id = 1 AND holder_pid = ?',
      ).run(process.pid);
      return;
    } catch (err) {
      // never leave the lock held over transient contention; stale recovery is the last resort
      if (!isBusy(err) || attempt >= 10) throw err;
    }
  }
}

export function holderTask(db: DatabaseSync): string | null {
  const row = db.prepare('SELECT holder_task FROM land_lock WHERE id = 1').get() as {
    holder_task: string | null;
  };
  return row.holder_task;
}

export async function acquire(
  db: DatabaseSync,
  taskId: string,
  opts: { wait: boolean; deadlineMs?: number },
): Promise<'acquired' | 'busy'> {
  if (tryAcquire(db, taskId)) return 'acquired';
  if (!opts.wait) return 'busy';
  const deadline = opts.deadlineMs ?? Infinity;
  for (;;) {
    // --timeout elapsed: same busy outcome as --no-wait
    if (Date.now() >= deadline) return 'busy';
    await new Promise((r) => setTimeout(r, POLL_MS));
    if (tryAcquire(db, taskId)) return 'acquired';
  }
}
