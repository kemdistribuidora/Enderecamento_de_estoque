// Testes do agente sem Oracle e sem Turso: SQLite temporario + FonteMock.
//   npm test
// Cobre: carga completa com paginacao, re-execucao sem escrita, alteracoes (incremental,
// sobreposicao, snapshot, itens removidos), queda do Oracle no meio (checkpoint intacto e
// retomada sem duplicar), travas (somente leitura, tabelas do WMS, destino remoto),
// binds x SQL gerado e view de conciliacao contra tabelas do WMS.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createClient } from '@libsql/client';
import { carregarConfig, validarDestino, type Config } from '../src/config';
import { aplicarMigracoes } from '../src/destino/migracoes';
import { Destino, exigirTabelaDoAgente } from '../src/destino/turso';
import { ENTIDADES, modoDaEntidade } from '../src/entidades';
import { FonteMock, carregarDadosMock, type DadosMock } from '../src/fonte/mock';
import { CHAVE_INICIAL, DT_INICIAL } from '../src/fonte/tipos';
import { logSilencioso } from '../src/log';
import { DATA_NULA, montarConsultaItens, montarConsultaPagina, type ContextoConsulta } from '../src/oracle/consultas';
import { garantirSomenteLeitura } from '../src/oracle/somente-leitura';
import { entidadeVencida, executarCiclo, subtrairMinutos, type ResumoCiclo } from '../src/sync';

let ok = 0;
let falhas = 0;
function checar(cond: unknown, descricao: string): void {
  if (cond) {
    ok++;
    console.log(`  ok   ${descricao}`);
  } else {
    falhas++;
    console.log(`  FALHOU ${descricao}`);
  }
}
function lanca(fn: () => unknown, descricao: string): void {
  try {
    fn();
    checar(false, descricao);
  } catch {
    checar(true, descricao);
  }
}

const RAIZ = path.join(__dirname, '..');
const SCHEMA_WMS = path.join(RAIZ, '..', 'backend', 'src', 'db', 'schema.sql');
const PASTA_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-sync-teste-'));

const cfg: Config = carregarConfig({ SYNC_PAGINA: '2', MOCK_HOJE: '2026-12-08', SYNC_SOBREPOSICAO_MIN: '10' });
const ctx: ContextoConsulta = {
  filial: cfg.filial,
  pedidosDias: cfg.pedidosDias,
  pedidosAbertosDiasMax: cfg.pedidosAbertosDiasMax,
  cargasDias: cfg.cargasDias,
  cargasAbertasDiasMax: cfg.cargasAbertasDiasMax,
  hoje: cfg.mock.hoje,
};

function dadosFrescos(): DadosMock {
  return carregarDadosMock(path.join(RAIZ, 'mock')); // copia nova a cada chamada (JSON.parse)
}

async function novoDestino(nome: string, comWms: boolean): Promise<Destino> {
  const arquivo = path.join(PASTA_TMP, `${nome}.sqlite`);
  const destino = new Destino(createClient({ url: `file:${arquivo}` }), nome);
  if (comWms) await destino.db.executeMultiple(fs.readFileSync(SCHEMA_WMS, 'utf-8'));
  await aplicarMigracoes(destino, logSilencioso);
  return destino;
}

async function contar(destino: Destino, tabela: string, where = ''): Promise<number> {
  const rs = await destino.db.execute(`SELECT COUNT(*) AS n FROM ${tabela} ${where}`);
  return Number(rs.rows[0].n);
}

// intervalo de 1 min (- tolerancia de 60 s) = toda entidade sempre vencida, sem precisar de --forcar
const cfgSempreVencida: Config = carregarConfig({
  SYNC_PAGINA: '2',
  MOCK_HOJE: '2026-12-08',
  SYNC_SOBREPOSICAO_MIN: '10',
  ...Object.fromEntries(ENTIDADES.map((e) => [`SYNC_INTERVALO_${e.toUpperCase()}_MIN`, '1'])),
});

async function rodar(destino: Destino, dados: DadosMock, falharNaPagina: number | null = null, forcar = true, c: Config = cfg): Promise<ResumoCiclo> {
  return executarCiclo(new FonteMock(dados, ctx, falharNaPagina), destino, c, logSilencioso, { forcar });
}

const res = (r: ResumoCiclo, e: string) => r.entidades.find((x) => x.entidade === e)!;

async function main(): Promise<void> {
  console.log(`(banco temporario em ${PASTA_TMP})\n`);

  // ---------------------------------------------------------------------------------------
  console.log('1. Carga completa (pagina = 2 linhas, forca varias paginas)');
  const destino = await novoDestino('principal', true);
  // WMS simulado: 2 posicoes do 1001 (200 + 100) e 1 do 1008 (312.455 KG)
  await destino.db.executeMultiple(`
    INSERT INTO produtos (id, codigo, nome, codigo_barras) VALUES (1, '1001', 'ARROZ', '1'), (2, '1008', 'QUEIJO', '2');
    INSERT INTO setores (id, nome, ordem) VALUES (1, 'Seco', 0);
    INSERT INTO prateleiras (id, setor_id, ordem, letra, lado) VALUES (1, 1, 0, 'A', 'E');
    INSERT INTO enderecos (id, prateleira_id, corredor, lado, andar, posicao, codigo) VALUES
      (1, 1, 'A', 'E', 1, 1, 'AE-1-1'), (2, 1, 'A', 'E', 1, 2, 'AE-1-2'), (3, 1, 'A', 'E', 1, 3, 'AE-1-3');
    INSERT INTO estoque_posicoes (produto_id, endereco_id, quantidade, validade) VALUES
      (1, 1, 200, '2027-01-01'), (1, 2, 100, '2027-01-01'), (2, 3, 312.455, '2027-01-10');
  `);
  const wmsAntes = await Promise.all(['produtos', 'estoque_posicoes', 'movimentacoes', 'estoque_erp_saldo'].map((t) => contar(destino, t)));

  const r1 = await rodar(destino, dadosFrescos());
  checar(r1.status === 'ok', `ciclo ok (status ${r1.status})`);
  checar((await contar(destino, 'winthor_produtos')) === 12, 'winthor_produtos = 12');
  checar((await contar(destino, 'winthor_embalagens')) === 21, 'winthor_embalagens = 21 (so filial 1)');
  checar((await contar(destino, 'winthor_estoque')) === 12, 'winthor_estoque = 12 (so filial 1)');
  checar((await contar(destino, 'winthor_lotes')) === 5, 'winthor_lotes = 5');
  checar((await contar(destino, 'winthor_pedidos')) === 6, 'winthor_pedidos = 6 (fora: faturado antigo e aberto > 90 dias)');
  checar((await contar(destino, 'winthor_pedidos', `WHERE numped IN ('500050','500010')`)) === 0, 'janela de pedidos exclui 500050 e 500010');
  checar((await contar(destino, 'winthor_pedidos', `WHERE numped = '500090'`)) === 1, 'pedido bloqueado de 49 dias entra (aberto)');
  checar((await contar(destino, 'winthor_pedidos_itens')) === 12, 'winthor_pedidos_itens = 12');
  checar((await contar(destino, 'winthor_cargas')) === 3, 'winthor_cargas = 3');
  checar(res(r1, 'produtos').paginas === 6, `produtos lidos em 6 paginas (${res(r1, 'produtos').paginas})`);
  const qt = await destino.db.execute(`SELECT qtestger, codprod FROM winthor_estoque WHERE codprod = '1010'`);
  checar(Number(qt.rows[0].qtestger) === 2450.789, 'quantidade fracionada (KG) preservada');
  const ck1 = (await destino.lerCheckpoints()).get('produtos')!;
  checar(ck1.dt_ref === '2026-12-08 07:45:00' && ck1.chave_ref === '000000001012', `checkpoint produtos no ultimo registro (${ck1.dt_ref} / ${ck1.chave_ref})`);

  // ---------------------------------------------------------------------------------------
  console.log('\n2. Re-execucao sem mudanca nao grava nada');
  const r2 = await rodar(destino, dadosFrescos());
  const gravadas2 = r2.entidades.reduce((s, e) => s + e.gravadas + e.itens_gravados + e.itens_excluidos, 0);
  checar(r2.status === 'ok' && gravadas2 === 0, `0 linhas gravadas (${gravadas2})`);

  // ---------------------------------------------------------------------------------------
  console.log('\n3. Alteracoes no WinThor');
  const d3 = dadosFrescos();
  const p1003 = d3.produtos.find((p) => p.CODPROD === 1003)!;
  p1003.DESCRICAO = 'OLEO DE SOJA 900ML PET';
  p1003.DTULTALTER = '2026-12-08 09:00:00';
  // linha "atrasada": data 5 min ANTES do checkpoint (transacao longa) -> pega pela sobreposicao
  const p1004 = d3.produtos.find((p) => p.CODPROD === 1004)!;
  p1004.DESCRICAO = 'ACUCAR CRISTAL 5KG NOVO';
  p1004.DTULTALTER = '2026-12-08 07:40:00';
  d3.estoque.find((e) => e.CODPROD === 1001 && e.CODFILIAL === '1')!.QTESTGER = 470;
  const ped = d3.pedidos.find((p) => p.NUMPED === 500101)!;
  ped.POSICAO = 'M';
  ped.NUMITENS = 2;
  d3.pedidos_itens = d3.pedidos_itens.filter((i) => !(i.NUMPED === 500101 && i.NUMSEQ === 3));
  d3.pedidos_itens.find((i) => i.NUMPED === 500101 && i.NUMSEQ === 1)!.QT = 18;
  const r3 = await rodar(destino, d3, null, false, cfgSempreVencida); // sem --forcar: itens so dos pedidos alterados
  checar(r3.status === 'ok', 'ciclo ok');
  checar(res(r3, 'produtos').gravadas === 2, `produtos: 2 gravados (alterado + atrasado na sobreposicao) (${res(r3, 'produtos').gravadas})`);
  const desc = await destino.db.execute(`SELECT descricao FROM winthor_produtos WHERE codprod = '1004'`);
  checar(desc.rows[0].descricao === 'ACUCAR CRISTAL 5KG NOVO', 'linha atrasada 5 min capturada pela sobreposicao de 10 min');
  checar(res(r3, 'estoque').gravadas === 1, 'estoque: 1 gravado');
  checar(res(r3, 'pedidos').gravadas === 1, 'pedidos: 1 gravado');
  checar(res(r3, 'pedidos').itens_gravados === 1 && res(r3, 'pedidos').itens_excluidos === 1, 'itens: 1 alterado, 1 removido do pedido');
  checar((await contar(destino, 'winthor_pedidos_itens', `WHERE numped = '500101'`)) === 2, 'pedido 500101 ficou com 2 itens');
  checar(res(r3, 'embalagens').gravadas === 0 && res(r3, 'cargas').gravadas === 0, 'entidades sem mudanca: 0 gravados');

  // ---------------------------------------------------------------------------------------
  console.log('\n4. Conciliacao (view) e tabelas do WMS intactas');
  const conc = await destino.db.execute(`SELECT codprod, qt_disponivel, qt_enderecada, posicoes, diferenca FROM vw_conciliacao_estoque WHERE codprod IN ('1001','1008','1005') ORDER BY codprod`);
  const porCod = new Map(conc.rows.map((r) => [String(r.codprod), r]));
  checar(Number(porCod.get('1001')!.qt_enderecada) === 300 && Number(porCod.get('1001')!.diferenca) === 170, '1001: gerencial 470, enderecado 300, diferenca 170');
  checar(Number(porCod.get('1001')!.qt_disponivel) === 410, '1001: disponivel = 470 - 60 reservado = 410');
  checar(Number(porCod.get('1001')!.posicoes) === 2, '1001: 2 posicoes');
  checar(Number(porCod.get('1008')!.diferenca) === 0, '1008 (KG): diferenca 0');
  checar(Number(porCod.get('1005')!.qt_enderecada) === 0 && Number(porCod.get('1005')!.diferenca) === 750, '1005 sem posicao: diferenca = gerencial');
  const wmsDepois = await Promise.all(['produtos', 'estoque_posicoes', 'movimentacoes', 'estoque_erp_saldo'].map((t) => contar(destino, t)));
  checar(JSON.stringify(wmsAntes) === JSON.stringify(wmsDepois), `tabelas do WMS nao mudaram (${wmsDepois.join('/')})`);
  checar((await contar(destino, 'sync_execucoes')) === 3, '3 execucoes registradas');
  destino.fechar();

  // ---------------------------------------------------------------------------------------
  console.log('\n5. Oracle cai no meio da carga inicial (ainda nas linhas sem data)');
  const dq = await novoDestino('queda1', false);
  const rq = await rodar(dq, dadosFrescos(), 2); // pagina 1 ok, pagina 2 de produtos cai
  checar(rq.status === 'falha', `ciclo marcado como falha (${rq.status})`);
  checar(res(rq, 'produtos').status === 'erro' && res(rq, 'estoque').status === 'pulada', 'produtos erro, demais puladas (erro de conexao aborta o ciclo)');
  checar((await contar(dq, 'winthor_produtos')) === 2, 'so a pagina 1 (2 linhas) gravada');
  const ckq = (await dq.lerCheckpoints()).get('produtos')!;
  checar(ckq.dt_ref === DATA_NULA && ckq.chave_ref === '000000001004', `checkpoint na ultima linha gravada (${ckq.dt_ref} / ${ckq.chave_ref})`);
  checar(!ckq.ultima_execucao_ok && /ORA-03113/.test(ckq.ultimo_erro ?? ''), 'ultima_execucao_ok vazio e erro registrado');
  const rq2 = await rodar(dq, dadosFrescos());
  checar(rq2.status === 'ok', 'retomada ok');
  checar((await contar(dq, 'winthor_produtos')) === 12, 'retomada completou 12 produtos, sem duplicar');
  checar(res(rq2, 'produtos').lidas === 10, `retomada leu so o que faltava (10 linhas, leu ${res(rq2, 'produtos').lidas})`);
  dq.fechar();

  console.log('\n6. Oracle cai depois das linhas com data (retomada usa checkpoint - sobreposicao)');
  const dq2 = await novoDestino('queda2', false);
  await rodar(dq2, dadosFrescos(), 3);
  const ckq2 = (await dq2.lerCheckpoints()).get('produtos')!;
  checar((await contar(dq2, 'winthor_produtos')) === 4 && ckq2.dt_ref === '2026-12-01 09:15:00', `4 gravados, checkpoint ${ckq2.dt_ref}`);
  const rq3 = await rodar(dq2, dadosFrescos());
  checar(rq3.status === 'ok' && (await contar(dq2, 'winthor_produtos')) === 12, 'retomada completou 12 produtos');
  checar(res(rq3, 'produtos').gravadas === 8, `retomada gravou so os 8 que faltavam (${res(rq3, 'produtos').gravadas})`);
  dq2.fechar();

  // ---------------------------------------------------------------------------------------
  console.log('\n7. Travas de seguranca');
  lanca(() => garantirSomenteLeitura('UPDATE PCEST SET QTESTGER = 0'), 'bloqueia UPDATE');
  lanca(() => garantirSomenteLeitura('DELETE FROM PCPEDC'), 'bloqueia DELETE');
  lanca(() => garantirSomenteLeitura('SELECT * FROM PCEST FOR UPDATE'), 'bloqueia SELECT ... FOR UPDATE');
  lanca(() => garantirSomenteLeitura('SELECT 1 FROM DUAL; DELETE FROM PCEST'), 'bloqueia dois comandos');
  lanca(() => garantirSomenteLeitura('BEGIN NULL; END'), 'bloqueia PL/SQL');
  lanca(() => garantirSomenteLeitura('ALTER SESSION SET NLS_DATE_FORMAT = X'), 'bloqueia ALTER SESSION fora da lista');
  lanca(() => garantirSomenteLeitura('WITH x AS (SELECT 1 FROM DUAL) SELECT * FROM x WHERE 1 = (SELECT 1 FROM DUAL) UNION SELECT 1 FROM DUAL MERGE'), 'bloqueia MERGE escondido');
  garantirSomenteLeitura("SELECT 'DELETE' AS X FROM DUAL"); // literal nao conta
  checar(true, 'aceita palavra proibida dentro de literal');
  lanca(() => exigirTabelaDoAgente('estoque_posicoes'), 'agente nao grava em estoque_posicoes');
  lanca(() => exigirTabelaDoAgente('produtos'), 'agente nao grava em produtos');
  lanca(() => validarDestino(carregarConfig({ SYNC_DESTINO_URL: 'libsql://exemplo.turso.io' })), 'destino remoto bloqueado sem SYNC_PERMITIR_REMOTO');
  validarDestino(carregarConfig({ SYNC_DESTINO_URL: 'libsql://exemplo.turso.io', SYNC_PERMITIR_REMOTO: '1' }));
  checar(true, 'destino remoto liberado com SYNC_PERMITIR_REMOTO=1');
  lanca(() => carregarConfig({ SYNC_FONTE: 'oracle' }), 'fonte oracle sem credenciais nao sobe');

  // ---------------------------------------------------------------------------------------
  console.log('\n8. SQL gerado: somente leitura e binds batendo com os marcadores');
  const conferirBinds = (sql: string, binds: Record<string, unknown>, desc: string) => {
    const usados = new Set([...sql.replace(/'(?:[^']|'')*'/g, "''").matchAll(/:([a-z_0-9]+)/gi)].map((m) => m[1]));
    const passados = new Set(Object.keys(binds));
    const iguais = usados.size === passados.size && [...usados].every((u) => passados.has(u));
    checar(iguais, `${desc}: binds [${[...passados].join(',')}]`);
    garantirSomenteLeitura(sql);
  };
  for (const e of ENTIDADES) {
    const modos = e === 'produtos' ? (['incremental', 'snapshot'] as const) : [modoDaEntidade(e, 'incremental')];
    for (const modo of modos) {
      if (modo === 'incremental') {
        const a = montarConsultaPagina(e, modo, { dt: DT_INICIAL, chave: CHAVE_INICIAL }, 500, true, ctx);
        conferirBinds(a.sql, a.binds, `${e}/${modo}/carga inicial`);
        const b = montarConsultaPagina(e, modo, { dt: '2026-12-01 00:00:00', chave: CHAVE_INICIAL }, 500, false, ctx);
        conferirBinds(b.sql, b.binds, `${e}/${modo}/incremental`);
      } else {
        const a = montarConsultaPagina(e, modo, { dt: '', chave: CHAVE_INICIAL }, 500, false, ctx);
        conferirBinds(a.sql, a.binds, `${e}/${modo}`);
      }
    }
  }
  const it = montarConsultaItens(['500101', '500102']);
  conferirBinds(it.sql, it.binds, 'pedidos_itens');
  lanca(() => montarConsultaPagina('estoque', 'incremental', { dt: DT_INICIAL, chave: CHAVE_INICIAL }, 10, true, ctx), 'estoque nao aceita incremental (sem coluna de data)');

  // ---------------------------------------------------------------------------------------
  console.log('\n9. Agenda por entidade');
  const agora = new Date(2026, 11, 8, 10, 0, 0);
  const ck = (min: number) => ({ entidade: 'estoque', dt_ref: null, chave_ref: null, ultima_tentativa: null, ultimo_erro: null, ultima_execucao_ok: `2026-12-08 09:${String(60 - min).padStart(2, '0')}:00` });
  checar(!entidadeVencida(cfg, 'estoque', ck(5), agora), 'estoque (10 min) rodou ha 5 min: nao roda');
  checar(entidadeVencida(cfg, 'estoque', ck(10), agora), 'estoque rodou ha 10 min: roda');
  checar(!entidadeVencida(cfg, 'produtos', ck(10), agora), 'produtos (60 min) rodou ha 10 min: nao roda');
  checar(entidadeVencida(cfg, 'produtos', undefined, agora), 'nunca rodou: roda');
  checar(subtrairMinutos('2026-12-01 00:05:00', 10) === '2026-11-30 23:55:00', 'sobreposicao atravessa virada de dia');
  const dAgenda = await novoDestino('agenda', false);
  await rodar(dAgenda, dadosFrescos());
  const rAgenda = await rodar(dAgenda, dadosFrescos(), null, false);
  checar(rAgenda.status === 'nada_a_fazer', 'ciclo logo em seguida (sem --forcar): nada a fazer, nem abre o Oracle');
  dAgenda.fechar();

  console.log(`\n${ok} ok, ${falhas} falha(s)`);
  if (falhas > 0) process.exitCode = 1;
}

// Windows pode segurar o arquivo do SQLite por alguns instantes depois do close
process.on('exit', () => {
  try {
    fs.rmSync(PASTA_TMP, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* pasta temporaria do sistema: limpa sozinha */
  }
});

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
