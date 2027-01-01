import { hostname } from 'node:os';
import { git } from '../git.ts';
import { makePayloadCommit } from '../remote.ts';

// Task registry over the wire (v0.3): each task is advertised as a commit on
// the empty tree at refs/acorde/tasks/<task_id>, whose commit-message body is
// the task.json payload (src/remote.ts payload mechanism).
//
// Single-writer-per-task invariant: a task ref is only ever pushed by the
// machine that owns the task, so publishing is a PLAIN FORCE PUSH of our own
// ref — no CAS needed (unlike the land-lock lease, where writers compete).
export const TASKS_REF_PREFIX = 'refs/acorde/tasks/';
export const TASKS_REF_GLOB = `${TASKS_REF_PREFIX}*`;

export function taskRef(taskId: string): string {
  return `${TASKS_REF_PREFIX}${taskId}`;
}

/** The task fields the registry payload is built from (a tasks-table row subset). */
export interface TaskRecord {
  id: string;
  intent: string;
  branch: string;
  status: string;
  base_commit: string;
  agent_id?: string | null;
  parent_task_id?: string | null;
  updated_at: number;
}

/**
 * Serialize a task into the task.json registry payload. Contract shape:
 * { task_id, intent, branch, status, base_commit, agent_id?, parent_task_id?,
 *   updated_at, host } — optional keys are ABSENT when unset, never null.
 */
export function buildTaskJson(task: TaskRecord): string {
  return JSON.stringify({
    task_id: task.id,
    intent: task.intent,
    branch: task.branch,
    status: task.status,
    base_commit: task.base_commit,
    ...(task.agent_id != null ? { agent_id: task.agent_id } : {}),
    ...(task.parent_task_id != null ? { parent_task_id: task.parent_task_id } : {}),
    updated_at: task.updated_at,
    host: hostname(),
  });
}

/**
 * Publish (or republish) a task to the remote registry: payload commit on the
 * empty tree, force-pushed to refs/acorde/tasks/<task_id>. Returns the payload
 * sha. Failures throw (GitError); callers decide whether that is fatal —
 * `start` degrades to a warning, land-time publishing is wired by land itself.
 */
export async function publishTask(opts: {
  cwd: string;
  remote: string;
  task: TaskRecord;
}): Promise<string> {
  const sha = await makePayloadCommit({ cwd: opts.cwd, json: buildTaskJson(opts.task) });
  await git(['push', opts.remote, `+${sha}:${taskRef(opts.task.id)}`], { cwd: opts.cwd });
  return sha;
}
