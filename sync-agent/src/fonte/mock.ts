// Fonte simulada: le mock/<tabela>.json (linhas com os mesmos nomes de coluna que a consulta
// Oracle devolve, datas ja no formato do TO_CHAR) e aplica o MESMO filtro, chave, ordem e
// paginacao da consulta real (receitas de src/oracle/consultas.ts). Serve pra testar
// checkpoint, paginacao e gravacao sem conexao.
// MOCK_FALHAR_NA_PAGINA=N simula queda do Oracle na N-esima leitura de pagina.
import fs from 'fs';
import path from 'path';
import type { LinhaFonte, NomeEntidade } from '../entidades';
import { CONSULTAS, chaveJs, dtRefJs, passaFiltroIncrementalJs, type ContextoConsulta } from '../oracle/consultas';
import { compararCursor, type FonteDados, type PedidoPagina } from './tipos';

export type DadosMock = Record<NomeEntidade, Record<string, unknown>[]>;

// arquivo com o nome da tabela do WinThor
export const ARQUIVOS_MOCK: Record<NomeEntidade, string> = {
  estoque: 'pcest.json',
  produtos: 'pcprodut.json',
};

export function carregarDadosMock(pasta: string): DadosMock {
  const dados = {} as DadosMock;
  for (const [nome, arquivo] of Object.entries(ARQUIVOS_MOCK) as Array<[NomeEntidade, string]>) {
    const caminho = path.join(pasta, arquivo);
    dados[nome] = fs.existsSync(caminho) ? JSON.parse(fs.readFileSync(caminho, 'utf-8')) : [];
  }
  return dados;
}

export interface OpcoesMock {
  falharNaPagina?: number | null; // queda de conexao na N-esima pagina lida
  erroNaEtapa?: Partial<Record<NomeEntidade, string>>; // erro de consulta (ex.: ORA-00904) numa etapa
}

export class FonteMock implements FonteDados {
  readonly nome = 'mock' as const;
  paginasLidas = 0;
  aberturas = 0;
  private aberta = false;

  constructor(
    private readonly dados: DadosMock,
    private readonly ctx: ContextoConsulta,
    private readonly opcoes: OpcoesMock = {},
  ) {}

  async abrir(): Promise<void> {
    if (this.aberta) return;
    this.aberta = true;
    this.aberturas++;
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
    if (this.opcoes.falharNaPagina && this.paginasLidas === this.opcoes.falharNaPagina) {
      throw new Error('MOCK: falha simulada, ORA-03113: end-of-file on communication channel');
    }
    const erro = this.opcoes.erroNaEtapa?.[p.entidade];
    if (erro) throw new Error(erro);

    const q = CONSULTAS[p.entidade];
    const linhas: LinhaFonte[] = this.dados[p.entidade]
      .filter((l) => q.filtroMock(l, this.ctx))
      .filter((l) => p.modo === 'completa' || passaFiltroIncrementalJs(l, q.datas, p.dtMin ?? ''))
      .map((l) => ({ ...l, DT_REF: dtRefJs(l, q.datas), CHAVE_REF: chaveJs(l, q.chave) }));

    const cursorDe = (l: LinhaFonte) => ({ dt: l.DT_REF, chave: l.CHAVE_REF });
    return linhas
      .filter((l) => compararCursor(cursorDe(l), p.apos) > 0)
      .sort((a, b) => compararCursor(cursorDe(a), cursorDe(b)))
      .slice(0, p.limite);
  }

  ehErroConexao(erro: unknown): boolean {
    return /ORA-03113/.test(String((erro as Error)?.message ?? erro));
  }

  private exigirAberta(): void {
    if (!this.aberta) throw new Error('FonteMock: nao aberta');
  }
}
