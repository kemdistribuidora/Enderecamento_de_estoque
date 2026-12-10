// Testes do agente sem Oracle e sem Turso: SQLite temporario + FonteMock.
//   npm test
// Cobre: carga completa (paginacao, disponivel calculado, decimais, encoding, datas ISO),
// incremental (margem do checkpoint, so grava o que mudou, data NULL fica pra completa),
// completa diaria, queda do Oracle no meio (checkpoint intacto e retomada), erro numa etapa
// nao bloqueia a outra, travas (somente leitura, tabelas do WMS, destino remoto), SQL gerado
// x binds, agenda (onda, horario, intervalo), lock de instancia unica e view de conciliacao.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createClient } from '@libsql/client';
import { compararD860, decodificarCsv, lerCsvD860, lerEspelhoD860 } from '../src/comparar-d860';
import { carregarConfig, dentroDoHorario, intervaloDoCicloSeg, validarDestino, type Config } from '../src/config';
import { aplicarMigracoes } from '../src/destino/migracoes';
import { Destino, exigirTabelaDoAgente, type Checkpoint } from '../src/destino/turso';
import { ENTIDADES } from '../src/entidades';
import { FonteMock, carregarDadosMock, type DadosMock, type OpcoesMock } from '../src/fonte/mock';
import { CHAVE_INICIAL, DT_INICIAL } from '../src/fonte/tipos';
import { logSilencioso } from '../src/log';
import { PEDIDO_EXPIRA_MS, atenderPedidos, encerrarPedidosOrfaos, registrarSinal } from '../src/sob-demanda';
import { montarConsultaPagina } from '../src/oracle/consultas';
import { garantirSomenteLeitura } from '../src/oracle/somente-leitura';
import { entidadeVencida, executarCiclo, modoDoCiclo, precisaCompleta, type OpcoesCiclo, type ResumoCiclo } from '../src/sync';
import { dataComHoraParaIso, horaMinuto, isoLocal, oracleParaIso, subtrairMinutos } from '../src/util/datas';
import { corrigirEncoding } from '../src/util/encoding';
import { LockOcupado, adquirirLock } from '../src/util/lock';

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

const cfg: Config = carregarConfig({ SYNC_PAGINA: '2', SYNC_MARGEM_CHECKPOINT_MINUTOS: '5' });
const ctx = { filial: cfg.filial };

// "agora" dos ciclos (hora local da maquina)
const DIA1_16H = new Date(2026, 11, 10, 16, 0, 0);
const mais = (d: Date, min: number) => new Date(d.getTime() + min * 60_000);
const DIA2_06H = new Date(2026, 11, 11, 6, 5, 0);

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

async function valor(destino: Destino, sql: string): Promise<unknown> {
  const rs = await destino.db.execute(sql);
  return rs.rows[0] ? Object.values(rs.rows[0])[0] : undefined;
}

async function rodar(destino: Destino, fonte: FonteMock, agora: Date, opcoes: OpcoesCiclo = {}, c: Config = cfg): Promise<ResumoCiclo> {
  return executarCiclo(fonte, destino, c, logSilencioso, { agora, ...opcoes });
}

const mock = (dados: DadosMock, opcoes: OpcoesMock = {}) => new FonteMock(dados, ctx, opcoes);
const res = (r: ResumoCiclo, e: string) => r.entidades.find((x) => x.entidade === e);
const est = (d: DadosMock, codprod: number) => d.estoque.find((e) => e.CODPROD === codprod && e.CODFILIAL === '1')!;

async function main(): Promise<void> {
  console.log(`(banco temporario em ${PASTA_TMP})\n`);

  // ---------------------------------------------------------------------------------------
  console.log('1. Carga completa inicial (pagina = 2 linhas, forca varias paginas)');
  const destino = await novoDestino('principal', true);
  // WMS simulado: produto 3 em 2 posicoes (200.1417 + 78 KG), 4156 em 1 posicao (250 UN)
  await destino.db.executeMultiple(`
    INSERT INTO produtos (id, codigo, nome, codigo_barras) VALUES (1, '3', 'QUEIJO', '1'), (2, '4156', 'BATATA', '2');
    INSERT INTO setores (id, nome, ordem) VALUES (1, 'Frio', 0);
    INSERT INTO prateleiras (id, setor_id, ordem, letra, lado) VALUES (1, 1, 0, 'A', 'E');
    INSERT INTO enderecos (id, prateleira_id, corredor, lado, andar, posicao, codigo) VALUES
      (1, 1, 'A', 'E', 1, 1, 'AE-1-1'), (2, 1, 'A', 'E', 1, 2, 'AE-1-2'), (3, 1, 'A', 'E', 1, 3, 'AE-1-3');
    INSERT INTO estoque_posicoes (produto_id, endereco_id, quantidade, validade) VALUES
      (1, 1, 200.1417, '2027-01-01'), (1, 2, 78, '2027-01-01'), (2, 3, 250, '2027-01-10');
  `);
  const wmsAntes = await Promise.all(['produtos', 'estoque_posicoes', 'movimentacoes', 'estoque_erp_saldo'].map((t) => contar(destino, t)));

  const r1 = await rodar(destino, mock(dadosFrescos()), DIA1_16H);
  checar(r1.status === 'ok', `ciclo ok (${r1.status})`);
  checar(res(r1, 'estoque')?.modo === 'completa' && res(r1, 'produtos')?.modo === 'completa', 'sem checkpoint: as duas etapas em carga completa');
  checar(r1.entidades.map((e) => e.entidade).join(',') === 'estoque,produtos', 'ordem do ciclo: estoque, produtos');
  checar((await contar(destino, 'winthor_estoque')) === 10, 'winthor_estoque = 10 (so filial 1, inclusive DTHORAULTALTDISP NULL)');
  checar((await contar(destino, 'winthor_produtos')) === 10, 'winthor_produtos = 10');
  checar(res(r1, 'estoque')!.paginas === 5, `estoque lido em 5 paginas (${res(r1, 'estoque')!.paginas})`);
  checar(Number(await valor(destino, `SELECT qt_disponivel_calc FROM winthor_estoque WHERE codprod = '3'`)) === 255.0427, 'produto 3: disponivel 278,1417 - 23,099 = 255,0427');
  checar(Number(await valor(destino, `SELECT qt_est FROM winthor_estoque WHERE codprod = '3'`)) === 280, 'produto 3: QTEST (280) separado do QTESTGER');
  checar(Number(await valor(destino, `SELECT qt_disponivel_calc FROM winthor_estoque WHERE codprod = '1714'`)) === 42, '1714: 60 - 12 reservado - 6 pendente = 42');
  checar(Number(await valor(destino, `SELECT qt_disponivel_calc FROM winthor_estoque WHERE codprod = '5'`)) === 30, '5: desconta bloqueada (40 - 8 - 2 = 30)');
  checar(Number(await valor(destino, `SELECT qt_pendente FROM winthor_estoque WHERE codprod = '8'`)) === 0, 'quantidade NULL no PCEST vira 0');
  checar(Number(await valor(destino, `SELECT qt_est_ger FROM winthor_estoque WHERE codprod = '330'`)) === 118.37, 'decimal preservado (118,37)');
  checar((await valor(destino, `SELECT dthora_ult_alt_disp FROM winthor_estoque WHERE codprod = '3'`)) === '2026-12-10T15:08:45-03:00', 'data gravada em ISO 8601 com -03:00');
  checar((await valor(destino, `SELECT descricao FROM winthor_produtos WHERE codprod = '5'`)) === 'REQUEIJÃO CREMOSO 1,5KG', 'descricao com encoding duplo corrigida');
  checar(Number(await valor(destino, `SELECT peso_variavel FROM winthor_produtos WHERE codprod = '3'`)) === 1, '3: peso variavel (S)');
  checar(Number(await valor(destino, `SELECT peso_variavel FROM winthor_produtos WHERE codprod = '1714'`)) === 0, '1714: KG mas peso fixo (N)');
  checar((await valor(destino, `SELECT tipo_estoque FROM winthor_produtos WHERE codprod = '2110'`)) === 'FR', '2110: tipo_estoque FR');
  checar(Number(await valor(destino, `SELECT ativo FROM winthor_produtos WHERE codprod = '9001'`)) === 0, '9001 com DTEXCLUSAO: ativo = 0');
  checar((await valor(destino, `SELECT codauxiliar FROM winthor_produtos WHERE codprod = '3'`)) === '7890000000031', 'EAN como texto, sem perda');
  const ck1 = (await destino.lerCheckpoints()).get('estoque')!;
  checar(ck1.ultimo_valor === '2026-12-10 15:08:45' && ck1.ultima_chave === '0001|000000000003', `checkpoint estoque = maior DTHORAULTALTDISP (${ck1.ultimo_valor} / ${ck1.ultima_chave})`);
  checar(ck1.ultima_completa === isoLocal(DIA1_16H) && ck1.status === 'ok', 'ultima_completa e status ok gravados');
  const ckp1 = (await destino.lerCheckpoints()).get('produtos')!;
  checar(ckp1.ultimo_valor === '2026-12-10 08:00:00' && ckp1.ultima_chave === '000000004156', `checkpoint produtos (${ckp1.ultimo_valor} / ${ckp1.ultima_chave})`);
  checar((await contar(destino, 'sync_execucoes', `WHERE modo = 'completa'`)) === 2, '2 execucoes completas registradas');

  // ---------------------------------------------------------------------------------------
  console.log('\n2. Ciclo seguinte sem mudanca (mesmo dia)');
  const r2 = await rodar(destino, mock(dadosFrescos()), mais(DIA1_16H, 1));
  checar(r2.status === 'ok' && r2.entidades.length === 1, 'so estoque roda (produtos e de hora em hora)');
  checar(res(r2, 'estoque')!.modo === 'incremental', 'estoque em modo incremental');
  checar(res(r2, 'estoque')!.lidas === 2 && res(r2, 'estoque')!.gravadas === 0, `rele so a margem de 5 min (2 linhas), grava 0 (${res(r2, 'estoque')!.lidas}/${res(r2, 'estoque')!.gravadas})`);
  checar((await contar(destino, 'sync_execucoes')) === 2, 'ciclo sem mudanca nao vira linha em sync_execucoes');

  // ---------------------------------------------------------------------------------------
  console.log('\n3. Alteracoes no WinThor (incremental)');
  const d3 = dadosFrescos();
  Object.assign(est(d3, 4156), { QTESTGER: 294, QTRESERV: 152, DTHORAULTALTDISP: '2026-12-10 15:20:00' });
  // commit atrasado: data 3m45s ANTES do checkpoint, dentro da margem de 5 min
  Object.assign(est(d3, 2110), { QTRESERV: 90, DTHORAULTALTDISP: '2026-12-10 15:05:00' });
  // data 18 min antes do checkpoint: fora da margem, so a completa diaria pega
  Object.assign(est(d3, 330), { QTESTGER: 117.5, DTHORAULTALTDISP: '2026-12-10 14:50:00' });
  // data NULL: so a completa pega
  Object.assign(est(d3, 1715), { QTESTGER: 30 });
  Object.assign(d3.produtos.find((p) => p.CODPROD === 1715)!, { DESCRICAO: 'BACON FATIADO 1 KG', DTULTALTER: '2026-12-10 16:01:00' });
  const r3 = await rodar(destino, mock(d3), mais(DIA1_16H, 2), { forcar: true });
  checar(r3.status === 'ok', 'ciclo ok');
  checar(res(r3, 'estoque')!.lidas === 3 && res(r3, 'estoque')!.gravadas === 2, `estoque: 3 lidas, 2 gravadas (alterada + atrasada na margem) (${res(r3, 'estoque')!.lidas}/${res(r3, 'estoque')!.gravadas})`);
  checar(Number(await valor(destino, `SELECT qt_disponivel_calc FROM winthor_estoque WHERE codprod = '2110'`)) === 390, 'linha atrasada capturada pela margem (2110: 480 - 90)');
  checar(Number(await valor(destino, `SELECT qt_est_ger FROM winthor_estoque WHERE codprod = '330'`)) === 118.37, 'alteracao fora da margem ainda nao entrou (330)');
  checar(Number(await valor(destino, `SELECT qt_est_ger FROM winthor_estoque WHERE codprod = '1715'`)) === 36, 'alteracao com data NULL ainda nao entrou (1715)');
  const ck3 = (await destino.lerCheckpoints()).get('estoque')!;
  checar(ck3.ultimo_valor === '2026-12-10 15:20:00' && ck3.ultima_chave === '0001|000000004156', `checkpoint avancou (${ck3.ultimo_valor})`);
  checar(res(r3, 'produtos')!.modo === 'incremental' && res(r3, 'produtos')!.gravadas === 1, 'produtos (--forcar): incremental, 1 gravado');
  checar((await valor(destino, `SELECT descricao FROM winthor_produtos WHERE codprod = '1715'`)) === 'BACON FATIADO 1 KG', 'descricao alterada gravada');

  // ---------------------------------------------------------------------------------------
  console.log('\n4. Dia seguinte: carga completa de reconciliacao');
  await destino.db.execute(
    `INSERT INTO sync_execucoes (fonte, modo, origem, iniciado_em, status) VALUES ('estoque', 'incremental', 'mock', '2026-10-01T10:00:00-03:00', 'ok')`,
  );
  const r4 = await rodar(destino, mock(d3), DIA2_06H);
  checar(res(r4, 'estoque')!.modo === 'completa' && res(r4, 'produtos')!.modo === 'completa', 'primeiro ciclo do dia: completa nas duas etapas');
  checar(res(r4, 'estoque')!.gravadas === 2, `completa pegou o que o incremental perdeu (330 e 1715) (${res(r4, 'estoque')!.gravadas})`);
  checar(Number(await valor(destino, `SELECT qt_est_ger FROM winthor_estoque WHERE codprod = '1715'`)) === 30, '1715 (data NULL) atualizado');
  checar(res(r4, 'produtos')!.gravadas === 0, 'produtos sem mudanca: 0 gravados');
  checar((await destino.lerCheckpoints()).get('estoque')!.ultimo_valor === '2026-12-10 15:20:00', 'completa nao regride o checkpoint');
  checar((await contar(destino, 'sync_execucoes', `WHERE iniciado_em < '2026-11-01'`)) === 0, 'execucoes com mais de 30 dias apagadas');
  const r4b = await rodar(destino, mock(d3), mais(DIA2_06H, 1));
  checar(res(r4b, 'estoque')!.modo === 'incremental', 'depois da completa do dia volta ao incremental');

  // ---------------------------------------------------------------------------------------
  console.log('\n5. Conciliacao (view) e tabelas do WMS intactas');
  const conc = await destino.db.execute(`SELECT codprod, qt_enderecada, posicoes, diferenca FROM vw_conciliacao_estoque WHERE codprod IN ('3','4156','8') ORDER BY codprod`);
  const porCod = new Map(conc.rows.map((r) => [String(r.codprod), r]));
  checar(Number(porCod.get('3')!.qt_enderecada) === 278.1417 && Number(porCod.get('3')!.diferenca) === 0, '3 (KG): enderecado 278,1417, diferenca 0');
  checar(Number(porCod.get('3')!.posicoes) === 2, '3: 2 posicoes');
  checar(Number(porCod.get('4156')!.diferenca) === 44, '4156: gerencial 294, enderecado 250, diferenca 44');
  checar(Number(porCod.get('8')!.diferenca) === 25, '8 sem posicao: diferenca = gerencial');
  const wmsDepois = await Promise.all(['produtos', 'estoque_posicoes', 'movimentacoes', 'estoque_erp_saldo'].map((t) => contar(destino, t)));
  checar(JSON.stringify(wmsAntes) === JSON.stringify(wmsDepois), `tabelas do WMS nao mudaram (${wmsDepois.join('/')})`);
  destino.fechar();

  // ---------------------------------------------------------------------------------------
  console.log('\n6. Oracle cai no meio da carga completa');
  const dq = await novoDestino('queda', false);
  const fq = mock(dadosFrescos(), { falharNaPagina: 2 });
  const rq = await rodar(dq, fq, DIA1_16H);
  checar(rq.status === 'falha', `ciclo marcado como falha (${rq.status})`);
  checar(res(rq, 'estoque')!.status === 'erro' && res(rq, 'produtos')!.status === 'pulada', 'estoque erro, produtos pulada (erro de conexao aborta o ciclo)');
  checar((await contar(dq, 'winthor_estoque')) === 2, 'so a pagina 1 (2 linhas) gravada');
  const ckq = (await dq.lerCheckpoints()).get('estoque')!;
  checar(ckq.ultimo_valor === '2025-06-30 11:00:00' && ckq.ultima_chave === '0001|000000009001', `checkpoint na ultima linha gravada (${ckq.ultimo_valor} / ${ckq.ultima_chave})`);
  checar(!ckq.ultima_completa && ckq.status === 'erro' && /ORA-03113/.test(ckq.ultimo_erro ?? ''), 'completa NAO marcada, status erro, erro registrado');
  checar((await contar(dq, 'sync_execucoes', `WHERE status = 'erro'`)) === 1, 'erro registrado em sync_execucoes');
  const rq2 = await rodar(dq, fq, mais(DIA1_16H, 1));
  checar(fq.aberturas === 2, 'conexao descartada no erro e reaberta no ciclo seguinte');
  checar(rq2.status === 'ok' && res(rq2, 'estoque')!.modo === 'completa', 'retomada refaz a completa');
  checar((await contar(dq, 'winthor_estoque')) === 10 && res(rq2, 'estoque')!.gravadas === 8, 'completa terminou: 10 linhas, gravou so as 8 que faltavam');

  console.log('\n7. Oracle cai no meio do incremental');
  const dI = dadosFrescos();
  Object.assign(est(dI, 5), { QTESTGER: 41, DTHORAULTALTDISP: '2026-12-10 15:21:00' });
  Object.assign(est(dI, 8), { QTESTGER: 26, DTHORAULTALTDISP: '2026-12-10 15:22:00' });
  Object.assign(est(dI, 330), { QTESTGER: 119, DTHORAULTALTDISP: '2026-12-10 15:23:00' });
  // margem: 15:08:45 - 5 = 15:03:45 -> 4156, 3 e os 3 novos = 5 linhas, paginas de 2. Pagina 2 cai.
  const rqi = await rodar(dq, mock(dI, { falharNaPagina: 2 }), mais(DIA1_16H, 2), { etapas: ['estoque'] });
  checar(res(rqi, 'estoque')!.status === 'erro', 'incremental com erro');
  const ckqi = (await dq.lerCheckpoints()).get('estoque')!;
  checar(ckqi.ultimo_valor === '2026-12-10 15:08:45', `checkpoint nao passou do ja gravado (${ckqi.ultimo_valor})`);
  const rqi2 = await rodar(dq, mock(dI), mais(DIA1_16H, 3), { etapas: ['estoque'] });
  checar(rqi2.status === 'ok' && res(rqi2, 'estoque')!.gravadas === 3, `retomada gravou as 3 alteracoes (${res(rqi2, 'estoque')!.gravadas})`);
  checar((await dq.lerCheckpoints()).get('estoque')!.ultimo_valor === '2026-12-10 15:23:00', 'checkpoint no ultimo registro');
  dq.fechar();

  console.log('\n8. Erro de consulta numa etapa nao impede a outra');
  const de = await novoDestino('erro-etapa', false);
  const fe = mock(dadosFrescos(), { erroNaEtapa: { estoque: 'ORA-00904: "S"."QTXYZ": invalid identifier' } });
  const re = await rodar(de, fe, DIA1_16H);
  checar(re.status === 'parcial', `ciclo parcial (${re.status})`);
  checar(res(re, 'estoque')!.status === 'erro' && res(re, 'produtos')!.status === 'ok', 'estoque erro, produtos ok');
  checar((await contar(de, 'winthor_produtos')) === 10 && (await contar(de, 'winthor_estoque')) === 0, 'produtos gravados, estoque vazio');
  checar(fe.aberturas === 1, 'erro de consulta nao derruba a conexao');
  de.fechar();

  // ---------------------------------------------------------------------------------------
  console.log('\n9. Travas de seguranca');
  lanca(() => garantirSomenteLeitura('UPDATE PCEST SET QTESTGER = 0'), 'bloqueia UPDATE');
  lanca(() => garantirSomenteLeitura('DELETE FROM PCPEDC'), 'bloqueia DELETE');
  lanca(() => garantirSomenteLeitura('INSERT INTO PCEST VALUES (1)'), 'bloqueia INSERT');
  lanca(() => garantirSomenteLeitura('SELECT * FROM PCEST FOR UPDATE'), 'bloqueia SELECT ... FOR UPDATE');
  lanca(() => garantirSomenteLeitura('SELECT 1 FROM DUAL; DELETE FROM PCEST'), 'bloqueia dois comandos');
  lanca(() => garantirSomenteLeitura('BEGIN PKG_ESTOQUE.X; END'), 'bloqueia PL/SQL');
  lanca(() => garantirSomenteLeitura('ALTER SESSION SET CURRENT_SCHEMA = WINTHOR'), 'bloqueia CURRENT_SCHEMA (usa sinonimos)');
  lanca(() => garantirSomenteLeitura('ALTER SESSION SET NLS_DATE_FORMAT = X'), 'bloqueia ALTER SESSION fora da lista');
  lanca(() => garantirSomenteLeitura('WITH x AS (SELECT 1 FROM DUAL) SELECT * FROM x UNION SELECT 1 FROM DUAL MERGE'), 'bloqueia MERGE escondido');
  garantirSomenteLeitura("SELECT 'DELETE' AS X FROM DUAL"); // literal nao conta
  checar(true, 'aceita palavra proibida dentro de literal');
  lanca(() => exigirTabelaDoAgente('estoque_posicoes'), 'agente nao grava em estoque_posicoes');
  lanca(() => exigirTabelaDoAgente('produtos'), 'agente nao grava em produtos');
  lanca(() => validarDestino(carregarConfig({ TURSO_DATABASE_URL: 'libsql://exemplo.turso.io' })), 'destino remoto bloqueado sem SYNC_PERMITIR_REMOTO');
  validarDestino(carregarConfig({ TURSO_DATABASE_URL: 'libsql://exemplo.turso.io', SYNC_PERMITIR_REMOTO: '1' }));
  checar(true, 'destino remoto liberado com SYNC_PERMITIR_REMOTO=1');
  lanca(() => carregarConfig({ SYNC_MODE: 'oracle' }), 'SYNC_MODE=oracle sem credenciais nao sobe');
  lanca(() => carregarConfig({ SYNC_MODE: 'oracle', WINTHOR_DB_USER: 'u', WINTHOR_DB_PASSWORD: 'p', WINTHOR_DB_CONNECT_STRING: 'host-sem-porta' }), 'connect string fora do formato host:porta/service');
  const cfgOra = carregarConfig({ SYNC_MODE: 'oracle', WINTHOR_DB_USER: 'u', WINTHOR_DB_PASSWORD: 'p', WINTHOR_DB_CONNECT_STRING: 'db.exemplo:1521/SVC' });
  checar(cfgOra.oracle!.callTimeoutMs === 30_000, 'ORACLE_CALL_TIMEOUT_MS padrao 30000');

  // ---------------------------------------------------------------------------------------
  console.log('\n10. SQL gerado: somente leitura e binds batendo com os marcadores');
  const conferirBinds = (sql: string, binds: Record<string, unknown>, desc: string) => {
    const usados = new Set([...sql.replace(/'(?:[^']|'')*'/g, "''").matchAll(/:([a-z_0-9]+)/gi)].map((m) => m[1]));
    const passados = new Set(Object.keys(binds));
    const iguais = usados.size === passados.size && [...usados].every((u) => passados.has(u));
    checar(iguais, `${desc}: binds [${[...passados].join(',')}]`);
    garantirSomenteLeitura(sql);
  };
  for (const e of ENTIDADES) {
    const a = montarConsultaPagina(e, 'completa', { dt: DT_INICIAL, chave: CHAVE_INICIAL }, 500, null, ctx);
    conferirBinds(a.sql, a.binds, `${e}/completa`);
    const b = montarConsultaPagina(e, 'incremental', { dt: DT_INICIAL, chave: CHAVE_INICIAL }, 500, '2026-12-10 15:03:45', ctx);
    conferirBinds(b.sql, b.binds, `${e}/incremental`);
    checar(!/U_CBZNIA|CURRENT_SCHEMA|\bOFFSET\b/i.test(a.sql + b.sql), `${e}: sem nome de esquema e sem OFFSET`);
  }
  const sqlEst = montarConsultaPagina('estoque', 'incremental', { dt: DT_INICIAL, chave: CHAVE_INICIAL }, 500, '2026-12-10 15:03:45', ctx);
  checar(sqlEst.binds.filial === '1' && /S\.DTHORAULTALTDISP >= TO_DATE\(:dt_min/.test(sqlEst.sql), 'estoque: filial como texto e filtro pela coluna crua DTHORAULTALTDISP');
  const sqlProd = montarConsultaPagina('produtos', 'incremental', { dt: DT_INICIAL, chave: CHAVE_INICIAL }, 500, '2026-12-10 15:03:45', ctx).sql;
  checar(/P\.DTULTALTER >= .* OR P\.DTCADASTRO >= /.test(sqlProd) && /GREATEST\(/.test(sqlProd), 'produtos: DTULTALTER OR DTCADASTRO, DT_REF = GREATEST');
  lanca(() => montarConsultaPagina('estoque', 'incremental', { dt: DT_INICIAL, chave: CHAVE_INICIAL }, 10, null, ctx), 'incremental sem data minima nao monta');

  // ---------------------------------------------------------------------------------------
  console.log('\n11. Agenda: ciclo, janela de onda, horario, intervalo e completa diaria');
  const em = (h: number, m: number) => new Date(2026, 11, 10, h, m, 0);
  checar(intervaloDoCicloSeg(cfg, em(10, 0)) === 60, '10:00: ciclo de 60 s');
  checar(intervaloDoCicloSeg(cfg, em(17, 30)) === 30 && intervaloDoCicloSeg(cfg, em(20, 29)) === 30, '17:30-20:29: ciclo de 30 s (janela de onda)');
  checar(intervaloDoCicloSeg(cfg, em(20, 30)) === 60, '20:30: volta a 60 s');
  checar(!dentroDoHorario(cfg, em(5, 59)) && dentroDoHorario(cfg, em(6, 0)), 'SYNC_HORARIO comeca 06:00');
  checar(dentroDoHorario(cfg, em(20, 59)) && !dentroDoHorario(cfg, em(21, 0)), 'SYNC_HORARIO termina 21:00 (cobre a onda ate 20:30)');
  const ck = (ultimaOk: Date, ultimaCompleta: Date | null): Checkpoint => ({
    fonte: 'produtos', ultimo_valor: '2026-12-10 08:00:00', ultima_chave: '1', ultima_completa: ultimaCompleta ? isoLocal(ultimaCompleta) : null,
    ultima_execucao_ok: isoLocal(ultimaOk), ultima_tentativa: null, status: 'ok', ultimo_erro: null,
  });
  checar(!entidadeVencida(cfg, 'produtos', ck(em(9, 50), em(6, 0)), em(10, 0)), 'produtos (60 min) rodou ha 10 min: nao roda');
  checar(entidadeVencida(cfg, 'produtos', ck(em(9, 0), em(6, 0)), mais(em(9, 59), 0.9)), 'produtos rodou ha 59m54s: roda (tolerancia)');
  checar(entidadeVencida(cfg, 'estoque', ck(em(9, 59), em(6, 0)), em(10, 0)), 'estoque roda todo ciclo');
  checar(precisaCompleta(undefined, em(10, 0)), 'sem checkpoint: completa');
  checar(precisaCompleta(ck(em(9, 0), new Date(2026, 11, 9, 20, 0)), em(10, 0)), 'completa de ontem: completa hoje');
  checar(!precisaCompleta(ck(em(9, 0), em(6, 0)), em(10, 0)), 'completa de hoje: incremental');
  checar(precisaCompleta(ck(em(9, 0), em(6, 0)), em(10, 0), true), '--completa forca');
  const cfgProdCompleta = carregarConfig({ PRODUTOS_MODO: 'completa' });
  checar(modoDoCiclo(cfgProdCompleta, 'produtos', ck(em(6, 0), em(6, 0)), em(12, 0)) === null, 'PRODUTOS_MODO=completa: so a completa diaria');
  checar(subtrairMinutos('2026-12-11 00:03:00', 5) === '2026-12-10 23:58:00', 'margem atravessa a virada do dia');

  // ---------------------------------------------------------------------------------------
  console.log('\n12. Encoding (regra 7.7) e datas');
  checar(corrigirEncoding('VIAMÃƒO') === 'VIAMÃO', 'VIAMÃƒO -> VIAMÃO');
  checar(corrigirEncoding('EMERGÃŠNCIA') === 'EMERGÊNCIA', 'EMERGÃŠNCIA -> EMERGÊNCIA');
  checar(corrigirEncoding('AÃ‡ÃšCAR') === 'AÇÚCAR', 'AÃ‡ÃšCAR -> AÇÚCAR');
  checar(corrigirEncoding('VIAMÃO/ALVORADA') === 'VIAMÃO/ALVORADA', 'texto correto passa intacto (VIAMÃO)');
  checar(corrigirEncoding('AÇÚCAR CRISTAL') === 'AÇÚCAR CRISTAL', 'texto correto passa intacto (AÇÚCAR)');
  checar(corrigirEncoding('CANOAS') === 'CANOAS', 'texto sem acento passa intacto');
  checar(oracleParaIso('2026-12-10 15:08:45') === '2026-12-10T15:08:45-03:00', 'data Oracle -> ISO -03:00');
  checar(oracleParaIso('2026-12-10') === '2026-12-10T00:00:00-03:00', 'data sem hora -> meia-noite');
  checar(horaMinuto(17, 55) === '17:55' && horaMinuto(9, 5) === '09:05', 'HORAMON/MINUTOMON -> HH:MM');
  checar(horaMinuto(null, 5) === null && horaMinuto(24, 0) === null, 'hora ausente ou invalida -> null');
  checar(dataComHoraParaIso('2026-12-09 00:00:00', 18, 59) === '2026-12-09T18:59:00-03:00', 'DATAMON + HORAMON/MINUTOMON -> ISO');

  // ---------------------------------------------------------------------------------------
  console.log('\n13. Lock de instancia unica');
  const arqLock = path.join(PASTA_TMP, 'agente.lock');
  fs.writeFileSync(arqLock, String(process.ppid)); // processo pai: vivo
  let ocupado = false;
  try {
    adquirirLock(arqLock);
  } catch (e) {
    ocupado = e instanceof LockOcupado;
  }
  checar(ocupado, 'segunda instancia e recusada enquanto a primeira vive');
  fs.writeFileSync(arqLock, '999999'); // processo que nao existe
  const lock = adquirirLock(arqLock);
  checar(fs.readFileSync(arqLock, 'utf-8') === String(process.pid), 'lock orfao (processo morto) e tomado');
  lock.liberar();
  checar(!fs.existsSync(arqLock), 'liberar remove o arquivo');

  // ---------------------------------------------------------------------------------------
  console.log('\n14. Comparar espelho x CSV da D860');
  const dc = await novoDestino('d860', false);
  await rodar(dc, mock(dadosFrescos()), DIA1_16H);
  const espelhoD860 = await lerEspelhoD860(dc.db, '1');
  checar(espelhoD860.size === 10, 'espelho no formato D860: todos os produtos (LEFT JOIN estoque)');
  const csvTexto = [
    '3;QUEIJO MUSSARELA FATIADO KG;7890000000031;2;1;3;278.1417;KG',
    '5;REQUEIJÃO CREMOSO 1,5KG;7890000000055;8;1;5;40;UN',
    '8;OLEO DE SOJA BALDE 15,8L;;1;1;8;25;BD', // sem EAN: '' no CSV, NULL no espelho
    '4156;BATATA PALITO 2,5 KG;7890000041560;6;1;4156;299;UN', // saldo diferente
    '1714;BACON CUBOS 1 KG;7890000017145;12;1;1714;60', // CSV antigo, sem unidade
    '77777;PRODUTO SO NO CSV;;;;;',
    'linha;quebrada',
  ].join('\r\n');
  const { linhas: csvD860, invalidas } = lerCsvD860(csvTexto);
  const cmp = compararD860(csvD860, espelhoD860);
  checar(invalidas.length === 1, 'linha quebrada do CSV apontada');
  checar(cmp.iguais === 4, `4 produtos iguais (3, 5 com acento corrigido, 8 sem EAN, 1714 sem unidade) (${cmp.iguais})`);
  checar(cmp.diferencas.length === 1 && cmp.diferencas[0].codigo === '4156' && cmp.diferencas[0].campo === 'saldo', 'unica diferenca: saldo do 4156');
  checar(cmp.so_no_csv.join() === '77777' && cmp.so_no_espelho === 5, 'produto so no CSV apontado; so no espelho contado (CSV filtrado)');
  checar(decodificarCsv(Uint8Array.from([0x41, 0xc7, 0xc3, 0x4f])) === 'AÇÃO', 'CSV em Windows-1252 decodificado');
  await dc.verificarOrigem('mock');
  let misturou = true;
  try {
    await dc.verificarOrigem('oracle');
  } catch {
    misturou = false;
  }
  checar(!misturou, 'banco com dados de mock recusa SYNC_MODE=oracle (nao mistura origem)');
  dc.fechar();

  // ---------------------------------------------------------------------------------------
  console.log('\n15. Sob demanda: so consulta o Oracle quando o WMS pede');
  const dp = await novoDestino('pedidos', false);
  const fp = mock(dadosFrescos());
  let aberturas = 0;
  const abrirOriginal = fp.abrir.bind(fp);
  fp.abrir = async () => {
    aberturas++;
    return abrirOriginal();
  };
  const pedir = (quando: Date) => dp.db.execute({ sql: `INSERT INTO sync_pedidos (pedido_em) VALUES (?)`, args: [isoLocal(quando)] });
  const p0 = await atenderPedidos(fp, dp, cfg, logSilencioso, DIA1_16H);
  checar(p0.status === null && aberturas === 0 && (await contar(dp, 'winthor_estoque')) === 0, 'sem pedido: nao abre o Oracle nem grava');
  await pedir(mais(DIA1_16H, -0.5));
  await pedir(DIA1_16H); // 2 cliques seguidos = 1 consulta so
  const p1 = await atenderPedidos(fp, dp, cfg, logSilencioso, DIA1_16H);
  checar(p1.status === 'ok' && p1.atendidos.length === 2 && aberturas === 1, '2 pedidos pendentes atendidos com 1 consulta');
  checar(
    (await contar(dp, 'sync_pedidos', `WHERE status = 'ok' AND resumo LIKE '%estoque completa ok%'`)) === 2,
    '1a busca do dia: completa, pedidos ok com resumo',
  );
  checar((await contar(dp, 'winthor_estoque')) > 0 && (await contar(dp, 'winthor_produtos')) > 0, 'espelho carregado');
  await pedir(mais(DIA1_16H, 9));
  const p2 = await atenderPedidos(fp, dp, cfg, logSilencioso, mais(DIA1_16H, 10));
  const resumo2 = String(await valor(dp, `SELECT resumo FROM sync_pedidos ORDER BY id DESC LIMIT 1`));
  checar(
    p2.status === 'ok' && resumo2.includes('estoque incremental ok') && resumo2.includes('produtos incremental ok'),
    'busca seguinte: incremental de estoque e produtos (forcado, sem esperar 1 h)',
  );
  await pedir(mais(DIA1_16H, 20));
  const p3 = await atenderPedidos(fp, dp, cfg, logSilencioso, mais(DIA1_16H, 20 + PEDIDO_EXPIRA_MS / 60_000 + 1));
  checar(p3.status === null && p3.expirados.length === 1 && aberturas === 2, 'pedido velho (ninguem esperando) expira sem consultar o Oracle');
  const fqp = mock(dadosFrescos(), { falharNaPagina: 1 });
  await pedir(mais(DIA1_16H, 30));
  const p4 = await atenderPedidos(fqp, dp, cfg, logSilencioso, mais(DIA1_16H, 30));
  const ultimo = (await dp.db.execute(`SELECT status, erro FROM sync_pedidos ORDER BY id DESC LIMIT 1`)).rows[0];
  checar(p4.status === 'erro' && ultimo.status === 'erro' && String(ultimo.erro ?? '').length > 0, 'Oracle caiu: pedido marcado erro com a mensagem');
  await dp.db.execute({ sql: `INSERT INTO sync_pedidos (pedido_em, status) VALUES (?, 'executando')`, args: [isoLocal(DIA1_16H)] });
  checar((await encerrarPedidosOrfaos(dp, DIA1_16H)) === 1, 'agente reiniciado: pedido que estava executando vira erro');
  await registrarSinal(dp, DIA1_16H, isoLocal(DIA1_16H));
  await registrarSinal(dp, mais(DIA1_16H, 1));
  const sinal = (await dp.db.execute(`SELECT ultimo_sinal, iniciado_em FROM sync_agente`)).rows[0];
  checar(
    sinal.ultimo_sinal === isoLocal(mais(DIA1_16H, 1)) && sinal.iniciado_em === isoLocal(DIA1_16H),
    'sinal de vida atualiza e guarda a partida',
  );
  dp.fechar();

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
