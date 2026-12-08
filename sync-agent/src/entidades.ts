// Entidades sincronizadas: de qual consulta do WinThor vem, pra qual tabela espelho vai e
// como cada coluna e convertida. Os nomes de coluna do LADO WINTHOR (campo `origem`) sao
// HIPOTESES ate rodar queries/exploracao.sql: se algum nao existir, corrige aqui e em
// src/oracle/consultas.ts (os aliases do SELECT tem que bater com `origem`).
import { createHash } from 'crypto';

export type NomeEntidade = 'produtos' | 'embalagens' | 'estoque' | 'lotes' | 'pedidos' | 'cargas';

// ordem de execucao: cadastro antes de movimento
export const ENTIDADES: NomeEntidade[] = ['produtos', 'embalagens', 'estoque', 'lotes', 'pedidos', 'cargas'];

// incremental = por data de alteracao, com checkpoint (dt, chave) persistido
// snapshot    = le tudo (filtrado por filial) a cada execucao; compara hash e grava so o que mudou
// janela      = le uma janela movel (ex.: pedidos dos ultimos N dias + abertos), mesma logica do snapshot
export type ModoSync = 'incremental' | 'snapshot' | 'janela';

type TipoColuna = 'codigo' | 'texto' | 'numero' | 'data';

interface Coluna {
  destino: string; // coluna da tabela espelho
  origem: string; // alias retornado pela consulta (Oracle) / campo do JSON (mock)
  tipo: TipoColuna;
}

export interface DefTabela {
  tabela: string;
  colunas: Coluna[];
}

// Linha como vem da fonte: colunas com nome Oracle (maiusculo) + CHAVE_REF (texto ordenavel,
// identifica a linha) + DT_REF (so no modo incremental, 'YYYY-MM-DD HH24:MI:SS').
export type LinhaFonte = Record<string, unknown> & { CHAVE_REF: string; DT_REF?: string };

export type Valor = string | number | null;

// Linha pronta pra gravar no espelho: chave + colunas + hash do conteudo.
export interface LinhaEspelho {
  chave: string;
  valores: Record<string, Valor>;
  hash: string;
}

const c = (destino: string, origem: string, tipo: TipoColuna): Coluna => ({ destino, origem, tipo });

export const TABELAS: Record<NomeEntidade | 'pedidos_itens', DefTabela> = {
  produtos: {
    tabela: 'winthor_produtos',
    colunas: [
      c('codprod', 'CODPROD', 'codigo'),
      c('descricao', 'DESCRICAO', 'texto'),
      c('embalagem', 'EMBALAGEM', 'texto'),
      c('unidade', 'UNIDADE', 'texto'),
      c('qtunitcx', 'QTUNITCX', 'numero'),
      c('pesobruto', 'PESOBRUTO', 'numero'),
      c('pesoliq', 'PESOLIQ', 'numero'),
      c('altura_m', 'ALTURAM3', 'numero'),
      c('largura_m', 'LARGURAM3', 'numero'),
      c('comprimento_m', 'COMPRIMENTOM3', 'numero'),
      c('volume_m3', 'VOLUME', 'numero'),
      c('codauxiliar', 'CODAUXILIAR', 'codigo'),
      c('codfornec', 'CODFORNEC', 'codigo'),
      c('codepto', 'CODEPTO', 'codigo'),
      c('codsec', 'CODSEC', 'codigo'),
      c('dtcadastro', 'DTCADASTRO', 'data'),
      c('dtexclusao', 'DTEXCLUSAO', 'data'),
      c('dt_alteracao', 'DTULTALTER', 'data'),
    ],
  },
  embalagens: {
    tabela: 'winthor_embalagens',
    colunas: [
      c('codfilial', 'CODFILIAL', 'codigo'),
      c('codauxiliar', 'CODAUXILIAR', 'codigo'),
      c('codprod', 'CODPROD', 'codigo'),
      c('embalagem', 'EMBALAGEM', 'texto'),
      c('unidade', 'UNIDADE', 'texto'),
      c('qtunit', 'QTUNIT', 'numero'),
    ],
  },
  estoque: {
    tabela: 'winthor_estoque',
    colunas: [
      c('codfilial', 'CODFILIAL', 'codigo'),
      c('codprod', 'CODPROD', 'codigo'),
      c('qtestger', 'QTESTGER', 'numero'),
      c('qtreserv', 'QTRESERV', 'numero'),
      c('qtbloqueada', 'QTBLOQUEADA', 'numero'),
      c('qtpendente', 'QTPENDENTE', 'numero'),
      c('qtindeniz', 'QTINDENIZ', 'numero'),
      c('dtultent', 'DTULTENT', 'data'),
      c('dtultsaida', 'DTULTSAIDA', 'data'),
    ],
  },
  lotes: {
    tabela: 'winthor_lotes',
    colunas: [
      c('codfilial', 'CODFILIAL', 'codigo'),
      c('codprod', 'CODPROD', 'codigo'),
      c('numlote', 'NUMLOTE', 'texto'),
      c('dtfabricacao', 'DTFABRICACAO', 'data'),
      c('dtvalidade', 'DTVALIDADE', 'data'),
      c('qt', 'QT', 'numero'),
    ],
  },
  pedidos: {
    tabela: 'winthor_pedidos',
    colunas: [
      c('numped', 'NUMPED', 'codigo'),
      c('codfilial', 'CODFILIAL', 'codigo'),
      c('data', 'DATA', 'data'),
      c('codcli', 'CODCLI', 'codigo'),
      c('cliente', 'CLIENTE', 'texto'),
      c('posicao', 'POSICAO', 'texto'),
      c('numcar', 'NUMCAR', 'codigo'),
      c('dtfat', 'DTFAT', 'data'),
      c('vltotal', 'VLTOTAL', 'numero'),
      c('totpeso', 'TOTPESO', 'numero'),
      c('numitens', 'NUMITENS', 'numero'),
    ],
  },
  pedidos_itens: {
    tabela: 'winthor_pedidos_itens',
    colunas: [
      c('numped', 'NUMPED', 'codigo'),
      c('numseq', 'NUMSEQ', 'numero'),
      c('codprod', 'CODPROD', 'codigo'),
      c('qt', 'QT', 'numero'),
      c('pvenda', 'PVENDA', 'numero'),
      c('posicao', 'POSICAO', 'texto'),
    ],
  },
  cargas: {
    tabela: 'winthor_cargas',
    colunas: [
      c('numcar', 'NUMCAR', 'codigo'),
      c('datamon', 'DATAMON', 'data'),
      c('dtsaida', 'DTSAIDA', 'data'),
      c('destino', 'DESTINO', 'texto'),
      c('codmotorista', 'CODMOTORISTA', 'codigo'),
      c('codveiculo', 'CODVEICULO', 'codigo'),
      c('totpeso', 'TOTPESO', 'numero'),
      c('totvolume', 'TOTVOLUME', 'numero'),
    ],
  },
};

export function modoDaEntidade(nome: NomeEntidade, produtosModo: 'incremental' | 'snapshot'): ModoSync {
  switch (nome) {
    case 'produtos':
      return produtosModo;
    case 'pedidos':
    case 'cargas':
      return 'janela';
    default:
      return 'snapshot';
  }
}

// ---- conversao de valores ------------------------------------------------------------
// Dado do WinThor vai como esta (sem corrigir cadastro estranho): so normaliza tipo.

function converter(v: unknown, tipo: TipoColuna, coluna: string): Valor {
  if (v === null || v === undefined) return null;
  switch (tipo) {
    case 'codigo': {
      // NUMBER do Oracle (CODPROD 1234) vira texto "1234", igual produtos.codigo do WMS.
      // EAN de 13/14 digitos cabe sem perda no number do JS (< 2^53).
      if (typeof v === 'number') return String(v);
      const s = String(v).trim();
      return s === '' ? null : s;
    }
    case 'texto': {
      const s = String(v).trim();
      return s === '' ? null : s;
    }
    case 'numero': {
      const n = typeof v === 'number' ? v : Number(String(v).trim());
      if (!Number.isFinite(n)) throw new Error(`coluna ${coluna}: valor numerico invalido "${String(v)}"`);
      return n;
    }
    case 'data': {
      // consulta Oracle ja devolve TO_CHAR(..., 'YYYY-MM-DD HH24:MI:SS'): sem Date do JS,
      // entao sem deslocamento de fuso
      const s = String(v).trim();
      if (s === '') return null;
      if (!/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}:\d{2})?$/.test(s)) throw new Error(`coluna ${coluna}: data fora do formato "${s}"`);
      return s;
    }
  }
}

export function hashValores(valores: Record<string, Valor>, colunas: Coluna[]): string {
  const h = createHash('sha1');
  for (const col of colunas) h.update(`${col.destino}=${JSON.stringify(valores[col.destino])}\u0001`);
  return h.digest('hex');
}

export function mapearLinha(def: DefTabela, linha: LinhaFonte): LinhaEspelho {
  const valores: Record<string, Valor> = {};
  for (const col of def.colunas) valores[col.destino] = converter(linha[col.origem], col.tipo, col.origem);
  if (!linha.CHAVE_REF) throw new Error(`${def.tabela}: linha sem CHAVE_REF`);
  return { chave: String(linha.CHAVE_REF), valores, hash: hashValores(valores, def.colunas) };
}
