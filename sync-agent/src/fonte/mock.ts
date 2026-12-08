// Fonte simulada: le mock/*.json (linhas com os mesmos nomes de coluna que a consulta Oracle
// devolve) e aplica o MESMO filtro, chave, ordem e paginacao da consulta real (receitas de
// src/oracle/consultas.ts). Serve pra testar checkpoint, paginacao e gravacao sem conexao.
// MOCK_FALHAR_NA_PAGINA=N simula queda do Oracle na N-esima leitura de pagina.
import fs from 'fs';
import path from 'path';
import type { LinhaFonte, NomeEntidade } from '../entidades';
import { CONSULTAS, CONSULTA_ITENS, chaveJs, dtRefJs, type ContextoConsulta } from '../oracle/consultas';
import { compararCursor, type FonteDados, type PedidoPagina } from './tipos';

export type DadosMock = Record<NomeEntidade | 'pedidos_itens', Record<string, unknown>[]>;

const ARQUIVOS: Array<NomeEntidade | 'pedidos_itens'> = ['produtos', 'embalagens', 'estoque', 'lotes', 'pedidos', 'pedidos_itens', 'cargas'];

export function carregarDadosMock(pasta: string): DadosMock {
  const dados = {} as DadosMock;
  for (const nome of ARQUIVOS) {
    const arquivo = path.join(pasta, `${nome}.json`);
    dados[nome] = fs.existsSync(arquivo) ? JSON.parse(fs.readFileSync(arquivo, 'utf-8')) : [];
  }
  return dados;
}

export class FonteMock implements FonteDados {
  readonly nome = 'mock' as const;
  private paginasLidas = 0;
  private aberta = false;

  constructor(
    private readonly dados: DadosMock,
    private readonly ctx: ContextoConsulta,
    private readonly falharNaPagina: number | null = null,
  ) {}

  async abrir(): Promise<void> {
    this.aberta = true;
  }

  async fechar(): Promise<void> {
    this.aberta = false;
  }

  async iniciarLeitura(): Promise<void> {
    this.exigirAberta();
  }

  async terminarLeitura(): Promise<void> {}

  async lerPagina(p: PedidoPagina): Promise<LinhaFonte[]> {
    this.exigirAberta();
    this.paginasLidas++;
    if (this.falharNaPagina !== null && this.paginasLidas === this.falharNaPagina) {
      throw new Error('MOCK: falha simulada, ORA-03113: end-of-file on communication channel');
    }
    const q = CONSULTAS[p.entidade];
    const incremental = p.modo === 'incremental';
    if (incremental && !q.dataAlteracao) throw new Error(`${p.entidade} nao suporta modo incremental`);

    const linhas: LinhaFonte[] = this.dados[p.entidade]
      .filter((l) => q.filtroMock(l, this.ctx))
      .filter((l) => {
        // igual ao filtro "coluna >= :dt_min" do SQL: fora da carga inicial, data NULL nao entra
        if (!incremental || p.cargaInicial) return true;
        const v = l[q.dataAlteracao!.alias];
        return v !== null && v !== undefined && String(v) >= p.apos.dt;
      })
      .map((l) => ({
        ...l,
        ...(incremental ? { DT_REF: dtRefJs(l, q.dataAlteracao!.alias) } : {}),
        CHAVE_REF: chaveJs(l, q.chave),
      }));

    const cursorDe = (l: LinhaFonte) => ({ dt: incremental ? (l.DT_REF as string) : '', chave: l.CHAVE_REF });
    const apos = { dt: incremental ? p.apos.dt : '', chave: p.apos.chave };
    return linhas
      .filter((l) => compararCursor(cursorDe(l), apos) > 0)
      .sort((a, b) => compararCursor(cursorDe(a), cursorDe(b)))
      .slice(0, p.limite);
  }

  async lerItensPedidos(numpeds: string[]): Promise<LinhaFonte[]> {
    this.exigirAberta();
    if (numpeds.length === 0 || numpeds.length > 1000) throw new Error('lerItensPedidos: entre 1 e 1000 pedidos');
    const alvo = new Set(numpeds);
    return this.dados.pedidos_itens
      .filter((l) => alvo.has(String(l.NUMPED)))
      .map((l) => ({ ...l, CHAVE_REF: chaveJs(l, CONSULTA_ITENS.chave) }))
      .sort((a, b) => (a.CHAVE_REF < b.CHAVE_REF ? -1 : a.CHAVE_REF > b.CHAVE_REF ? 1 : 0));
  }

  ehErroConexao(erro: unknown): boolean {
    return /ORA-03113/.test(String((erro as Error)?.message ?? erro));
  }

  private exigirAberta(): void {
    if (!this.aberta) throw new Error('FonteMock: nao aberta');
  }
}
