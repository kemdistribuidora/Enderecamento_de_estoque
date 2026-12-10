// Fonte real: WinThor no Oracle 19c via node-oracledb em modo THIN (JS puro, sem Oracle
// Client instalado). SOMENTE LEITURA: todo SQL passa por garantirSomenteLeitura, cada
// etapa roda dentro de SET TRANSACTION READ ONLY e o agente nunca chama commit (so
// rollback, que encerra a transacao de leitura sem gravar nada).
// Sessao identificada em V$SESSION: MODULE = WMS-KEM-SYNC, ACTION = sync-<etapa>.
//
// Uma conexao so (o agente e sequencial), mantida aberta entre ciclos: com ciclo de 30-60 s,
// abrir sessao nova a cada ciclo pesaria mais no servidor do que as proprias consultas. Erro
// de conexao descarta a conexao; o proximo ciclo reconecta.
import oracledb from 'oracledb';
import { descreverOracle, type ConfigOracle } from '../config';
import type { LinhaFonte } from '../entidades';
import { montarConsultaPagina, type ContextoConsulta } from '../oracle/consultas';
import { garantirSomenteLeitura } from '../oracle/somente-leitura';
import type { FonteDados, PedidoPagina } from './tipos';

export const IDENTIFICACAO_SESSAO = 'WMS-KEM-SYNC';

const ERROS_DE_CONEXAO = /NJS-500|NJS-501|NJS-503|NJS-510|NJS-521|NJS-123|DPI-1067|DPI-1080|ORA-03113|ORA-03114|ORA-03135|ORA-03156|ORA-12170|ORA-12514|ORA-12541|ORA-12543|ORA-12547|ORA-01012|ORA-02396|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND/;

export class FonteOracle implements FonteDados {
  readonly nome = 'oracle' as const;
  private conexao: oracledb.Connection | null = null;

  constructor(
    private readonly cfg: ConfigOracle,
    private readonly ctx: ContextoConsulta,
  ) {}

  async abrir(): Promise<void> {
    if (this.conexao) return;
    // thin e o padrao do node-oracledb: nao chamar initOracleClient()
    let con: oracledb.Connection;
    try {
      con = await oracledb.getConnection({
        user: this.cfg.usuario,
        password: this.cfg.senha,
        connectString: this.cfg.connectString,
        connectTimeout: 20,
      });
    } catch (e) {
      throw this.semSegredo(e);
    }
    this.conexao = con;
    con.module = IDENTIFICACAO_SESSAO;
    con.clientInfo = IDENTIFICACAO_SESSAO;
    con.action = 'conectar';
    con.callTimeout = this.cfg.callTimeoutMs; // consulta presa nao trava o agente nem o ERP
    try {
      // ORDER BY e comparacao de texto no mesmo criterio (binario) que o JS usa no cursor:
      // sem isso, NLS_SORT linguistico poderia pular linha na paginacao por chave
      await this.executar('ALTER SESSION SET NLS_SORT = BINARY');
      await this.executar('ALTER SESSION SET NLS_COMP = BINARY');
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
    con.action = `sync-${entidade}`;
    await this.executar('SET TRANSACTION READ ONLY');
  }

  async terminarLeitura(): Promise<void> {
    if (this.conexao) await this.conexao.rollback();
  }

  async lerPagina(p: PedidoPagina): Promise<LinhaFonte[]> {
    const { sql, binds } = montarConsultaPagina(p.entidade, p.modo, p.apos, p.limite, p.dtMin, this.ctx);
    return this.consultar(sql, binds);
  }

  ehErroConexao(erro: unknown): boolean {
    return ERROS_DE_CONEXAO.test(String((erro as Error)?.message ?? erro));
  }

  // ---- so pro comando testar-conexao ----------------------------------------------------

  async diagnostico(): Promise<Record<string, unknown>> {
    const linhas = await this.consultar(
      `SELECT SYS_CONTEXT('USERENV', 'SESSION_USER') AS USUARIO,` +
        ` SYS_CONTEXT('USERENV', 'MODULE') AS MODULO,` +
        ` SYS_CONTEXT('USERENV', 'CLIENT_INFO') AS CLIENT_INFO FROM DUAL`,
      {},
    );
    return { VERSAO: this.exigirConexao().oracleServerVersionString, ...(linhas[0] ?? {}) };
  }

  // Pendencia 6: como textos acentuados chegam pelo driver. Poucas linhas, filtro leve.
  async amostrasDeAcento(): Promise<Array<{ origem: string; texto: string }>> {
    const prod = await this.consultar(
      `SELECT DESCRICAO AS TEXTO FROM PCPRODUT WHERE DESCRICAO <> ASCIISTR(DESCRICAO) FETCH FIRST 3 ROWS ONLY`,
      {},
    );
    const carg = await this.consultar(
      `SELECT DISTINCT DESTINO AS TEXTO FROM PCCARREG WHERE DATAMON >= TRUNC(SYSDATE) - 30` +
        ` AND DESTINO <> ASCIISTR(DESTINO) FETCH FIRST 5 ROWS ONLY`,
      {},
    );
    return [
      ...prod.map((l) => ({ origem: 'PCPRODUT.DESCRICAO', texto: String(l.TEXTO) })),
      ...carg.map((l) => ({ origem: 'PCCARREG.DESTINO', texto: String(l.TEXTO) })),
    ];
  }

  private exigirConexao(): oracledb.Connection {
    if (!this.conexao) throw new Error('FonteOracle: conexao nao aberta');
    return this.conexao;
  }

  // mensagem do driver pode trazer a connection string: troca por host:***
  private semSegredo(e: unknown): Error {
    const msg = String((e as Error)?.message ?? e).split(this.cfg.connectString).join(descreverOracle(this.cfg.connectString));
    return new Error(msg);
  }

  private async executar(sql: string): Promise<void> {
    garantirSomenteLeitura(sql);
    try {
      await this.exigirConexao().execute(sql);
    } catch (e) {
      throw this.semSegredo(e);
    }
  }

  private async consultar(sql: string, binds: Record<string, string | number>): Promise<LinhaFonte[]> {
    garantirSomenteLeitura(sql);
    try {
      const r = await this.exigirConexao().execute<LinhaFonte>(sql, binds, {
        outFormat: oracledb.OUT_FORMAT_OBJECT,
        autoCommit: false,
      });
      return r.rows ?? [];
    } catch (e) {
      throw this.semSegredo(e);
    }
  }
}
