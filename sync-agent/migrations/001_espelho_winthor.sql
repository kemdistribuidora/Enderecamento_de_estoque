-- Espelho do WinThor (somente leitura do ERP) + controle do agente de sincronizacao.
-- Fonte de verdade: docs/INTEGRACAO_WINTHOR.md (secao 5). Fase 1: estoque e produtos.
--
-- NAO aplicar automaticamente em producao. Este arquivo NAO faz parte do
-- backend/src/db/schema.sql (que o backend roda em todo boot): so e aplicado pelo comando
-- "npm run migrate" do sync-agent, que por padrao grava num SQLite local e so aceita o
-- Turso remoto com SYNC_PERMITIR_REMOTO=1.
--
-- Regras:
-- - Tabelas winthor_* so recebem dado do WinThor (via agente). O app pode LER, nunca gravar.
-- - Nada aqui altera saldo de posicao do WMS (estoque_posicoes): o saldo por endereco vem
--   das movimentacoes do WMS. O WinThor serve de cadastro, demanda e conciliacao.
-- - chave = CHAVE_REF montada pelo agente (codigos com zeros a esquerda, separados por |):
--   chave de upsert e de paginacao. Colunas naturais (codprod...) ficam separadas e indexadas.
-- - hash = sha1 do conteudo: o agente so regrava a linha quando o hash muda (economia de
--   escrita no plano free do Turso).
-- - Datas em ISO 8601 com fuso de Brasilia: 'YYYY-MM-DDTHH:MM:SS-03:00'.
-- - Quantidades REAL (produto em KG, ate 4 casas). Codigos TEXT (codprod casa com
--   produtos.codigo do WMS, que e texto).

CREATE TABLE IF NOT EXISTS winthor_produtos (
  chave TEXT PRIMARY KEY,
  codprod TEXT NOT NULL,
  descricao TEXT,
  unidade TEXT,
  embalagem TEXT,
  qtunitcx REAL,                         -- unidades por caixa (fator de quebra)
  pesovariavel TEXT,                     -- 'S' | 'N' como vem do WinThor
  peso_variavel INTEGER NOT NULL DEFAULT 0, -- 1 se PESOVARIAVEL = 'S'
  tipo_estoque TEXT,                     -- 'FR' | 'PA' | ...
  peso_liq REAL,
  peso_bruto REAL,
  codauxiliar TEXT,                      -- EAN (atributo, nao chave)
  codfornec TEXT,                        -- fornecedor (filtro da importacao, igual D860)
  ativo INTEGER NOT NULL DEFAULT 1,      -- 0 se DTEXCLUSAO preenchida
  dt_cadastro TEXT,
  dt_exclusao TEXT,
  dt_ult_alter TEXT,
  hash TEXT NOT NULL,
  sincronizado_em TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_winthor_produtos_codprod ON winthor_produtos(codprod);
CREATE INDEX IF NOT EXISTS idx_winthor_produtos_codauxiliar ON winthor_produtos(codauxiliar);
CREATE INDEX IF NOT EXISTS idx_winthor_produtos_codfornec ON winthor_produtos(codfornec);

-- Estoque do WinThor por filial (PCEST). qt_est_ger (QTESTGER, gerencial) e a referencia do
-- WMS; qt_est (QTEST, contabil) fica so pra consulta. qt_disponivel_calc e calculado pelo
-- agente: qt_est_ger - qt_reserv - qt_bloqueada - qt_pendente (A VALIDAR com a tela do WinThor).
CREATE TABLE IF NOT EXISTS winthor_estoque (
  chave TEXT PRIMARY KEY,
  codfilial TEXT NOT NULL,
  codprod TEXT NOT NULL,
  qt_est_ger REAL NOT NULL DEFAULT 0,
  qt_est REAL NOT NULL DEFAULT 0,
  qt_reserv REAL NOT NULL DEFAULT 0,
  qt_bloqueada REAL NOT NULL DEFAULT 0,
  qt_pendente REAL NOT NULL DEFAULT 0,
  qt_indeniz REAL NOT NULL DEFAULT 0,
  qt_disponivel_calc REAL NOT NULL DEFAULT 0,
  dthora_ult_alt_disp TEXT,
  hash TEXT NOT NULL,
  sincronizado_em TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_winthor_estoque_filial_prod ON winthor_estoque(codfilial, codprod);
CREATE INDEX IF NOT EXISTS idx_winthor_estoque_codprod ON winthor_estoque(codprod);

-- Controle: 1 linha por etapa ('estoque', 'produtos'; na Fase 2 'cargas').
-- ultimo_valor/ultima_chave = cursor do incremental (data no formato do Oracle
-- 'YYYY-MM-DD HH:MM:SS', volta direto pro TO_DATE). So avanca junto com a gravacao da pagina,
-- na mesma transacao. ultima_completa = fim da ultima carga completa (reconciliacao diaria).
-- Monitoramento: ultima_execucao_ok parada = agente parado ou Oracle fora.
CREATE TABLE IF NOT EXISTS sync_checkpoints (
  fonte TEXT PRIMARY KEY,
  ultimo_valor TEXT,
  ultima_chave TEXT,
  ultima_completa TEXT,
  ultima_execucao_ok TEXT,
  ultima_tentativa TEXT,
  status TEXT,                           -- 'ok' | 'erro'
  ultimo_erro TEXT,
  linhas_ultima_execucao INTEGER,
  atualizado_em TEXT NOT NULL
);

-- 1 linha por execucao de etapa que gravou algo, carga completa ou erro (ciclo sem mudanca
-- nao gera linha). Guarda 30 dias (limpeza na carga completa diaria).
CREATE TABLE IF NOT EXISTS sync_execucoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  fonte TEXT NOT NULL,
  modo TEXT NOT NULL CHECK (modo IN ('incremental', 'completa')),
  origem TEXT NOT NULL,                  -- 'oracle' | 'mock'
  iniciado_em TEXT NOT NULL,
  finalizado_em TEXT,
  registros_lidos INTEGER DEFAULT 0,
  registros_gravados INTEGER DEFAULT 0,
  duracao_ms INTEGER,
  status TEXT NOT NULL,                  -- 'ok' | 'erro' | 'interrompida'
  erro TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_execucoes_iniciado ON sync_execucoes(iniciado_em);

-- Conciliacao (versao Fase 1): estoque gerencial do WinThor x soma das posicoes do WMS.
-- A formula completa da secao 4.2 (+ faturado em cargas ainda nao expedidas) entra na Fase 5.
-- So LEITURA das tabelas do WMS (produtos, estoque_posicoes): precisa que elas existam no
-- mesmo banco (Turso, ou copia local do data.sqlite pra teste).
-- diferenca > 0 = falta enderecar; < 0 = endereco com mais do que o WinThor tem.
CREATE VIEW IF NOT EXISTS vw_conciliacao_estoque AS
SELECT
  e.codfilial,
  e.codprod,
  wp.descricao,
  wp.unidade,
  e.qt_est_ger,
  e.qt_reserv,
  e.qt_bloqueada,
  e.qt_pendente,
  e.qt_disponivel_calc,
  COALESCE(wms.qt_enderecada, 0) AS qt_enderecada,
  COALESCE(wms.posicoes, 0) AS posicoes,
  ROUND(e.qt_est_ger - COALESCE(wms.qt_enderecada, 0), 6) AS diferenca,
  e.sincronizado_em
FROM winthor_estoque e
LEFT JOIN winthor_produtos wp ON wp.codprod = e.codprod
LEFT JOIN (
  SELECT p.codigo, ROUND(SUM(ep.quantidade), 6) AS qt_enderecada, COUNT(*) AS posicoes
  FROM estoque_posicoes ep
  JOIN produtos p ON p.id = ep.produto_id
  GROUP BY p.codigo
) wms ON wms.codigo = e.codprod;
