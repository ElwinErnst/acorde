# Feature: agent-native-v04

Objective: v0.4 "contracts beyond TypeScript" — extract the ContractCapture seam from symbols.ts, add the --capture-cmd escape hatch (any language, zero new deps), and prove the plugin seam with a tree-sitter Python capturer.
Branch: feat/agent-native-v04 · Delivery strategy: ask-on-risk · Test runner: `npm test` (node --test) + `bash demo/caso-b.sh`.

## Shared contract (binding)

- Seam (built by the parent in U1, before writers launch): `src/capture/types.ts` defines `ContractCapture` (`handles(file)`, `captureSignature(opts)`, optional `changedExportedSymbols(opts)`); `src/capture/typescript.ts` holds the existing TS logic verbatim (moved from src/symbols.ts); `src/capture/index.ts` is the resolver — builtin TS for its extensions first, then the capture-cmd capturer when configured, then the python plugin when available; no capturer handles the file → null → the existing "unsupported" UsageError paths fire unchanged. `src/capture/cmd.ts` and `src/capture/python.ts` exist as stubs (handles() false) that U2/U3 fill.
- Plumbing (also U1): `Ctx` gains optional `captureCmd?: string` (meta key `capture_cmd`); start.ts, land.ts, shared-warnings.ts pass it through to the resolver. Auto-detection (`changedExportedSymbols`) stays TS-only in v0.4: capturers without it are skipped by the warning scan (documented limit).
- capture-cmd contract (S2): the user's command is user-owned and runs WITH shell (same trust model as test_command — the only two shell:true sites). Acorde extracts the file content at the commit (`git show`) and pipes it to the command's stdin; env: `ACORDE_FILE`, `ACORDE_SYMBOL`, `ACORDE_COMMIT`. Trimmed stdout = the signature string; empty stdout or non-zero exit = null (symbol not found). Consulted only for files the builtin TS capturer does not handle.
- Exit codes and existing `--json` shapes frozen; new init flag and fields additive. All git via src/git.ts.
- Without `--capture-cmd` and without the python plugin installed, behavior is byte-identical to v0.3 (suite green + no new output).
- Known environmental failure: `npx tsc --noEmit` fails repo-wide (no @types/node, issue #1); `npm test` is the enforced check.

## Specs

- S1 — ContractCapture seam extracted; pure refactor, no behavior change: full suite stays green, tests/symbols.test.ts keeps passing against the moved implementation.
- S2 — `acorde init --capture-cmd "<cmd>"` stores meta `capture_cmd`; `src/capture/cmd.ts` implements the contract above; a non-TS assumed contract (`--assumes api.py#price`) validates at start, hard-gates at land (code 3) and round-trips through the notes payload exactly like TS ones.
- S3 — `src/capture/python.ts`: tree-sitter-based best-effort Python signatures (top-level def/class, parameter list + annotations as written). Prefer web-tree-sitter (wasm, no native build); dependency optional: core runtime must work without it (dynamic import, graceful absence → unsupported as today). Dev dependency allowed so tests run in CI; writer reports the distribution choice honestly.
- S4 — Docs: protocol.md gains the capture-cmd contract; README EN/ES move v0.4 from roadmap to shipped and update honest limits (auto-detection warnings stay TS-only; python capture is best-effort textual).

## Tasks

- U1 · S1 · route: inline (parent) · status: done · seam extracted (src/capture/{types,typescript,cmd,python,index}.ts), symbols.ts removed, 3 call sites + test repointed, Ctx.captureCmd plumbed · proof: npm test 95/95 unchanged
- U2 · S2 · route: delegated writer (parallel with U3, disjoint surfaces) · status: done · RED 7→GREEN 8/8, suite 103/103, init-without-flag differential identical; caso-B-for-Python pinned end to end · parent fixed its own stale shell=true comment in land.ts per writer's note
- U3 · S3 · route: delegated writer (parallel with U2, disjoint surfaces) · status: done · RED 7→GREEN 9/9, suite 112/112; absence probe: dep hidden → tests skip + pre-v0.4 path byte-identical; web-tree-sitter+tree-sitter-python as devDeps + optional peerDeps (wasm only, no native build)
- U4 · S4 · route: inline (parent) · status: done · protocol.md capture resolution + --capture-cmd contract; READMEs v0.4 shipped + limits + new roadmap
- U5 · all · route: inline (parent) · status: done · seam: npm test 112/112, demo exit 0, parent spot check; commits below

## Log

- L1 (2027-01-01) — User: "dale arranca v0.4" (after v0.3.0 released: https://github.com/ElwinErnst/acorde/releases/tag/v0.3.0).
- L3 (2027-01-01) — Both writers returned green. U2: 8/8, caso-B-for-Python e2e, env vars pinned, TS precedence pinned (garbage capture-cmd never shadows TS); flagged parent's stale "single place shell=true" comment in land.ts → parent reworded it. U3: 9/9, absence probe proves byte-identical degradation without the dep; wasm-only (native install script blocked by allow-scripts is harmless — only the shipped .wasm is used); resolver precedence note: a configured capture-cmd claims every non-TS file, shadowing the python plugin for .py — intended order, documented. Seam check post-integration: npm test 112/112, demo exit 0, parent spot check capture-cmd 8/8. Scratch removed (both writers' + probe files).
- L2 (2027-01-01) — Route evidence: U1 is one understood refactor → parent inline (no writer reason). U2+U3 are two independent units with disjoint surfaces launched together → Writer trigger, native Agent mechanism (NOT a workflow: only two units, no staged pipeline — workflow pays at 3+). No high-risk item named: no data/security/concurrency; new capability additive; S1 refactor is requested and covered by the existing suite. Surfaces: U2 = src/capture/cmd.ts, src/commands/init.ts, tests/capture-cmd.test.ts · U3 = src/capture/python.ts, package.json, tests/capture-python.test.ts · parent owns capture/types.ts, capture/typescript.ts, capture/index.ts, types.ts, start.ts, land.ts, shared-warnings.ts, symbols.ts removal, docs.
