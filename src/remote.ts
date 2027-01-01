import { hostname } from 'node:os';
import { git, GitError } from './git.ts';

// Remote coordination primitives (v0.3). A coordination ref is a commit on the
// EMPTY TREE whose commit-message body is a JSON payload — no file trees to
// manage, and every mutation goes through server-side CAS
// (--force-with-lease=<ref>:<expected>), which file remotes and real servers
// evaluate identically (pinned by the first test in tests/remote.test.ts).
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
export const LEASE_REF = 'refs/acorde/land-lock';

export interface LeasePayload {
  holder_task: string;
  host: string;
  acquired_at: number; // epoch ms
  expires_at: number; // epoch ms
}

export type LeaseAcquireResult =
  | { status: 'acquired'; sha: string; payload: LeasePayload }
  | { status: 'busy'; holder?: LeasePayload };

// a push refused by the server's CAS/lease check (or a hook), as opposed to a
// real failure (unknown remote, network, auth) which keeps throwing GitError
const REJECTED = /\[rejected\]|\[remote rejected\]|stale info|failed to push some refs/;

/**
 * Current remote sha of `ref`, fetching its objects locally, or null when the
 * remote does not have the ref. Network/remote errors still throw.
 */
export async function fetchRef(opts: {
  cwd: string;
  remote: string;
  ref: string;
}): Promise<string | null> {
  try {
    await git(['fetch', opts.remote, opts.ref], { cwd: opts.cwd });
  } catch (err) {
    if (err instanceof GitError && /couldn't find remote ref/i.test(err.stderr)) return null;
    throw err;
  }
  return (await git(['rev-parse', 'FETCH_HEAD'], { cwd: opts.cwd })).stdout.trim();
}

/** Parse the JSON payload carried in the commit message body of `sha`. */
export async function readRefPayload(opts: {
  cwd: string;
  sha: string;
}): Promise<Record<string, unknown>> {
  const { stdout } = await git(['log', '-1', '--format=%B', opts.sha], { cwd: opts.cwd });
  return JSON.parse(stdout) as Record<string, unknown>;
}

/** Create a commit on the empty tree whose message body is `json`; returns its sha. */
export async function makePayloadCommit(opts: { cwd: string; json: string }): Promise<string> {
  const { stdout } = await git(['commit-tree', EMPTY_TREE, '-m', opts.json], { cwd: opts.cwd });
  return stdout.trim();
}

/**
 * CAS-publish `sha` to `ref` on the remote. `expected` is the sha we believe
 * the remote currently has; null/absent means the ref must NOT exist yet
 * (create). Returns 'rejected' when the server refused the lease (someone
 * else moved the ref); any other failure throws.
 */
export async function publishRef(opts: {
  cwd: string;
  remote: string;
  ref: string;
  sha: string;
  expected?: string | null;
}): Promise<'ok' | 'rejected'> {
  return casPush(opts.cwd, opts.remote, opts.ref, opts.sha, opts.expected ?? null);
}

/**
 * CAS-delete `ref` on the remote (lease-protected: only deletes while the
 * remote still points at `expected`). Same return contract as publishRef.
 */
export async function deleteRef(opts: {
  cwd: string;
  remote: string;
  ref: string;
  expected: string;
}): Promise<'ok' | 'rejected'> {
  return casPush(opts.cwd, opts.remote, opts.ref, '', opts.expected);
}

async function casPush(
  cwd: string,
  remote: string,
  ref: string,
  sha: string, // '' deletes the ref
  expected: string | null,
): Promise<'ok' | 'rejected'> {
  try {
    await git(['push', remote, `${sha}:${ref}`, `--force-with-lease=${ref}:${expected ?? ''}`], {
      cwd,
    });
    return 'ok';
  } catch (err) {
    if (err instanceof GitError && REJECTED.test(err.stderr)) return 'rejected';
    throw err;
  }
}

/**
 * Acquire the land-lock lease: CAS-create when absent, CAS-takeover when the
 * fetched lease is expired (expires_at < now), busy while it is live or when
 * another machine won the CAS race.
 */
export async function leaseAcquire(opts: {
  cwd: string;
  remote: string;
  ttlMs: number;
  holderTask: string;
}): Promise<LeaseAcquireResult> {
  const current = await fetchRef({ cwd: opts.cwd, remote: opts.remote, ref: LEASE_REF });
  let holder: LeasePayload | undefined;
  if (current !== null) {
    holder = (await readRefPayload({ cwd: opts.cwd, sha: current })) as unknown as LeasePayload;
    if (holder.expires_at >= Date.now()) return { status: 'busy', holder };
    // expired: fall through to a CAS takeover against the expired sha
  }
  const now = Date.now();
  const payload: LeasePayload = {
    holder_task: opts.holderTask,
    host: hostname(),
    acquired_at: now,
    expires_at: now + opts.ttlMs,
  };
  const sha = await makePayloadCommit({ cwd: opts.cwd, json: JSON.stringify(payload) });
  const pushed = await publishRef({
    cwd: opts.cwd,
    remote: opts.remote,
    ref: LEASE_REF,
    sha,
    expected: current,
  });
  if (pushed === 'rejected') return { status: 'busy', holder }; // someone raced us
  return { status: 'acquired', sha, payload };
}

/**
 * CAS-replace our own lease with a fresh expires_at (heartbeat). Returns the
 * new lease sha, or the literal 'lost' when the remote no longer holds ours.
 */
export async function leaseRenew(opts: {
  cwd: string;
  remote: string;
  ownSha: string;
  ttlMs: number;
  holderTask: string;
}): Promise<string | 'lost'> {
  const old = (await readRefPayload({ cwd: opts.cwd, sha: opts.ownSha })) as unknown as LeasePayload;
  const now = Date.now();
  const payload: LeasePayload = {
    holder_task: opts.holderTask,
    host: hostname(),
    acquired_at: old.acquired_at ?? now,
    expires_at: now + opts.ttlMs,
  };
  const sha = await makePayloadCommit({ cwd: opts.cwd, json: JSON.stringify(payload) });
  const pushed = await publishRef({
    cwd: opts.cwd,
    remote: opts.remote,
    ref: LEASE_REF,
    sha,
    expected: opts.ownSha,
  });
  return pushed === 'ok' ? sha : 'lost';
}

/** Re-fetch the lease ref; true iff it still points at our sha. */
export async function leaseVerify(opts: {
  cwd: string;
  remote: string;
  ownSha: string;
}): Promise<boolean> {
  const current = await fetchRef({ cwd: opts.cwd, remote: opts.remote, ref: LEASE_REF });
  return current === opts.ownSha;
}

/**
 * Lease-protected delete of our own lease. 'released' when deleted or already
 * gone; 'lost' when the ref now belongs to someone else (never deletes theirs).
 */
export async function leaseRelease(opts: {
  cwd: string;
  remote: string;
  ownSha: string;
}): Promise<'released' | 'lost'> {
  let result: 'ok' | 'rejected';
  try {
    result = await deleteRef({
      cwd: opts.cwd,
      remote: opts.remote,
      ref: LEASE_REF,
      expected: opts.ownSha,
    });
  } catch (err) {
    if (err instanceof GitError && /remote ref does not exist/i.test(err.stderr)) return 'released';
    throw err;
  }
  if (result === 'ok') return 'released';
  // rejected: either already gone (tolerated) or taken over (must not touch)
  const current = await fetchRef({ cwd: opts.cwd, remote: opts.remote, ref: LEASE_REF });
  return current === null ? 'released' : 'lost';
}
