<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png">
    <img src="assets/logo.png" alt="Acorde" width="480">
  </picture>
</p>

**Git's data model is fine for agents. Git's *interaction model* was designed for people.
Acorde replaces the interaction model, not the plumbing.**

*Leé esto en español: [README.es.md](README.es.md).*

## The problem

Git was designed for humans collaborating at human pace: one branch per person, one PR
at a time, manual review, merge when someone has time. Agents don't work like that.
Today one developer orchestrates 5–10 coding agents in parallel on the same repo —
different contexts, different machines, subagents spawning subagents — and git's
people-shaped interaction model cracks in three places:

1. **Git compares lines, not behavior.** Two agents pass their own tests, git merges
   them with zero conflicts… and `main` breaks anyway: one changed a contract (a
   function signature) the other still used with the old shape, in a different file.
   The "clean" merge is a silent lie.
2. **Integration is serial and late.** Collisions surface at the end — in the PR, in
   CI, or worse, on `main` — when they already hurt. With agents producing changes at
   machine speed, the cost of discovering late multiplies.
3. **Context doesn't travel.** Git records *what* changed. Agents also need *why*:
   the intent, the assumptions, the test evidence, which agent did it and on whose
   behalf. People reconstruct that from memory and Slack; agents can't.

## What Acorde does

Acorde is a **local coordination layer over git** — no server, no account, no cloud.
The coordination point is your existing git repo and its remote. Three mechanics:

1. **Declare up front.** Every task starts by declaring intent, scope (`--touches`),
   the contracts it assumes stable (`--assumes file#symbol`), and optionally which
   agent is doing the work (`--agent`, `--parent-task` for subagent lineage). Acorde
   captures the real signature of each assumed symbol at that moment and warns early
   when two tasks cross.
2. **Compare declared vs. real, before integrating.** `check` contrasts the real diff
   with the declared scope, detects overlaps, warns when an assumed contract changed
   in another task's branch — or when your changed code *references* a symbol another
   task changed, even with nothing declared (TS/JS imports) — and **simulates the
   merge** against every active task without touching anything.
3. **Serialize entry to `main` with a behavior check.** `land` queues up (two-phase
   lock with crash recovery), merges with `main` in a temp worktree, **re-verifies the
   assumed contracts against current `main`**, runs your tests, and only advances
   `main` with an atomic compare-and-swap. If anything fails, `main` stays untouched
   and the agent gets an exit code and a JSON payload explaining exactly what
   collided — so it can react on its own.

The case that sums it up (and the project's reason to exist): agent 1 changes
`price(n): number` to `price(n): { net, tax }` and lands. Agent 2 declared
`--assumes src/contract.ts#price` and wrote a consumer of the old contract in a
**different file**. Git would merge clean. Acorde blocks the second `land` with exit
code 3, prints both signatures, and `main` stays green. Run `bash demo/caso-b.sh` and
watch it happen.

## Install

- Node.js ≥ 26 (SQLite, test runner, and TypeScript execution are native).
- Git.
- Single dependency: `typescript` (to analyze TS/JS symbol signatures).

```bash
git clone <this-repo> && cd acorde && npm install
npm link        # or invoke node src/cli.ts directly
```

## Usage

```bash
# in your repo:
acorde init --test-command "npm test"        # config in .git/acorde/acorde.db
# optional — cross-machine coordination through your existing remote:
acorde init --test-command "npm test" --remote origin
# optional — contract capture for languages beyond TS/JS:
acorde init --test-command "pytest" --capture-cmd 'your-signature-extractor'
acorde start "add discounts" --touches 'src/pricing/**' --assumes 'src/api.ts#quote' \
             --agent claude-1 --parent-task <id>   # identity/lineage are optional
# → creates branch acorde/<id> + worktree; the agent works there
acorde status          # active tasks, real diffs, risks, agent lineage
acorde check           # out-of-scope files, overlaps, contracts, simulated merge
acorde land            # serialized; runs tests; only advances main if all passes
acorde land --no-wait  # if busy, returns 6 instead of waiting
acorde land --timeout 300  # wait at most 300s for the lock, then return 6
acorde sync            # push/fetch the audit+context notes to your git remote
```

`acorde init` prints a snippet to paste into `AGENTS.md` / `CLAUDE.md`, so your agents
learn the flow without you explaining anything.

## The agent protocol

Agents don't read docs — they read exit codes and JSON. Every command accepts `--json`
(`{ ok, code, ... }`, mirrored by the exit code):

| Code | Meaning |
|------|---------|
| 0 | OK |
| 1 | Usage / environment error (includes a real merge conflict in `land`) |
| 2 | `check` findings |
| 3 | Broken contract (an `--assumes` changed on `main`) |
| 4 | Tests failed in `land` |
| 5 | `main` moved during `land` (retry) |
| 6 | Busy: another `land` holds the lock, or `sync` lost the race twice |

These shapes are a frozen, versioned contract — see **[docs/protocol.md](docs/protocol.md)**.
That spec is what makes "designed for agents" falsifiable: if a field or code changes
meaning, that's a breaking change, not a patch.

**Context travels with the changes.** Every landed merge carries a git note
(`refs/notes/acorde`) with the intent, the assumed contracts and their signatures, the
test evidence, and the agent lineage (`agent_id`, `parent_task_id` — also stamped as
`Acorde-Agent:` / `Acorde-Parent-Task:` commit trailers). `acorde sync` pushes and
fetches those notes through your existing remote: another developer — or another
machine running its own agents — sees not just what landed, but why, under which
assumptions, and which agent did it.

## Coordination over the wire (opt-in)

With `init --remote <name>`, the coordination layer itself travels through your
existing git remote — still no server:

- **Cross-machine land lock.** The land lease lives at `refs/acorde/land-lock`,
  acquired and released by server-side compare-and-swap (`--force-with-lease`).
  Two developers — or two machines running their own agents — serialize their
  lands through the remote itself. A crashed or slept machine's lease expires
  (TTL, default 60s) and is taken over; the holder re-verifies ownership right
  before the commit point, so a woken zombie can never land. With a remote, the
  **remote main is the commit point**: the merge is CAS-pushed there first, local
  main follows.
- **Task registry.** Every task is mirrored to `refs/acorde/tasks/<id>` (intent,
  scope, status, agent lineage, host). `acorde status` shows what every other
  machine is working on; `acorde sync` keeps registry and audit notes flowing.
- Without `--remote`, nothing changes: single-machine Acorde stays exactly as it
  was, byte for byte.

## Contracts beyond TypeScript (opt-in)

The contract gate is pluggable. Signatures come from the first capturer that
handles the file:

1. **Built-in TS/JS** — type-checker based, as always.
2. **`--capture-cmd`** — your own command, for any language: Acorde pipes the file
   content at the relevant commit to its stdin (env: `ACORDE_FILE`,
   `ACORDE_SYMBOL`, `ACORDE_COMMIT`); trimmed stdout is the signature, empty or
   non-zero exit means "not found". Your command, your trust model — same as
   `test_command`.
3. **Python plugin** — best-effort `def`/`class`/assignment signatures via
   tree-sitter; optional dependency, inactive when not installed.

The hard gate (`--assumes` → exit 3) works through every capturer; auto-detection
*warnings* remain TS-only for now.

## Why a layer over git — not a fork, not a platform

Git is excellent as a content-addressed database with atomic refs and a distributed
sync protocol. The problem is the **interaction layer** on top, and that layer is
metadata and protocol — not storage format. So Acorde doesn't replace anything: it
uses branches, worktrees, no-ff merges, `git notes`, and atomic ref updates, and it
stays 100% compatible with GitHub, CI, and teammates running plain git. (Jujutsu
proved this path: rethink the conceptual layer, keep the git object store.)

**Non-goals, permanently:** no server, no accounts, no cloud, no daemon, no fork of
git. The coordination point is your existing git remote.

## What Acorde does NOT detect (honest limits)

- **Semantic conflicts with no signature involved**: internal behavior changes,
  runtime effects, data.
- **Non-TS languages are best-effort**: `--capture-cmd` signatures are whatever your
  command prints; the Python plugin compares textual headers, not types.
  Auto-detection warnings of changed exports remain TS/JS-only.
- **Whatever your tests don't cover**: `land` runs the `test_command` you gave it;
  without a test exercising the integration, there is no guarantee.
- **Undeclared contracts**: without `--assumes` there is no hard block; auto-detection
  — changed exported symbols, and since v0.5 symbols your changed code references
  through its imports (`reference-changed`) — is a **warning** in `check`/`status`
  only. Reference detection is TS/JS, import-level and relative-path only: no
  tsconfig path aliases, no dynamic `import()`, no `require()`; namespace imports
  match coarsely (any export of the module).
- **Heavily inferred cross-file signatures**: analysis starts from the symbol's file;
  unannotated return types depending on other files may not be captured precisely.
  Overloaded functions: best effort.
- **Cross-machine mode trusts loosely synced clocks**: lease expiry compares wall
  clocks across machines (keep NTP on); the pre-commit-point re-verify is the
  backstop. Task registry refs are single-writer by convention, and cross-machine
  contract *warnings* are not implemented yet — the hard contract gate still runs
  on every land.

Acorde **reduces** the class of "merges clean but breaks main" failures; it does not
promise to eliminate semantic conflicts. Distrust any tool that promises otherwise.

## How it works inside

- Shared state across worktrees in native SQLite: `<git-common-dir>/acorde/acorde.db`.
- Git always via `execFile` with args arrays (never shell strings); the single
  exception is your `test_command`, which is yours and runs with shell.
- `land` serializes with a two-phase logical lock (short transaction + heartbeat); the
  long work runs outside the transaction. A lock held by a dead process or with an
  expired heartbeat recovers on its own, and orphan temp worktrees (`acorde-land-*`)
  are cleaned by the next lock holder.
- Tests: `node --test`, against real git repos in temp directories — including truly
  concurrent lands and a `kill -9` mid-land.

## Roadmap

- **Richer auto-detection.** v0.5 added the import-reference graph, so "you changed
  something someone else uses" warnings fire with nothing declared. Next: reach
  beyond TS/JS files and beyond import granularity (per-usage references).
- **Assisted rebase.** When a contract breaks (exit 3), propose the rebase/update
  path instead of only reporting it.
- **Agent-harness integrations.** First-class recipes for the harnesses people
  actually run.

## Contributing

This is a proposal, not revealed truth. It's open precisely because the problem
belongs to everyone building with agents:

- **Try it** in your real agent workflow and tell us what blocked well and what got
  in the way.
- **Issues and PRs welcome.** Room to play: symbol analysis for other languages,
  richer auto-detection (reference graph), assisted rebase when a contract breaks,
  agent-harness integrations.
- Before a PR: `npm test` (the suite uses real git repos and covers cases A–D).

## License

[MIT](LICENSE).
