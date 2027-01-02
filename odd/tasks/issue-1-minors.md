# Feature: issue-1-minors

Objective: close https://github.com/ElwinErnst/acorde/issues/1 — the 11 deferred hardening minors, each with its test. Branch: `fix/issue-1-minors` (from origin/main at 1ceb14c). Delivery: ask-on-risk. Test runner: `node --test` (single file: `node --test tests/<file>.test.ts`; suite: `npm test`).

## Specs

Each S# quotes the issue item verbatim (Spanish, from issue #1) and adds authorized scope. Issue closing note applies to all: "Cada ítem debería entrar con su test (la suite usa repos reales en `mktemp -d`; ver `tests/`)."

- **S1**: "`pidAlive` trata `EPERM` como proceso muerto (`src/commands/land/queue.ts`): un holder de otro usuario del SO podría ser robado. Contar `EPERM` como vivo." Scope: treat EPERM from `process.kill(pid, 0)` as alive; unit-testable seam.
- **S2**: "Pequeña ventana con lock tomado antes del `try` en `land.ts`: un crash ahí deja la fila de `land_queue` en `running` para siempre (el lock en sí se recupera por pid muerto)." Scope: no acquisition outside the recovery-covered region; a crash right after acquisition must leave state the next land recovers.
- **S3**: "`acorde land` sin `--no-wait` espera indefinidamente: considerar `--timeout` para holders cuyo `test_command` se colgó." Scope: new optional `--timeout <seconds>` on `land`: wait bounded, then exit 6 with the same `busy` JSON shape as `--no-wait` (additive flag; docs are the parent's task).
- **S4**: "Falta test end-to-end del código 5 (main movido durante land); además cualquier `GitError` de `update-ref` se etiqueta `main_moved` y cualquier error de `merge` se etiqueta `merge_conflict` (el stderr va incluido, pero las etiquetas pueden confundir)." Scope: e2e test producing a real exit 5 `main_moved` (e.g. a `test_command` that advances main mid-land); only a CAS/stale-value failure of `update-ref` may be labeled `main_moved`, and only a real merge conflict may be labeled `merge_conflict` — any other GitError surfaces as code 1 usage/environment error with its stderr in `detail`. Frozen reason meanings (protocol §3) must become TRUE, not change.
- **S5**: "`start` deja la rama creada si `git worktree add` o el INSERT fallan a mitad de camino." Scope: on failure after branch creation, clean up the created branch (and worktree if created); original error still reported.
- **S6**: "`--path` relativo se guarda sin resolver: `status`/`check` desde otro cwd ven diff vacío." Scope: resolve `--path` to an absolute path at `start` time before storing.
- **S7**: "`init` no valida `main_branch`: en HEAD detached guarda `\"HEAD\"`; corrido dentro de un worktree de tarea guarda esa rama como main." Scope: `init` without `--main-branch` fails with code 1 on detached HEAD and on an `acorde/*` task branch; explicit `--main-branch` must name an existing local branch.
- **S8**: "`repo.ts` mapea todo `GitError` a \"not a git repository\"." Scope: only the actual not-a-repo failure gets that message; other GitErrors keep their own stderr/message.
- **S9**: "El CLI descarta un posicional literalmente igual a `--json`." Scope: a positional argument that equals `--json` must survive (e.g. `acorde start -- --json` or equivalent minimal fix); `--json` as a flag keeps working everywhere.
- **S10**: "`tsc --noEmit` falla sin `@types/node` (el runtime no se ve afectado; la suite pasa). Decidir si se agrega como devDependency o se documenta." Decision (assumption, technical): add `@types/node` as devDependency; `npx tsc --noEmit` must pass. Parent-owned.
- **S11**: "Soportar `enum` en la captura de firmas (`symbols.ts`): hoy `--assumes` sobre un enum se rechaza con código 1 (gate cerrado, no silencioso) — soportarlo sería mejor." Scope: the TS capturer (now `src/capture/typescript.ts`) signs `enum` (and `const enum`) exports by their members; `--assumes file#SomeEnum` validates at start and gates at land like any symbol.

## Tasks

- U-A — S1, S2, S3, S4 — route: delegated (parallel writer; land/queue surface) — status: pending
- U-B — S5, S6 — route: delegated (parallel writer; start surface) — status: pending
- U-C — S7, S8, S9 — route: delegated (parallel writer; init/repo/cli surface) — status: pending
- U-D — S11 — route: delegated (parallel writer; capture surface) — status: pending
- U-E — S10 + docs for S3/S7 (README/README.es/protocol.md additive) + seam check + commits — route: inline (parent) — status: in progress

## Log

- L1 (2027-01-02): User said "Go" after the v0.5.0 release, choosing to continue with the only user-sanctioned backlog: issue #1 ("Hardening conocido: minors diferidos de la revisión inicial"). Full issue body quoted in Specs.
- Route evidence: Writer trigger fires on (a) parallelism — four independent units with disjoint edit surfaces (land/queue vs start vs init/repo/cli vs capture), each several files and ~100+ lines with tests — and (b) the long-session context backstop. Parent owns git, docs, package.json (S10), json-contract pins, and the final seam check (full suite once).
- Risk: U-A names item 4 (concurrency: lock, queue, CAS paths) → independent verifier at feature end for that surface. Other units: contained (S7/S9 touch CLI surface but are fixes toward documented behavior; differential checks per unit).
