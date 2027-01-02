<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.png">
    <img src="assets/logo.png" alt="Acorde" width="480">
  </picture>
</p>

**El modelo de datos de Git está bien para agentes. El *modelo de interacción* de Git
fue diseñado para personas. Acorde reemplaza el modelo de interacción, no el plumbing.**

*Read this in English: [README.md](README.md).*

## El problema

Git fue diseñado para humanos colaborando a ritmo humano: una rama por persona, un PR
por vez, revisión manual, merge cuando alguien tiene tiempo. Los agentes no trabajan
así. Hoy un solo desarrollador orquesta 5–10 agentes de código en paralelo sobre el
mismo repo — contextos distintos, máquinas distintas, subagentes lanzando subagentes —
y el modelo de interacción de git, pensado para personas, cruje por tres lados:

1. **Git compara líneas, no comportamiento.** Dos agentes pasan sus tests por separado,
   git los mergea sin un solo conflicto… y `main` queda roto igual: uno cambió un
   contrato (la firma de una función) que el otro seguía usando con la forma vieja, en
   otro archivo. El merge "limpio" es una mentira silenciosa.
2. **La integración es serial y tardía.** Los choques se descubren al final — en el PR,
   en CI, o peor, en `main` — cuando ya duelen. Con agentes generando cambios a ritmo
   de máquina, el costo de descubrir tarde se multiplica.
3. **El contexto no viaja.** Git registra *qué* cambió. Los agentes también necesitan
   el *porqué*: la intención, los supuestos, la evidencia de tests, qué agente lo hizo
   y por encargo de quién. Las personas reconstruyen eso de memoria y por Slack; los
   agentes no pueden.

## Qué hace Acorde

Acorde es una **capa local de coordinación sobre git** — sin servidor, sin cuenta, sin
nube. El punto de coordinación es tu repo git y su remote. Tres mecánicas:

1. **Declarar por adelantado.** Cada tarea arranca declarando intención, alcance
   (`--touches`), los contratos que asume estables (`--assumes file#symbol`) y,
   opcionalmente, qué agente hace el trabajo (`--agent`, `--parent-task` para linaje de
   subagentes). Acorde captura la firma real de cada símbolo asumido en ese momento y
   avisa temprano si dos tareas se cruzan.
2. **Comparar lo declarado con lo real, antes de integrar.** `check` contrasta el diff
   real con el alcance declarado, detecta solapamientos, avisa si un contrato asumido
   cambió en la rama de otra tarea — o si tu código cambiado *referencia* un símbolo
   que otra tarea cambió, aun sin declarar nada (imports TS/JS) — y **simula el
   merge** contra cada tarea activa sin tocar nada.
3. **Serializar la entrada a `main` con una verificación de comportamiento.** `land`
   encola (lock de dos fases con recuperación ante crashes), mergea con `main` en un
   worktree temporal, **re-verifica los contratos asumidos contra el `main` actual**,
   corre tus tests, y solo avanza `main` con un compare-and-swap atómico. Si cualquier
   cosa falla, `main` queda intacto y el agente recibe un código de salida y un JSON
   que explican exactamente qué chocó — para que pueda reaccionar solo.

El caso que lo resume (y la razón de ser del proyecto): el agente 1 cambia
`price(n): number` a `price(n): { net, tax }` y landea. El agente 2 declaró
`--assumes src/contract.ts#price` y escribió un consumidor del contrato viejo en
**otro archivo**. Git mergearía limpio. Acorde bloquea el segundo `land` con código 3,
muestra ambas firmas, y `main` sigue verde. Corré `bash demo/caso-b.sh` y miralo.

## Instalación

- Node.js ≥ 26 (SQLite, test runner y ejecución de TypeScript son nativos).
- Git.
- Única dependencia: `typescript` (para analizar firmas de símbolos TS/JS).

```bash
git clone <este-repo> && cd acorde && npm install
npm link        # o invocá node src/cli.ts directamente
```

## Uso

```bash
# en tu repo:
acorde init --test-command "npm test"        # config en .git/acorde/acorde.db
# opcional — coordinación entre máquinas a través de tu remote existente:
acorde init --test-command "npm test" --remote origin
# opcional — captura de contratos para lenguajes más allá de TS/JS:
acorde init --test-command "pytest" --capture-cmd 'tu-extractor-de-firmas'
acorde start "agregar descuentos" --touches 'src/precios/**' --assumes 'src/api.ts#cotizar' \
             --agent claude-1 --parent-task <id>   # identidad/linaje opcionales
# → crea rama acorde/<id> + worktree; el agente trabaja ahí
acorde status          # tareas activas, diffs reales, riesgos, linaje de agentes
acorde check           # fuera de alcance, solapamientos, contratos, merge simulado
acorde land            # serializado; corre tests; solo avanza main si todo pasa
acorde land --no-wait  # si está ocupado devuelve 6 en vez de esperar
acorde land --timeout 300  # espera el lock hasta 300s y después devuelve 6
acorde sync            # push/fetch de las notas de auditoría+contexto a tu remote
```

`acorde init` imprime un snippet para pegar en `AGENTS.md` / `CLAUDE.md`, así tus
agentes aprenden el flujo sin que les expliques nada.

## El protocolo para agentes

Los agentes no leen docs — leen códigos de salida y JSON. Todos los comandos aceptan
`--json` (`{ ok, code, ... }`, espejado por el código de salida):

| Código | Significado |
|--------|-------------|
| 0 | OK |
| 1 | Error de uso / entorno (incluye conflicto real de merge en `land`) |
| 2 | Hallazgos de `check` |
| 3 | Contrato roto (un `--assumes` cambió en `main`) |
| 4 | Tests fallaron en `land` |
| 5 | `main` se movió durante `land` (reintentá) |
| 6 | Ocupado: otro `land` tiene el lock, o `sync` perdió la carrera dos veces |

Estas formas son un contrato congelado y versionado — ver
**[docs/protocol.md](docs/protocol.md)**. Esa spec es lo que hace falsable el "diseñado
para agentes": si un campo o código cambia de significado, eso es un breaking change,
no un patch.

**El contexto viaja con los cambios.** Cada merge landeado lleva una git note
(`refs/notes/acorde`) con la intención, los contratos asumidos y sus firmas, la
evidencia de tests y el linaje del agente (`agent_id`, `parent_task_id` — también
estampados como trailers `Acorde-Agent:` / `Acorde-Parent-Task:` en el commit).
`acorde sync` pushea y fetchea esas notas por tu remote existente: otro desarrollador
— u otra máquina corriendo sus propios agentes — ve no solo qué landeó, sino por qué,
bajo qué supuestos y qué agente lo hizo.

## Coordinación por el cable (opt-in)

Con `init --remote <nombre>`, la capa de coordinación misma viaja por tu remote de
git existente — sigue sin haber servidor:

- **Lock de land entre máquinas.** El lease vive en `refs/acorde/land-lock`, se
  adquiere y libera con compare-and-swap del lado del servidor
  (`--force-with-lease`). Dos desarrolladores — o dos máquinas corriendo sus
  propios agentes — serializan sus lands a través del remote mismo. El lease de
  una máquina muerta o dormida expira (TTL, 60s por defecto) y se toma; el holder
  re-verifica su propiedad justo antes del punto de commit, así un zombie que
  despierta nunca puede landear. Con remote, el **main remoto es el punto de
  commit**: el merge se pushea ahí primero con CAS y el main local lo sigue.
- **Registro de tareas.** Cada tarea se espeja en `refs/acorde/tasks/<id>`
  (intención, alcance, estado, linaje de agente, host). `acorde status` muestra en
  qué está trabajando cada otra máquina; `acorde sync` mantiene fluyendo registro
  y notas de auditoría.
- Sin `--remote`, nada cambia: el Acorde de una sola máquina queda exactamente
  igual, byte por byte.

## Contratos más allá de TypeScript (opt-in)

El gate de contratos es pluggable. Las firmas salen del primer capturador que
maneja el archivo:

1. **TS/JS nativo** — basado en el type-checker, como siempre.
2. **`--capture-cmd`** — tu propio comando, para cualquier lenguaje: Acorde le pasa
   por stdin el contenido del archivo en el commit relevante (env: `ACORDE_FILE`,
   `ACORDE_SYMBOL`, `ACORDE_COMMIT`); el stdout recortado es la firma, vacío o exit
   distinto de cero significa "no encontrado". Tu comando, tu modelo de confianza —
   igual que `test_command`.
3. **Plugin de Python** — firmas best-effort de `def`/`class`/asignaciones vía
   tree-sitter; dependencia opcional, inactivo si no está instalada.

El gate duro (`--assumes` → código 3) funciona a través de cualquier capturador;
las *advertencias* de auto-detección siguen siendo solo TS por ahora.

## Por qué una capa sobre git — no un fork, no una plataforma

Git es excelente como base de datos direccionada por contenido, con refs atómicas y un
protocolo de sincronización distribuido. El problema es la **capa de interacción** de
arriba, y esa capa es metadata y protocolo — no formato de almacenamiento. Por eso
Acorde no reemplaza nada: usa ramas, worktrees, merges no-ff, `git notes` y updates
atómicos de refs, y es 100% compatible con GitHub, CI y compañeros usando git normal.
(Jujutsu probó este camino: repensar la capa conceptual, conservar el object store de
git.)

**No-objetivos, permanentes:** sin servidor, sin cuentas, sin nube, sin daemon, sin
fork de git. El punto de coordinación es tu remote de git existente.

## Qué NO detecta Acorde (límites honestos)

- **Conflictos semánticos sin firma de por medio**: cambios de comportamiento interno
  que no alteran la firma del símbolo, efectos en runtime, datos.
- **Los lenguajes no-TS son best-effort**: las firmas de `--capture-cmd` son lo que
  tu comando imprima; el plugin de Python compara encabezados textuales, no tipos.
  Las advertencias de auto-detección de exports cambiados siguen siendo solo TS/JS.
- **Lo que tus tests no cubren**: `land` corre el `test_command` que le diste; sin un
  test que ejercite la integración, no hay garantía.
- **Contratos no declarados**: sin `--assumes` no hay bloqueo duro; la auto-detección
  — símbolos exportados cambiados y, desde v0.5, símbolos que tu código cambiado
  referencia vía sus imports (`reference-changed`) — es solo **advertencia** en
  `check`/`status`. La detección de referencias es TS/JS, a nivel import y solo con
  rutas relativas: sin path aliases de tsconfig, sin `import()` dinámico, sin
  `require()`; los imports de namespace matchean grueso (cualquier export del módulo).
- **Firmas muy inferidas entre archivos**: el análisis arranca del archivo del símbolo;
  retornos sin anotar que dependen de tipos de otros archivos pueden no capturarse con
  precisión. Funciones sobrecargadas: mejor esfuerzo.
- **El modo entre máquinas confía en relojes razonablemente sincronizados**: la
  expiración del lease compara relojes de pared entre máquinas (mantené NTP); la
  re-verificación previa al punto de commit es el respaldo. Las refs del registro
  son de escritor único por convención, y las *advertencias* de contratos entre
  máquinas todavía no están implementadas — el gate duro de contratos sigue
  corriendo en cada land.

Acorde **reduce** la clase de fallos "mergea limpio pero rompe main"; no promete
eliminar todos los conflictos semánticos. Desconfiá de cualquier herramienta que
prometa lo contrario.

## Cómo funciona por dentro

- Estado compartido entre worktrees en SQLite nativo: `<git-common-dir>/acorde/acorde.db`.
- Git siempre vía `execFile` con argumentos en array (nunca strings de shell); la única
  excepción es tu `test_command`, que es tuyo y corre con shell.
- `land` serializa con un lock lógico de dos fases (transacción corta + heartbeat); el
  trabajo largo corre fuera de la transacción. Un lock de un proceso muerto o con
  heartbeat vencido se recupera solo, y los worktrees temporales huérfanos
  (`acorde-land-*`) los limpia el siguiente que toma el lock.
- Tests: `node --test`, con repos Git reales en directorios temporales — incluyendo
  lands concurrentes de verdad y un `kill -9` a mitad de un land.

## Roadmap

- **Auto-detección más rica.** v0.5 sumó el grafo de referencias por imports, así que
  las advertencias de "cambiaste algo que otro usa" disparan sin declarar nada. Lo que
  sigue: llegar más allá de TS/JS y más fino que el nivel import (referencias por uso).
- **Rebase asistido.** Cuando un contrato se rompe (código 3), proponer el camino de
  rebase/actualización en vez de solo reportarlo.
- **Integraciones con harnesses de agentes.** Recetas de primera clase para los
  harnesses que la gente realmente usa.

## Colaborá

Esto es una propuesta, no una verdad revelada. Está abierto justamente porque el
problema es de todos los que estamos construyendo con agentes:

- **Probalo** en tu flujo real con agentes y contá qué bloqueó bien y qué molestó.
- **Issues y PRs bienvenidos.** Ideas donde hay campo para jugar: análisis de símbolos
  para otros lenguajes, auto-detección más rica (grafo de referencias), estrategias de
  rebase asistido cuando un contrato se rompe, integración con harnesses de agentes.
- Antes de un PR: `npm test` (la suite usa repos Git reales y cubre los casos A–D).

## Licencia

[MIT](LICENSE).
