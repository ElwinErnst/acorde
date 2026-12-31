# Contribuir a Acorde

¡Gracias por sumarte! Acorde es una propuesta abierta para destrabar el cuello de
botella que Git/GitHub representan para el desarrollo agéntico. Toda ayuda cuenta:
probarlo con tus agentes, reportar issues, discutir el diseño, mandar PRs.

## Setup

- Node.js ≥ 26 y Git. Nada más: SQLite, el test runner y la ejecución de TypeScript
  son nativos de Node.
- `npm install` (instala `typescript`, la única dependencia).
- `npm test` corre la suite completa (`node --test`). Usa repos Git **reales** en
  directorios temporales — no hay mocks de git.
- `bash demo/caso-b.sh` reproduce el caso insignia de punta a punta.

Gotcha conocido: `tsc --noEmit` hoy falla porque no hay `@types/node` (ver issue #1).
El runtime no se ve afectado; la suite es la verificación.

## Cómo trabajamos

- **Test primero.** Cada cambio de comportamiento entra con un test que falla antes
  del fix y pasa después. Los tests ejercitan la interfaz pública (el CLI con
  `--json`) sobre repos reales; mirá `tests/` para los patrones (helper `acorde()`,
  `makeRepo()`).
- **Git siempre con `execFile` y argumentos en array** — nunca strings de shell. La
  única excepción es el `test_command` del usuario.
- Sintaxis TS "erasable only" (compatible con el stripping nativo de Node): sin
  `enum`, sin `namespace`, sin parameter properties.
- Conventional commits (`feat:`, `fix:`, `test:`, `docs:`...).
- [`docs/protocol.md`](docs/protocol.md) es el contrato de compatibilidad con los
  agentes (códigos de salida, shapes de `--json`, schema de las notes): cambiar su
  significado es una discusión de diseño y un bump de versión, no un detalle.

## PRs

1. Abrí un issue primero si el cambio es de diseño o de contrato.
2. Branch desde `main`, suite verde local (`npm test`), y la demo si tocaste `land`.
3. El CI corre la suite y la demo en cada PR; `main` requiere PR con CI verde.

¿Por dónde empezar? El [issue #1](https://github.com/ElwinErnst/acorde/issues/1)
lista hardening conocido, cada ítem con alcance chico y test claro.
