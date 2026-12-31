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

### `acorde init --test-command <cmd> [--main-branch <name>]`

```json
{ "common_dir": "<path>", "main_branch": "<name>", "test_command": "<cmd>" }
```

### `acorde start "<intent>" [--touches <glob>]... [--assumes <file#symbol>]... [--agent <id>] [--parent-task <taskId>] [--path <dir>]`

Validates every `--assumes` against current main **before** creating anything; an
unknown export or unsupported symbol kind is a usage error (code 1). A `--parent-task`
that does not reference an existing task is a usage error (code 1).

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
      { "type": "i-broke-others", "file": "<path>", "symbol": "<name>", "other_task": "<id>" }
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
    { "type": "assumed-changed" | "i-broke-others",
      "file": "<path>", "symbol": "<name>", "other_task": "<id>" }
  ],
  "merge_simulations": [ { "other_task": "<id>", "clean": <boolean> } ]
}
```

Contract warnings are **warnings** (auto-detection); only `land`'s re-verification of
*declared* assumptions blocks hard with code 3.

### `acorde land [--no-wait]`

Success (code 0):

```json
{ "task_id": "<id>", "old_main": "<sha>", "new_main": "<sha>", "merge_commit": "<sha>" }
```

Nothing to integrate (code 0): `{ "task_id", "reason": "nothing_to_land", "old_main", "new_main" }`
(old and new are equal; no note is written).

Failures — `data.reason` discriminates:

| code | `reason` | extra fields |
|------|----------|--------------|
| 6 | `busy` | `holder_task` (id or null) |
| 3 | `broken_contract` | `broken_contracts: [{ file, symbol, signature_at_start, signature_now }]` (`signature_now` null = symbol gone) |
| 1 | `merge_conflict` | `detail` (git stderr) |
| 4 | `tests_failed` | `test_output_tail` (last 50 lines) |
| 5 | `main_moved` | `expected_main` (sha) |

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

## 5. Compatibility policy

- Field meanings, exit-code meanings, the note schema, and trailer keys are frozen
  under `protocol_version: 1`.
- New optional fields, new `reason`/`type` values, and new commands are **additive**;
  agents must ignore unknown fields and tolerate unknown `type`/`reason` values.
- Anything else is a breaking change and bumps the protocol version (and the note
  payload gains an explicit version field at that point).
