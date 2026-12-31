# Acorde

Capa local sobre Git que coordina varios agentes de código trabajando en paralelo
(5–10 worktrees sobre el mismo repo) y **serializa la entrada a `main`**.

## El problema

Git compara **líneas**, no **comportamiento**. Dos agentes pueden pasar sus tests por
separado, mergear sin ningún conflicto… y romper `main` igual: uno cambió un contrato
(la firma de una función) que el otro seguía usando con la forma vieja, en otro archivo.

Acorde ataca exactamente eso:

1. **Declarás por adelantado** intención, alcance (`--touches`) y contratos que asumís
   estables (`--assumes file#symbol`); te avisa temprano si te cruzás con otra tarea.
2. **`check`** compara lo declarado con el diff real y simula el merge con las demás
   tareas activas, sin tocar nada.
3. **`land`** encola, mergea con `main` en un worktree temporal, corre los tests y
   avanza `main` con un compare-and-swap atómico (`git update-ref`). Si algo falla,
   `main` queda intacto y te dice qué chocó.

## Requisitos

- Node.js ≥ 26 (SQLite, test runner y ejecución de TypeScript son nativos).
- Git.
- Única dependencia: `typescript` (para analizar firmas de símbolos TS/JS).

## Uso

```bash
npm install            # instala typescript (única dependencia)

# en tu repo:
acorde init --test-command "npm test"        # guarda config en .git/acorde/acorde.db
acorde start "agregar descuentos" --touches 'src/precios/**' --assumes 'src/api.ts#cotizar'
# → crea rama acorde/<id> + worktree; trabajá ahí
acorde status          # tareas activas, diffs reales, riesgos
acorde check           # fuera de alcance, solapamientos, contratos, merge simulado
acorde land            # serializado; corre tests; solo avanza main si todo pasa
acorde land --no-wait  # no espera el turno: si está ocupado devuelve 6
```

Todos los comandos aceptan `--json` (`{ ok, code, ... }`, mismo código de salida).

| Código | Significado |
|--------|-------------|
| 0 | OK |
| 1 | Error de uso / entorno (incluye conflicto real de merge en `land`) |
| 2 | Hallazgos de `check` |
| 3 | Contrato roto (`--assumes` cambió en `main`) |
| 4 | Tests fallaron en `land` |
| 5 | `main` se movió durante `land` (reintentá) |
| 6 | Ocupado: otro `land` tiene el lock (solo con `--no-wait`) |

`land` guarda intención, supuestos y resultado de tests junto al merge commit en
`git notes` (ref `refs/notes/acorde`): `git notes --ref refs/notes/acorde show <merge>`.

## La demo (caso B)

```bash
bash demo/caso-b.sh
```

Dos agentes, archivos distintos, cero conflicto de líneas: el primero cambia la firma
de `price`, el segundo la asumió con `--assumes`. Git mergearía limpio; Acorde bloquea
el segundo `land` con código 3 mostrando ambas firmas, y `main` queda intacto.

## Qué NO detecta Acorde (límites honestos)

- **Conflictos semánticos sin firma de por medio**: cambios de comportamiento interno
  que no alteran la firma del símbolo, efectos en runtime, datos.
- **Otros lenguajes**: el análisis de símbolos es solo TS/JS en v1.
- **Lo que tus tests no cubren**: `land` corre el `test_command` que le diste; sin un
  test que ejercite la integración, no hay garantía.
- **Contratos no declarados**: sin `--assumes` no hay bloqueo duro; la auto-detección
  de símbolos exportados cambiados es solo **advertencia** en `check`/`status`.
- **Firmas muy inferidas entre archivos**: el análisis arranca del archivo del símbolo;
  retornos sin anotar que dependen de tipos de otros archivos pueden no capturarse con
  precisión. Funciones sobrecargadas: mejor esfuerzo.

Acorde **reduce** la clase de fallos "mergea limpio pero rompe main"; no promete
eliminar todos los conflictos semánticos.

## Cómo funciona por dentro

- Estado compartido entre worktrees en SQLite: `<git-common-dir>/acorde/acorde.db`.
- Git siempre vía `execFile` con argumentos en array (nunca strings de shell); la única
  excepción es tu `test_command`, que es tuyo y corre con shell.
- `land` serializa con un lock lógico de dos fases (transacción corta + heartbeat);
  un lock de un proceso muerto o con heartbeat vencido se recupera solo, y los
  worktrees temporales huérfanos (`acorde-land-*`) se limpian al inicio de cada `land`.
