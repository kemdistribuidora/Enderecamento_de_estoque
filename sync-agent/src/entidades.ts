// Etapas sincronizadas: de qual consulta do WinThor vem, pra qual tabela espelho vai e como
// cada coluna e convertida. Colunas do LADO WINTHOR (campo `origem`) foram validadas no banco
// de producao em 10/12/2026 (docs/INTEGRACAO_WINTHOR.md secao 3), exceto onde marcado.
//
// Fase 1: estoque e produtos. Cargas/pedidos/itens entram na Fase 2.
import { createHash } from 'crypto';
import { oracleParaIso } from './util/datas';
import { corrigirEncoding } from './util/encoding';

export type NomeEntidade = 'estoque' | 'produtos';

// ordem de execucao do ciclo (secao 8.2): estoque -> (cargas, Fase 2) -> produtos
export const ENTIDADES: NomeEntidade[] = ['estoque', 'produtos'];

// incremental = so o que mudou desde o checkpoint (menos a margem), ordenado por data
// completa     = tudo da filial (1a execucao, 1x por dia e sob demanda); pega linha com data NULL
export type ModoSync = 'incremental' | 'completa';

type TipoColuna = 'codigo' | 'texto' | 'numero' | 'qtd' | 'data';

interface Coluna {
  destino: string; // coluna da tabela espelho
  origem: string; // alias retornado pela consulta (Oracle) / campo do JSON (mock)
  tipo: TipoColuna;
}

export type Valor = string | number | null;

export interface DefTabela {
  tabela: string;
  colunas: Coluna[];
  // colunas calculadas pelo agente a partir das convertidas (entram no hash)
  derivadas: Array<{ destino: string; calcular: (v: Record<string, Valor>) => Valor }>;
}

// Linha como vem da fonte: colunas com nome Oracle (maiusculo) + CHAVE_REF (texto ordenavel,
// identifica a linha) + DT_REF (data de alteracao no formato do Oracle, ordena o incremental).
export type LinhaFonte = Record<string, unknown> & { CHAVE_REF: string; DT_REF: string };

// Linha pronta pra gravar no espelho: chave + colunas + hash do conteudo.
export interface LinhaEspelho {
  chave: string;
  valores: Record<string, Valor>;
  hash: string;
}

const c = (destino: string, origem: string, tipo: TipoColuna): Coluna => ({ destino, origem, tipo });

// 4 casas e o maximo do WinThor (KG); 6 so tira o ruido do float (278.1417 - 23.099)
export const arredondarQtd = (n: number): number => Math.round(n * 1e6) / 1e6;

const num = (v: Valor): number => (typeof v === 'number' ? v : 0);

export const TABELAS: Record<NomeEntidade, DefTabela> = {
  estoque: {
    tabela: 'winthor_estoque',
    colunas: [
      c('codfilial', 'CODFILIAL', 'codigo'),
      c('codprod', 'CODPROD', 'codigo'),
      c('qt_est_ger', 'QTESTGER', 'qtd'),
      c('qt_est', 'QTEST', 'qtd'),
      c('qt_reserv', 'QTRESERV', 'qtd'),
      c('qt_bloqueada', 'QTBLOQUEADA', 'qtd'),
      c('qt_pendente', 'QTPENDENTE', 'qtd'),
      c('qt_indeniz', 'QTINDENIZ', 'qtd'),
      c('dthora_ult_alt_disp', 'DTHORAULTALTDISP', 'data'),
    ],
    derivadas: [
      {
        // secao 3.1: disponivel = QTESTGER - QTRESERV - QTBLOQUEADA - QTPENDENTE
        // Validado 10/12 (pendencia 1): bate com Qt.Estoque da tela (produto 3). QTINDENIZ
        // NAO entra: ela ja esta dentro de QTBLOQUEADA (2006, 2064, 2077), descontar contaria 2x
        destino: 'qt_disponivel_calc',
        calcular: (v) => arredondarQtd(num(v.qt_est_ger) - num(v.qt_reserv) - num(v.qt_bloqueada) - num(v.qt_pendente)),
      },
    ],
  },
  produtos: {
    tabela: 'winthor_produtos',
    colunas: [
      c('codprod', 'CODPROD', 'codigo'),
      c('descricao', 'DESCRICAO', 'texto'),
      c('unidade', 'UNIDADE', 'texto'),
      c('embalagem', 'EMBALAGEM', 'texto'),
      c('qtunitcx', 'QTUNITCX', 'numero'),
      c('pesovariavel', 'PESOVARIAVEL', 'texto'),
      c('tipo_estoque', 'TIPOESTOQUE', 'texto'),
      c('peso_liq', 'PESOLIQ', 'numero'),
      c('peso_bruto', 'PESOBRUTO', 'numero'),
      c('codauxiliar', 'CODAUXILIAR', 'codigo'),
      c('codfornec', 'CODFORNEC', 'codigo'), // filtro por fornecedor (mesmo da D860)
      c('dt_cadastro', 'DTCADASTRO', 'data'),
      c('dt_exclusao', 'DTEXCLUSAO', 'data'),
      c('dt_ult_alter', 'DTULTALTER', 'data'), // validado 10/12: 100% preenchida, com hora
    ],
    derivadas: [
      // secao 3.6: so a flag PESOVARIAVEL decide peso variavel (PESOPECA etc. nao confiaveis)
      { destino: 'peso_variavel', calcular: (v) => (v.pesovariavel === 'S' ? 1 : 0) },
      { destino: 'ativo', calcular: (v) => (v.dt_exclusao === null ? 1 : 0) },
    ],
  },
};

export function colunasDestino(def: DefTabela): string[] {
  return [...def.colunas.map((col) => col.destino), ...def.derivadas.map((d) => d.destino)];
}

// ---- conversao de valores ------------------------------------------------------------
// Dado do WinThor vai como esta (sem corrigir cadastro estranho): so normaliza tipo.

function converter(v: unknown, tipo: TipoColuna, coluna: string): Valor {
  if (v === null || v === undefined) return tipo === 'qtd' ? 0 : null;
  switch (tipo) {
    case 'codigo': {
      // NUMBER do Oracle (CODPROD 1234) vira texto "1234", igual produtos.codigo do WMS.
      // EAN de 13/14 digitos cabe sem perda no number do JS (< 2^53).
      if (typeof v === 'number') return String(v);
      const s = String(v).trim();
      return s === '' ? null : s;
    }
    case 'texto': {
      // corrige 'VIAMÃƒO' -> 'VIAMÃO' so quando o padrao de encoding duplo aparece (regra 7.7)
      const s = corrigirEncoding(String(v).trim());
      return s === '' ? null : s;
    }
    case 'numero':
    case 'qtd': {
      const n = typeof v === 'number' ? v : Number(String(v).trim().replace(',', '.'));
      if (!Number.isFinite(n)) throw new Error(`coluna ${coluna}: valor numerico invalido "${String(v)}"`);
      return n;
    }
    case 'data': {
      // consulta Oracle devolve TO_CHAR(..., 'YYYY-MM-DD HH24:MI:SS'): sem Date do JS no
      // caminho, entao sem deslocamento de fuso. Grava ISO 8601 com -03:00.
      const s = String(v).trim();
      return s === '' ? null : oracleParaIso(s);
    }
  }
}

export function hashValores(valores: Record<string, Valor>, colunas: string[]): string {
  const h = createHash('sha1');
  for (const col of colunas) h.update(`${col}=${JSON.stringify(valores[col])}\u0001`);
  return h.digest('hex');
}

export function mapearLinha(def: DefTabela, linha: LinhaFonte): LinhaEspelho {
  if (!linha.CHAVE_REF) throw new Error(`${def.tabela}: linha sem CHAVE_REF`);
  const valores: Record<string, Valor> = {};
  for (const col of def.colunas) valores[col.destino] = converter(linha[col.origem], col.tipo, col.origem);
  for (const d of def.derivadas) valores[d.destino] = d.calcular(valores);
  return { chave: String(linha.CHAVE_REF), valores, hash: hashValores(valores, colunasDestino(def)) };
}
