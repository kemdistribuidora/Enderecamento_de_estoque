// Fonte real: WinThor no Oracle 19c via node-oracledb em modo THIN (JS puro, sem Oracle
// Client instalado). SOMENTE LEITURA: todo SQL passa por garantirSomenteLeitura, cada
// entidade roda dentro de SET TRANSACTION READ ONLY e o agente nunca chama commit (so
// rollback, que encerra a transacao de leitura sem gravar nada).
// Sessao identificada em V$SESSION: MODULE/CLIENT_INFO = WMS-KEM-SYNC, ACTION = entidade.
import oracledb from 'oracledb';
import type { ConfigOracle } from '../config';
import type { LinhaFonte } from '../entidades';
import { montarConsultaItens, montarConsultaPagina, type ContextoConsulta } from '../oracle/consultas';
import { garantirSomenteLeitura } from '../oracle/somente-leitura';
import type { FonteDados, PedidoPagina } from './tipos';

export const IDENTIFICACAO_SESSAO = 'WMS-KEM-SYNC';

const ERROS_DE_CONEXAO = /NJS-500|NJS-501|NJS-503|NJS-510|NJS-521|DPI-1080|ORA-03113|ORA-03114|ORA-03135|ORA-12170|ORA-12514|ORA-12541|ORA-12543|ORA-12547|ORA-01012|ORA-02396|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND/;

export class FonteOracle implements FonteDados {
  readonly nome = 'oracle' as const;
  private conexao: oracledb.Connection | null = null;

  constructor(
    private readonly cfg: ConfigOracle,
    private readonly ctx: ContextoConsulta,
  ) {}

  async abrir(): Promise<void> {
    // thin e o padrao do node-oracledb: nao chamar initOracleClient()
    this.conexao = await oracledb.getConnection({
      user: this.cfg.usuario,
      password: this.cfg.senha,
      connectString: this.cfg.connectString,
      connectTimeout: 20,
    });
    const con = this.conexao;
    con.module = IDENTIFICACAO_SESSAO;
    con.clientInfo = IDENTIFICACAO_SESSAO;
    con.action = 'conectar';
    con.callTimeout = 120_000; // consulta presa nao trava o agente pra sempre
    try {
      // ORDER BY e comparacao de texto no mesmo criterio (binario) que o JS usa no cursor:
      // sem isso, NLS_SORT linguistico poderia pular linha na paginacao por chave
      await this.executar('ALTER SESSION SET NLS_SORT = BINARY');
      await this.executar('ALTER SESSION SET NLS_COMP = BINARY');
      if (this.cfg.schema) await this.executar(`ALTER SESSION SET CURRENT_SCHEMA = ${this.cfg.schema}`);
    } catch (e) {
      await this.fechar(); // nao deixa sessao aberta no WinThor
      throw e;
    }
  }

  async fechar(): Promise<void> {
    const con = this.conexao;
    this.conexao = null;
    if (!con) return;
    try {
      await con.rollback();
    } catch {
      /* conexao ja caiu: nada a desfazer */
    }
    try {
      await con.close();
    } catch {
      /* idem */
    }
  }

  async iniciarLeitura(entidade: string): Promise<void> {
    const con = this.exigirConexao();
    con.action = `sync:${entidade}`;
    await this.executar('SET TRANSACTION READ ONLY');
  }

  async terminarLeitura(): Promise<void> {
    if (this.conexao) await this.conexao.rollback();
  }

  async lerPagina(p: PedidoPagina): Promise<LinhaFonte[]> {
    const { sql, binds } = montarConsultaPagina(p.entidade, p.modo, p.apos, p.limite, p.cargaInicial, this.ctx);
    return this.consultar(sql, binds);
  }

  async lerItensPedidos(numpeds: string[]): Promise<LinhaFonte[]> {
    const { sql, binds } = montarConsultaItens(numpeds);
    return this.consultar(sql, binds);
  }

  ehErroConexao(erro: unknown): boolean {
    return ERROS_DE_CONEXAO.test(String((erro as Error)?.message ?? erro));
  }

  // so pra comando testar-conexao: versao do banco + usuario/schema da sessao
  async diagnostico(): Promise<Record<string, unknown>> {
    const linhas = await this.consultar(
      `SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') AS USUARIO,` +
        ` SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS SCHEMA_ATUAL,` +
        ` SYS_CONTEXT('USERENV', 'MODULE') AS MODULO,` +
        ` SYS_CONTEXT('USERENV', 'CLIENT_INFO') AS CLIENT_INFO FROM DUAL`,
      {},
    );
    return { VERSAO: this.exigirConexao().oracleServerVersionString, ...(linhas[0] ?? {}) };
  }

  private exigirConexao(): oracledb.Connection {
    if (!this.conexao) throw new Error('FonteOracle: conexao nao aberta');
    return this.conexao;
  }

  private async executar(sql: string): Promise<void> {
    garantirSomenteLeitura(sql);
    await this.exigirConexao().execute(sql);
  }

  private async consultar(sql: string, binds: Record<string, string | number>): Promise<LinhaFonte[]> {
    garantirSomenteLeitura(sql);
    const r = await this.exigirConexao().execute<LinhaFonte>(sql, binds, {
      outFormat: oracledb.OUT_FORMAT_OBJECT,
      autoCommit: false,
    });
    return r.rows ?? [];
  }
}
