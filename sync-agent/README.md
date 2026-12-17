# Agente de sincronização WinThor → WMS

Lê dados do WinThor (Oracle 19c, usuário `KEMREAD`, somente leitura) e grava em **tabelas espelho próprias** (`winthor_*`) no banco do WMS (Turso). Roda **separado do app**, numa máquina com IP liberado pela TOTVS (PC na Kem ou VPS com IP fixo). Vercel e Render não têm IP fixo, por isso não rodam o agente.

Fonte de verdade da integração: [`docs/INTEGRACAO_WINTHOR.md`](../docs/INTEGRACAO_WINTHOR.md).

> Situação atual: **Fases 0 e 1** (estoque e produtos). O IP ainda não foi liberado: tudo roda com a **fonte mock** e um **SQLite local**. Nada aqui toca no Turso de produção nem no deploy. Cargas, pedidos e itens entram na Fase 2.

## O que o agente garante

| Regra | Como é garantida |
|---|---|
| Nunca escreve no WinThor | `KEMREAD` já é read-only. No agente: todo SQL passa por `garantirSomenteLeitura` (só `SELECT`/`WITH`, bloqueia `FOR UPDATE`, DML, DDL, PL/SQL e `CURRENT_SCHEMA`). Cada etapa roda em `SET TRANSACTION READ ONLY` e o agente nunca chama `commit`. |
| Protege o ERP | Consultas filtradas pela filial, com bind variables, paginadas (keyset, 500 linhas) e com `callTimeout` (`ORACLE_CALL_TIMEOUT_MS`). Uma conexão só, mantida entre ciclos e fechada fora do `SYNC_HORARIO`. Sessão identificada: `MODULE = WMS-KEM-SYNC`, `ACTION = sync-estoque`/`sync-produtos`. |
| Não mexe no saldo das posições do WMS | Só grava em `winthor_*` e `sync_*` (`exigirTabelaDoAgente`). `estoque_posicoes`, `movimentacoes`, `produtos` e `estoque_erp_saldo` nunca são tocadas. |
| Não grava em produção sem querer | Destino padrão = arquivo local. Destino remoto (`libsql://`, `https://`) só com `SYNC_PERMITIR_REMOTO=1`. |
| Não afeta o app online | Pasta separada com `package.json` próprio, fora de `backend/` e `frontend/`. A migration não está no `schema.sql` do backend (que roda em todo boot). |
| Checkpoint só avança no sucesso | Cada página (upserts + checkpoint) grava numa transação só. Etapa com erro não marca carga completa nem passa do que foi gravado. |
| Uma instância por vez | Lock em `dados/agente.lock` com o PID. Lock de processo morto é tomado. |
| Sem credencial no código | Tudo vem do `sync-agent/.env` (no `.gitignore`). Senha e connection string nunca aparecem no log (só `host:***`). |

## Estrutura

```
sync-agent/
  .env.example              variáveis (copiar para .env)
  migrations/001_espelho_winthor.sql   espelho + controle + view de conciliação
  mock/pcest.json, pcprodut.json       dados de exemplo (formato da consulta Oracle)
  src/
    config.ts               lê .env, valida, trava de destino remoto, agenda do ciclo
    entidades.ts            coluna WinThor → coluna espelho, colunas calculadas
    oracle/consultas.ts     TODOS os SELECT
    oracle/somente-leitura.ts   trava de SQL
    fonte/tipos.ts          interface FonteDados
    fonte/oracle.ts         node-oracledb modo thin
    fonte/mock.ts           mesma ordem/paginação/filtro da consulta real, em JS
    destino/turso.ts        upsert por hash, checkpoints, histórico de execuções
    destino/migracoes.ts    aplica migrations/*.sql
    util/datas.ts           Oracle → ISO 8601 (-03:00), DATA + HORA/MINUTO, margem
    util/encoding.ts        corrige 'VIAMÃƒO' → 'VIAMÃO' (só quando detecta o padrão)
    util/lock.ts            instância única
    sync.ts                 ciclo: etapas devidas → páginas → grava
    index.ts                CLI
  scripts/testar-sync.ts    testes (SQLite temporário + mock)
../queries/validacoes.sql   pendências para rodar no SQL Developer
```

## O que é sincronizado (Fase 1)

| Etapa | WinThor | Espelho | Incremental por | Frequência |
|---|---|---|---|---|
| estoque | `PCEST` (filial 1) | `winthor_estoque` | `DTHORAULTALTDISP` | todo ciclo |
| produtos | `PCPRODUT` | `winthor_produtos` | `DTULTALTER` ou `DTCADASTRO` | de hora em hora |

- **Ciclo**: a cada `SYNC_INTERVALO_SEGUNDOS` (60 s); na janela de onda (`17:30` a `20:30`) a cada `SYNC_INTERVALO_ONDA_SEGUNDOS` (30 s). Ordem fixa: estoque → produtos. Fora do `SYNC_HORARIO` (padrão `06:00-21:00`) não consulta nada.
- **Incremental**: lê só linhas com data de alteração ≥ checkpoint - `SYNC_MARGEM_CHECKPOINT_MINUTOS` (5 min, contra commit atrasado). Reler a margem não grava nada (hash igual).
- **Carga completa**: na 1ª execução, no **primeiro ciclo de cada dia** (reconciliação diária) e com `--completa`. Pega também linha com data de alteração NULL e alteração com data mais antiga que a margem. Se cair no meio, é refeita do zero no próximo ciclo (volume pequeno).
- **Disponível calculado**: `qt_disponivel_calc = QTESTGER - QTRESERV - QTBLOQUEADA - QTPENDENTE` (produto 3: `278,1417 - 23,099 = 255,0427`). A validar com a tela do WinThor (pendência 1).
- **Produtos**: `peso_variavel` = 1 se `PESOVARIAVEL = 'S'` (única fonte confiável de peso variável); `ativo` = 0 se `DTEXCLUSAO` preenchida.
- Datas gravadas em ISO 8601 com `-03:00`. Quantidades `REAL` (até 4 casas no WinThor).

## Conciliação

O espelho nunca sobrescreve o saldo das posições. A view compara:

```sql
SELECT * FROM vw_conciliacao_estoque WHERE diferenca <> 0 ORDER BY ABS(diferenca) DESC;
```

`diferenca = qt_est_ger - soma de estoque_posicoes`. A fórmula completa da seção 4.2 (+ faturado em cargas não expedidas) entra na Fase 5. A view só funciona num banco que também tenha as tabelas do WMS (Turso, ou cópia local do `backend/data.sqlite`).

## Rodar em modo mock (hoje)

```bash
cd sync-agent
npm install
cp .env.example .env        # opcional: sem .env já roda mock + SQLite local
npm run migrate             # cria tabelas em sync-agent/dados/espelho-local.sqlite
npm run sync:once           # um ciclo (1ª vez = carga completa)
npm run sync:once -- --completa             # força carga completa
npm run sync:once -- --forcar --etapa=produtos   # ignora o intervalo de 60 min
npm run sync:loop           # loop (Ctrl+C termina a página atual e sai)
npm run status              # checkpoints, erros, linhas, últimas execuções
npm test                    # 124 verificações
npm run typecheck
```

Mock: produtos 3, 330, 1184, 1714, 1715, 2110 e 4156 com os dados do doc. **5 e 8 são fictícios** (o 5 testa a correção de encoding, o 8 testa produto sem `DTULTALTER`), 9001 é um produto excluído de teste.

Simular queda do Oracle: `MOCK_FALHAR_NA_PAGINA=2 SYNC_PAGINA=2 npm run sync:once -- --completa`. Rodar de novo sem a variável refaz a completa sem duplicar.

`npm install` pode avisar sobre scripts de instalação bloqueados (`oracledb`, `esbuild`). Pode ignorar: o modo thin não usa binário nativo.

## Rodar contra o Oracle (quando a TOTVS liberar o IP)

1. Rodar `queries/validacoes.sql` no SQL Developer e anotar os resultados (pendências 1, 3, 4, 5).
2. Preencher no `.env`: `SYNC_MODE=oracle`, `WINTHOR_DB_USER`, `WINTHOR_DB_PASSWORD`, `WINTHOR_DB_CONNECT_STRING`. Destino continua local.
3. `npm run testar:conexao`: conecta, lê **1 linha** de cada consulta (completa e incremental) e mostra amostras de texto com acento (pendência 6: se vier `VIAMÃƒO`, o agente corrige). Erro `ORA-00904` = coluna com nome errado. Não grava nada.
4. `npm run sync:once`, conferir `npm run status`: esperado 1094 produtos, 697 com `qt_est_ger > 0` na filial 1 (10/12/2026), e o disponível do produto 3 igual à tela do WinThor.
5. **Conferir contra a D860** (antes de o WMS trocar o CSV pelo espelho): exportar a D860 completa (sem filtro), rodar `npm run sync:once` logo em seguida e `npm run comparar:d860 -- caminho/arquivo.csv`. Compara nome, EAN, qt/cx, filial, saldo e unidade, produto a produto. Esperado: 0 diferenças (saldo diferente pode ser só o tempo entre o export e o ciclo).
6. Pedir ao DBA/TOTVS para conferir a sessão `MODULE = 'WMS-KEM-SYNC'` se quiserem.
7. Só depois de aprovado: `migrate` no Turso e apontar `TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN` com `SYNC_PERMITIR_REMOTO=1`.

## Produção: sob demanda (`npm run sob-demanda`)

O WMS (Render) não alcança o Oracle (só IP liberado pela TOTVS). Em produção o agente **não fica consultando o Oracle**: ele espera pedido.

1. Operador clica **Buscar no WinThor** na tela de importação: o backend grava um pedido em `sync_pedidos`.
2. O agente olha a fila no Turso a cada `SYNC_PEDIDOS_INTERVALO_SEGUNDOS` (padrão 5 s, 1 SELECT mínimo, sem tocar no Oracle).
3. Achou pedido: conecta no Oracle, roda 1 ciclo (estoque + produtos incremental; completa na 1ª busca do dia), fecha a conexão e marca o pedido `ok`/`erro`. Vários cliques juntos = 1 consulta só.
4. A tela acompanha o pedido e, com `ok`, abre a prévia. Confirmar grava como no CSV.

Sinal de vida em `sync_agente` a cada 60 s: sem sinal há 3 min, a tela mostra "agente fora do ar, use o CSV". Pedido não atendido em 2 min expira (agente não consulta o Oracle por ele depois). `SYNC_HORARIO` não vale aqui (sem pedido não há consulta). Tabelas: migration `002_pedidos_sob_demanda.sql`.

`sync:loop` continua existindo para teste local, não é usado em produção.

### Instalar no servidor Linux da Kem

**Instalador automático (recomendado).** No PC de desenvolvimento (Git Bash), gere o pacote único:

```bash
bash sync-agent/deploy/empacotar.sh      # gera ../instalar-agente-winthor.sh (~80 KB, sem .env)
```

Copie esse arquivo para o servidor (WinSCP, scp ou pendrive) e rode:

```bash
sudo bash instalar-agente-winthor.sh
```

Ele confere systemd e o relógio (oferece ligar a sincronização automática se a hora estiver errada: buscas expiram com relógio fora), baixa um Node.js 20 portátil só do agente em `/opt/wms-sync-agent/node` (sem apt; em glibc antiga, como Ubuntu 18.04, usa o build do Node para glibc 2.17), cria o usuário `wms-agente`, copia o agente para `/opt/wms-sync-agent`, roda `npm ci`, pergunta as credenciais (senha e token não aparecem na tela; gravadas em `.env` com permissão 600), mostra o IP público, testa a porta do Oracle, faz 1 leitura de cada consulta no WinThor, confere o Turso e liga o serviço `wms-sync-agent` (sobe sozinho com o servidor, horário de Brasília). Rodar de novo = atualizar (mantém o `.env` se você quiser). Lógica em `deploy/instalar.sh`.

Testado em Linux (Ubuntu, Node 20 oficial e build glibc 2.17): `npm ci`, tsx e conexão com o Oracle. Binários nativos do agente exigem no máximo glibc 2.18 (11/12/2026).

**Manual (se preferir):**

```bash
useradd --system --home-dir /opt/wms-sync-agent --no-create-home --shell /usr/sbin/nologin wms-agente
mkdir -p /opt/wms-sync-agent/dados
# copiar a pasta sync-agent do repositório para /opt/wms-sync-agent (sem node_modules, sem dados/, sem .env)
chown -R wms-agente:wms-agente /opt/wms-sync-agent
cd /opt/wms-sync-agent && runuser -u wms-agente -- env HOME=/opt/wms-sync-agent npm ci
nano .env && chown wms-agente:wms-agente .env && chmod 600 .env     # preencher (ver abaixo)
runuser -u wms-agente -- npm run testar:conexao                     # 1 linha de cada consulta, não grava
cp deploy/wms-sync-agent.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now wms-sync-agent
journalctl -u wms-sync-agent -f                                      # log
```

`.env` de produção: `SYNC_MODE=oracle`, `WINTHOR_DB_USER`, `WINTHOR_DB_PASSWORD`, `WINTHOR_DB_CONNECT_STRING`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` (mesmo banco do Render) e `SYNC_PERMITIR_REMOTO=1`. Credenciais só nesse arquivo, nunca no repositório.

O IP público do servidor tem que ser o liberado pela TOTVS (`curl ifconfig.me`). Se a busca começar a falhar com "nao conectou na fonte", o IP da Kem provavelmente mudou: pedir nova liberação à TOTVS.

## Economia (Turso free)

- Ciclo sem mudança: 1 leitura de checkpoints + leitura de hash das linhas da margem (~10) + 1 escrita de controle por etapa. Não gera linha em `sync_execucoes`.
- Grava só linha com hash diferente. Estoque muda ~137 linhas/hora em horário comercial.
- `sync_execucoes` guarda 30 dias (limpeza na carga completa diária).

## Limitações conhecidas

- Alteração com data de alteração mais antiga que checkpoint - margem só entra na carga completa do dia seguinte.
- Linha apagada no WinThor continua no espelho (o WinThor marca exclusão em vez de apagar: `DTEXCLUSAO`).
- O app lê o espelho só com `WINTHOR_INTEGRACAO_ATIVA=true` no backend (botão Buscar no WinThor na tela de importação). Sem atualização automática por horário por enquanto: só no clique.
