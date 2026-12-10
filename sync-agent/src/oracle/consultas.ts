// TODAS as consultas ao WinThor ficam aqui (secao 6 do docs/INTEGRACAO_WINTHOR.md).
// Sem prefixo de esquema: os sinonimos do usuario KEMREAD resolvem as tabelas PC*.
//
// Cada etapa descreve: SELECT (alias = nome que o resto do agente usa), filtro base, como
// montar a CHAVE_REF (ordenacao/paginacao) e as colunas de data de alteracao (DT_REF, base do
// incremental). A FonteMock usa a MESMA receita de chave/data e um filtro JS equivalente
// (filtroMock), entao mock e Oracle paginam igual. Mudou filtro SQL? Ajuste o filtroMock junto.
//
// Paginacao por chave (keyset), nao OFFSET: OFFSET pula/repete linha quando o PCEST muda
// entre uma pagina e outra, e fica mais caro a cada pagina.
import type { ModoSync, NomeEntidade } from '../entidades';
import { CHAVE_INICIAL, DT_INICIAL, type Cursor } from '../fonte/tipos';

export interface ContextoConsulta {
  filial: string;
}

interface ParteChave {
  alias: string; // alias do SELECT
  largura: number | null; // numero -> LPAD com zeros pra ordenar como texto; null = texto
}

interface ColunaData {
  alias: string; // alias no SELECT (ja como texto)
  expressao: string; // coluna DATE crua (filtro usa ela, pra aproveitar indice)
}

interface ConsultaEntidade {
  from: string;
  select: Array<[alias: string, expressao: string]>;
  chave: ParteChave[];
  filtro: string; // SQL, pode usar binds de bindsFiltro
  bindsFiltro: (ctx: ContextoConsulta) => Record<string, string | number>;
  filtroMock: (linha: Record<string, unknown>, ctx: ContextoConsulta) => boolean;
  // DT_REF = maior destas datas. Incremental: linha entra se QUALQUER uma >= :dt_min.
  datas: ColunaData[];
}

// data sempre sai como texto fixo: sem conversao de fuso no driver
const data = (expr: string) => `TO_CHAR(${expr}, 'YYYY-MM-DD HH24:MI:SS')`;
// DT_REF de linha sem nenhuma data: ordena antes de qualquer data real
export const DATA_NULA = '1900-01-01 00:00:00';

const mesmaFilial = (linha: Record<string, unknown>, ctx: ContextoConsulta) => String(linha.CODFILIAL) === ctx.filial;

export const CONSULTAS: Record<NomeEntidade, ConsultaEntidade> = {
  // 6.1 PCEST da filial. DTHORAULTALTDISP tem data+hora reais e muda a cada alteracao do
  // disponivel: chave do incremental. CODFILIAL e VARCHAR2: bind como texto ('1').
  // Sem indice em DTHORAULTALTDISP (validado 10/12): o filtro de filial usa a PCEST_PK
  // (CODFILIAL, CODPROD) e o Oracle filtra a data nas ~1094 linhas da filial. Leve.
  estoque: {
    from: 'PCEST S',
    select: [
      ['CODFILIAL', 'S.CODFILIAL'],
      ['CODPROD', 'S.CODPROD'],
      ['QTEST', 'S.QTEST'],
      ['QTESTGER', 'S.QTESTGER'],
      ['QTRESERV', 'S.QTRESERV'],
      ['QTBLOQUEADA', 'S.QTBLOQUEADA'],
      ['QTPENDENTE', 'S.QTPENDENTE'],
      ['QTINDENIZ', 'S.QTINDENIZ'],
      ['DTHORAULTALTDISP', data('S.DTHORAULTALTDISP')],
    ],
    chave: [
      { alias: 'CODFILIAL', largura: 4 },
      { alias: 'CODPROD', largura: 12 },
    ],
    filtro: 'S.CODFILIAL = :filial',
    bindsFiltro: (ctx) => ({ filial: ctx.filial }),
    filtroMock: mesmaFilial,
    datas: [{ alias: 'DTHORAULTALTDISP', expressao: 'S.DTHORAULTALTDISP' }],
  },

  // 6.2 PCPRODUT. Incremental por DTULTALTER ou DTCADASTRO. Validado 10/12 (pendencia 4):
  // DTULTALTER preenchida em 1094/1094 produtos, com hora real. PRODUTOS_MODO=completa fica
  // so como plano B.
  produtos: {
    from: 'PCPRODUT P',
    select: [
      ['CODPROD', 'P.CODPROD'],
      ['DESCRICAO', 'P.DESCRICAO'],
      ['UNIDADE', 'P.UNIDADE'],
      ['EMBALAGEM', 'P.EMBALAGEM'],
      ['QTUNITCX', 'P.QTUNITCX'],
      ['PESOVARIAVEL', 'P.PESOVARIAVEL'],
      ['TIPOESTOQUE', 'P.TIPOESTOQUE'],
      ['PESOLIQ', 'P.PESOLIQ'],
      ['PESOBRUTO', 'P.PESOBRUTO'],
      ['CODAUXILIAR', 'P.CODAUXILIAR'],
      ['CODFORNEC', 'P.CODFORNEC'],
      ['DTCADASTRO', data('P.DTCADASTRO')],
      ['DTEXCLUSAO', data('P.DTEXCLUSAO')],
      ['DTULTALTER', data('P.DTULTALTER')],
    ],
    chave: [{ alias: 'CODPROD', largura: 12 }],
    filtro: '1 = 1',
    bindsFiltro: () => ({}),
    filtroMock: () => true,
    datas: [
      { alias: 'DTULTALTER', expressao: 'P.DTULTALTER' },
      { alias: 'DTCADASTRO', expressao: 'P.DTCADASTRO' },
    ],
  },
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

function sqlDtRef(datas: ColunaData[]): string {
  const nula = `TO_DATE('${DATA_NULA}', 'YYYY-MM-DD HH24:MI:SS')`;
  const partes = datas.map((d) => `NVL(${d.expressao}, ${nula})`);
  return data(partes.length === 1 ? partes[0] : `GREATEST(${partes.join(', ')})`);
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

const textoData = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));

export function dtRefJs(linha: Record<string, unknown>, datas: ColunaData[]): string {
  return datas.reduce((max, d) => {
    const v = textoData(linha[d.alias]);
    return v !== null && v > max ? v : max;
  }, DATA_NULA);
}

// equivalente JS do filtro "(c1 >= :dt_min OR c2 >= :dt_min)": data NULL nunca passa
export function passaFiltroIncrementalJs(linha: Record<string, unknown>, datas: ColunaData[], dtMin: string): boolean {
  return datas.some((d) => {
    const v = textoData(linha[d.alias]);
    return v !== null && v >= dtMin;
  });
}

export interface SqlMontado {
  sql: string;
  binds: Record<string, string | number>;
}

// Uma pagina, sempre em ordem (DT_REF, CHAVE_REF):
// - incremental: so linhas com alguma data >= dtMin (checkpoint - margem)
// - completa: sem filtro de data (entra linha com data NULL)
export function montarConsultaPagina(
  entidade: NomeEntidade,
  modo: ModoSync,
  apos: Cursor,
  limite: number,
  dtMin: string | null,
  ctx: ContextoConsulta,
): SqlMontado {
  const q = CONSULTAS[entidade];
  const colunas = q.select.map(([alias, expr]) => `${expr} AS ${alias}`);
  colunas.push(`${sqlDtRef(q.datas)} AS DT_REF`);
  colunas.push(`${sqlChave(q.select, q.chave)} AS CHAVE_REF`);
  const binds: Record<string, string | number> = { ...q.bindsFiltro(ctx), limite };
  let filtro = q.filtro;

  if (modo === 'incremental') {
    if (!dtMin || dtMin === DT_INICIAL) throw new Error('incremental sem data minima');
    filtro += ` AND (${q.datas.map((d) => `${d.expressao} >= TO_DATE(:dt_min, 'YYYY-MM-DD HH24:MI:SS')`).join(' OR ')})`;
    binds.dt_min = dtMin;
  }
  binds.dt = apos.dt || DT_INICIAL;
  binds.chave = apos.chave || CHAVE_INICIAL;

  const sql =
    `SELECT X.* FROM (SELECT ${colunas.join(', ')} FROM ${q.from} WHERE ${filtro}) X` +
    ` WHERE (X.DT_REF > :dt OR (X.DT_REF = :dt AND X.CHAVE_REF > :chave))` +
    ` ORDER BY X.DT_REF, X.CHAVE_REF FETCH FIRST :limite ROWS ONLY`;
  return { sql, binds };
}
