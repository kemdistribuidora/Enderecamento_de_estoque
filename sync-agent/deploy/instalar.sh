#!/usr/bin/env bash
# Instalador do agente WinThor sob demanda no servidor Linux da Kem.
#   sudo bash instalar.sh            (de dentro da pasta sync-agent extraida)
# ou, mais facil, o pacote unico gerado por deploy/empacotar.sh:
#   sudo bash instalar-agente-winthor.sh
#
# Faz tudo e pode ser rodado de novo (atualizacao): confere Node/systemd/rede, cria o usuario
# de sistema, copia o agente pra /opt/wms-sync-agent, instala dependencias, pergunta as
# credenciais (so na 1a vez; gravadas em .env com permissao 600, nunca mostradas), testa
# Oracle e Turso e liga o servico systemd.
set -euo pipefail

DESTINO=/opt/wms-sync-agent
USUARIO=wms-agente
SERVICO=wms-sync-agent
ORIGEM="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_MIN=20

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
como_agente() { runuser -u "$USUARIO" -- "$@"; }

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
passo "1/8 Conferindo o servidor"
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
if command -v timedatectl >/dev/null; then
  if timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q yes; then
    ok "relogio sincronizado"
  else
    aviso "relogio nao esta sincronizando (NTP). Recomendado: timedatectl set-ntp true"
  fi
fi

# ---------------------------------------------------------------------------------------------
passo "2/8 Node.js $NODE_MIN ou mais novo"
versao_node() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if ! command -v node >/dev/null || (($(versao_node) < NODE_MIN)); then
  aviso "Node.js $NODE_MIN+ nao encontrado (atual: $(node -v 2>/dev/null || echo nenhum))"
  if command -v apt-get >/dev/null; then
    gerenciador=apt
    url=https://deb.nodesource.com/setup_20.x
  elif command -v dnf >/dev/null || command -v yum >/dev/null; then
    gerenciador=rpm
    url=https://rpm.nodesource.com/setup_20.x
  else
    falha "instale o Node.js 20 manualmente (https://nodejs.org) e rode de novo"
  fi
  sim "Instalar Node.js 20 pelo repositorio oficial NodeSource ($url)?" || falha "instale o Node.js 20 e rode de novo"
  curl -fsSL "$url" | bash -
  if [[ $gerenciador == apt ]]; then apt-get install -y nodejs; else (dnf install -y nodejs || yum install -y nodejs); fi
  (($(versao_node) >= NODE_MIN)) || falha "Node.js continua abaixo da versao $NODE_MIN"
fi
ok "node $(node -v), npm $(npm -v)"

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
  # remove o codigo antigo (src, migrations...) e mantem .env, dados/ e node_modules
  find "$DESTINO" -mindepth 1 -maxdepth 1 ! -name .env ! -name dados ! -name node_modules ! -name .npm -exec rm -rf {} +
  (cd "$ORIGEM" && tar --exclude=./node_modules --exclude=./dados --exclude=./.env -cf - .) | (cd "$DESTINO" && tar -xf -)
fi
chown -R "$USUARIO:$USUARIO" "$DESTINO"
ok "arquivos copiados"

# ---------------------------------------------------------------------------------------------
passo "5/8 Instalando dependencias (npm ci)"
(cd "$DESTINO" && como_agente env HOME="$DESTINO" npm ci --no-audit --no-fund --loglevel=error)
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
(cd "$DESTINO" && como_agente env HOME="$DESTINO" TZ=America/Sao_Paulo npm run -s testar:conexao) ||
  falha "teste do Oracle falhou (usuario/senha/servico?). Corrija com: sudo nano $DESTINO/.env e rode de novo"
ok "Oracle respondeu"
(cd "$DESTINO" && como_agente env HOME="$DESTINO" npm run -s status >/dev/null) ||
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
