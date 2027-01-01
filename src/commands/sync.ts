import { parseArgs } from 'node:util';
import { git, GitError } from '../git.ts';
import { CODES } from '../codes.ts';
import { UsageError } from '../errors.ts';
import { publishTask, TASKS_REF_GLOB, type TaskRecord } from './registry.ts';
import { requireInit, parseFlags, type Ctx, type Result } from './types.ts';

const NOTES_REF = 'refs/notes/acorde';

// remote notes land here first so a fetch can NEVER clobber local notes; it must
// live under refs/notes/ for `git notes merge` to accept it as a merge source
function trackingRef(remote: string): string {
  return `refs/notes/acorde-remote/${remote}`;
}

async function refSha(cwd: string, ref: string): Promise<string | null> {
  try {
    return (await git(['rev-parse', '--verify', '--quiet', ref], { cwd })).stdout.trim();
  } catch {
    return null;
  }
}

// true when the remote had a notes ref to fetch; a remote without one is fine
async function fetchNotes(cwd: string, remote: string): Promise<boolean> {
  try {
    await git(['fetch', remote, `+${NOTES_REF}:${trackingRef(remote)}`], { cwd });
    return true;
  } catch (err) {
    if (err instanceof GitError && /couldn't find remote ref/i.test(err.stderr)) return false;
    throw err;
  }
}

// combine fetched remote notes into refs/notes/acorde; returns true when local moved.
// Strategy `union`: notes are append-only audit records (one JSON blob per landed
// merge commit), so when two machines ever annotate the SAME commit, keeping both
// blobs (newline-joined) beats silently discarding one side (ours/theirs would).
async function mergeNotes(cwd: string, remote: string): Promise<boolean> {
  const remoteSha = await refSha(cwd, trackingRef(remote));
  if (!remoteSha) return false;
  const before = await refSha(cwd, NOTES_REF);
  if (before === remoteSha) return false;
  if (!before) {
    await git(['update-ref', NOTES_REF, remoteSha], { cwd });
    return true;
  }
  await git(['notes', '--ref', NOTES_REF, 'merge', '-s', 'union', trackingRef(remote)], { cwd });
  return (await refSha(cwd, NOTES_REF)) !== before;
}

async function pushNotes(
  cwd: string,
  remote: string,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  try {
    await git(['push', remote, `${NOTES_REF}:${NOTES_REF}`], { cwd });
    return { ok: true };
  } catch (err) {
    if (
      err instanceof GitError &&
      /\[rejected\]|\[remote rejected\]|failed to push some refs/.test(err.stderr)
    ) {
      return { ok: false, detail: err.stderr.trim() };
    }
    throw err;
  }
}

// v0.3 task registry (opt-in via init --remote): mirror refs/acorde/tasks/*
// from the remote (forced refspec — each ref is single-writer, so the remote
// view wins), then force-push our OWN active/landed task refs. Counts are
// additive data fields; without the opt-in this never runs and sync output is
// byte-identical to v0.2.
async function syncTaskRefs(
  cwd: string,
  remote: string,
  ctx: Ctx,
): Promise<{ task_refs_fetched: number; task_refs_pushed: number }> {
  const remoteRefs = (await git(['ls-remote', remote, TASKS_REF_GLOB], { cwd })).stdout
    .split('\n')
    .filter(Boolean);
  if (remoteRefs.length > 0) {
    await git(['fetch', remote, `+${TASKS_REF_GLOB}:${TASKS_REF_GLOB}`], { cwd });
  }
  const own = ctx.db
    .prepare(
      "SELECT id, intent, branch, status, base_commit, agent_id, parent_task_id, updated_at FROM tasks WHERE status IN ('active', 'landed') ORDER BY id",
    )
    .all() as unknown as TaskRecord[];
  for (const task of own) await publishTask({ cwd, remote, task });
  return { task_refs_fetched: remoteRefs.length, task_refs_pushed: own.length };
}

export async function runSync(argv: string[], cwd: string): Promise<Result> {
  const { values } = parseFlags(() =>
    parseArgs({ args: argv, options: { remote: { type: 'string' } }, allowPositionals: false }),
  );
  const remote = values.remote ?? 'origin';
  const ctx = await requireInit(cwd);
  try {
    try {
      await git(['remote', 'get-url', remote], { cwd });
    } catch (err) {
      if (err instanceof GitError) {
        throw new UsageError(`unknown remote "${remote}" — add it with \`git remote add\` or pass --remote <name>`);
      }
      throw err;
    }

    // registry refs converge first (opt-in; independent of the notes flow below)
    const registry = ctx.remote !== undefined ? await syncTaskRefs(cwd, remote, ctx) : undefined;

    // fetch first so a stale local view converges before we try to publish
    let fetched = await fetchNotes(cwd, remote);
    let merged = await mergeNotes(cwd, remote);

    let pushed = false;
    if (await refSha(cwd, NOTES_REF)) {
      let push = await pushNotes(cwd, remote);
      if (!push.ok) {
        // another machine landed+synced between our fetch and our push: converge once and retry ONCE
        fetched = (await fetchNotes(cwd, remote)) || fetched;
        merged = (await mergeNotes(cwd, remote)) || merged;
        push = await pushNotes(cwd, remote);
      }
      if (!push.ok) {
        return {
          code: CODES.BUSY,
          data: {
            reason: 'push_rejected',
            remote,
            fetched,
            merged,
            pushed: false,
            detail: push.detail,
            ...(registry ?? {}),
          },
          human: `sync busy: ${remote} rejected the ${NOTES_REF} push twice — another machine is syncing; retry acorde sync`,
        };
      }
      pushed = true;
    }

    const did = [
      fetched ? 'fetched remote notes' : 'remote has no notes yet',
      merged ? 'merged into local notes' : 'local notes unchanged',
      pushed ? 'pushed local notes' : 'nothing to push',
      ...(registry !== undefined
        ? [`task refs: ${registry.task_refs_pushed} pushed, ${registry.task_refs_fetched} fetched`]
        : []),
    ].join(' · ');
    return {
      code: CODES.OK,
      data: { remote, fetched, merged, pushed, ...(registry ?? {}) },
      human: `sync with ${remote}: ${did}`,
    };
  } finally {
    ctx.db.close();
  }
}
