#!/usr/bin/env bash
# Gera o instalador unico do agente (1 arquivo .sh com o agente dentro) pra levar ao servidor:
#   bash sync-agent/deploy/empacotar.sh [arquivo-de-saida]
# Padrao: ../instalar-agente-winthor.sh (fora do repositorio). No servidor:
#   sudo bash instalar-agente-winthor.sh
# Entra so o que esta no git (mais arquivos novos nao ignorados): nunca .env, dados/ ou
# node_modules.
set -euo pipefail

RAIZ_REPO="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
SAIDA="${1:-$RAIZ_REPO/../instalar-agente-winthor.sh}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/wms-sync-agent"
(
  cd "$RAIZ_REPO/sync-agent"
  git ls-files --cached --others --exclude-standard . | while IFS= read -r f; do
    [[ -f $f ]] || continue
    case $f in .env | dados/* | node_modules/*) continue ;; esac
    mkdir -p "$TMP/wms-sync-agent/$(dirname "$f")"
    cp "$f" "$TMP/wms-sync-agent/$f"
  done
)
# scripts de shell com fim de linha Linux, qualquer que seja o checkout
find "$TMP/wms-sync-agent/deploy" -type f -exec sed -i 's/\r$//' {} +

versao="$(git -C "$RAIZ_REPO" rev-parse --short HEAD)$(git -C "$RAIZ_REPO" diff --quiet -- sync-agent || echo '+alteracoes')"
{
  cat <<'CABECALHO'
#!/usr/bin/env bash
# Instalador do agente WinThor sob demanda (WMS Kem). Uso: sudo bash instalar-agente-winthor.sh
# Contem a pasta sync-agent compactada no fim deste arquivo; extrai numa pasta temporaria e
# roda deploy/instalar.sh.
set -euo pipefail
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
LINHA="$(awk '/^__PACOTE__$/ { print NR + 1; exit }' "$0")"
tail -n +"$LINHA" "$0" | base64 -d | tar -xz -C "$TMP"
CABECALHO
  echo "echo \"Pacote: $versao, gerado em $(date '+%Y-%m-%d %H:%M')\""
  cat <<'CABECALHO'
bash "$TMP/wms-sync-agent/deploy/instalar.sh" "$@"
exit 0
__PACOTE__
CABECALHO
  tar -czf - -C "$TMP" wms-sync-agent | base64
} >"$SAIDA"
sed -i 's/\r$//' "$SAIDA" 2>/dev/null || true
echo "Gerado: $SAIDA ($(du -h "$SAIDA" | cut -f1), versao $versao)"
