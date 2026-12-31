# Acorde — Documento de diseño

Fecha: 2026-12-31 · Estado: en revisión (pendiente de aprobación del usuario)

## Intención y el porqué

Git compara **líneas**, no **comportamiento**. Varios agentes de código trabajando
en paralelo sobre el mismo repo pueden: pasar sus tests por separado, fusionarse sin
conflictos de Git, y romper `main` de todos modos (un agente cambió un contrato que
otro seguía usando con la forma vieja). Además, los choques se descubren recién al
final, cuando ya duelen.

Acorde es una **capa local sobre Git** para un desarrollador solo que coordina
5–10 agentes, cada uno en su propio worktree. Hace tres cosas:

1. **Declarar por adelantado** intención, alcance (`--touches`) y contratos que no
   deberían cambiar (`--assumes`), y avisar temprano de cruces.
2. **Comparar lo declarado con lo real** y simular el merge con las demás tareas
   activas, antes de intentar entrar (`check`).
3. **Serializar la entrada a `main`** con una cola: cada `land` combina la tarea con
   el `main` actual en un worktree temporal, corre los tests, y **solo avanza `main`
   si pasan y `main` no se movió**. Si falla, `main` queda intacto y explica qué
   chocó.

## Objetivos

- Pasar los cuatro criterios de aceptación (A, B, C, D) con repos Git reales.
- Caso B es la razón de ser: contrato roto sin conflicto de líneas → bloqueado.
- Local, sin servidor ni cuenta. Funciona con cualquier agente que ejecute comandos.
- Todos los comandos aceptan `--json` y devuelven códigos de salida claros.
- Nunca descarta cambios ni resuelve conflictos en silencio.
- Mínimas dependencias.

## No-objetivos (fuera de alcance v1)

Interfaz web, nube, cuentas, otros lenguajes para análisis de símbolos (solo TS/JS),
resolución de conflictos con IA, y lanzar los agentes.

## Anti-objetivos (qué sería un fracaso aunque "funcione")

- Que `land` toque `main` o el worktree de otra tarea antes del paso final atómico.
- Que un `land` interrumpido deje `main` a medias o no se pueda reintentar.
- Prometer que detecta *todos* los conflictos semánticos (ver "Qué NO detecta").
- Bloqueos por falsos positivos que frenen trabajo correcto (por eso el bloqueo
  duro es solo `--assumes`; la auto-detección es advertencia).

## Restricciones

- TypeScript + Node.js.
- SQLite para el estado, **compartido entre worktrees** dentro del directorio común
  de Git, con transacciones para accesos simultáneos.
- Git se ejecuta con **argumentos separados** (array), nunca concatenando strings de
  shell.
- Análisis de símbolos solo TS/JS en v1.

## Hallazgo técnico que define el stack

**Node 26** (verificado en esta máquina) trae:

- `node:sqlite` **nativo** (`DatabaseSync`, transacciones) → SQLite sin dependencia.
- `node --test` **nativo** → runner de tests sin dependencia.
- **Stripping de TypeScript nativo** (`process.features.typescript === 'strip'`) → se
  ejecuta `.ts` sin transpilar.

Resultado: la **única** dependencia real es `typescript` (el compilador), que es
justo LA herramienta para analizar firmas de símbolos TS/JS. Todo lo demás son
módulos nativos (`node:sqlite`, `node:test`, `node:child_process`, `node:fs`).

## Enfoques considerados (cómo construirlo)

### Detección de contratos (ya elegido: híbrido)

- **Solo declaración (`--assumes`)**: compara únicamente lo declarado. Simple y 100%
  determinista, pero si el agente no declara, B no se detecta.
- **Auto-detección total**: grafo de símbolos + referencias con el compilador TS;
  bloquea sin declarar. Potente pero complejo y con riesgo de falsos positivos que
  frenan de más.
- **Híbrido (ELEGIDO)**: `--assumes` es **bloqueo duro y determinista** en `land`;
  además la auto-detección de símbolos exportados que cambiaron es una **advertencia**
  en `check`/`status`. B pasa por `--assumes` (sin falsos positivos en el bloqueo), y
  la advertencia te cubre cuando el agente se olvidó de declarar.

### Forma del historial de `main` (elegido: merge commit no-ff)

Cuando una tarea entra, `land` crea un **merge commit no-ff** que une la rama de la
tarea con el `main` actual. No reescribe nada, preserva cada tarea como rama, y el
merge commit es el lugar natural para colgar las `git notes` (intención + supuestos +
resultado de tests). Es lo más honesto con "nunca descarta en silencio". El historial
queda no lineal. Descartadas: squash (descarta granularidad intra-tarea) y rebase+ff
(reescribe SHAs de la tarea).

### Atomicidad del avance de `main` (para D) — elegido: compare-and-swap de ref

- **Opción descartada**: hacer checkout/merge sobre el worktree de `main`. Riesgoso:
  un corte deja `main` a medias.
- **ELEGIDO**: todo el trabajo de `land` ocurre en un **worktree temporal**. Ahí se crea
  el merge commit no-ff y se corren los tests. El único momento en que `main` cambia es
  un **`git update-ref refs/heads/<main> <merge-commit> <main-esperado>`**: Git lo hace
  atómico y **falla si `main` se movió** (CAS, criterio D/parte de B). `<main-esperado>`
  es el HEAD de `main` que se usó como base del merge. Si el proceso muere antes del
  `update-ref`, `main` está intacto; si muere después, la ref ya avanzó atómicamente.
  Nunca queda a medias.

### Serialización de `land` (para C) — elegido: lock de dos fases en SQLite

- **Descartado**: mantener una transacción SQLite abierta durante el merge+tests
  (minutos) → bloquea toda la base.
- **ELEGIDO**: un **lock lógico** de una fila (`land_lock`), tomado en una transacción
  corta (`BEGIN IMMEDIATE`), guardando `pid` + `heartbeat`. El trabajo largo
  (merge+tests) corre **fuera** de la transacción. Al terminar, otra transacción
  corta registra resultado y libera. Un `land` nuevo que ve el lock tomado: si el
  `pid` holder está vivo y el heartbeat es reciente, **espera** (reintenta); si el
  holder está muerto o el heartbeat venció, **recupera** el lock (lock obsoleto). Dos
  `land` simultáneos → uno procesa, el otro espera su turno; ningún commit se pierde.

## Arquitectura

```
acorde (bin)
  └─ cli.ts          parseo de args, dispatch, --json, códigos de salida
       ├─ repo.ts    localiza git-common-dir, gestiona worktrees
       ├─ db.ts      abre/migra SQLite en <common-dir>/acorde/acorde.db
       ├─ git.ts     wrapper de git (execFile, args array, nunca shell string)
       ├─ symbols.ts firma de símbolos TS/JS (capturar + comparar) vía compilador TS
       └─ commands/  init · start · status · check · land
            └─ land/queue.ts  lock de 2 fases, recuperación de crash, CAS de ref
```

**Dónde vive el estado**: `git rev-parse --git-common-dir` da el `.git` compartido por
todos los worktrees. La DB va en `<common-dir>/acorde/acorde.db`, así todas las tareas
ven el mismo estado.

## Esquema de datos (SQLite)

```sql
-- versión de esquema y config de init
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);   -- schema_version, test_command, main_branch

CREATE TABLE tasks (
  id            TEXT PRIMARY KEY,   -- slug-corto (de la intención) + sufijo único
  intent        TEXT NOT NULL,
  branch        TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  base_commit   TEXT NOT NULL,      -- commit de main del que arrancó la tarea
  status        TEXT NOT NULL,      -- active | landed | abandoned
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE touches (             -- globs de alcance declarados
  task_id TEXT NOT NULL REFERENCES tasks(id),
  glob    TEXT NOT NULL
);

CREATE TABLE assumes (             -- contratos declarados y su firma al arrancar
  task_id            TEXT NOT NULL REFERENCES tasks(id),
  file               TEXT NOT NULL,
  symbol             TEXT NOT NULL,
  signature_at_start TEXT NOT NULL  -- firma normalizada capturada en base_commit
);

CREATE TABLE land_queue (          -- cola e historial de land
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id     TEXT NOT NULL REFERENCES tasks(id),
  status      TEXT NOT NULL,       -- queued | running | done | failed
  enqueued_at INTEGER NOT NULL,
  started_at  INTEGER,
  finished_at INTEGER,
  result      TEXT,                -- json: {outcome, old_main, new_main, test_output_tail}
  error       TEXT                 -- motivo legible si failed
);

CREATE TABLE land_lock (           -- lock lógico de serialización (una sola fila)
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  holder_pid  INTEGER,             -- NULL = libre
  holder_task TEXT,
  acquired_at INTEGER,
  heartbeat   INTEGER
);
INSERT INTO land_lock (id, holder_pid) VALUES (1, NULL);
```

**Firma normalizada** (`signature_at_start` y comparación): se obtiene con el
*type checker* de TypeScript — `checker.typeToString(...)` del símbolo exportado —
leyendo el archivo en el commit correspondiente vía `git show <commit>:<file>`. Para
una función da `(n: number) => number` vs `(n: number) => { net: number; tax: number }`.
Se comparan como strings normalizados: si difieren, el contrato cambió.

## Comandos y códigos de salida

- `acorde init`: crea `<common-dir>/acorde/` + DB, guarda `test_command` y
  `main_branch`, imprime el snippet para pegar en AGENTS.md / CLAUDE.md.
- `acorde start "<intención>" --touches <globs...> --assumes <file#symbol...>`:
  valida, crea rama + worktree (`git worktree add`), registra la tarea, captura las
  firmas asumidas en `base_commit`, y **avisa si el alcance se cruza con otra tarea
  activa** (criterio A).
- `acorde status`: tareas activas, archivos tocados (declarados + diff real), riesgos
  (solapamientos, advertencias de contrato).
- `acorde check`: declarado vs diff real → archivos fuera de alcance, solapamientos,
  símbolos que otra tarea asumió y cambiaron; **simula el merge** con cada tarea
  activa en un worktree temporal (sin tocar los de ellas).
- `acorde land` (`--no-wait` opcional): encola y serializa → worktree temporal, **merge
  commit no-ff** con `main`, corre tests, **CAS** para avanzar `main` solo si pasan y
  `main` no se movió. Bloquea solo por contrato roto, tests que fallan, main movido o
  lock ocupado; fuera-de-alcance/solapamiento son solo advertencia. Si falla, `main`
  intacto + explicación. Guarda intención, supuestos y resultado de tests **junto al
  merge commit** vía `git notes` (ref `refs/notes/acorde`).

Códigos de salida (consistentes en todos los comandos):

| Código | Significado |
|--------|-------------|
| 0 | OK |
| 1 | Error de uso / entorno |
| 2 | Hallazgos en `check` (fuera de alcance / solapamiento) — solo lo emite `check` |
| 3 | Contrato roto (`--assumes` cambió) |
| 4 | Tests fallaron en `land` |
| 5 | `main` se movió durante `land` (reintentá) |
| 6 | Ocupado: otro `land` tiene el lock |

Con `--json`, cada comando emite un objeto con `{ ok, code, ... }` y el mismo código
de salida del proceso.

## Plan de implementación (pasos chicos, test + commit por paso)

Se arranca por **B** (la razón de ser), TDD con RED primero. Repos Git reales en
directorios `mktemp -d`.

0. Scaffolding mínimo: `package.json` (type module, bin, dep `typescript`),
   `tsconfig.json`, helper de fixtures de git para tests.
1. `git.ts` + `repo.ts` + `db.ts`: ejecutar git con args array, localizar common-dir,
   abrir/migrar SQLite. (test: migración, common-dir compartido entre worktrees)
2. `symbols.ts`: capturar y comparar firma de un símbolo exportado TS/JS leyendo de un
   commit. (test: cambio de retorno detectado; sin cambio, no detectado)
3. `start`: rama + worktree + registro + captura de `--assumes`. (soporta B y A)
4. **Caso B completo**: `land` con worktree temporal, merge, CAS, y bloqueo cuando un
   `--assumes` cambió. (**test B RED→GREEN primero**)
5. **Caso A**: aviso de solapamiento al hacer `start`.
6. `check`: fuera de alcance, solapamiento, contrato, simulación de merge.
7. **Caso C**: serialización de dos `land` simultáneos (lock de 2 fases).
8. **Caso D**: crash durante `land` → `main` intacto + reintento (lock obsoleto +
   limpieza de worktree temporal).
9. `status` + `init` (snippet AGENTS.md/CLAUDE.md) + advertencia de auto-detección.
10. `--json` y códigos de salida uniformes en todos los comandos.
11. Demo reproducible del caso B (`demo/caso-b.sh`) + README corto.

## Decisiones resueltas en revisión (builder check)

- **Baseline del contrato `--assumes`**: en `land` se compara la firma capturada en el
  `base_commit` de la tarea (al `start`) contra la firma del símbolo en el **`main`
  actual** (HEAD de main al momento de landear). Si difieren, otra tarea cambió lo que
  esta asumió → bloqueo (código 3). Los cambios propios de la tarea no cuentan porque
  todavía no están en `main`. Este es, literalmente, el mecanismo del caso B.
- **`land` concurrente**: por defecto **espera** su turno en la cola (poll del lock con
  timeout); con `--no-wait` devuelve de inmediato **código 6** si el lock está tomado.
- **`land` y alcance/solapamiento**: `land` **nunca** bloquea por archivos fuera de
  `--touches` ni por solapamiento; los reporta como **advertencia**. Lo único que
  bloquea `land` es: contrato `--assumes` roto (3), tests que fallan (4), `main` que se
  movió (5), o lock ocupado con `--no-wait` (6). El **código 2** lo emite **solo
  `check`** como señal de hallazgos, no `land`.
- **Alcance de la auto-detección (advertencia)**: en `check`/`status` se avisa cuando
  (a) un símbolo que la tarea declaró en `--assumes` fue cambiado por la rama de otra
  tarea **activa** (aún sin landear), o (b) la tarea cambió un símbolo exportado que
  otra tarea activa referencia en su alcance. Siempre advertencia, nunca bloqueo.
- **Tipos de símbolo soportados en v1** (`symbols.ts`): función, `const` exportada,
  `type`, `interface` y `class`, vía `checker.typeToString` del tipo del símbolo.
  Funciones sobrecargadas: mejor esfuerzo, documentado como límite conocido.

## Riesgos del diseño

1. **Firmas inferidas entre archivos**: si el retorno de una función no está anotado y
   depende de tipos de otros archivos, el checker necesita un `Program` más amplio que
   un solo archivo. Mitigación v1: `Program` enraizado en el archivo del símbolo;
   documentar que contratos muy inferidos pueden no capturarse con precisión.
2. **Lock obsoleto por crash**: detección por `pid` vivo + `heartbeat` con umbral. Si
   el umbral es muy corto, un `land` lento legítimo se roba el lock. Mitigación:
   heartbeat periódico durante el trabajo largo y umbral holgado.
3. **Worktrees temporales huérfanos** tras un crash: prefijo conocido
   (`acorde/land-*`) + limpieza (`git worktree prune` / remove) al inicio de cada
   `land`.
4. **Globs de alcance**: elegir una librería de glob agrega dependencia. Mitigación:
   matcher de globs mínimo propio (soporta `*`, `**`, `?`) para no sumar dependencia.
5. **Falsos positivos de auto-detección**: por eso es solo advertencia, nunca bloqueo.
6. **`main` con otro nombre** (`master`, etc.): se guarda `main_branch` en `init`.

## Qué NO detecta Acorde (límites honestos)

- Conflictos semánticos que **no** pasan por una firma de símbolo declarada ni por un
  símbolo exportado TS/JS (p. ej. cambio de comportamiento interno sin cambiar la
  firma, efectos en runtime, datos).
- Contratos en lenguajes que no sean TS/JS en v1.
- Cualquier ruptura que **los tests no cubran**: `land` corre los tests que le diste;
  si no hay test que ejercite la integración, no hay garantía.
- Contratos que el agente **no declaró** con `--assumes` (ahí solo hay advertencia,
  no bloqueo).

Acorde **reduce** la clase de fallos "mergea limpio pero rompe main"; no promete
eliminar todos los conflictos semánticos.

## Lo que queda a criterio del constructor

- Forma exacta del slug de `id` de tarea y del nombre de rama.
- Formato preciso del texto humano de cada comando (los `--json` sí están fijados en
  forma).
- Intervalo exacto de heartbeat y umbral de lock obsoleto (dentro de lo razonable).
- Detalles del matcher de globs mínimo.
