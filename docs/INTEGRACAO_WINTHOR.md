# Integração WMS Kem ↔ WinThor (leitura direta no Oracle)

> **Para o Claude Code:** este documento é a fonte de verdade da integração do WMS com o WinThor.
> Tudo que está marcado como ✅ **VALIDADO** foi testado pelo Lucas diretamente no banco de produção (via SQL Developer) em 10/12/2026.
> Tudo que está marcado como ⚠️ **A VALIDAR** é hipótese: implemente de forma configurável e não assuma como certo.
> Leia o documento inteiro antes de propor qualquer mudança. Responda sempre em português.

---

## 0. Regras obrigatórias (não negociáveis)

1. **O sistema está em produção.** Trabalhe numa branch própria (ex.: `feat/integracao-winthor`). Não faça merge na `main`, não faça push para produção e não faça deploy.
2. **Não altere o banco Turso de produção.** Migrations ficam apenas como arquivos. Para testar, use banco local (SQLite/libsql local).
3. **Não altere variáveis de ambiente da Vercel/Render.**
4. **Código novo que possa ser carregado pelo app online fica desligado por padrão** (feature flag, ex.: `WINTHOR_INTEGRACAO_ATIVA=false`).
5. **Somente leitura no WinThor.** Nunca executar `INSERT`, `UPDATE`, `DELETE`, `MERGE`, DDL ou chamadas de procedures que alterem dados. O usuário do banco já é somente leitura, mas o código também deve garantir isso (ex.: aceitar apenas `SELECT`/`WITH` na camada de acesso).
6. **Nenhuma credencial no código ou no repositório.** Tudo via variáveis de ambiente. Criar `.env.example` com os nomes das variáveis e garantir que `.env` está no `.gitignore`. Nunca logar a senha nem a connection string completa.
7. **Proteger o ERP:** toda consulta precisa ser leve, filtrada e com timeout. Nada de varrer tabelas grandes a cada ciclo.
8. **Antes de implementar, apresente um plano** (o que vai criar/alterar, em quais arquivos) e espere aprovação do Lucas.

---

## 1. Contexto

- **Empresa:** Kem Distribuidora de Alimentos (food service). Opera com **uma filial com estoque: `CODFILIAL = '1'`**.
- **WMS:** sistema próprio de endereçamento de estoque, hoje em **Turso (banco) + Vercel + Render**.
- **ERP:** WinThor (TOTVS), hospedado na nuvem da TOTVS.
- **Acesso ao ERP:** a TOTVS liberou **acesso direto ao banco Oracle, somente leitura**, a todas as tabelas do WinThor. Não usamos as APIs REST do WinThor (exigiriam outro atendimento e têm restrições de e-commerce).
- **Objetivo desta fase:** **trazer dados do WinThor para o WMS** (sentido único). O WMS não escreve nada no WinThor.

### 1.1 Restrição de rede (define a arquitetura)

- O banco só aceita conexões de **IPs liberados pela TOTVS**.
- Vercel e Render **não têm IP de saída fixo e dedicado** que possa ser liberado.
- Portanto a leitura do Oracle **não pode rodar no app hospedado**. Ela roda num **agente de sincronização separado**, em uma máquina com IP liberado:
  - **Agora (desenvolvimento):** PC do Lucas na rede da Kem (IP dinâmico, liberado temporariamente).
  - **Produção (decidido 10/12/2026):** servidor Linux da Kem que nunca desliga, agente como serviço systemd em modo **sob demanda** (ver 8.5). Alternativa futura: VPS com IP fixo.

```
Oracle WinThor (TOTVS Cloud, somente leitura)
        ↑  SELECT incremental (IP liberado), só quando há pedido
Agente sob demanda  (sync-agent/, serviço no servidor da Kem)
        ↑  lê pedido (sync_pedidos)       ↓  upsert em tabelas espelho
Turso (banco do WMS)
        ↑  grava pedido ao clicar "Buscar no WinThor"
App WMS (Vercel/Render) → telas, coletores
```

---

## 2. Conexão com o Oracle

✅ **VALIDADO**
- Oracle **19c**.
- Conexão tipo básica: host + porta `1521` + **service name** (não SID).
- Usuário: `KEMREAD` (somente leitura).
- **Sinônimos funcionam:** as tabelas são acessíveis sem prefixo de esquema (`SELECT ... FROM pcprodut` funciona). O dono real das tabelas é um esquema `U_CBZNIA_WI...`, mas **não usar o nome do esquema no código**.
- `FETCH FIRST n ROWS ONLY` e `OFFSET ... FETCH NEXT` funcionam (19c).
- **Sem acesso ao pacote `PKG_ESTOQUE`** (não aparece em `ALL_OBJECTS`). O estoque disponível deve ser **calculado a partir das colunas da `PCEST`**.

### 2.1 Variáveis de ambiente (`.env.example`)

```env
# Oracle WinThor (somente leitura) — valores reais só no .env local do agente
WINTHOR_DB_USER=
WINTHOR_DB_PASSWORD=
WINTHOR_DB_CONNECT_STRING=   # formato: host:1521/service_name

# Agente
WINTHOR_FILIAL=1
SYNC_MODE=mock               # mock | oracle
SYNC_INTERVALO_SEGUNDOS=60
SYNC_INTERVALO_ONDA_SEGUNDOS=30
SYNC_JANELA_ONDA_INICIO=17:30
SYNC_JANELA_ONDA_FIM=20:30
SYNC_MARGEM_CHECKPOINT_MINUTOS=5
SYNC_JANELA_CARGAS_DIAS=2
ORACLE_CALL_TIMEOUT_MS=30000

# Destino (Turso)
TURSO_DATABASE_URL=
TURSO_AUTH_TOKEN=

# Feature flag no app
WINTHOR_INTEGRACAO_ATIVA=false
```

### 2.2 Driver e boas práticas

- Usar driver Oracle em **modo thin** (sem Oracle Client): `node-oracledb` (Node) ou `python-oracledb` (Python), conforme a stack do projeto.
- Identificar a sessão no banco: `module = "WMS-KEM-SYNC"`, `clientInfo`/`action` com o nome da etapa (ex.: `sync-estoque`). Assim o DBA da TOTVS sabe de onde vem a consulta.
- Definir **timeout por chamada** (`callTimeout` / equivalente) com `ORACLE_CALL_TIMEOUT_MS`.
- Usar **bind variables** em todas as consultas (nunca concatenar valores no SQL).
- Pool pequeno (1–2 conexões). O agente é sequencial.
- Em caso de falha de conexão: logar, esperar e tentar de novo no próximo ciclo. **Nunca avançar o checkpoint quando a etapa falhar.**

---

## 3. Descobertas sobre os dados da Kem (o que já sabemos)

### 3.1 Estoque (`PCEST`)

✅ **VALIDADO**
- Só a filial `'1'` tem estoque (~**694 produtos** com `QTESTGER > 0`). `CODFILIAL` é **VARCHAR2** → comparar como texto (`'1'`).
- Colunas relevantes confirmadas: `CODFILIAL`, `CODPROD`, `QTEST`, `QTESTGER`, `QTRESERV`, `QTBLOQUEADA`, `QTPENDENTE`, `QTINDENIZ`, `QTBLOQTRANSF`, `QTTRANSITO`, `DTULTENT`, `DTULTSAIDA`, `DTHORAULTSAIDA`, `DTHORAULTALTDISP`, `MOTIVOBLOQESTOQUE`, `CURVA`.
- **`QTEST` (contábil) ≠ `QTESTGER` (gerencial)** em vários produtos, nos dois sentidos. **O WMS usa `QTESTGER`** como referência do ERP (⚠️ confirmar com o responsável pelo estoque).
- Quantidades podem ter **até 4 casas decimais** (produtos vendidos por KG, ex.: `278,1417`). **O WMS precisa suportar quantidades decimais** em saldos e movimentações.
- `DTHORAULTALTDISP` tem **data e hora reais** (ex.: `10/12/2026 15:08:45`) e é atualizada a cada mudança do disponível → **chave da sincronização incremental do estoque**.
- Volume: ~**137 alterações por hora** em horário comercial. Leve.
- **Endereçamento do WinThor não é usado:** colunas `MODULO`, `RUA`, `NUMERO`, `APTO` (e variantes `...CX`) estão preenchidas em **apenas 1 produto**. `CURVA` está vazia. → **O WMS é o dono dos endereços.** Ignorar esses campos.

Fórmula do disponível calculado (equivale ao que o WinThor mostra como disponível):
```
disponivel_calc = QTESTGER - QTRESERV - QTBLOQUEADA - QTPENDENTE
```
Exemplo real (produto 3, filial 1): `278,1417 - 23,099 - 0 - 0 = 255,0427`.
⚠️ **A VALIDAR:** conferir com a tela de estoque do WinThor se o disponível bate (tratamento de `QTINDENIZ` pode variar).

### 3.2 Pedidos (`PCPEDC`)

✅ **VALIDADO**
- Distribuição de `POSICAO` nos últimos 7 dias: `F` 2039, `L` 349, `B` 6, `M` 4, `C` 2.
  - Significado usual no WinThor: `L` liberado, `B` bloqueado, `P` pendente, `M` montado em carga, `F` faturado, `C` cancelado.
- Colunas relevantes confirmadas: `NUMPED`, `CODFILIAL`, `CODCLI`, `DATA`, `DTENTREGA`, `POSICAO`, `NUMCAR`, `NUMSEQENTREGA`, `DTFAT`, `HORAFAT`, `MINUTOFAT`, `NUMNOTA`, `DTCANCEL`, `TOTPESO`, `TOTVOLUME`, `NUMITENS`, `DTINICIALSEP`, `DTFINALSEP`, `CODFUNCSEP`.
- **Datas sem hora útil:** a hora do faturamento fica em `HORAFAT` e `MINUTOFAT` (colunas numéricas separadas).
- Existe uma coluna de "data da última situação" cujo nome aparece truncado (`DATAULTIMASIT...`). ⚠️ **A VALIDAR** o nome completo (ver seção 9).

### 3.3 Itens do pedido (`PCPEDI`)

✅ **VALIDADO** (colunas existem)
- Chave: `NUMPED` + `NUMSEQ`.
- Colunas relevantes: `CODPROD`, `QT`, `UNIDADE`, `QTUNITCX`, `QTEMBALAGEM`, `QTUNITEMB`, `NUMLOTE`, `PESOBRUTO`, `TIPOPESO`, `NUMCAR`, `POSICAO`, `QTFALTA`, `QTORIG`, `QTORIGINAL`, `CORTE`, `QTSEPARADA`, `QTSEPARARCX`, `QTSEPARARUN`, `DTINICIALSEP`, `DTFINALSEP`, `CODFUNCSEP`, `DTLANC`, **`DTULTLALTER`** (atenção à grafia, com "L" a mais).
- **`QTSEPARARCX` e `QTSEPARARUN` vêm NULL** → a Kem não usa a quebra pronta do WinThor. **O WMS calcula a quebra** (ver regra 6.4).
- ⚠️ **A VALIDAR:** se `DTULTLALTER` está preenchida de forma confiável (para sincronização incremental dos itens).

### 3.4 Cargas (`PCCARREG`)

✅ **VALIDADO**
- Colunas relevantes: `NUMCAR`, `DESTINO`, `QTITENS`, `TOTPESO`, `TOTVOLUME`, `DATAMON`, `HORAMON`, `MINUTOMON`, `DTFAT`, `DTSAIDA`, `DTSAIDAVEICULO`, `DTRETORNO`, `DT_CANCEL`, `CODVEICULO`, `CODMOTORISTA`, `CODBOX`, `NUMCARPATHFIND`, `DTULTALTER`, `CODFILIALSAIDA`, `NUMCARAGRUPADO`, `TIPOCARGA`.
- **Datas gravadas sem hora** (sempre `00:00`). A hora da montagem fica em `HORAMON`/`MINUTOMON`.
- **A Kem não usa os controles de armazém do WinThor:** `DATAMAPA`, `DTINICIALSEPCAR`, `DTFINALSEPCAR`, `DATACONF` estão sempre NULL.
- **`DTSAIDA` NÃO representa a saída real do caminhão:** é preenchida com a mesma data da montagem/faturamento. `DTSAIDAVEICULO` e `DTRETORNO` estão sempre NULL.
  → **O WinThor não sabe quando a mercadoria sai fisicamente. O WMS é o responsável por registrar a expedição.**
- Existem **cargas "duplicadas" com `QTITENS = 0` e sem `DTFAT`** (mesmo destino e peso de outra carga, ex.: 7777/7778). Provavelmente remontadas/agrupadas. **Ignorar cargas com `QTITENS = 0` ou NULL e cargas com `DT_CANCEL` preenchido.**
- Tipos de carga identificados pelo campo `DESTINO`:
  - **Rotas de entrega:** `RT002010`, `RT004012`, `CANOAS`, `CACHOEIRINHA`, `NH`, `SL`, `CAMPO BOM`, `IGREJINHA`, `ZN`, `ZS`, `MOINHOS`, `CENTRO POA`, `EMERGÊNCIA`, `VIAMÃO/ALVORADA`, `GRAVATAI`...
  - **Balcão:** `VENDA BALCAO` (muitas com 0 itens).
  - **Retirada:** `CLIENTE RETIRA`.
  - **Vendedor leva:** `VENDEDOR LEVOU`, `VENDEDOR LEVA`, `016 LEVOU`.
- **Encoding:** textos com acento aparecem corrompidos no SQL Developer (`VIAMÃƒO`, `EMERGÃŠNCIA`). ⚠️ **A VALIDAR** como chegam pelo driver (ver regra 7.6).

### 3.5 Ritmo da operação (ondas)

✅ **VALIDADO** (dia 09/12/2026)

| Onda | Montagem | Faturamento | Cargas |
|---|---|---|---|
| 1 | ~17:55 | 17:56 – 19:05 | Porto Alegre (Centro, Moinhos, Emergência, ZN, ZS, Viamão/Alvorada, RT002...) |
| 2 | ~18:59 | 19:10 – 19:14 | Região metropolitana/Vale (Canoas, Cachoeirinha, NH, Campo Bom, SL, Igrejinha, RT004...) |

- Ao longo do dia aparecem só cargas avulsas (balcão, cliente retira, vendedor levou).
- ✅ **Confirmado pela operação: a separação dos produtos para o caminhão é feita DEPOIS do faturamento.**
- Consequência: a partir de ~18h, o estoque das cargas faturadas **já saiu do `QTESTGER` do WinThor, mas continua fisicamente no armazém** até a expedição. Durante esse período, o WinThor mostra **menos** estoque do que existe fisicamente.
- Observação: em cargas avulsas, a hora de montagem pode ser posterior ao faturamento (ex.: carga 7831 montada 13:30, faturada 13:25). **Não usar a hora de montagem como gatilho exato.**

### 3.6 Produtos (`PCPRODUT`) — peso variável

✅ **VALIDADO**
- Colunas de peso existentes: `PESOVARIAVEL`, `PESOPECA`, `PESOMINIMO`, `PESOMAXIMO`, `PESOEMBALAGEM`, `PESOLIQ`, `PESOBRUTO`, `PESOPALETE`, `TIPOESTOQUE`, entre outras.
- `PESOVARIAVEL` (`S`/`N`) e `TIPOESTOQUE` (`FR`/`PA`) estão **coerentes** entre si:

| Produto | Unidade | PESOVARIAVEL | TIPOESTOQUE | QTUNITCX |
|---|---|---|---|---|
| 3 Queijo muss. fatiado KG | KG | S | FR | 2 |
| 330 Queijo muss. inteiro KG | KG | S | FR | 2 |
| 1184 Bacon manta KG | KG | S | FR | 20 |
| 2110 Filé peito frango KG | KG | S | FR | 20 |
| 1714 Bacon cubos 1 KG | KG | **N** | PA | 12 |
| 1715 Bacon fatias 1 KG | UN | N | PA | 12 |
| 4156 Batata 2,5 KG | UN | N | PA | 6 |

- **`PESOPECA` e `PESOEMBALAGEM` = 1 e `PESOMINIMO`/`PESOMAXIMO` NULL** nos produtos de peso variável → **valores padrão, não confiáveis**. Usar apenas a flag `PESOVARIAVEL`.

---

## 4. Conceitos que o WMS precisa respeitar

### 4.1 Os três números de estoque

| Número | Significado | Dono |
|---|---|---|
| Disponível | O que ainda pode ser vendido | WinThor (calculado) |
| Gerencial (`QTESTGER`) | O que o ERP considera em estoque | WinThor |
| **Físico por endereço** | O que está de fato em cada posição | **WMS** |

- **Os dados do WinThor NUNCA sobrescrevem o saldo das posições do WMS.**
- O saldo por endereço é calculado pelo **razão de movimentações do WMS** (recebimento, armazenagem, transferência entre endereços, separação, expedição, ajuste de inventário).
- Os dados do WinThor servem para: cadastro de produtos, demanda de separação (pedidos/cargas) e **conciliação**.

### 4.2 Conciliação (fórmula de referência)

Por produto, na filial 1:
```
QTESTGER (WinThor)
+ quantidade de itens faturados em cargas ainda NÃO expedidas no WMS
≈ soma dos saldos dos endereços no WMS
```
Divergências viram alerta para inventário. ⚠️ Considerar a defasagem do ciclo de sincronização (não alertar diferenças durante a janela de faturamento das ondas).

---

## 5. Modelo de dados no Turso (tabelas espelho)

Tabelas **novas e separadas**, prefixo `winthor_`. Não alterar tabelas existentes do WMS nesta fase sem aprovação. Sugestão (ajustar ao padrão do projeto):

```sql
-- Controle da sincronização
CREATE TABLE IF NOT EXISTS sync_checkpoints (
  fonte            TEXT PRIMARY KEY,     -- 'estoque', 'produtos', 'cargas', 'pedidos', 'itens'
  ultimo_valor     TEXT,                 -- data/hora ISO do último registro lido
  atualizado_em    TEXT NOT NULL,
  status           TEXT NOT NULL,        -- 'ok' | 'erro'
  ultimo_erro      TEXT
);

CREATE TABLE IF NOT EXISTS sync_execucoes (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  fonte            TEXT NOT NULL,
  iniciado_em      TEXT NOT NULL,
  finalizado_em    TEXT,
  registros_lidos  INTEGER DEFAULT 0,
  registros_gravados INTEGER DEFAULT 0,
  status           TEXT NOT NULL,
  erro             TEXT
);

CREATE TABLE IF NOT EXISTS winthor_produtos (
  codprod          INTEGER PRIMARY KEY,
  descricao        TEXT NOT NULL,
  unidade          TEXT,
  embalagem        TEXT,
  qtunitcx         REAL,                 -- unidades por caixa (fator de quebra)
  peso_variavel    INTEGER NOT NULL DEFAULT 0,   -- 1 se PESOVARIAVEL = 'S'
  tipo_estoque     TEXT,                 -- 'FR' | 'PA' | ...
  peso_liq         REAL,
  peso_bruto       REAL,
  codauxiliar      TEXT,                 -- EAN (atributo, não chave)
  ativo            INTEGER NOT NULL DEFAULT 1,   -- 0 se DTEXCLUSAO preenchida
  dt_ult_alter     TEXT,
  sincronizado_em  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS winthor_estoque (
  codfilial        TEXT NOT NULL,
  codprod          INTEGER NOT NULL,
  qt_est_ger       REAL NOT NULL DEFAULT 0,
  qt_est           REAL NOT NULL DEFAULT 0,
  qt_reserv        REAL NOT NULL DEFAULT 0,
  qt_bloqueada     REAL NOT NULL DEFAULT 0,
  qt_pendente      REAL NOT NULL DEFAULT 0,
  qt_indeniz       REAL NOT NULL DEFAULT 0,
  qt_disponivel_calc REAL NOT NULL DEFAULT 0,
  dthora_ult_alt_disp TEXT,
  sincronizado_em  TEXT NOT NULL,
  PRIMARY KEY (codfilial, codprod)
);

CREATE TABLE IF NOT EXISTS winthor_cargas (
  numcar           INTEGER PRIMARY KEY,
  destino          TEXT,
  tipo_carga       TEXT NOT NULL,        -- 'ROTA' | 'BALCAO' | 'RETIRA' | 'VENDEDOR' (classificação do WMS)
  qtitens          INTEGER,
  totpeso          REAL,
  totvolume        REAL,
  data_montagem    TEXT,                 -- DATAMON (data)
  hora_montagem    TEXT,                 -- 'HH:MM' de HORAMON/MINUTOMON
  dt_fat           TEXT,
  dt_cancel        TEXT,
  codveiculo       INTEGER,
  codmotorista     INTEGER,
  numcar_pathfind  INTEGER,
  assinatura       TEXT,                 -- hash de qtitens|totpeso|dt_fat|dt_cancel para detectar mudança
  dt_ult_alter     TEXT,
  sincronizado_em  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS winthor_pedidos (
  numped           INTEGER PRIMARY KEY,
  codfilial        TEXT,
  codcli           INTEGER,
  numcar           INTEGER,
  posicao          TEXT,
  data             TEXT,
  dt_fat           TEXT,
  hora_fat         TEXT,                 -- 'HH:MM' de HORAFAT/MINUTOFAT
  numnota          INTEGER,
  num_seq_entrega  INTEGER,
  dt_cancel        TEXT,
  totpeso          REAL,
  sincronizado_em  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS winthor_pedido_itens (
  numped           INTEGER NOT NULL,
  numseq           INTEGER NOT NULL,
  codprod          INTEGER NOT NULL,
  qt               REAL NOT NULL,
  unidade          TEXT,
  qtunitcx         REAL,
  numlote          TEXT,
  peso_bruto       REAL,
  posicao          TEXT,
  numcar           INTEGER,
  dt_ult_alter     TEXT,
  sincronizado_em  TEXT NOT NULL,
  PRIMARY KEY (numped, numseq)
);

CREATE INDEX IF NOT EXISTS idx_wpedidos_numcar ON winthor_pedidos (numcar);
CREATE INDEX IF NOT EXISTS idx_witens_numcar   ON winthor_pedido_itens (numcar);
CREATE INDEX IF NOT EXISTS idx_witens_codprod  ON winthor_pedido_itens (codprod);
```

Observações:
- Datas gravadas em **ISO 8601** (texto). Converter fuso com cuidado: o banco grava horário de Brasília (`America/Sao_Paulo`).
- Quantidades como `REAL` (decimais). Se o projeto já usa outro padrão para decimais, seguir o padrão existente.
- Todas as gravações via **upsert** (`INSERT ... ON CONFLICT DO UPDATE`), para o processo ser idempotente.

---

## 6. Consultas Oracle (base para o agente)

Todas usam bind variables. Testar primeiro no SQL Developer.

### 6.1 Estoque — incremental ✅ (colunas validadas)

```sql
SELECT codfilial, codprod, qtest, qtestger, qtreserv, qtbloqueada,
       qtpendente, qtindeniz, dthoraultaltdisp
FROM pcest
WHERE codfilial = :filial
  AND dthoraultaltdisp >= :desde
ORDER BY dthoraultaltdisp, codprod
OFFSET :offset ROWS FETCH NEXT :limite ROWS ONLY
```
- `:desde` = checkpoint − `SYNC_MARGEM_CHECKPOINT_MINUTOS` (margem contra commits atrasados; o upsert evita duplicidade).
- **Carga completa** (sem filtro de data, apenas `codfilial`): na primeira execução e **1x por noite** como reconciliação (o volume da filial é pequeno). Registros com `DTHORAULTALTDISP` NULL só entram pela carga completa.
- Novo checkpoint = maior `dthoraultaltdisp` lido (somente se a etapa terminou sem erro).

### 6.2 Produtos ⚠️ (filtro incremental a validar)

```sql
SELECT codprod, descricao, unidade, embalagem, qtunitcx,
       pesovariavel, tipoestoque, pesoliq, pesobruto,
       codauxiliar, dtexclusao, dtultalter
FROM pcprodut
WHERE dtultalter >= :desde
   OR dtcadastro >= :desde
```
- Fazer **carga completa 1x por dia** (madrugada) + incremental a cada hora.
- ⚠️ Validar se `DTULTALTER` existe e é atualizada na `PCPRODUT` (a documentação da API indica que sim). Se não for confiável, usar só a carga completa diária.
- Opcional: sincronizar apenas produtos com registro na `PCEST` da filial 1 ou com movimento recente.

### 6.3 Cargas — janela móvel ✅ (colunas validadas)

`DATAMON` é só data, então usar **janela de dias** (volume baixo: ~60 cargas/dia):
```sql
SELECT numcar, destino, qtitens, totpeso, totvolume,
       datamon, horamon, minutomon, dtfat, dt_cancel,
       codveiculo, codmotorista, numcarpathfind, dtultalter
FROM pccarreg
WHERE datamon >= TRUNC(SYSDATE) - :janela_dias
ORDER BY numcar
```
- Calcular `assinatura` = hash de `qtitens|totpeso|dtfat|dt_cancel`. Só reprocessar pedidos/itens de cargas **novas ou com assinatura alterada**.

### 6.4 Pedidos das cargas da janela ✅ (colunas validadas)

```sql
SELECT p.numped, p.codfilial, p.codcli, p.numcar, p.posicao, p.data,
       p.dtfat, p.horafat, p.minutofat, p.numnota, p.numseqentrega,
       p.dtcancel, p.totpeso
FROM pcpedc p
WHERE p.numcar = :numcar
```
- Executar para cada carga nova/alterada (ou com `IN` em lotes de até ~50 cargas).

### 6.5 Itens dos pedidos de uma carga ✅ (colunas validadas)

```sql
SELECT i.numped, i.numseq, i.codprod, i.qt, i.unidade, i.qtunitcx,
       i.numlote, i.pesobruto, i.posicao, i.numcar, i.dtultlalter
FROM pcpedi i
JOIN pcpedc p ON p.numped = i.numped
WHERE p.numcar = :numcar
```

### 6.6 Lista de separação de uma carga ✅ (testada na carga 7824)

Referência para a tela do separador (o WMS pode calcular a partir das tabelas espelho, sem consultar o Oracle):
```sql
SELECT i.codprod, pr.descricao, pr.unidade, pr.pesovariavel, pr.tipoestoque,
       SUM(i.qt)        AS qt_total,
       MAX(i.qtunitcx)  AS por_caixa,
       FLOOR(SUM(i.qt) / NULLIF(MAX(i.qtunitcx),0)) AS caixas,
       MOD(SUM(i.qt), NULLIF(MAX(i.qtunitcx),0))    AS avulsas,
       COUNT(DISTINCT i.numped) AS pedidos
FROM pcpedi i
JOIN pcpedc p    ON p.numped = i.numped
JOIN pcprodut pr ON pr.codprod = i.codprod
WHERE p.numcar = :numcar
  AND p.posicao <> 'C'
GROUP BY i.codprod, pr.descricao, pr.unidade, pr.pesovariavel, pr.tipoestoque
ORDER BY pr.descricao
```
Resultado real da carga 7824 (RT004012): 48 produtos, 77 itens. Exemplos: batata 4156 → 158 UN, 6/cx → **26 cx + 2 un**; óleo BD → fator 1 → **10 baldes**; filé de frango KG 80, fator 20 → **4 caixas**; queijo KG 2,105, fator 2 → conta sem sentido (peso variável, ver 7.4).

---

## 7. Regras de negócio

### 7.1 Gatilho da separação ✅
Uma carga entra na fila de separação do WMS quando:
- `QTITENS > 0`, **e**
- `DT_CANCEL` é NULL, **e**
- possui pedidos com `POSICAO = 'F'` (faturados).

Itens de pedidos com `POSICAO = 'C'` são ignorados. Se uma carga já em separação for alterada no WinThor (assinatura mudou), **não apagar o trabalho feito**: gerar alerta "carga alterada no ERP" para o supervisor.

### 7.2 Classificação da carga (configurável)
A partir de `DESTINO` (normalizado: maiúsculas, sem acento, trim):
- `VENDA BALCAO` → `BALCAO`
- `CLIENTE RETIRA` → `RETIRA`
- contém `LEVOU` ou `LEVA` → `VENDEDOR`
- demais → `ROTA`

Manter as regras em configuração (tabela ou arquivo), não fixas no código. ⚠️ Confirmar com a operação se cargas `BALCAO`/`RETIRA`/`VENDEDOR` também passam pelo fluxo de separação do WMS.

### 7.3 Ondas ✅
Agrupar cargas `ROTA` pela combinação `data_montagem` + `hora_montagem` (ex.: onda das 17:55 e onda das 18:59). A onda é apenas agrupamento visual/operacional; a liberação de cada carga segue a regra 7.1.

### 7.4 Quebra de quantidade na tela do separador ✅
Por item agrupado (produto dentro da carga):
- **`PESOVARIAVEL = 'N'`** → separação por quantidade:
  - `caixas = FLOOR(qt / qtunitcx)`
  - `avulsas = qt - caixas * qtunitcx`
  - `qtunitcx` nulo, 0 ou 1 → mostrar só a quantidade (já é volume: CX, BD).
  - Vale também para produtos com unidade `KG` e peso fixo (ex.: bacon cubos 1 kg: 2 KG = 2 pacotes).
- **`PESOVARIAVEL = 'S'`** → separação por peso:
  - Mostrar o **peso pedido** (ex.: "2,105 kg").
  - Mostrar como dica `≈ ROUND(qt / qtunitcx)` caixas, quando `qtunitcx > 1` (ex.: filé 80 kg ≈ 4 caixas).
  - Permitir que o separador **registre o peso/quantidade real** separada.
  - Não usar `PESOPECA`/`PESOEMBALAGEM` (valores padrão, não confiáveis).
- Exibir sempre também a quantidade total original e a unidade.

### 7.5 Expedição e baixa física ✅
- O WMS controla o estado da carga: `AGUARDANDO_SEPARACAO` → `EM_SEPARACAO` → `SEPARADA` → (`CONFERIDA`, opcional) → `EXPEDIDA`.
- **A mercadoria só sai do saldo físico do WMS quando a carga é marcada como `EXPEDIDA`** (ou na confirmação da separação, conforme o modelo atual do WMS — propor e confirmar com o Lucas).
- Registrar quem e quando em cada transição.

### 7.6 Cortes e divergências (integração somente leitura)
- Se o separador não encontra a quantidade, o WMS registra **corte** e gera uma **pendência "lançar no WinThor"** (lista para alguém executar manualmente no ERP). O WMS **não** altera o WinThor.
- Mesmo tratamento para ajustes de inventário e divergências de peso.

### 7.7 Encoding de textos ⚠️
- Testar como `DESTINO`/`DESCRICAO` com acento chegam pelo driver.
- Se vierem corrompidos (padrão `Ã` + caractere), aplicar no agente uma função de correção (re-decodificar Latin-1 → UTF-8) **somente quando o padrão for detectado**, com teste unitário cobrindo `VIAMÃƒO` → `VIAMÃO` e `EMERGÃŠNCIA` → `EMERGÊNCIA`.

---

## 8. Agente de sincronização

### 8.1 Estrutura sugerida (adaptar à stack do projeto)
```
sync-agent/
  README.md
  .env.example
  src/
    config            # leitura e validação das variáveis
    fontes/
      fonte.ts|py     # interface da fonte de dados
      oracle          # implementação real (thin)
      mock            # implementação com JSON de exemplo
    etapas/
      estoque
      produtos
      cargas          # inclui pedidos e itens das cargas novas/alteradas
    destino/
      turso           # upserts e checkpoints
    util/
      encoding
      datas           # conversão DATE + HORA/MINUTO → ISO
      log
    main              # loop principal
  mocks/
    pcest.json
    pcprodut.json
    pccarreg.json
    pcpedc.json
    pcpedi.json
  tests/
```

### 8.2 Ciclo
1. A cada `SYNC_INTERVALO_SEGUNDOS` (60s); entre `SYNC_JANELA_ONDA_INICIO` e `SYNC_JANELA_ONDA_FIM` usar `SYNC_INTERVALO_ONDA_SEGUNDOS` (30s).
2. Ordem: `estoque` → `cargas` (→ pedidos → itens das cargas novas/alteradas) → `produtos` (horário).
3. Cada etapa: lê checkpoint → consulta paginada → transforma → upsert em transação → grava novo checkpoint **somente no sucesso** → registra em `sync_execucoes`.
4. Uma etapa com erro não impede as outras.
5. Garantir que só uma instância do agente rode por vez (lock simples).

### 8.3 Modo mock
- `SYNC_MODE=mock` lê os JSONs de `mocks/` (montados com os exemplos reais deste documento: produtos 3, 5, 8, 330, 1184, 1714, 1715, 2110, 4156; carga 7824 etc.).
- Permite desenvolver e testar tudo sem acesso ao Oracle.

### 8.4 Logs
- Por etapa: início, fim, registros lidos/gravados, duração, erro.
- Nunca logar credenciais.

### 8.5 Produção: sob demanda (decidido 10/12/2026)
- O Lucas não quer processo consultando o Oracle o tempo todo nem PC ligado: a busca acontece **só no clique** ("Buscar no WinThor" na tela de importação). Sem atualização automática por horário por enquanto.
- Fluxo: backend grava pedido em `sync_pedidos` → agente (`npm run sob-demanda`, serviço systemd no servidor Linux da Kem) olha a fila a cada 5 s, roda 1 ciclo (estoque + produtos incremental; completa na 1ª busca do dia), fecha a conexão Oracle e marca o pedido ok/erro → tela acompanha e abre a prévia.
- Sinal de vida em `sync_agente` (60 s). Sem sinal há 3 min: tela mostra "agente fora do ar, use o CSV". Pedido não atendido em 2 min expira.
- Medido local (10/12/2026, Oracle real): 1ª busca do dia (completa) 4 s; buscas seguintes ~1 s no Oracle, ~5 s do clique ao ok.
- Tabelas: migration `002_pedidos_sob_demanda.sql`. Instalação: `sync-agent/README.md`. O `sync:loop` (8.2) fica só pra teste local.

---

## 9. Pendências e validações (rodar no SQL Developer)

| # | O que validar | Como |
|---|---|---|
| 1 | Disponível calculado bate com a tela do WinThor | Comparar produto 3 (`255,0427`) com a tela |
| 2 | `QTEST` x `QTESTGER`: qual é a referência da Kem | Perguntar ao responsável pelo estoque |
| 3 | `PCPEDI.DTULTLALTER` está preenchida | `SELECT COUNT(*), COUNT(dtultlalter) FROM pcpedi WHERE data >= TRUNC(SYSDATE)-2` |
| 4 | `PCPRODUT.DTULTALTER` existe e é atualizada | `SELECT MAX(dtultalter) FROM pcprodut` |
| 5 | Nome completo da coluna "data última situação" da `PCPEDC` | `SELECT column_name FROM all_tab_columns WHERE table_name='PCPEDC' AND column_name LIKE 'DATAULTIMASIT%'` |
| 6 | Encoding dos textos pelo driver | Teste no agente (7.7) |
| 7 | Como a expedição trata peso variável (fatura antes de separar) | Perguntar à expedição |
| 8 | Unidade dos sachês (2 UN, 140/cx) | Perguntar à expedição |
| 9 | Cargas com `QTITENS = 0` duplicadas: significado | Perguntar a quem monta as cargas |
| 10 | Cargas BALCAO/RETIRA/VENDEDOR passam pelo WMS? | Perguntar à operação |
| 11 | Horário real de saída dos caminhões | Perguntar à expedição |
| 12 | IP fixo/VPS para produção | ✅ Servidor Linux da Kem (IP da rede da Kem já liberado), agente sob demanda (8.5) |

### 9.1 Resultados (SQL Developer, 10/12/2026, `queries/validacoes.sql`)

| # | Resultado | Decisão |
|---|---|---|
| 1 | Produtos 3, 330, 1184, 2110, 4156 têm `QTINDENIZ = 0`: produto 3 = `255,0427` nas duas fórmulas. 16 produtos da filial 1 têm `QTINDENIZ <> 0` (ex.: 2064 com `QTESTGER = 32` e `QTINDENIZ = 32`). Tela do WinThor, produto 3: coluna `Qt.Estoque` = `255,0427` (= `QTESTGER - QTRESERV`), `Qt.Estoque CX` = `127,5213` (÷ `QTUNITCX` 2). Produtos com indenização: 2006, 2064 e 2077 têm `QTINDENIZ = QTBLOQUEADA` (2, 32, 20): a indenização já está dentro do bloqueado; descontar as duas dá disponível negativo (2064: −32). Conferência geral: 0 produtos da filial 1 com `QTINDENIZ > QTBLOQUEADA`. | ✅ Fórmula confirmada: `QTESTGER - QTRESERV - QTBLOQUEADA - QTPENDENTE`, **sem** descontar `QTINDENIZ`. |
| 1b | Tela de estoque do WinThor, produto 1542 (10/12, 17h): `Qt.Estoque` = `80.974` = `QTESTGER 85092 - QTRESERV 4115 - QTBLOQUEADA 3`. `QTPENDENTE` = 10 **não** foi descontado (fórmula completa daria 80964). O produto 3 tinha bloqueada e pendente 0, então não distinguia. | ⚠️ `Qt.Estoque` da tela = `QTESTGER - QTRESERV - QTBLOQUEADA`. Desconto de `QTPENDENTE` no disponível **a validar** (o que é pendente no WinThor?). Impacto pequeno: só o 1542 tem `QTPENDENTE <> 0` na filial 1 (D860, 10/12 17h). Mesmo teste pegou o agente ao vivo: `QTRESERV` do 1542 foi de 4115 para 4135 às 16:59:33 no WinThor e chegou ao espelho às 17:00:25 (52 s). Não afeta a importação de saldo (usa `QTESTGER`, igual D860); revisar antes da Fase 3. |
| 3 | `PCPEDI.DTULTLALTER`: 258 de 3906 itens (últimos 2 dias) preenchidos. | ✅ Não confiável. Itens são relidos por carga nova/alterada (assinatura, seção 6.3), sem incremental por item. |
| 4 | `PCPRODUT.DTULTALTER`: 1094 de 1094 preenchidos, com hora real (ex.: `2026-12-10 12:48:10`). Último cadastro 02/12/26. | ✅ Incremental de produtos por `DTULTALTER`/`DTCADASTRO` mantido (`PRODUTOS_MODO=incremental`). |
| 5 | Coluna = `DATAULTIMASITUACAOCFAT` (`DATE`). | ✅ Anotado para a Fase 2. |
| extra | Índices da `PCEST`: `PCEST_PK (CODFILIAL, CODPROD)`, `IDX2 (CODPROD)`, `IDX3 (CODPROD, CODFILIAL, NUMTRANSENTULTENT)`, `IDX4 (CODPROD, CODFILIAL)`. Nenhum em `DTHORAULTALTDISP`. | ✅ O filtro `CODFILIAL = '1'` usa a PK (~1094 linhas por ciclo, leve). Não pedir índice à TOTVS. |
| extra | `PCEST` filial 1: 1094 linhas, 697 com `QTESTGER > 0`, 108 com `DTHORAULTALTDISP` NULL. `PCPRODUT`: 1094 linhas. | ✅ Volume pequeno: carga completa diária trivial. As 108 linhas sem data entram só pela completa. |
| 6 | Agente (`npm run testar:conexao`): `PCPRODUT.DESCRICAO` chega correto pelo driver (`CAROÇO`, `PARMESÃO`). `PCCARREG.DESTINO` vem com encoding duplo já no banco (`EMERGÃŠNCIA`, `VIAMÃƒO/ALVORADA`) e com espaços à direita. | ✅ Correção da regra 7.7 confirmada (só age quando detecta o padrão). Texto sempre com `trim`. |
| extra | Agente contra o Oracle (10/12, PC do Lucas): carga completa de 1094 estoque + 1094 produtos em ~2 s. `npm run comparar:d860` contra o SQL da D860 (`PCPRODUT LEFT JOIN PCEST` filial 1, saldo = `QTESTGER`): 1093 de 1094 iguais; 1 saldo diferente por tempo entre o export e o ciclo. | ✅ O espelho reproduz a D860: o WMS pode trocar o CSV pelo espelho (passo 2). |

---

## 10. Plano de implementação em fases

**Fase 0 — Preparação**
- Branch, `.env.example`, `.gitignore`, feature flag, estrutura do `sync-agent/`, modo mock.
- ✅ Critério: `SYNC_MODE=mock` roda e grava num banco local.

**Fase 1 — Produtos e estoque**
- Etapas `produtos` e `estoque` (mock → Oracle).
- ✅ Critério: espelho da filial 1 com ~694 produtos com estoque; disponível calculado igual ao exemplo (produto 3 = 255,0427).

**Fase 1.5: WMS lê o espelho no lugar do CSV da D860** (prioridade do Lucas: automatizar o que já se usa hoje)
- Passo 1 ✅: `npm run comparar:d860` (espelho = D860, ver 9.1).
- Passo 2 ✅ (código, atrás de `WINTHOR_INTEGRACAO_ATIVA`): tela de importação com "Buscar no WinThor" (filtro opcional por fornecedor e/ou produto, prévia e confirmar iguais ao CSV) e janela sem baixa automática da sobra (padrão 17:30 às 07:00, vale também pro CSV). Busca sob demanda (8.5); espelho com mais de 15 min desde a última busca ou com erro é recusado (buscar de novo ou usar o CSV). Backend: `services/winthor-espelho.service.ts`, `winthor-pedidos.service.ts`, `config-winthor.service.ts` (tabela `config_integracao_winthor`, criada só com a flag ligada). Validado pelo Lucas: fornecedor 187 (17 produtos) tela = espelho = Oracle.
- Horários automáticos: implementados e retirados em 10/12/2026 (Lucas quer só manual por enquanto; histórico no commit 0bf2df3).
- Pra ligar em produção (cada item com aprovação): backup do Turso, migrations 001 e 002 no Turso, agente instalado no servidor Linux da Kem (`.env` criado lá, `SYNC_PERMITIR_REMOTO=1`), `WINTHOR_INTEGRACAO_ATIVA=true` no Render ("Save only"), merge + push (Render + Vercel).

**Fase 2 — Cargas, pedidos e itens**
- Etapa `cargas` com assinatura, pedidos e itens; classificação de carga; ondas.
- ✅ Critério: carga 7824 reproduz a lista da seção 6.6 (48 produtos, 26 cx + 2 un na batata 4156 etc.).

**Fase 3 — Tela/consulta da fila de separação (somente leitura, atrás da flag)**
- Fila por onda/carga e lista de separação com a regra 7.4.
- ✅ Critério: o Lucas valida a lista contra o mapa de separação em papel.

**Fase 4 — Fluxo de separação e expedição no WMS**
- Estados da carga (7.5), cortes/pendências (7.6), integração com o razão de movimentações existente.

**Fase 5 — Conciliação**
- Relatório da fórmula 4.2 e lista de pendências para lançar no WinThor.

**Fase 6 — Produção**
- Agente em máquina com IP fixo, monitoramento (alerta se o checkpoint ficar parado), ativação gradual da flag.

---

## 11. Checklist de segurança

- [ ] Nenhuma credencial no repositório; `.env` no `.gitignore`.
- [ ] Camada Oracle aceita só `SELECT`/`WITH`.
- [ ] Bind variables em todas as consultas.
- [ ] Timeout por chamada e paginação em toda consulta.
- [ ] Sessão identificada (`module = WMS-KEM-SYNC`).
- [ ] Checkpoint só avança no sucesso.
- [ ] Nada publicado/deployado sem aprovação do Lucas.
