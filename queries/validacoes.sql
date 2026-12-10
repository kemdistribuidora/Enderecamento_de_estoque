-- Validacoes pendentes da integracao WinThor (docs/INTEGRACAO_WINTHOR.md secao 9).
-- Rodar no SQL Developer com o usuario KEMREAD. So SELECT, todas leves (filtradas).
-- Anotar o resultado de cada bloco e passar pro Claude ajustar o agente se precisar.

-- =========================================================================================
-- Pendencia 1: disponivel calculado bate com a tela do WinThor?
-- Comparar DISPONIVEL_CALC com o disponivel da tela de estoque (rotina 105 ou equivalente).
-- Produto 3 esperado: 255,0427 (em 10/12/2026; muda com o tempo, comparar no mesmo momento).
-- =========================================================================================
SELECT codprod, qtestger, qtreserv, qtbloqueada, qtpendente, qtindeniz,
       qtestger - qtreserv - qtbloqueada - qtpendente AS disponivel_calc,
       qtestger - qtreserv - qtbloqueada - qtpendente - qtindeniz AS disponivel_sem_indeniz,
       dthoraultaltdisp
FROM pcest
WHERE codfilial = '1'
  AND codprod IN (3, 330, 1184, 2110, 4156);

-- Resultado 10/12: os 5 acima tem QTINDENIZ = 0 (as duas formulas empatam). Decide com um
-- produto COM indenizacao: rodar e comparar na tela do WinThor, no mesmo momento.
--   tela = DISPONIVEL_CALC        -> formula atual fica (QTINDENIZ nao desconta)
--   tela = DISPONIVEL_SEM_INDENIZ -> agente passa a descontar QTINDENIZ
-- 2064 e o caso mais claro: QTINDENIZ = QTESTGER (32), entao uma das colunas da 0.
SELECT codprod, qtestger, qtreserv, qtbloqueada, qtpendente, qtindeniz,
       qtestger - qtreserv - qtbloqueada - qtpendente AS disponivel_calc,
       qtestger - qtreserv - qtbloqueada - qtpendente - qtindeniz AS disponivel_sem_indeniz
FROM pcest
WHERE codfilial = '1'
  AND codprod IN (2064, 2006, 2077);
-- Resultado 10/12: QTINDENIZ = QTBLOQUEADA nos 3 (indenizacao ja esta no bloqueado).
-- Formula atual confirmada. Conferencia geral (esperado 0: nenhum produto com indenizacao
-- maior que o bloqueado). Resultado 10/12: 0.
SELECT COUNT(*) AS indeniz_maior_que_bloqueada
FROM pcest
WHERE codfilial = '1' AND NVL(qtindeniz, 0) > NVL(qtbloqueada, 0);

-- =========================================================================================
-- Pendencia 3: PCPEDI.DTULTLALTER esta preenchida? (base do incremental dos itens, Fase 2)
-- =========================================================================================
SELECT COUNT(*) AS itens, COUNT(dtultlalter) AS com_dtultlalter, MAX(dtultlalter) AS ultima
FROM pcpedi
WHERE data >= TRUNC(SYSDATE) - 2;

-- =========================================================================================
-- Pendencia 4: PCPRODUT.DTULTALTER existe e e atualizada?
-- Se MAX for antiga ou COM_DTULTALTER ~ 0: usar PRODUTOS_MODO=completa no .env do agente.
-- =========================================================================================
SELECT COUNT(*) AS produtos, COUNT(dtultalter) AS com_dtultalter,
       MAX(dtultalter) AS ultima_alteracao, MAX(dtcadastro) AS ultimo_cadastro
FROM pcprodut;

-- Tem hora na DTULTALTER? (se todas forem 00:00, o incremental de produtos rele o dia todo:
-- funciona, so le um pouco mais)
SELECT TO_CHAR(dtultalter, 'YYYY-MM-DD HH24:MI:SS') AS dtultalter
FROM pcprodut
WHERE dtultalter >= TRUNC(SYSDATE) - 7
ORDER BY dtultalter DESC
FETCH FIRST 10 ROWS ONLY;

-- =========================================================================================
-- Pendencia 5: nome completo da coluna "data da ultima situacao" da PCPEDC
-- =========================================================================================
SELECT column_name, data_type
FROM all_tab_columns
WHERE table_name = 'PCPEDC' AND column_name LIKE 'DATAULTIMASIT%';

-- =========================================================================================
-- Carga no ERP: o filtro do incremental do estoque usa indice?
-- Se nao houver indice em DTHORAULTALTDISP, a consulta varre o PCEST inteiro (pequeno:
-- produto x filial), mas vale saber. Nao pedir indice a TOTVS sem necessidade.
-- =========================================================================================
SELECT i.index_name, c.column_name, c.column_position
FROM all_indexes i
JOIN all_ind_columns c ON c.index_owner = i.owner AND c.index_name = i.index_name
WHERE i.table_name = 'PCEST'
ORDER BY i.index_name, c.column_position;

-- Volume: quantas linhas a carga completa diaria le (esperado: alguns milhares no maximo)
SELECT COUNT(*) AS linhas_pcest_filial1,
       SUM(CASE WHEN qtestger > 0 THEN 1 ELSE 0 END) AS com_estoque,
       SUM(CASE WHEN dthoraultaltdisp IS NULL THEN 1 ELSE 0 END) AS sem_dthora
FROM pcest
WHERE codfilial = '1';

SELECT COUNT(*) AS linhas_pcprodut FROM pcprodut;
