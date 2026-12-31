#!/usr/bin/env bash
# Demo reproducible del caso B: dos agentes, cero conflicto de líneas,
# contrato roto → Acorde bloquea el segundo land con código 3 y main queda intacto.
set -euo pipefail

ACORDE_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
acorde() { node "$ACORDE_ROOT/src/cli.ts" "$@"; }
jsonget() { node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d)[process.argv[1]]))' "$1"; }

DIR="$(mktemp -d)"
trap 'rm -rf "$DIR"' EXIT
echo "── repo de juguete en $DIR"
cd "$DIR"
git init -qb main
git config user.email demo@acorde.local
git config user.name "Acorde Demo"
mkdir src
cat > src/contract.ts <<'EOF'
export function price(n: number): number {
  return n * 1.21;
}
EOF
git add . && git commit -qm "init: price devuelve number"

echo "── acorde init"
acorde init --test-command true >/dev/null

echo "── agente 1: va a CAMBIAR el contrato"
T1_WT="$(acorde start "cambiar price a desglose" --touches 'src/contract.ts' --json | jsonget worktree_path)"

echo "── agente 2: ASUME el contrato viejo (--assumes src/contract.ts#price)"
T2_WT="$(acorde start "usar price en reporte" --touches 'src/consumer.ts' --assumes 'src/contract.ts#price' --json | jsonget worktree_path)"

echo "── agente 1 cambia la firma y landea"
cat > "$T1_WT/src/contract.ts" <<'EOF'
export function price(n: number): { net: number; tax: number } {
  return { net: n, tax: n * 0.21 };
}
EOF
git -C "$T1_WT" commit -qam "feat: price devuelve desglose"
(cd "$T1_WT" && acorde land >/dev/null)
echo "   land 1: OK — main avanzó"

echo "── agente 2 usa el contrato VIEJO en OTRO archivo (Git mergearía limpio)"
cat > "$T2_WT/src/consumer.ts" <<'EOF'
import { price } from "./contract.ts";
export const total: number = price(100) + 1;
EOF
git -C "$T2_WT" add . && git -C "$T2_WT" commit -qm "feat: consumer suma price como number"

MAIN_BEFORE="$(git rev-parse main)"
echo "── agente 2 intenta landear…"
set +e
OUT="$(cd "$T2_WT" && acorde land --json)"
CODE=$?
set -e

if [ "$CODE" -ne 3 ]; then
  echo "✗ se esperaba código 3 (contrato roto) y se obtuvo $CODE" >&2
  echo "$OUT" >&2
  exit 1
fi
echo "   land 2: BLOQUEADO con código 3 (contrato roto)"
echo "   firma al arrancar: $(echo "$OUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).broken_contracts[0].signature_at_start))')"
echo "   firma en main:     $(echo "$OUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).broken_contracts[0].signature_now))')"

MAIN_AFTER="$(git rev-parse main)"
if [ "$MAIN_BEFORE" != "$MAIN_AFTER" ]; then
  echo "✗ main se movió y no debía" >&2
  exit 1
fi
echo "── main quedó intacto:"
git log --oneline main | sed 's/^/   /'
echo
echo "✓ caso B demostrado: Git hubiera mergeado limpio; Acorde lo frenó antes de romper main."
