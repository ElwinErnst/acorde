# Feature: agent-native-v03

Objective: v0.3 "coordination over the wire" — opt-in remote coordination through the existing git remote: cross-machine land lock (lease ref + server-side CAS), task registry in refs/acorde/tasks/*, cross-machine status.
Branch: feat/agent-native-v03 · Delivery strategy: ask-on-risk · Test runner: `npm test` (node --test) + `bash demo/caso-b.sh`.
Premise validated 2026-12-31 against real GitHub: pushes to refs/acorde/* accepted; --force-with-lease CAS (stale rejected / correct succeeds / lease-protected delete); push --atomic works. Fresh clones do NOT fetch custom refs — explicit refspecs required.

## Shared contract (binding for every unit — parallel writers cannot see each other)

- Opt-in: `acorde init --remote <name>` stores meta key `remote`. **Without it, behavior is byte-identical to v0.2** (differential check required per unit).
- `requireInit` Ctx (src/commands/types.ts) gains optional `remote?: string` (from meta; undefined when unset).
- Ref namespaces: lease = `refs/acorde/land-lock`; registry = `refs/acorde/tasks/<task_id>`.
- Ref payload mechanism: a commit on the **empty tree** (`4b825dc642cb6eb9a060e54bf8d69288fbee4904`) whose **commit message body is the JSON payload**. Read = `git log -1 --format=%B <sha>`. No file trees to manage.
- Lease payload: `{ "holder_task", "host", "acquired_at", "expires_at" }` (epoch ms). TTL default 60000ms, overridable via meta key `lease_ttl_ms`.
- Lease semantics (all via remote CAS, src/remote.ts primitives):
  - acquire: push new lease commit with `--force-with-lease=refs/acorde/land-lock:<expected>` where expected = currently fetched sha, or create when absent; takeover allowed ONLY when fetched lease `expires_at < now`.
  - renew: CAS replace own lease (extends expires_at) on the existing heartbeat interval.
  - verify: re-fetch and confirm the lease sha is still ours.
  - release: lease-protected delete (`push :<ref> --force-with-lease=<ref>:<ours>`).
- Cross-machine land commit point: with remote configured, after merge+tests the **remote main is the commit point**: `git push <remote> <merge>:refs/heads/<main> --force-with-lease=refs/heads/<main>:<expected>`; only on success fast-forward the local main ref. Before that push, `leaseVerify` must confirm ownership (laptop-sleep mitigation). Failures are **additive reasons on existing codes**: `lease_lost` (code 5), `main_behind` (code 5, local main not at remote main at land start → user pulls first). Without remote: v0.2 flow untouched.
- Registry: single-writer-per-task invariant (a task ref is only pushed by the machine that owns the task) → plain force push of own task refs is acceptable; document it.
- task.json (registry payload): `{ "task_id", "intent", "branch", "status", "base_commit", "agent_id"?, "parent_task_id"?, "updated_at", "host" }` — optional keys absent, not null.
- All git via src/git.ts (execFile args-array, never shell). Result `{code,data,human}` and exit codes 0–6 frozen; new `reason`/fields are additive per docs/protocol.md policy.
- Tests: real git fixtures; "remote" = local bare repo + two clones (pattern from tests/sync.test.ts). First test of remote.ts must pin that file remotes honor --force-with-lease CAS. Scratch outside the worktree in mktemp -d; report paths, do not delete.
- Known environmental failure: `npx tsc --noEmit` fails repo-wide on base (no @types/node, issue #1). `npm test` is the enforced check.

## Specs

- S1 — Opt-in remote config: `init --remote <name>` → meta `remote`; Ctx exposes it; absent → byte-identical v0.2 behavior.
- S2 — src/remote.ts primitives: `fetchRef`, `readRefPayload`, `publishRef` (CAS), `leaseAcquire`/`leaseRenew`/`leaseVerify`/`leaseRelease` per the contract; unit-tested against a bare file remote including CAS stale-rejection.
- S3 — Cross-machine land lock: with remote, land acquires local sqlite lock THEN remote lease (both; local serializes same machine cheaply); heartbeat renews both; `leaseVerify` before the remote-main CAS push; remote main is the commit point, local main follows; `lease_lost`/`main_behind` as code-5 reasons; lease released in the same finally that releases the local lock; takeover only after expiry (test: expired lease from a "dead" clone is taken over; live lease is not).
- S4 — Task registry: publish task ref on `start` (status active) and on land completion (status landed; wired by parent); `sync` additionally pushes own task refs and fetches all `refs/acorde/tasks/*` when remote configured.
- S5 — Cross-machine status: with remote, `status` fetches `refs/acorde/tasks/*` and adds an additive `remote_tasks` array (tasks not in the local DB: task.json payload fields) + human lines; without remote, output unchanged.
- S6 — Docs: docs/protocol.md additive update (new init flag, land reasons, sync/status fields, registry+lease ref semantics under protocol_version 1 additive policy); README v0.3 section moves from roadmap to shipped (EN + ES); honest limits extended: TTL assumes loosely synced clocks; task refs are single-writer; cross-machine contract warnings not yet implemented.
- S7 — Verification: every unit runs focused tests + full suite; the lock unit (S3) names high-risk item 4 (concurrency) → adversarial verification after the writer's own checks; differential check per unit proves no-remote behavior unchanged.

## Tasks

- W0 · S1,S2 · workflow writer · status: done · 12/12 focused (incl. file-remote CAS pin), 77/77 suite, differential IDENTICAL (init/status/check/sync)
- W1 · S4 · workflow writer · status: done · 7/7 focused, 94/94 suite, no-remote differential OK, v0.2-shape pins committed
- W2 · S3 · workflow writer · status: done after 1 correction · Risk: item 4 · writer green + adversarial verify found 1 real blocker (fixed, see L3)
- W3 · S5 · workflow writer · status: done · 4/4 focused, 94/94 suite, json-contract untouched
- V2 · S7 · adversarial refuters (workflow) · status: done · both sound:false with the SAME single blocker (first-land-vs-empty-remote); races lens: 16/16 acquire rounds exactly one winner, CAS expected-values correct; commit-point lens: all failure paths clean except the blocker
- P1 · S4 · inline (parent) · status: done · land.ts publishes refs/acorde/tasks/<id> on landed (best effort, additive registry_published)
- P2 · S6 · inline (parent) · status: done · protocol.md §5 remote coordination + additive reasons/fields; README EN/ES: v0.3 shipped section, --remote usage, honest limits extended
- P3 · S7 · inline (parent) · status: done · post-fix seam: npm test 95/95, demo exit 0

## Log

- L1 (2026-12-31) — User: "dale arranca v0.3 con el workflow" (after v0.2 merged to main as cb7984b and the GitHub custom-ref smoke test validated the premise).
- L3 (2027-01-01) — Workflow wf_92708225-002 completed: 6 agents, 0 errors, ~686k tokens, 23 min. Adversarial verification EARNED ITS COST: both refuters independently confirmed one real blocker — land.ts commit-point push passed local main sha as the CAS expected value, so the FIRST land against a remote whose main ref does not exist (fresh bare/GitHub repo) rejected forever with a misleading main_moved; one refuter reproduced it end-to-end. Correction (one batch, parent inline): RED regression test "first land against an empty remote creates remote main and succeeds" observed failing; fix = hoist the gate's fetched remoteMain and pass it as expected (null => must-not-exist create, already supported by publishRef). Recheck: land-remote 7/7; full seam npm test 95/95, demo exit 0. Everything else verified sound: lease mutual exclusion 16/16 race rounds, takeover/renew CAS expected-values correct, local main never moves without remote main, lease released on every exit path. W0 decision flagged: re-running init without --remote does not unset a stored remote (byte-identity choice) — acceptable, documented behavior; W1 decision flagged: task-ref push failure during sync throws like other sync failures (spec silent) — accepted.
- L2 (2026-12-31) — Route evidence: Writer trigger fires (3 parallel units W1-W3 with disjoint surfaces after a foundation unit W0); Verification trigger fires for W2 (high-risk item 4: locks/races). Workflow tool chosen as topology per standing authorization (4+ concurrent agents, staged pipeline + adversarial verify). Parent owns: land.ts registry seam (P1), docs, commits, git. Surface ownership: W0=src/remote.ts,src/commands/init.ts,src/commands/types.ts,tests/remote.test.ts · W1=src/commands/registry.ts,src/commands/start.ts,src/commands/sync.ts,tests/registry.test.ts · W2=src/commands/land.ts,src/commands/land/queue.ts,tests/land-remote.test.ts · W3=src/commands/status.ts,tests/status-remote.test.ts. Nobody touches tests/helpers/fixtures.ts, cli.ts, db.ts (meta needs no schema change).
