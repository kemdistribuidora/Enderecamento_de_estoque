// TODAS as consultas ao WinThor ficam aqui. Nomes de tabela/coluna marcados HIPOTESE devem
// ser confirmados com queries/exploracao.sql antes de ligar a fonte Oracle.
//
// Cada entidade descreve: SELECT (alias = nome que o resto do agente usa), filtro base, como
// montar a CHAVE_REF (ordenacao/paginacao) e, quando houver, data de alteracao (incremental)
// ou janela movel. A FonteMock usa a MESMA receita de chave e um filtro JS equivalente
// (filtroMock), entao mock e Oracle paginam igual. Mudou filtro SQL? Ajuste o filtroMock junto.
import type { NomeEntidade, ModoSync } from '../entidades';
import { CHAVE_INICIAL, DT_INICIAL, type Cursor } from '../fonte/tipos';

export interface ContextoConsulta {
  filial: string;
  pedidosDias: number;
  pedidosAbertosDiasMax: number;
  cargasDias: number;
  cargasAbertasDiasMax: number;
  hoje: string; // YYYY-MM-DD, so usado pelo mock (no Oracle e TRUNC(SYSDATE))
}

interface ParteChave {
  alias: string; // alias do SELECT
  largura: number | null; // numero -> LPAD com zeros pra ordenar como texto; null = texto
}

interface ConsultaEntidade {
  from: string;
  select: Array<[alias: string, expressao: string]>;
  chave: ParteChave[];
  filtro: string; // SQL, pode usar binds de bindsFiltro
  bindsFiltro: (ctx: ContextoConsulta) => Record<string, string | number>;
  filtroMock: (linha: Record<string, unknown>, ctx: ContextoConsulta) => boolean;
  dataAlteracao?: { alias: string; expressao: string }; // so entidades que aceitam incremental
}

// data sempre sai como texto fixo: sem conversao de fuso no driver
const data = (expr: string) => `TO_CHAR(${expr}, 'YYYY-MM-DD HH24:MI:SS')`;
// DT_REF de linha com data de alteracao NULL: ordena antes de qualquer data real
export const DATA_NULA = '1900-01-01 00:00:00';

const mesmaFilial = (linha: Record<string, unknown>, ctx: ContextoConsulta) => String(linha.CODFILIAL) === ctx.filial;

// subtrai dias de YYYY-MM-DD (aritmetica em UTC so pra nao depender de fuso)
export function diasAtras(hoje: string, dias: number): string {
  const d = new Date(`${hoje}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - dias);
  return `${d.toISOString().slice(0, 10)} 00:00:00`;
}

export const CONSULTAS: Record<NomeEntidade, ConsultaEntidade> = {
  // HIPOTESE: PCPRODUT com DTULTALTER (data da ultima alteracao). Se nao existir, use
  // PRODUTOS_MODO=snapshot ate achar a coluna certa (exploracao.sql lista as colunas DATE).
  // HIPOTESE: dimensoes em ALTURAM3/LARGURAM3/COMPRIMENTOM3 (metros) e VOLUME (m3).
  produtos: {
    from: 'PCPRODUT P',
    select: [
      ['CODPROD', 'P.CODPROD'],
      ['DESCRICAO', 'P.DESCRICAO'],
      ['EMBALAGEM', 'P.EMBALAGEM'],
      ['UNIDADE', 'P.UNIDADE'],
      ['QTUNITCX', 'P.QTUNITCX'],
      ['PESOBRUTO', 'P.PESOBRUTO'],
      ['PESOLIQ', 'P.PESOLIQ'],
      ['ALTURAM3', 'P.ALTURAM3'],
      ['LARGURAM3', 'P.LARGURAM3'],
      ['COMPRIMENTOM3', 'P.COMPRIMENTOM3'],
      ['VOLUME', 'P.VOLUME'],
      ['CODAUXILIAR', 'P.CODAUXILIAR'],
      ['CODFORNEC', 'P.CODFORNEC'],
      ['CODEPTO', 'P.CODEPTO'],
      ['CODSEC', 'P.CODSEC'],
      ['DTCADASTRO', data('P.DTCADASTRO')],
      ['DTEXCLUSAO', data('P.DTEXCLUSAO')],
      ['DTULTALTER', data('P.DTULTALTER')],
    ],
    chave: [{ alias: 'CODPROD', largura: 12 }],
    filtro: '1 = 1',
    bindsFiltro: () => ({}),
    filtroMock: () => true,
    dataAlteracao: { alias: 'DTULTALTER', expressao: 'P.DTULTALTER' },
  },

  // HIPOTESE: PCEMBALAGEM (CODFILIAL, CODAUXILIAR, CODPROD, EMBALAGEM, UNIDADE, QTUNIT)
  embalagens: {
    from: 'PCEMBALAGEM E',
    select: [
      ['CODFILIAL', 'E.CODFILIAL'],
      ['CODAUXILIAR', 'E.CODAUXILIAR'],
      ['CODPROD', 'E.CODPROD'],
      ['EMBALAGEM', 'E.EMBALAGEM'],
      ['UNIDADE', 'E.UNIDADE'],
      ['QTUNIT', 'E.QTUNIT'],
    ],
    chave: [
      { alias: 'CODFILIAL', largura: 4 },
      { alias: 'CODAUXILIAR', largura: 20 },
    ],
    filtro: 'E.CODFILIAL = :filial',
    bindsFiltro: (ctx) => ({ filial: ctx.filial }),
    filtroMock: mesmaFilial,
  },

  // HIPOTESE: PCEST por filial. QTESTGER = gerencial (fisico com entrada sistemica);
  // QTRESERV/QTBLOQUEADA/QTPENDENTE descontam do disponivel. Tabela pequena (produto x
  // filial): foto completa a cada execucao, grava so o que mudou.
  estoque: {
    from: 'PCEST S',
    select: [
      ['CODFILIAL', 'S.CODFILIAL'],
      ['CODPROD', 'S.CODPROD'],
      ['QTESTGER', 'S.QTESTGER'],
      ['QTRESERV', 'S.QTRESERV'],
      ['QTBLOQUEADA', 'S.QTBLOQUEADA'],
      ['QTPENDENTE', 'S.QTPENDENTE'],
      ['QTINDENIZ', 'S.QTINDENIZ'],
      ['DTULTENT', data('S.DTULTENT')],
      ['DTULTSAIDA', data('S.DTULTSAIDA')],
    ],
    chave: [
      { alias: 'CODFILIAL', largura: 4 },
      { alias: 'CODPROD', largura: 12 },
    ],
    filtro: 'S.CODFILIAL = :filial',
    bindsFiltro: (ctx) => ({ filial: ctx.filial }),
    filtroMock: mesmaFilial,
  },

  // HIPOTESE: PCLOTE (CODFILIAL, CODPROD, NUMLOTE, DTFABRICACAO, DTVALIDADE, QT).
  // Ver volume em exploracao.sql: se for grande, filtrar por QT > 0 / validade recente.
  lotes: {
    from: 'PCLOTE L',
    select: [
      ['CODFILIAL', 'L.CODFILIAL'],
      ['CODPROD', 'L.CODPROD'],
      ['NUMLOTE', 'L.NUMLOTE'],
      ['DTFABRICACAO', data('L.DTFABRICACAO')],
      ['DTVALIDADE', data('L.DTVALIDADE')],
      ['QT', 'L.QT'],
    ],
    chave: [
      { alias: 'CODFILIAL', largura: 4 },
      { alias: 'CODPROD', largura: 12 },
      { alias: 'NUMLOTE', largura: null },
    ],
    filtro: 'L.CODFILIAL = :filial',
    bindsFiltro: (ctx) => ({ filial: ctx.filial }),
    filtroMock: mesmaFilial,
  },

  // HIPOTESE: PCPEDC + nome do cliente em PCCLIENT. POSICAO: L liberado, M montado,
  // F faturado, C cancelado, B bloqueado, P pendente. Mudanca de POSICAO nao altera DATA,
  // entao nao da pra ser incremental por data: relê a janela (ultimos PEDIDOS_DIAS dias
  // + tudo que nao esta F/C ate PEDIDOS_ABERTOS_DIAS_MAX dias).
  pedidos: {
    from: 'PCPEDC C LEFT JOIN PCCLIENT CL ON CL.CODCLI = C.CODCLI',
    select: [
      ['NUMPED', 'C.NUMPED'],
      ['CODFILIAL', 'C.CODFILIAL'],
      ['DATA', data('C.DATA')],
      ['CODCLI', 'C.CODCLI'],
      ['CLIENTE', 'CL.CLIENTE'],
      ['POSICAO', 'C.POSICAO'],
      ['NUMCAR', 'C.NUMCAR'],
      ['DTFAT', data('C.DTFAT')],
      ['VLTOTAL', 'C.VLTOTAL'],
      ['TOTPESO', 'C.TOTPESO'],
      ['NUMITENS', 'C.NUMITENS'],
    ],
    chave: [{ alias: 'NUMPED', largura: 12 }],
    filtro:
      `C.CODFILIAL = :filial AND (C.DATA >= TRUNC(SYSDATE) - :pedidos_dias` +
      ` OR (C.POSICAO NOT IN ('F', 'C') AND C.DATA >= TRUNC(SYSDATE) - :pedidos_dias_max))`,
    bindsFiltro: (ctx) => ({ filial: ctx.filial, pedidos_dias: ctx.pedidosDias, pedidos_dias_max: ctx.pedidosAbertosDiasMax }),
    filtroMock: (l, ctx) => {
      if (!mesmaFilial(l, ctx)) return false;
      const dt = String(l.DATA ?? '');
      if (dt >= diasAtras(ctx.hoje, ctx.pedidosDias)) return true;
      return !['F', 'C'].includes(String(l.POSICAO)) && dt >= diasAtras(ctx.hoje, ctx.pedidosAbertosDiasMax);
    },
  },

  // HIPOTESE: PCCARREG (NUMCAR, DATAMON, DTSAIDA, DESTINO, CODMOTORISTA, CODVEICULO,
  // TOTPESO, TOTVOLUME). Sem filtro de filial (confirmar se tem CODFILIAL). Janela: montadas
  // nos ultimos CARGAS_DIAS + sem saida ate CARGAS_ABERTAS_DIAS_MAX.
  cargas: {
    from: 'PCCARREG G',
    select: [
      ['NUMCAR', 'G.NUMCAR'],
      ['DATAMON', data('G.DATAMON')],
      ['DTSAIDA', data('G.DTSAIDA')],
      ['DESTINO', 'G.DESTINO'],
      ['CODMOTORISTA', 'G.CODMOTORISTA'],
      ['CODVEICULO', 'G.CODVEICULO'],
      ['TOTPESO', 'G.TOTPESO'],
      ['TOTVOLUME', 'G.TOTVOLUME'],
    ],
    chave: [{ alias: 'NUMCAR', largura: 12 }],
    filtro:
      `(G.DATAMON >= TRUNC(SYSDATE) - :cargas_dias` +
      ` OR (G.DTSAIDA IS NULL AND G.DATAMON >= TRUNC(SYSDATE) - :cargas_dias_max))`,
    bindsFiltro: (ctx) => ({ cargas_dias: ctx.cargasDias, cargas_dias_max: ctx.cargasAbertasDiasMax }),
    filtroMock: (l, ctx) => {
      const dt = String(l.DATAMON ?? '');
      if (dt >= diasAtras(ctx.hoje, ctx.cargasDias)) return true;
      return (l.DTSAIDA === null || l.DTSAIDA === undefined) && dt >= diasAtras(ctx.hoje, ctx.cargasAbertasDiasMax);
    },
  },
};

// HIPOTESE: PCPEDI (NUMPED, NUMSEQ, CODPROD, QT, PVENDA, POSICAO)
export const CONSULTA_ITENS = {
  from: 'PCPEDI I',
  select: [
    ['NUMPED', 'I.NUMPED'],
    ['NUMSEQ', 'I.NUMSEQ'],
    ['CODPROD', 'I.CODPROD'],
    ['QT', 'I.QT'],
    ['PVENDA', 'I.PVENDA'],
    ['POSICAO', 'I.POSICAO'],
  ] as Array<[string, string]>,
  chave: [
    { alias: 'NUMPED', largura: 12 },
    { alias: 'NUMSEQ', largura: 6 },
    { alias: 'CODPROD', largura: 12 },
  ] as ParteChave[],
};

// ---- montagem do SQL --------------------------------------------------------------------

function expressaoDoAlias(select: Array<[string, string]>, alias: string): string {
  const par = select.find(([a]) => a === alias);
  if (!par) throw new Error(`chave usa alias inexistente: ${alias}`);
  return par[1];
}

function sqlChave(select: Array<[string, string]>, partes: ParteChave[]): string {
  return partes
    .map((p) => {
      const expr = `TO_CHAR(${expressaoDoAlias(select, p.alias)})`;
      return p.largura ? `LPAD(NVL(${expr}, '0'), ${p.largura}, '0')` : `NVL(${expr}, '-')`;
    })
    .join(` || '|' || `);
}

// Mesma receita em JS (mock). LPAD do Oracle corta quando passa da largura: igual aqui.
export function chaveJs(linha: Record<string, unknown>, partes: ParteChave[]): string {
  return partes
    .map((p) => {
      const v = linha[p.alias];
      const s = v === null || v === undefined || v === '' ? null : String(v);
      if (p.largura) return (s ?? '0').padStart(p.largura, '0').slice(0, p.largura);
      return s ?? '-';
    })
    .join('|');
}

export function dtRefJs(linha: Record<string, unknown>, alias: string): string {
  const v = linha[alias];
  return v === null || v === undefined || v === '' ? DATA_NULA : String(v);
}

export interface SqlMontado {
  sql: string;
  binds: Record<string, string | number>;
}

export function montarConsultaPagina(
  entidade: NomeEntidade,
  modo: ModoSync,
  apos: Cursor,
  limite: number,
  cargaInicial: boolean,
  ctx: ContextoConsulta,
): SqlMontado {
  const q = CONSULTAS[entidade];
  const colunas = q.select.map(([alias, expr]) => `${expr} AS ${alias}`);
  const binds: Record<string, string | number> = { ...q.bindsFiltro(ctx), limite };
  let filtro = q.filtro;
  let keyset: string;
  let ordem: string;

  if (modo === 'incremental') {
    if (!q.dataAlteracao) throw new Error(`${entidade} nao suporta modo incremental`);
    colunas.push(`NVL(${data(q.dataAlteracao.expressao)}, '${DATA_NULA}') AS DT_REF`);
    // fora da primeira carga, filtra pela coluna de data crua (usa indice, se houver);
    // linha com data NULL so entra na primeira carga
    if (!cargaInicial) {
      if (apos.dt === DT_INICIAL) throw new Error('cursor sem data fora da carga inicial');
      filtro += ` AND ${q.dataAlteracao.expressao} >= TO_DATE(:dt_min, 'YYYY-MM-DD HH24:MI:SS')`;
      binds.dt_min = apos.dt;
    }
    keyset = '(X.DT_REF > :dt OR (X.DT_REF = :dt AND X.CHAVE_REF > :chave))';
    ordem = 'X.DT_REF, X.CHAVE_REF';
    binds.dt = apos.dt;
  } else {
    keyset = 'X.CHAVE_REF > :chave';
    ordem = 'X.CHAVE_REF';
  }
  binds.chave = apos.chave || CHAVE_INICIAL;
  colunas.push(`${sqlChave(q.select, q.chave)} AS CHAVE_REF`);

  const sql =
    `SELECT X.* FROM (SELECT ${colunas.join(', ')} FROM ${q.from} WHERE ${filtro}) X` +
    ` WHERE ${keyset} ORDER BY ${ordem} FETCH FIRST :limite ROWS ONLY`;
  return { sql, binds };
}

export function montarConsultaItens(numpeds: string[]): SqlMontado {
  if (numpeds.length === 0 || numpeds.length > 1000) throw new Error('lerItensPedidos: entre 1 e 1000 pedidos');
  const q = CONSULTA_ITENS;
  const binds: Record<string, string | number> = {};
  const marcadores = numpeds.map((n, i) => {
    binds[`p${i}`] = n;
    return `:p${i}`;
  });
  const colunas = q.select.map(([alias, expr]) => `${expr} AS ${alias}`);
  colunas.push(`${sqlChave(q.select, q.chave)} AS CHAVE_REF`);
  const sql = `SELECT ${colunas.join(', ')} FROM ${q.from} WHERE I.NUMPED IN (${marcadores.join(', ')}) ORDER BY CHAVE_REF`;
  return { sql, binds };
}
