#!/usr/bin/env bash
# Instalador do agente WinThor sob demanda no servidor Linux da Kem.
#   sudo bash instalar.sh            (de dentro da pasta sync-agent extraida)
# ou, mais facil, o pacote unico gerado por deploy/empacotar.sh:
#   sudo bash instalar-agente-winthor.sh
#
# Faz tudo e pode ser rodado de novo (atualizacao): confere systemd/relogio/rede, baixa um
# Node.js 20 portatil so do agente (em /opt/wms-sync-agent/node, sem apt: funciona ate em
# Ubuntu 18.04, cuja glibc 2.27 nao roda o Node 20 oficial), cria o usuario de sistema, copia
# o agente, instala dependencias, pergunta as credenciais (so na 1a vez; gravadas em .env com
# permissao 600, nunca mostradas), testa Oracle e Turso e liga o servico systemd.
set -euo pipefail

DESTINO=/opt/wms-sync-agent
USUARIO=wms-agente
SERVICO=wms-sync-agent
ORIGEM="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_VERSAO=v20.19.5
NODE_DIR="$DESTINO/node"
# relogio do servidor x relogio do WMS: pedido expira em 2 min, sinal de vida vale 3 min
RELOGIO_MAX_S=60

passo() { printf '\n==> %s\n' "$*"; }
ok() { printf '    [ok] %s\n' "$*"; }
aviso() { printf '    [atencao] %s\n' "$*"; }
falha() {
  printf '\n    [ERRO] %s\n' "$*" >&2
  exit 1
}
sim() {
  local r
  read -r -p "    $1 [s/N] " r
  [[ $r =~ ^[sS] ]]
}
# roda como o usuario do agente, com o Node portatil no PATH
como_agente() { runuser -u "$USUARIO" -- env PATH="$NODE_DIR/bin:/usr/bin:/bin" HOME="$DESTINO" TZ=America/Sao_Paulo "$@"; }

# diferenca (s) entre o relogio deste servidor e a hora de um servidor HTTPS (cabecalho Date)
desvio_relogio() {
  local data
  data=$(curl -sI --max-time 5 https://www.google.com 2>/dev/null | tr -d '\r' | awk -F': ' 'tolower($1)=="date" { print $2 }')
  [[ -n $data ]] || return 1
  echo $(($(date -u +%s) - $(date -u -d "$data" +%s)))
}

# valor de uma variavel do .env (sem aspas)
valor_env() {
  local linha
  linha=$(grep -E "^$1=" "$DESTINO/.env" | tail -n 1 || true)
  linha=${linha#*=}
  linha=${linha%\"}
  linha=${linha#\"}
  linha=${linha%\'}
  linha=${linha#\'}
  linha=${linha%\`}
  linha=${linha#\`}
  printf '%s' "$linha"
}

# grava o valor entre aspas que o dotenv le literalmente: simples, ou crase se o valor tiver
# aspas simples (dotenv nao tem escape dentro de aspas)
linha_env() {
  local nome=$1 valor=$2
  if [[ $valor != *"'"* ]]; then
    printf "%s='%s'\n" "$nome" "$valor"
  elif [[ $valor != *'`'* ]]; then
    printf '%s=`%s`\n' "$nome" "$valor"
  else
    falha "$nome tem aspas simples e crase ao mesmo tempo: grave o .env a mao (sudo nano $DESTINO/.env)"
  fi
}

ler() { # ler VAR "pergunta" [padrao] [secreto]
  local __var=$1 pergunta=$2 padrao=${3:-} secreto=${4:-} r=''
  while [[ -z $r ]]; do
    if [[ -n $secreto ]]; then
      read -r -s -p "    $pergunta: " r
      echo
    else
      read -r -p "    $pergunta${padrao:+ [$padrao]}: " r
      r=${r:-$padrao}
    fi
  done
  printf -v "$__var" '%s' "$r"
}

echo "Instalador do agente WinThor sob demanda (WMS Kem)"
echo "Origem: $ORIGEM  ->  Destino: $DESTINO"

# ---------------------------------------------------------------------------------------------
passo "1/8 Conferindo o servidor e o relogio"
[[ $EUID -eq 0 ]] || falha "rode como root: sudo bash $0"
[[ -f $ORIGEM/package.json && -f $ORIGEM/src/sob-demanda.ts ]] || falha "pasta do agente incompleta em $ORIGEM"
command -v systemctl >/dev/null || falha "systemd nao encontrado (o agente roda como servico systemd)"
command -v runuser >/dev/null || falha "comando runuser nao encontrado (pacote util-linux)"
ok "root, systemd"
if [[ -r /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  ok "sistema: ${PRETTY_NAME:-desconhecido}"
fi
if desvio=$(desvio_relogio); then
  if ((${desvio#-} > RELOGIO_MAX_S)); then
    aviso "relogio deste servidor esta ${desvio}s fora da hora certa (limite ${RELOGIO_MAX_S}s): as buscas do WMS expirariam"
    if command -v timedatectl >/dev/null && sim "Ligar a sincronizacao automatica do relogio (timedatectl set-ntp true)?"; then
      timedatectl set-ntp true || true
      echo "    aguardando o relogio sincronizar (ate 60 s)..."
      for _ in $(seq 1 12); do
        sleep 5
        desvio=$(desvio_relogio || echo 9999)
        ((${desvio#-} <= RELOGIO_MAX_S)) && break
      done
    fi
    ((${desvio#-} <= RELOGIO_MAX_S)) ||
      falha "relogio continua ${desvio}s fora. Acerte a hora do servidor (ex.: timedatectl set-ntp true) e rode de novo"
  fi
  ok "relogio certo (diferenca ${desvio}s)"
else
  aviso "nao consegui conferir o relogio pela internet; confira se a hora do servidor esta certa (comando: date)"
fi
if command -v timedatectl >/dev/null && ! timedatectl status 2>/dev/null | grep -qiE 'synchronized: yes'; then
  aviso "sincronizacao automatica do relogio (NTP) desligada: com o tempo a hora desvia. Recomendado: sudo timedatectl set-ntp true"
fi

# ---------------------------------------------------------------------------------------------
passo "2/8 Node.js $NODE_VERSAO portatil (so do agente, sem apt)"
[[ $(uname -m) == x86_64 ]] || falha "processador $(uname -m) nao suportado por este instalador (so x86_64)"
glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{ print $2 }' || true)
glibc=${glibc:-0}
# WMS_NODE_GLIBC217=1 forca o build de glibc antiga (so pra teste do instalador)
if [[ ${WMS_NODE_GLIBC217:-} != 1 && $(printf '%s\n' "$glibc" 2.28 | sort -V | head -n 1) == 2.28 ]]; then
  NODE_BASE="https://nodejs.org/dist/$NODE_VERSAO"
  NODE_ARQ="node-$NODE_VERSAO-linux-x64.tar.xz"
else
  # glibc < 2.28 (ex.: Ubuntu 18.04): build do proprio projeto Node.js para glibc antiga
  NODE_BASE="https://unofficial-builds.nodejs.org/download/release/$NODE_VERSAO"
  NODE_ARQ="node-$NODE_VERSAO-linux-x64-glibc-217.tar.xz"
fi
if [[ -x $NODE_DIR/bin/node && $("$NODE_DIR/bin/node" -v 2>/dev/null) == "$NODE_VERSAO" ]]; then
  ok "ja instalado em $NODE_DIR"
else
  echo "    glibc $glibc: baixando $NODE_ARQ"
  tmp_node=$(mktemp -d)
  curl -fsSL "$NODE_BASE/$NODE_ARQ" -o "$tmp_node/$NODE_ARQ" || falha "nao baixou $NODE_BASE/$NODE_ARQ"
  curl -fsSL "$NODE_BASE/SHASUMS256.txt" -o "$tmp_node/SHASUMS256.txt" || falha "nao baixou a lista de verificacao do Node"
  (cd "$tmp_node" && grep " $NODE_ARQ\$" SHASUMS256.txt | sha256sum -c --status) || falha "arquivo do Node corrompido (sha256 nao confere)"
  rm -rf "$NODE_DIR"
  mkdir -p "$NODE_DIR"
  tar -xJf "$tmp_node/$NODE_ARQ" -C "$NODE_DIR" --strip-components=1
  rm -rf "$tmp_node"
fi
"$NODE_DIR/bin/node" -e 'process.exit(0)' || falha "o Node baixado nao roda neste servidor"
ok "node $("$NODE_DIR/bin/node" -v), npm $(PATH="$NODE_DIR/bin:$PATH" npm -v)"

# ---------------------------------------------------------------------------------------------
passo "3/8 Usuario de sistema $USUARIO"
if id "$USUARIO" >/dev/null 2>&1; then
  ok "ja existe"
else
  nologin=$(command -v nologin || echo /usr/sbin/nologin)
  useradd --system --home-dir "$DESTINO" --no-create-home --shell "$nologin" "$USUARIO"
  ok "criado"
fi

# ---------------------------------------------------------------------------------------------
passo "4/8 Copiando o agente para $DESTINO"
if systemctl is-active --quiet "$SERVICO" 2>/dev/null; then
  systemctl stop "$SERVICO"
  ok "servico parado para atualizar"
fi
mkdir -p "$DESTINO/dados"
if [[ $ORIGEM != "$DESTINO" ]]; then
  # remove o codigo antigo (src, migrations...) e mantem .env, dados/, node_modules e o Node portatil
  find "$DESTINO" -mindepth 1 -maxdepth 1 ! -name .env ! -name dados ! -name node_modules ! -name .npm ! -name node -exec rm -rf {} +
  (cd "$ORIGEM" && tar --exclude=./node_modules --exclude=./dados --exclude=./.env -cf - .) | (cd "$DESTINO" && tar -xf -)
fi
chown -R "$USUARIO:$USUARIO" "$DESTINO"
ok "arquivos copiados"

# ---------------------------------------------------------------------------------------------
passo "5/8 Instalando dependencias (npm ci)"
(cd "$DESTINO" && como_agente npm ci --no-audit --no-fund --loglevel=error)
ok "dependencias instaladas"

# ---------------------------------------------------------------------------------------------
passo "6/8 Credenciais (.env)"
if [[ -f $DESTINO/.env ]] && sim ".env ja existe. Manter as credenciais atuais?"; then
  ok "mantido"
else
  echo "    Digite os dados (senha e token nao aparecem na tela e nao vao pro log)."
  ler DB_USER "Usuario Oracle do WinThor" "KEMREAD"
  ler DB_SENHA "Senha do usuario $DB_USER" "" secreto
  ler DB_CS "Connect string (host:porta/servico)"
  [[ $DB_CS =~ ^[^[:space:]/:]+:[0-9]+/[^[:space:]]+$ ]] || falha "connect string fora do formato host:porta/servico"
  ler FILIAL "Filial do WinThor" "1"
  ler TURSO_URL "TURSO_DATABASE_URL (libsql://..., o mesmo do Render)"
  [[ $TURSO_URL == libsql://* || $TURSO_URL == https://* ]] || falha "TURSO_DATABASE_URL deve comecar com libsql:// ou https://"
  ler TURSO_TOKEN "TURSO_AUTH_TOKEN (o mesmo do Render)" "" secreto
  (
    umask 077
    {
      echo "# Agente WinThor sob demanda: gerado por deploy/instalar.sh em $(date '+%Y-%m-%d %H:%M')"
      echo "SYNC_MODE=oracle"
      linha_env WINTHOR_DB_USER "$DB_USER"
      linha_env WINTHOR_DB_PASSWORD "$DB_SENHA"
      linha_env WINTHOR_DB_CONNECT_STRING "$DB_CS"
      linha_env WINTHOR_FILIAL "$FILIAL"
      echo "ORACLE_CALL_TIMEOUT_MS=30000"
      echo "SYNC_PEDIDOS_INTERVALO_SEGUNDOS=5"
      linha_env TURSO_DATABASE_URL "$TURSO_URL"
      linha_env TURSO_AUTH_TOKEN "$TURSO_TOKEN"
      echo "SYNC_PERMITIR_REMOTO=1"
    } >"$DESTINO/.env"
  )
  unset DB_SENHA TURSO_TOKEN
  ok ".env gravado"
fi
chown "$USUARIO:$USUARIO" "$DESTINO/.env"
chmod 600 "$DESTINO/.env"

# ---------------------------------------------------------------------------------------------
passo "7/8 Testando rede, Oracle e Turso"
ip_publico=$(curl -s --max-time 5 https://ifconfig.me || true)
[[ -n $ip_publico ]] && ok "IP publico deste servidor: $ip_publico (tem que ser o IP liberado pela TOTVS)"
cs=$(valor_env WINTHOR_DB_CONNECT_STRING)
host=${cs%%:*}
porta=${cs#*:}
porta=${porta%%/*}
if timeout 5 bash -c "</dev/tcp/$host/$porta" 2>/dev/null; then
  ok "porta do Oracle aberta ($host:$porta)"
else
  falha "sem acesso ao Oracle em $host:$porta. IP deste servidor ($ip_publico) liberado pela TOTVS?"
fi
echo "    Consultando 1 linha de cada tabela no WinThor (nao grava nada)..."
(cd "$DESTINO" && como_agente npm run -s testar:conexao) ||
  falha "teste do Oracle falhou (usuario/senha/servico?). Corrija com: sudo nano $DESTINO/.env e rode de novo"
ok "Oracle respondeu"
(cd "$DESTINO" && como_agente npm run -s status >/dev/null) ||
  falha "Turso nao respondeu ou sem as tabelas (URL/token? migrations 001/002 aplicadas?)"
ok "Turso respondeu, tabelas do espelho existem"

# ---------------------------------------------------------------------------------------------
passo "8/8 Servico systemd $SERVICO"
cp "$DESTINO/deploy/$SERVICO.service" "/etc/systemd/system/$SERVICO.service"
systemctl daemon-reload
systemctl enable --now "$SERVICO" >/dev/null 2>&1
sleep 8
systemctl is-active --quiet "$SERVICO" || {
  journalctl -u "$SERVICO" -n 30 --no-pager
  falha "servico nao ficou ativo (log acima)"
}
journalctl -u "$SERVICO" -n 5 --no-pager -o cat
ok "servico ativo e liga sozinho com o servidor"

cat <<FIM

Pronto. No WMS, tela de Importacao: o botao "Buscar no WinThor" ja deve estar habilitado
(recarregue a pagina). A 1a busca do dia faz a carga completa (alguns segundos).

Comandos uteis:
  journalctl -u $SERVICO -f          acompanhar o log
  systemctl restart $SERVICO         reiniciar
  systemctl status $SERVICO          situacao
  sudo nano $DESTINO/.env            trocar credenciais (depois: restart)
Atualizar o agente: rode este instalador de novo (mantem o .env).
FIM
