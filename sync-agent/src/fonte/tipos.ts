// Camada de "fonte de dados": o sync so conversa com esta interface. Duas implementacoes:
// FonteOracle (WinThor real, somente leitura) e FonteMock (JSON de exemplo, pra testar sem
// conexao). As duas devolvem linhas no MESMO formato (colunas com nome Oracle + CHAVE_REF/DT_REF)
// e respeitam a mesma ordem e paginacao, entao checkpoint e paginacao sao testados de verdade.
import type { LinhaFonte, ModoSync, NomeEntidade } from '../entidades';

// Posicao de leitura (keyset). Proxima pagina = linhas DEPOIS de (dt, chave) na ordem
// (DT_REF, CHAVE_REF).
export interface Cursor {
  dt: string;
  chave: string;
}

// Valores "antes de tudo". Espaco em vez de string vazia porque no Oracle '' = NULL
// (comparacao com NULL nunca e verdadeira). Chaves sempre comecam com digito/letra.
export const DT_INICIAL = '0000-00-00 00:00:00';
export const CHAVE_INICIAL = ' ';

export interface PedidoPagina {
  entidade: NomeEntidade;
  modo: ModoSync;
  apos: Cursor;
  limite: number;
  // incremental: data minima de alteracao (checkpoint - margem). completa: null
  dtMin: string | null;
}

export interface FonteDados {
  readonly nome: 'oracle' | 'mock';
  // idempotente: se ja estiver aberta, reaproveita (o loop mantem 1 conexao entre ciclos)
  abrir(): Promise<void>;
  fechar(): Promise<void>;
  // abre transacao somente leitura (visao consistente entre paginas) e marca a acao da sessao
  iniciarLeitura(entidade: string): Promise<void>;
  terminarLeitura(): Promise<void>;
  lerPagina(pedido: PedidoPagina): Promise<LinhaFonte[]>;
  // erro de rede/sessao: nao adianta tentar as outras etapas neste ciclo, e a conexao e descartada
  ehErroConexao(erro: unknown): boolean;
}

export function compararCursor(a: Cursor, b: Cursor): number {
  if (a.dt !== b.dt) return a.dt < b.dt ? -1 : 1;
  if (a.chave !== b.chave) return a.chave < b.chave ? -1 : 1;
  return 0;
}
