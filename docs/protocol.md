# Acorde Agent Protocol — v1

`protocol_version: 1`

This document is the compatibility contract between Acorde and the agents that drive
it. Everything here is **frozen**: a change in the *meaning* of an exit code, a field,
or a note key is a breaking change and bumps the protocol version. Adding a new
optional field or a new command is additive and does not.

Agents should parse `--json` output and exit codes — never the human-readable text,
which may change freely.

## 1. Output envelope

Every command accepts `--json`. With it, exactly one JSON object is printed to stdout:

```json
{ "ok": <boolean>, "code": <int>, ...command-specific data }
```

- `ok` is `code === 0`.
- `code` always equals the process exit code.
- On any error the data is `{ "error": "<message>" }` (plus `stack` when
  `ACORDE_DEBUG` is set).
- Without `--json`, the human text goes to stdout on success and stderr on failure;
  the exit code is the same either way.

## 2. Exit codes

| Code | Name | Meaning | Produced by |
|------|------|---------|-------------|
| 0 | OK | Success | all |
| 1 | USAGE | Usage or environment error; also a real merge conflict in `land` | all |
| 2 | FINDINGS | `check` found something worth reacting to | check |
| 3 | CONTRACT | An assumed contract changed on main | land |
| 4 | TESTS | Tests failed on the merged tree; main untouched | land |
| 5 | MAIN_MOVED | main moved during land; safe to retry | land |
| 6 | BUSY | Another `land` holds the lock (`--no-wait`), or `sync` lost the push race twice | land, sync |

## 3. Commands

### `acorde init --test-command <cmd> [--main-branch <name>] [--remote <name>] [--capture-cmd <cmd>]`

```json
{ "common_dir": "<path>", "main_branch": "<name>", "test_command": "<cmd>" }
```

`--remote <name>` (validated against `git remote get-url`) opts in to cross-machine
coordination (see §5); the data then additionally carries `"remote": "<name>"`.
Without it, every command behaves exactly as before — single-machine, no remote
traffic.

`--capture-cmd <cmd>` stores the contract-capture escape hatch (see "Contract
capture" above); the data then additionally carries `"capture_cmd": "<cmd>"`.

The main branch is validated: without `--main-branch`, running on a detached HEAD
or on an `acorde/*` task branch is a usage error (code 1) pointing at the flag;
an explicit `--main-branch` must name an existing local branch (code 1 otherwise).

### Contract capture (which languages `--assumes` understands)

Signatures are captured by the first capturer that handles the file:

1. **Built-in TypeScript/JavaScript** (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`) —
   type-checker based, one-level structural expansion.
2. **`--capture-cmd`** (set at `init`) — the user's own command, for any other
   language. The command is user-owned and runs with shell (same trust model as
   `test_command`). Acorde pipes the file content *at the relevant commit* to its
   stdin and sets `ACORDE_FILE`, `ACORDE_SYMBOL`, `ACORDE_COMMIT`; trimmed stdout is
   the signature; empty stdout or a non-zero exit means "symbol not found". It is
   never consulted for files the built-in capturer handles.
3. **Python plugin** (optional tree-sitter dependency) — best-effort textual
   signatures of top-level `def`/`class`/assignments; inactive when the dependency
   is not installed.

Auto-detection warnings (`changed exported symbols`) remain TypeScript-only; the
hard contract gate (`--assumes` → exit 3) works through every capturer.

### `acorde start "<intent>" [--touches <glob>]... [--assumes <file#symbol>]... [--agent <id>] [--parent-task <taskId>] [--path <dir>]`

Validates every `--assumes` against current main **before** creating anything; an
unknown export or unsupported symbol kind is a usage error (code 1). A `--parent-task`
that does not reference an existing task is a usage error (code 1).

Everything after a literal `--` is positional (additive): an intent that looks like
a flag — `acorde start -- --json` — survives verbatim instead of being consumed.

```json
{
  "task_id": "<slug-hex>",
  "branch": "acorde/<task_id>",
  "worktree_path": "<path>",
  "base_commit": "<sha>",
  "warnings": [
    { "type": "overlap", "other_task": "<id>", "other_intent": "<text>",
      "globs": ["<mine>", "<theirs>"] }
  ]
}
```

### `acorde status`

```json
{ "tasks": [ {
    "id": "<task_id>", "intent": "<text>", "branch": "<name>",
    "worktree_path": "<path>", "touches": ["<glob>"],
    "changed_files": ["<path>"],
    "risks": [
      { "type": "overlap", "file": "<path>", "other_task": "<id>" },
      { "type": "assumed-changed", "file": "<path>", "symbol": "<name>", "other_task": "<id>" },
      { "type": "i-broke-others", "file": "<path>", "symbol": "<name>", "other_task": "<id>" },
      { "type": "reference-changed", "file": "<path>", "symbol": "<name>", "other_task": "<id>" }
    ]
} ] }
```

Tasks started with `--agent` / `--parent-task` additionally carry `agent_id` and
`parent_task_id` (absent otherwise).

### `acorde check`

Exit code 2 when any finding exists, 0 when clean.

```json
{
  "task_id": "<id>",
  "out_of_scope": ["<path>"],
  "overlaps": [ { "file": "<path>", "other_task": "<id>" } ],
  "contract_warnings": [
    { "type": "assumed-changed" | "i-broke-others" | "reference-changed",
      "file": "<path>", "symbol": "<name>", "other_task": "<id>" }
  ],
  "merge_simulations": [ { "other_task": "<id>", "clean": <boolean> } ]
}
```

Contract warnings are **warnings** (auto-detection); only `land`'s re-verification of
*declared* assumptions blocks hard with code 3.

`reference-changed` (additive `type` value, per §6) fires when a symbol that this
task's changed files *reference* — through their import/re-export declarations at the
task's branch — was changed by another active task, with no `--assumes` involved.
References are extracted from TS/JS files only, resolving relative specifiers
(packages and tsconfig path aliases are ignored); a namespace import or `export *`
matches every export of the referenced module. A pair this task declared with
`--assumes` reports as `assumed-changed` only, never twice. `i-broke-others` also
fires when the other task's dependency is established by such a reference rather
than by `--assumes` or `--touches`.

### `acorde land [--no-wait | --timeout <seconds>]`

`--timeout <seconds>` (additive) bounds the wait for the land lock — local and
cross-machine lease alike: on expiry it returns the same `busy` shape and code 6
as `--no-wait`. A non-positive or non-numeric value is a usage error (code 1).

Success (code 0):

```json
{ "task_id": "<id>", "old_main": "<sha>", "new_main": "<sha>", "merge_commit": "<sha>" }
```

Nothing to integrate (code 0): `{ "task_id", "reason": "nothing_to_land", "old_main", "new_main" }`
(old and new are equal; no note is written).

Failures — `data.reason` discriminates:

| code | `reason` | extra fields |
|------|----------|--------------|
| 6 | `busy` | `holder_task` (id or null); with a remote lease, additive holder info from the lease payload |
| 3 | `broken_contract` | `broken_contracts: [{ file, symbol, signature_at_start, signature_now }]` (`signature_now` null = symbol gone) |
| 1 | `merge_conflict` | `detail` (git stderr) |
| 4 | `tests_failed` | `test_output_tail` (last 50 lines) |
| 5 | `main_moved` | `expected_main` (sha) |
| 5 | `main_behind` | `local_main`, `remote_main` — local main is not at the remote's main; pull/rebase and retry (remote mode only) |
| 5 | `lease_lost` | the cross-machine lease was lost mid-land; main untouched, retry (remote mode only) |

With a remote configured, success data additionally carries
`registry_published: <boolean>` (the landed task's registry ref mirror; a failed
mirror is a warning, never a failed land).

### `acorde sync [--remote <name>]`

Synchronizes `refs/notes/acorde` with the remote (default `origin`): fetch into a
tracking ref (`refs/notes/acorde-remote/<remote>`), merge into local notes (`union`
strategy — a same-commit conflict keeps both payloads, newline-joined, instead of
discarding audit data), then push. Tolerates a missing notes ref on either side. On
push rejection it fetches, merges, and retries **once**.

Success (code 0):

```json
{ "remote": "<name>", "fetched": <boolean>, "merged": <boolean>, "pushed": <boolean> }
```

- `fetched` — the remote had a `refs/notes/acorde` to fetch.
- `merged` — local notes moved as a result of combining (includes a first-time copy).
- `pushed` — the push completed (also true when already up to date).
- No local and no remote notes → all three false, still code 0.

Still rejected after the retry (code 6):

```json
{ "reason": "push_rejected", "remote": "<name>", "fetched": <boolean>,
  "merged": <boolean>, "pushed": false, "detail": "<git push stderr>" }
```

An uninitialized repo or an unknown remote name is a usage error (code 1).

With cross-machine coordination enabled (§5), `sync` additionally pushes the
machine's own task refs and mirror-fetches `refs/acorde/tasks/*`; the data gains
additive `task_refs_pushed` / `task_refs_fetched` counts.

### `acorde status` (remote mode additions)

With a remote configured, `status` fetches `refs/acorde/tasks/*` and the data gains
an additive `remote_tasks` array — tasks known to the registry but not present in
the local database, each carrying the task.json payload fields (§5). An unreachable
remote degrades gracefully: local output intact, additive `remote_error` string,
exit 0.

## 4. The context record (git notes)

Every landed merge commit carries a JSON note on **`refs/notes/acorde`**:

```json
{
  "task_id": "<id>",
  "intent": "<text>",
  "assumes": [ { "file": "<path>", "symbol": "<name>",
                 "signature_at_start": "<sig>", "signature_at_land": "<sig>" } ],
  "tests": { "command": "<cmd>", "ok": true, "output_tail": "<text>" },
  "agent_id": "<id, present only when start was given --agent>",
  "parent_task_id": "<id, present only when start was given --parent-task>"
}
```

When identity was declared, the merge commit message also carries trailers:

```
Acorde-Agent: <id>
Acorde-Parent-Task: <taskId>
```

Trailers make lineage survive even where notes are not fetched. Subagent lineage is a
chain: a task whose `parent_task_id` points at another task, transitively.

## 5. Cross-machine coordination refs (remote mode)

Opt-in via `init --remote <name>`. The coordination point is the git remote itself —
no server, no accounts. Two ref families, both carrying their payload as a JSON
commit message on the **empty tree** (read with `git log -1 --format=%B <sha>`):

- **`refs/acorde/land-lock`** — the cross-machine land lease:
  `{ "holder_task", "host", "acquired_at", "expires_at" }` (epoch ms; TTL default
  60000, meta key `lease_ttl_ms`). Acquire/renew/release are server-side CAS pushes
  (`--force-with-lease`); takeover is allowed only on an expired lease, and the
  holder re-verifies ownership immediately before the commit point. With a remote,
  the **remote main is the commit point**: the merge is CAS-pushed there first and
  local main follows.
- **`refs/acorde/tasks/<task_id>`** — the task registry: task.json
  `{ "task_id", "intent", "branch", "status", "base_commit", "agent_id"?,
  "parent_task_id"?, "updated_at", "host" }` (optional keys absent, not null).
  Single-writer: only the machine that owns a task pushes its ref.

Known limits (honest): lease expiry compares wall clocks across machines — keep
them loosely synced (NTP); a paused holder is protected by the pre-commit-point
re-verify. Plain `git clone` does not fetch these refs — `acorde sync`/`status`
add the explicit refspecs. Cross-machine contract warnings are not implemented yet.

## 6. Compatibility policy

- Field meanings, exit-code meanings, the note schema, and trailer keys are frozen
  under `protocol_version: 1`.
- New optional fields, new `reason`/`type` values, and new commands are **additive**;
  agents must ignore unknown fields and tolerate unknown `type`/`reason` values.
- Anything else is a breaking change and bumps the protocol version (and the note
  payload gains an explicit version field at that point).
