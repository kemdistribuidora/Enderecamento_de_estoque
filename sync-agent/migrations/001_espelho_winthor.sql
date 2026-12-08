-- Espelho do WinThor (somente leitura do ERP) + controle do agente de sincronizacao.
--
-- NAO aplicar automaticamente em producao. Este arquivo NAO faz parte do
-- backend/src/db/schema.sql (que o backend roda em todo boot): so e aplicado pelo comando
-- "npm run migrate" do sync-agent, que por padrao grava num SQLite local e so aceita o
-- Turso remoto com SYNC_PERMITIR_REMOTO=1.
--
-- Regras:
-- - Tabelas winthor_* so recebem dado do WinThor (via agente). O app pode LER, nunca gravar.
-- - Nenhuma tabela aqui altera saldo de posicao do WMS (estoque_posicoes): o saldo por
--   endereco e calculado pelas movimentacoes do WMS. O WinThor serve de referencia
--   comercial/fiscal e pra conciliacao (vw_conciliacao_estoque).
-- - chave = CHAVE_REF montada pelo agente (codigos com zeros a esquerda, separados por |):
--   e a chave de upsert e de paginacao. Colunas naturais (codprod, numped...) ficam
--   separadas e indexadas pra consulta.
-- - hash = sha1 do conteudo: o agente so regrava a linha quando o hash muda (economia de
--   escrita no plano free do Turso).
-- - Datas em texto 'YYYY-MM-DD HH24:MI:SS' como vem do Oracle (sem conversao de fuso).
-- - Quantidades REAL (produto em KG e fracionado). Codigos TEXT (codprod casa com produtos.codigo).

CREATE TABLE IF NOT EXISTS winthor_produtos (
  chave TEXT PRIMARY KEY,
  codprod TEXT NOT NULL,
  descricao TEXT,
  embalagem TEXT,
  unidade TEXT,
  qtunitcx REAL,
  pesobruto REAL,
  pesoliq REAL,
  altura_m REAL,
  largura_m REAL,
  comprimento_m REAL,
  volume_m3 REAL,
  codauxiliar TEXT,
  codfornec TEXT,
  codepto TEXT,
  codsec TEXT,
  dtcadastro TEXT,
  dtexclusao TEXT,
  dt_alteracao TEXT,
  hash TEXT NOT NULL,
  sincronizado_em TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_winthor_produtos_codprod ON winthor_produtos(codprod);
CREATE INDEX IF NOT EXISTS idx_winthor_produtos_codauxiliar ON winthor_produtos(codauxiliar);

-- EANs/embalagens de venda (um produto pode ter varios codigos de barras)
CREATE TABLE IF NOT EXISTS winthor_embalagens (
  chave TEXT PRIMARY KEY,
  codfilial TEXT NOT NULL,
  codauxiliar TEXT NOT NULL,
  codprod TEXT NOT NULL,
  embalagem TEXT,
  unidade TEXT,
  qtunit REAL,
  hash TEXT NOT NULL,
  sincronizado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_winthor_embalagens_codprod ON winthor_embalagens(codprod);
CREATE INDEX IF NOT EXISTS idx_winthor_embalagens_codauxiliar ON winthor_embalagens(codauxiliar);

-- Estoque gerencial por filial. qtestger = fisico com entrada sistemica (o mesmo numero
-- que o D860 traz hoje); reservado/bloqueado/pendente ficam separados pra calcular o
-- disponivel sem misturar com o fisico.
CREATE TABLE IF NOT EXISTS winthor_estoque (
  chave TEXT PRIMARY KEY,
  codfilial TEXT NOT NULL,
  codprod TEXT NOT NULL,
  qtestger REAL,
  qtreserv REAL,
  qtbloqueada REAL,
  qtpendente REAL,
  qtindeniz REAL,
  dtultent TEXT,
  dtultsaida TEXT,
  hash TEXT NOT NULL,
  sincronizado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_winthor_estoque_codprod ON winthor_estoque(codprod);

CREATE TABLE IF NOT EXISTS winthor_lotes (
  chave TEXT PRIMARY KEY,
  codfilial TEXT NOT NULL,
  codprod TEXT NOT NULL,
  numlote TEXT,
  dtfabricacao TEXT,
  dtvalidade TEXT,
  qt REAL,
  hash TEXT NOT NULL,
  sincronizado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_winthor_lotes_codprod ON winthor_lotes(codprod);

-- posicao: L liberado, M montado, F faturado, C cancelado, B bloqueado, P pendente
CREATE TABLE IF NOT EXISTS winthor_pedidos (
  chave TEXT PRIMARY KEY,
  numped TEXT NOT NULL,
  codfilial TEXT,
  data TEXT,
  codcli TEXT,
  cliente TEXT,
  posicao TEXT,
  numcar TEXT,
  dtfat TEXT,
  vltotal REAL,
  totpeso REAL,
  numitens REAL,
  hash TEXT NOT NULL,
  sincronizado_em TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_winthor_pedidos_numped ON winthor_pedidos(numped);
CREATE INDEX IF NOT EXISTS idx_winthor_pedidos_numcar ON winthor_pedidos(numcar);
CREATE INDEX IF NOT EXISTS idx_winthor_pedidos_data ON winthor_pedidos(data);

CREATE TABLE IF NOT EXISTS winthor_pedidos_itens (
  chave TEXT PRIMARY KEY,
  numped TEXT NOT NULL,
  numseq REAL,
  codprod TEXT NOT NULL,
  qt REAL,
  pvenda REAL,
  posicao TEXT,
  hash TEXT NOT NULL,
  sincronizado_em TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_winthor_pedidos_itens_numped ON winthor_pedidos_itens(numped);
CREATE INDEX IF NOT EXISTS idx_winthor_pedidos_itens_codprod ON winthor_pedidos_itens(codprod);

CREATE TABLE IF NOT EXISTS winthor_cargas (
  chave TEXT PRIMARY KEY,
  numcar TEXT NOT NULL,
  datamon TEXT,
  dtsaida TEXT,
  destino TEXT,
  codmotorista TEXT,
  codveiculo TEXT,
  totpeso REAL,
  totvolume REAL,
  hash TEXT NOT NULL,
  sincronizado_em TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_winthor_cargas_numcar ON winthor_cargas(numcar);

-- Controle do agente: 1 linha por entidade. dt_ref/chave_ref = ultimo ponto gravado do
-- modo incremental (so avanca junto com a gravacao da pagina, na mesma transacao).
CREATE TABLE IF NOT EXISTS sync_checkpoint (
  entidade TEXT PRIMARY KEY,
  dt_ref TEXT,
  chave_ref TEXT,
  ultima_execucao_ok TEXT,
  ultima_tentativa TEXT,
  ultimo_erro TEXT,
  linhas_ultima_execucao INTEGER,
  atualizado_em TEXT NOT NULL
);

-- 1 linha por ciclo que rodou alguma entidade (resumo = JSON por entidade)
CREATE TABLE IF NOT EXISTS sync_execucoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  iniciado_em TEXT NOT NULL,
  terminado_em TEXT NOT NULL,
  fonte TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ok', 'parcial', 'falha')),
  resumo TEXT,
  erro TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_execucoes_iniciado ON sync_execucoes(iniciado_em);

-- Conciliacao: estoque gerencial do WinThor x soma das posicoes do WMS, por produto.
-- So LEITURA das tabelas do WMS (produtos, estoque_posicoes): precisa que elas existam no
-- mesmo banco (Turso de producao, ou copia local do data.sqlite pra teste).
-- qt_disponivel = gerencial - reservado - bloqueado - pendente (HIPOTESE da formula do
-- WinThor, confirmar com exploracao.sql). diferenca > 0 = falta enderecar; < 0 = endereco
-- com mais do que o WinThor tem (saiu e nao foi baixado, ou entrou fisico antes da NF).
CREATE VIEW IF NOT EXISTS vw_conciliacao_estoque AS
SELECT
  e.codfilial,
  e.codprod,
  wp.descricao,
  wp.unidade,
  e.qtestger,
  e.qtreserv,
  e.qtbloqueada,
  e.qtpendente,
  ROUND(COALESCE(e.qtestger, 0) - COALESCE(e.qtreserv, 0) - COALESCE(e.qtbloqueada, 0) - COALESCE(e.qtpendente, 0), 6) AS qt_disponivel,
  COALESCE(wms.qt_enderecada, 0) AS qt_enderecada,
  COALESCE(wms.posicoes, 0) AS posicoes,
  ROUND(COALESCE(e.qtestger, 0) - COALESCE(wms.qt_enderecada, 0), 6) AS diferenca,
  e.sincronizado_em
FROM winthor_estoque e
LEFT JOIN winthor_produtos wp ON wp.codprod = e.codprod
LEFT JOIN (
  SELECT p.codigo, ROUND(SUM(ep.quantidade), 6) AS qt_enderecada, COUNT(*) AS posicoes
  FROM estoque_posicoes ep
  JOIN produtos p ON p.id = ep.produto_id
  GROUP BY p.codigo
) wms ON wms.codigo = e.codprod;
