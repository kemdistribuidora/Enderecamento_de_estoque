-- =====================================================================================
-- Exploracao do WinThor (Oracle 19c) para a integracao do WMS - SOMENTE LEITURA
-- =====================================================================================
-- Rodar no SQL Developer com o usuario KEMREAD, um bloco por vez (Ctrl+Enter na consulta).
-- Tudo aqui e SELECT, com filtro de data e/ou FETCH FIRST para nao pesar no ERP.
-- Evite rodar em horario de pico do faturamento.
--
-- Objetivo: confirmar as HIPOTESES de tabela/coluna usadas pelo agente
-- (sync-agent/src/oracle/consultas.ts) antes de ligar SYNC_FONTE=oracle.
-- Depois de confirmar, rode "npm run testar:conexao" no sync-agent: ele le 1 linha de
-- cada consulta e aponta a coluna errada (ORA-00904 = nome de coluna invalido).
--
-- Ajuste antes de rodar: filial '1' (WINTHOR_FILIAL) e o dono das tabelas, se precisar.
-- =====================================================================================


-- -------------------------------------------------------------------------------------
-- 0. SESSAO, VERSAO E DONO DAS TABELAS
-- -------------------------------------------------------------------------------------

-- 0.1 Quem sou eu / schema atual
SELECT SYS_CONTEXT('USERENV', 'SESSION_USER')   AS usuario,
       SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS schema_atual,
       SYS_CONTEXT('USERENV', 'DB_NAME')        AS banco
  FROM DUAL;

-- 0.2 Versao (o agente usa modo thin: precisa 12.1+; aqui ja confirmado 19c)
SELECT * FROM PRODUCT_COMPONENT_VERSION;

-- 0.3 Em qual schema (OWNER) estao as tabelas PC*?
--     Se o OWNER for diferente do usuario e nao houver sinonimo (0.4), preencher
--     WINTHOR_DB_SCHEMA=<OWNER> no sync-agent/.env.
SELECT owner, table_name, num_rows, last_analyzed
  FROM ALL_TABLES
 WHERE table_name IN ('PCPRODUT', 'PCEMBALAGEM', 'PCEST', 'PCLOTE', 'PCPEDC', 'PCPEDI',
                      'PCCARREG', 'PCCLIENT', 'PCMOV', 'PCNFENT', 'PCFILIAL')
 ORDER BY table_name, owner;

-- 0.4 Sinonimos (se existirem, da para usar o nome sem prefixo)
SELECT owner, synonym_name, table_owner, table_name
  FROM ALL_SYNONYMS
 WHERE synonym_name IN ('PCPRODUT', 'PCEMBALAGEM', 'PCEST', 'PCLOTE', 'PCPEDC', 'PCPEDI',
                        'PCCARREG', 'PCCLIENT', 'PCMOV', 'PCNFENT')
 ORDER BY synonym_name;

-- 0.5 Privilegios do usuario (confirmar que e so SELECT / READ)
SELECT privilege, COUNT(*) AS objetos
  FROM ALL_TAB_PRIVS
 WHERE grantee = SYS_CONTEXT('USERENV', 'SESSION_USER')
 GROUP BY privilege;
SELECT * FROM SESSION_PRIVS ORDER BY privilege;

-- 0.6 Filiais cadastradas (confirmar o codigo da filial 1 e o tipo: texto ou numero)
SELECT codigo, razaosocial, fantasia FROM PCFILIAL ORDER BY codigo;


-- -------------------------------------------------------------------------------------
-- 1. DICIONARIO: COLUNAS, CHAVES E INDICES
-- -------------------------------------------------------------------------------------

-- 1.1 Todas as colunas das tabelas da integracao
SELECT table_name, column_id, column_name, data_type, data_length, data_precision, data_scale, nullable
  FROM ALL_TAB_COLUMNS
 WHERE table_name IN ('PCPRODUT', 'PCEMBALAGEM', 'PCEST', 'PCLOTE', 'PCPEDC', 'PCPEDI',
                      'PCCARREG', 'PCCLIENT', 'PCMOV', 'PCNFENT')
 ORDER BY table_name, column_id;

-- 1.2 HIPOTESES do agente: existe ou nao? (linha com EXISTE = 'NAO' precisa de ajuste em
--     sync-agent/src/oracle/consultas.ts e sync-agent/src/entidades.ts)
WITH hipoteses (tabela, coluna) AS (
  SELECT 'PCPRODUT', 'CODPROD' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'DESCRICAO' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'EMBALAGEM' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'UNIDADE' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'QTUNITCX' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'PESOBRUTO' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'PESOLIQ' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'ALTURAM3' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'LARGURAM3' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'COMPRIMENTOM3' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'VOLUME' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'CODAUXILIAR' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'CODFORNEC' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'CODEPTO' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'CODSEC' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'DTCADASTRO' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'DTEXCLUSAO' FROM DUAL UNION ALL
  SELECT 'PCPRODUT', 'DTULTALTER' FROM DUAL UNION ALL
  SELECT 'PCEMBALAGEM', 'CODFILIAL' FROM DUAL UNION ALL
  SELECT 'PCEMBALAGEM', 'CODAUXILIAR' FROM DUAL UNION ALL
  SELECT 'PCEMBALAGEM', 'CODPROD' FROM DUAL UNION ALL
  SELECT 'PCEMBALAGEM', 'EMBALAGEM' FROM DUAL UNION ALL
  SELECT 'PCEMBALAGEM', 'UNIDADE' FROM DUAL UNION ALL
  SELECT 'PCEMBALAGEM', 'QTUNIT' FROM DUAL UNION ALL
  SELECT 'PCEST', 'CODFILIAL' FROM DUAL UNION ALL
  SELECT 'PCEST', 'CODPROD' FROM DUAL UNION ALL
  SELECT 'PCEST', 'QTESTGER' FROM DUAL UNION ALL
  SELECT 'PCEST', 'QTRESERV' FROM DUAL UNION ALL
  SELECT 'PCEST', 'QTBLOQUEADA' FROM DUAL UNION ALL
  SELECT 'PCEST', 'QTPENDENTE' FROM DUAL UNION ALL
  SELECT 'PCEST', 'QTINDENIZ' FROM DUAL UNION ALL
  SELECT 'PCEST', 'DTULTENT' FROM DUAL UNION ALL
  SELECT 'PCEST', 'DTULTSAIDA' FROM DUAL UNION ALL
  SELECT 'PCLOTE', 'CODFILIAL' FROM DUAL UNION ALL
  SELECT 'PCLOTE', 'CODPROD' FROM DUAL UNION ALL
  SELECT 'PCLOTE', 'NUMLOTE' FROM DUAL UNION ALL
  SELECT 'PCLOTE', 'DTFABRICACAO' FROM DUAL UNION ALL
  SELECT 'PCLOTE', 'DTVALIDADE' FROM DUAL UNION ALL
  SELECT 'PCLOTE', 'QT' FROM DUAL UNION ALL
  SELECT 'PCPEDC', 'NUMPED' FROM DUAL UNION ALL
  SELECT 'PCPEDC', 'CODFILIAL' FROM DUAL UNION ALL
  SELECT 'PCPEDC', 'DATA' FROM DUAL UNION ALL
  SELECT 'PCPEDC', 'CODCLI' FROM DUAL UNION ALL
  SELECT 'PCPEDC', 'POSICAO' FROM DUAL UNION ALL
  SELECT 'PCPEDC', 'NUMCAR' FROM DUAL UNION ALL
  SELECT 'PCPEDC', 'DTFAT' FROM DUAL UNION ALL
  SELECT 'PCPEDC', 'VLTOTAL' FROM DUAL UNION ALL
  SELECT 'PCPEDC', 'TOTPESO' FROM DUAL UNION ALL
  SELECT 'PCPEDC', 'NUMITENS' FROM DUAL UNION ALL
  SELECT 'PCCLIENT', 'CODCLI' FROM DUAL UNION ALL
  SELECT 'PCCLIENT', 'CLIENTE' FROM DUAL UNION ALL
  SELECT 'PCPEDI', 'NUMPED' FROM DUAL UNION ALL
  SELECT 'PCPEDI', 'NUMSEQ' FROM DUAL UNION ALL
  SELECT 'PCPEDI', 'CODPROD' FROM DUAL UNION ALL
  SELECT 'PCPEDI', 'QT' FROM DUAL UNION ALL
  SELECT 'PCPEDI', 'PVENDA' FROM DUAL UNION ALL
  SELECT 'PCPEDI', 'POSICAO' FROM DUAL UNION ALL
  SELECT 'PCCARREG', 'NUMCAR' FROM DUAL UNION ALL
  SELECT 'PCCARREG', 'DATAMON' FROM DUAL UNION ALL
  SELECT 'PCCARREG', 'DTSAIDA' FROM DUAL UNION ALL
  SELECT 'PCCARREG', 'DESTINO' FROM DUAL UNION ALL
  SELECT 'PCCARREG', 'CODMOTORISTA' FROM DUAL UNION ALL
  SELECT 'PCCARREG', 'CODVEICULO' FROM DUAL UNION ALL
  SELECT 'PCCARREG', 'TOTPESO' FROM DUAL UNION ALL
  SELECT 'PCCARREG', 'TOTVOLUME' FROM DUAL
)
SELECT h.tabela, h.coluna,
       CASE WHEN c.column_name IS NULL THEN 'NAO' ELSE 'SIM' END AS existe,
       c.data_type, c.data_length, c.data_precision, c.data_scale
  FROM hipoteses h
  LEFT JOIN (SELECT DISTINCT table_name, column_name, data_type, data_length, data_precision, data_scale
               FROM ALL_TAB_COLUMNS) c
    ON c.table_name = h.tabela AND c.column_name = h.coluna
 ORDER BY existe, h.tabela, h.coluna;

-- 1.3 Colunas DATE: candidatas a "data de alteracao" para sincronizacao incremental
SELECT table_name, column_name
  FROM ALL_TAB_COLUMNS
 WHERE table_name IN ('PCPRODUT', 'PCEMBALAGEM', 'PCEST', 'PCLOTE', 'PCPEDC', 'PCPEDI', 'PCCARREG', 'PCMOV', 'PCNFENT')
   AND data_type = 'DATE'
 ORDER BY table_name, column_name;

-- 1.4 Chaves primarias / unicas (define a chave de upsert no espelho)
SELECT c.table_name, c.constraint_name, c.constraint_type, cc.position, cc.column_name
  FROM ALL_CONSTRAINTS c
  JOIN ALL_CONS_COLUMNS cc ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name
 WHERE c.table_name IN ('PCPRODUT', 'PCEMBALAGEM', 'PCEST', 'PCLOTE', 'PCPEDC', 'PCPEDI', 'PCCARREG')
   AND c.constraint_type IN ('P', 'U')
 ORDER BY c.table_name, c.constraint_name, cc.position;

-- 1.5 Indices (filtro do agente por data so e leve se a coluna tiver indice)
SELECT i.table_name, i.index_name, i.uniqueness, ic.column_position, ic.column_name
  FROM ALL_INDEXES i
  JOIN ALL_IND_COLUMNS ic ON ic.index_owner = i.owner AND ic.index_name = i.index_name
 WHERE i.table_name IN ('PCPRODUT', 'PCEMBALAGEM', 'PCEST', 'PCLOTE', 'PCPEDC', 'PCPEDI', 'PCCARREG')
 ORDER BY i.table_name, i.index_name, ic.column_position;

-- 1.6 Triggers de auditoria (podem indicar onde a data de alteracao e gravada)
SELECT table_name, trigger_name, triggering_event, status
  FROM ALL_TRIGGERS
 WHERE table_name IN ('PCPRODUT', 'PCEST', 'PCPEDC', 'PCPEDI', 'PCCARREG')
 ORDER BY table_name, trigger_name;


-- -------------------------------------------------------------------------------------
-- 2. PRODUTOS E EMBALAGENS
-- -------------------------------------------------------------------------------------

-- 2.1 Amostra de produtos (peso, dimensoes, embalagem)
SELECT p.codprod, p.descricao, p.embalagem, p.unidade, p.qtunitcx, p.pesobruto, p.pesoliq,
       p.alturam3, p.larguram3, p.comprimentom3, p.volume, p.codauxiliar, p.codfornec,
       p.dtcadastro, p.dtexclusao, p.dtultalter
  FROM PCPRODUT p
 ORDER BY p.codprod
 FETCH FIRST 50 ROWS ONLY;

-- 2.2 DTULTALTER serve para incremental? (preenchimento e datas recentes)
--     Se COM_DATA for baixo ou MAIOR_DATA antiga, usar PRODUTOS_MODO=snapshot.
SELECT COUNT(*)                                            AS total,
       COUNT(p.dtultalter)                                 AS com_data,
       MIN(p.dtultalter)                                   AS menor_data,
       MAX(p.dtultalter)                                   AS maior_data,
       SUM(CASE WHEN p.dtultalter >= SYSDATE - 7 THEN 1 ELSE 0 END) AS alterados_7_dias,
       SUM(CASE WHEN p.dtexclusao IS NOT NULL THEN 1 ELSE 0 END)     AS excluidos
  FROM PCPRODUT p;

-- 2.3 Produtos alterados nas ultimas 24h (o que o incremental leria)
SELECT p.codprod, p.descricao, p.dtultalter
  FROM PCPRODUT p
 WHERE p.dtultalter >= SYSDATE - 1
 ORDER BY p.dtultalter DESC
 FETCH FIRST 50 ROWS ONLY;

-- 2.4 Unidades e embalagens em uso (ja vimos UN, KG, CX, FD, BD, DP, SC no D860)
SELECT p.unidade, COUNT(*) AS produtos
  FROM PCPRODUT p
 WHERE p.dtexclusao IS NULL
 GROUP BY p.unidade
 ORDER BY produtos DESC;

-- 2.5 Embalagens/EAN da filial
SELECT e.codfilial, e.codauxiliar, e.codprod, e.embalagem, e.unidade, e.qtunit
  FROM PCEMBALAGEM e
 WHERE e.codfilial = '1'
 ORDER BY e.codprod, e.qtunit
 FETCH FIRST 50 ROWS ONLY;

-- 2.6 Volume e duplicidade de EAN na filial (se DUPLICADOS > 0, a chave
--     CODFILIAL + CODAUXILIAR do espelho precisa incluir CODPROD)
SELECT COUNT(*) AS linhas,
       COUNT(DISTINCT e.codauxiliar) AS eans_distintos,
       COUNT(*) - COUNT(DISTINCT e.codauxiliar) AS duplicados
  FROM PCEMBALAGEM e
 WHERE e.codfilial = '1';


-- -------------------------------------------------------------------------------------
-- 3. ESTOQUE (PCEST) E LOTES
-- -------------------------------------------------------------------------------------

-- 3.1 Amostra do estoque da filial, com o disponivel calculado pela HIPOTESE do agente
--     (comparar QT_DISPONIVEL_CALC com o disponivel que a tela do WinThor mostra)
SELECT s.codfilial, s.codprod, p.descricao, p.unidade,
       s.qtestger, s.qtreserv, s.qtbloqueada, s.qtpendente, s.qtindeniz,
       s.qtestger - NVL(s.qtreserv, 0) - NVL(s.qtbloqueada, 0) - NVL(s.qtpendente, 0) AS qt_disponivel_calc,
       s.dtultent, s.dtultsaida
  FROM PCEST s
  JOIN PCPRODUT p ON p.codprod = s.codprod
 WHERE s.codfilial = '1'
   AND s.qtestger <> 0
 ORDER BY s.codprod
 FETCH FIRST 50 ROWS ONLY;

-- 3.2 Volume do PCEST na filial (define o custo do snapshot a cada 10 min)
SELECT COUNT(*) AS linhas,
       SUM(CASE WHEN s.qtestger <> 0 THEN 1 ELSE 0 END) AS com_estoque,
       SUM(CASE WHEN s.qtestger < 0 THEN 1 ELSE 0 END)  AS estoque_negativo
  FROM PCEST s
 WHERE s.codfilial = '1';

-- 3.3 Conferir com o D860: escolha 3 produtos que voce conhece e compare QTESTGER com a
--     7a coluna do arquivo D860. Se bater, o D860 = gerencial (fisico com entrada sistemica).
SELECT s.codprod, p.descricao, s.qtestger, s.qtreserv, s.qtbloqueada, s.qtpendente
  FROM PCEST s
  JOIN PCPRODUT p ON p.codprod = s.codprod
 WHERE s.codfilial = '1'
   AND s.codprod IN (0, 0, 0)  -- << trocar pelos codigos
 ORDER BY s.codprod;

-- 3.4 Lotes: amostra e volume
SELECT l.codfilial, l.codprod, l.numlote, l.dtfabricacao, l.dtvalidade, l.qt
  FROM PCLOTE l
 WHERE l.codfilial = '1'
 ORDER BY l.dtvalidade DESC
 FETCH FIRST 50 ROWS ONLY;

SELECT COUNT(*) AS linhas,
       SUM(CASE WHEN l.qt > 0 THEN 1 ELSE 0 END) AS com_saldo,
       SUM(CASE WHEN l.dtvalidade >= TRUNC(SYSDATE) THEN 1 ELSE 0 END) AS dentro_validade
  FROM PCLOTE l
 WHERE l.codfilial = '1';

-- 3.5 Lote x estoque: a soma dos lotes bate com o gerencial? (so produtos com lote)
SELECT s.codprod, s.qtestger, lt.qt_lotes, s.qtestger - lt.qt_lotes AS diferenca
  FROM PCEST s
  JOIN (SELECT l.codprod, SUM(l.qt) AS qt_lotes
          FROM PCLOTE l
         WHERE l.codfilial = '1'
         GROUP BY l.codprod) lt ON lt.codprod = s.codprod
 WHERE s.codfilial = '1'
 ORDER BY ABS(s.qtestger - lt.qt_lotes) DESC
 FETCH FIRST 30 ROWS ONLY;


-- -------------------------------------------------------------------------------------
-- 4. PEDIDOS E ITENS
-- -------------------------------------------------------------------------------------

-- 4.1 Pedidos dos ultimos 3 dias
SELECT c.numped, c.codfilial, c.data, c.codcli, cl.cliente, c.posicao, c.numcar, c.dtfat,
       c.vltotal, c.totpeso, c.numitens
  FROM PCPEDC c
  LEFT JOIN PCCLIENT cl ON cl.codcli = c.codcli
 WHERE c.codfilial = '1'
   AND c.data >= TRUNC(SYSDATE) - 3
 ORDER BY c.data DESC, c.numped DESC
 FETCH FIRST 50 ROWS ONLY;

-- 4.2 Distribuicao por POSICAO na janela que o agente le (15 dias + abertos ate 90 dias)
SELECT c.posicao,
       COUNT(*) AS pedidos,
       SUM(CASE WHEN c.data >= TRUNC(SYSDATE) - 15 THEN 1 ELSE 0 END) AS ultimos_15_dias,
       MIN(c.data) AS mais_antigo
  FROM PCPEDC c
 WHERE c.codfilial = '1'
   AND (c.data >= TRUNC(SYSDATE) - 15
        OR (c.posicao NOT IN ('F', 'C') AND c.data >= TRUNC(SYSDATE) - 90))
 GROUP BY c.posicao
 ORDER BY pedidos DESC;

-- 4.3 Valores distintos de POSICAO (confirmar o significado de cada letra)
SELECT c.posicao, COUNT(*) AS pedidos_90_dias
  FROM PCPEDC c
 WHERE c.data >= TRUNC(SYSDATE) - 90
 GROUP BY c.posicao
 ORDER BY c.posicao;

-- 4.4 Itens de um pedido (trocar o numero)
SELECT i.numped, i.numseq, i.codprod, p.descricao, i.qt, i.pvenda, i.posicao
  FROM PCPEDI i
  JOIN PCPRODUT p ON p.codprod = i.codprod
 WHERE i.numped = 0  -- << trocar por um NUMPED do 4.1
 ORDER BY i.numseq;

-- 4.5 NUMSEQ e unico dentro do pedido? (se REPETIDOS > 0, chave dos itens precisa mudar)
SELECT COUNT(*) AS itens, COUNT(DISTINCT i.numped || '-' || i.numseq) AS pares_distintos,
       COUNT(*) - COUNT(DISTINCT i.numped || '-' || i.numseq) AS repetidos
  FROM PCPEDI i
 WHERE i.numped IN (SELECT c.numped FROM PCPEDC c WHERE c.codfilial = '1' AND c.data >= TRUNC(SYSDATE) - 3);

-- 4.6 Volume de itens na janela de 15 dias (custo de reler itens)
SELECT COUNT(*) AS itens_15_dias
  FROM PCPEDI i
 WHERE i.numped IN (SELECT c.numped FROM PCPEDC c WHERE c.codfilial = '1' AND c.data >= TRUNC(SYSDATE) - 15);


-- -------------------------------------------------------------------------------------
-- 5. CARREGAMENTOS
-- -------------------------------------------------------------------------------------

-- 5.1 Cargas montadas nos ultimos 7 dias
SELECT g.numcar, g.datamon, g.dtsaida, g.destino, g.codmotorista, g.codveiculo, g.totpeso, g.totvolume
  FROM PCCARREG g
 WHERE g.datamon >= TRUNC(SYSDATE) - 7
 ORDER BY g.datamon DESC
 FETCH FIRST 50 ROWS ONLY;

-- 5.2 PCCARREG tem filial? (se tiver, o agente deve filtrar)
SELECT column_name FROM ALL_TAB_COLUMNS
 WHERE table_name = 'PCCARREG' AND column_name LIKE '%FILIAL%';

-- 5.3 Cargas sem data de saida (abertas) e mais antigas
SELECT COUNT(*) AS abertas, MIN(g.datamon) AS mais_antiga
  FROM PCCARREG g
 WHERE g.dtsaida IS NULL
   AND g.datamon >= TRUNC(SYSDATE) - 90;

-- 5.4 Pedidos de uma carga (trocar o numero)
SELECT c.numcar, c.numped, c.posicao, c.totpeso
  FROM PCPEDC c
 WHERE c.numcar = 0  -- << trocar por um NUMCAR do 5.1
 ORDER BY c.numped;


-- -------------------------------------------------------------------------------------
-- 6. MOVIMENTACOES E ENTRADAS (so exploracao nesta fase, sem espelho)
-- -------------------------------------------------------------------------------------
-- PCMOV costuma ser a maior tabela do WinThor: SEMPRE filtrar por data curta.

-- 6.1 Movimentacoes do ultimo dia
SELECT m.*
  FROM PCMOV m
 WHERE m.dtmov >= TRUNC(SYSDATE) - 1
   AND m.codfilial = '1'
 FETCH FIRST 50 ROWS ONLY;

-- 6.2 Tipos de operacao no ultimo dia (entender CODOPER: E entrada, S saida, etc.)
SELECT m.codoper, COUNT(*) AS linhas
  FROM PCMOV m
 WHERE m.dtmov >= TRUNC(SYSDATE) - 1
   AND m.codfilial = '1'
 GROUP BY m.codoper
 ORDER BY linhas DESC;

-- 6.3 Notas de entrada dos ultimos 7 dias
SELECT n.*
  FROM PCNFENT n
 WHERE n.dtent >= TRUNC(SYSDATE) - 7
   AND n.codfilial = '1'
 FETCH FIRST 50 ROWS ONLY;


-- -------------------------------------------------------------------------------------
-- 7. DEPOIS DE LIGAR O AGENTE
-- -------------------------------------------------------------------------------------

-- 7.1 Sessao do agente visivel (precisa de acesso a V$SESSION; se der ORA-00942, pedir ao DBA)
SELECT sid, serial#, username, module, action, client_info, status, logon_time
  FROM V$SESSION
 WHERE module = 'WMS-KEM-SYNC';
