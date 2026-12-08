# Agente de sincronização WinThor → WMS

Lê dados do WinThor (Oracle 19c, usuário somente leitura) e grava em **tabelas espelho próprias** (`winthor_*`) no banco do WMS (Turso). Roda **separado do app**, numa máquina com IP liberado pela TOTVS (PC na Kem ou VPS com IP fixo). Vercel e Render não têm IP fixo, por isso não rodam o agente.

> Situação atual: o IP ainda não foi liberado. Tudo roda e é testado com a **fonte mock** (JSON de exemplo) e um **SQLite local**. Nada aqui toca no Turso de produção nem no deploy.

## O que o agente garante

| Regra | Como é garantida |
|---|---|
| Nunca escreve no WinThor | Usuário KEMREAD já é read-only. No agente: todo SQL passa por `garantirSomenteLeitura` (só `SELECT`/`WITH`, bloqueia `FOR UPDATE`, DML, DDL e PL/SQL). Cada entidade roda em `SET TRANSACTION READ ONLY` e o agente nunca chama `commit`. |
| Não mexe no saldo das posições do WMS | Só grava em tabelas `winthor_*` e `sync_*` (`exigirTabelaDoAgente`). `estoque_posicoes`, `movimentacoes`, `produtos` e `estoque_erp_saldo` nunca são tocadas. |
| Não grava em produção sem querer | Destino padrão = arquivo local. Para um destino remoto (`libsql://`, `https://`) é preciso `SYNC_PERMITIR_REMOTO=1`. |
| Não afeta o app online | Pasta separada com `package.json` próprio, fora de `backend/` e `frontend/` (Render e Vercel não fazem build dela). A migration não está no `schema.sql` do backend, que roda em todo boot. |
| Checkpoint não corrompe | Cada página (upserts, itens e checkpoint) grava numa transação só. Se o Oracle cair, o checkpoint fica na última página gravada inteira. |
| Sem credencial no código | Tudo vem do `sync-agent/.env` (no `.gitignore`). A senha nunca aparece no log. |

## Estrutura

```
sync-agent/
  .env.example              variáveis (copiar para .env)
  migrations/001_espelho_winthor.sql   tabelas espelho + controle + view de conciliação
  mock/*.json               dados de exemplo com os nomes de coluna do WinThor
  src/
    config.ts               lê .env, valida, trava de destino remoto
    entidades.ts            mapeamento coluna WinThor → coluna espelho
    oracle/consultas.ts     TODOS os SELECT (hipóteses de coluna marcadas)
    oracle/somente-leitura.ts   trava de SQL
    fonte/tipos.ts          interface FonteDados
    fonte/oracle.ts         node-oracledb modo thin, sessão WMS-KEM-SYNC
    fonte/mock.ts           mesma ordem/paginação/filtro da consulta real, em JS
    destino/turso.ts        upsert por hash, checkpoint, log de execução
    destino/migracoes.ts    aplica migrations/*.sql
    sync.ts                 ciclo: entidades vencidas → páginas → grava
    index.ts                CLI
  scripts/testar-sync.ts    testes (SQLite temporário + mock)
../queries/exploracao.sql   consultas para rodar no SQL Developer
```

## O que é sincronizado

| Entidade | Tabela WinThor (hipótese) | Espelho | Modo | Intervalo padrão |
|---|---|---|---|---|
| produtos | PCPRODUT | `winthor_produtos` | incremental por `DTULTALTER` (ou snapshot) | 60 min |
| embalagens | PCEMBALAGEM | `winthor_embalagens` | snapshot da filial | 60 min |
| estoque | PCEST | `winthor_estoque` | snapshot da filial | 10 min |
| lotes | PCLOTE | `winthor_lotes` | snapshot da filial | 30 min |
| pedidos + itens | PCPEDC (+PCCLIENT), PCPEDI | `winthor_pedidos`, `winthor_pedidos_itens` | janela: últimos 15 dias + não F/C até 90 dias | 10 min |
| cargas | PCCARREG | `winthor_cargas` | janela: últimos 15 dias + sem saída até 90 dias | 10 min |

- **incremental**: lê só o que mudou desde o checkpoint (data, chave). Em cada execução relê `SYNC_SOBREPOSICAO_MIN` antes do checkpoint, porque a data do Oracle não é a data do commit (transação longa).
- **snapshot/janela**: lê o conjunto inteiro (filtrado) e compara o hash com o espelho. **Só grava o que mudou.** Pedido muda de POSICAO sem mudar DATA, então não dá para ser incremental por data.
- **Itens de pedido**: relidos só para pedidos novos ou alterados (mudança de item altera VLTOTAL/NUMITENS/POSICAO no cabeçalho). Item que sumiu do pedido no WinThor é apagado do espelho. `--forcar` relê os itens de todos os pedidos da janela.
- Paginação por chave (keyset `ORDER BY chave FETCH FIRST n`), com `NLS_SORT/NLS_COMP = BINARY` na sessão para a ordem do Oracle bater com a do agente.

## Conceito: WinThor não sobrescreve o saldo das posições

O saldo por endereço é do WMS (movimentações dele). O espelho serve para cadastro, pedidos e cargas, e para **conciliação**:

```sql
SELECT * FROM vw_conciliacao_estoque WHERE diferenca <> 0 ORDER BY ABS(diferenca) DESC;
```

- `qtestger`: gerencial do WinThor (físico com entrada sistêmica, o mesmo número que o D860 traz hoje).
- `qt_disponivel`: gerencial − reservado − bloqueado − pendente (fórmula a confirmar).
- `qt_enderecada`: soma de `estoque_posicoes` do WMS.
- `diferenca` = gerencial − endereçado. Positivo: falta endereçar. Negativo: posição com mais do que o WinThor tem.

A view só lê as tabelas do WMS. Para ela funcionar, o destino precisa ter `produtos` e `estoque_posicoes` (Turso, ou uma cópia local do `backend/data.sqlite`).

## Rodar em modo mock (hoje)

```bash
cd sync-agent
npm install
cp .env.example .env        # opcional: sem .env já roda mock + SQLite local
npm run migrate             # cria tabelas em sync-agent/dados/espelho-local.sqlite
npm run sync:once           # um ciclo
npm run sync:once -- --forcar               # ignora intervalos
npm run sync:once -- --entidade=estoque,pedidos
npm run status              # checkpoints, erros, linhas por tabela
npm test                    # 69 verificações: paginação, queda no meio, travas, conciliação
npm run typecheck
```

Testar a conciliação com dados do WMS (sem tocar no banco original):

```bash
cp ../backend/data.sqlite dados/wms-copia.sqlite
# no .env: SYNC_DESTINO_URL=file:./dados/wms-copia.sqlite
npm run migrate && npm run sync:once -- --forcar
```

Simular queda do Oracle: `MOCK_FALHAR_NA_PAGINA=2 SYNC_PAGINA=2 npm run sync:once -- --forcar`. Depois rode de novo sem a variável: retoma do checkpoint sem duplicar.

`npm install` pode avisar sobre scripts de instalação bloqueados (`oracledb`, `esbuild`). Pode ignorar: o modo thin não usa binário nativo.

## Rodar contra o Oracle (quando a TOTVS liberar o IP)

1. Rodar `queries/exploracao.sql` no SQL Developer, principalmente:
   - **0.3/0.4**: em qual schema estão as tabelas PC*. Se não houver sinônimo, preencher `WINTHOR_DB_SCHEMA`.
   - **1.2**: lista cada coluna hipotética com EXISTE = SIM/NÃO. Corrigir as "NÃO" em `src/oracle/consultas.ts` e `src/entidades.ts`.
   - **2.2**: se `DTULTALTER` não serve, usar `PRODUTOS_MODO=snapshot`.
   - **2.6 e 4.5**: chaves duplicadas (EAN e NUMSEQ).
   - **3.1 e 3.3**: fórmula do disponível e se o D860 = `QTESTGER`.
2. Preencher no `.env`: `SYNC_FONTE=oracle` e `WINTHOR_DB_*`. Destino continua local.
3. `npm run testar:conexao`: conecta, mostra versão e usuário, lê **1 linha** de cada consulta e aponta o erro exato (ex.: `ORA-00904: invalid identifier` = nome de coluna errado). Não grava nada.
4. `npm run sync:once -- --forcar` com destino local. Conferir volumes (`npm run status`) e os tempos no log.
5. Pedir ao DBA/TOTVS para conferir a sessão `MODULE = 'WMS-KEM-SYNC'` (exploracao.sql 7.1).
6. Só depois de aprovado: rodar `migrate` no Turso e apontar o destino para ele (`SYNC_DESTINO_URL`, `SYNC_DESTINO_TOKEN`, `SYNC_PERMITIR_REMOTO=1`).

### Instalar na máquina da Kem (futuro)

- Node 20+ e uma cópia da pasta `sync-agent` com o `.env`.
- `npm run sync:loop` rodando como tarefa agendada do Windows ("ao iniciar o computador", reiniciar se falhar) ou como serviço via NSSM.
- **Uma instância só** por destino.
- Ctrl+C termina a página atual e sai; um segundo Ctrl+C força a saída.

## Economia (Turso free e carga no WinThor)

- Fora de `SYNC_HORARIO` (padrão 06:00-20:00) o loop não consulta nem o Oracle nem o Turso.
- Cada entidade tem intervalo próprio. Cadastro muda pouco, então roda de hora em hora.
- **Escrita** só do que mudou (hash), mais cerca de 4 escritas de controle por ciclo (checkpoint e log). Isso dá uns 10 mil por mês com o cadastro parado.
- **Leitura** no Turso é a comparação de hash: cerca de 1 linha lida por linha vinda do WinThor. Estimativa com 5.000 produtos no PCEST e cerca de 4.500 pedidos na janela, a cada 10 min, 14 h/dia, 26 dias: **~20 a 25 milhões de leituras por mês**.

  Conferir a cota atual no painel do Turso (Usage) depois de uma semana rodando. Se apertar, há duas saídas: aumentar `SYNC_INTERVALO_ESTOQUE_MIN`/`SYNC_INTERVALO_PEDIDOS_MIN`, ou manter um cache local de hashes no agente.
- No Oracle: as consultas são paginadas (500 linhas) e filtradas por filial/janela. O snapshot do PCEST é uma tabela pequena (produto × filial).

## Limitações conhecidas / a validar

- **Nomes de colunas são hipóteses** até rodar a exploração. Todos estão em `src/oracle/consultas.ts` (marcados HIPOTESE).
- Linha apagada no WinThor (raro: o WinThor cancela em vez de apagar) continua no espelho. Exceção: itens de pedido.
- Pedido que sai da janela fica no espelho com o último estado lido (histórico).
- Linha alterada com data mais antiga que `checkpoint − SYNC_SOBREPOSICAO_MIN` não é pega pelo incremental. Aumente a sobreposição se a exploração mostrar transações longas.
- Datas são gravadas como texto, no horário do servidor Oracle, sem conversão de fuso.
- O app (backend/frontend) **ainda não lê** o espelho. Quando ler (tela de conciliação, cadastro automático no lugar do CSV D860), fica atrás de uma flag `WINTHOR_SYNC_ENABLED` desligada por padrão.
