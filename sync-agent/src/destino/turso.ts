// Destino: banco libsql (Turso remoto ou arquivo local). O agente SO grava em tabelas
// winthor_* e sync_* (espelho + controle). Nunca toca nas tabelas do WMS (produtos,
// estoque_posicoes, movimentacoes, estoque_erp_saldo...): toda escrita passa por
// exigirTabelaDoAgente.
//
// Economia do plano free do Turso: antes de gravar, le o hash das linhas da pagina e so
// grava as que mudaram (leitura e bem mais barata que escrita na cota).
import fs from 'fs';
import path from 'path';
import { createClient, type Client, type InStatement, type InValue } from '@libsql/client';
import { descreverDestino, validarDestino, type Config } from '../config';
import { colunasDestino, type DefTabela, type LinhaEspelho, type ModoSync } from '../entidades';
import type { Cursor } from '../fonte/tipos';

const LOTE_IN = 500;
export const DIAS_HISTORICO_EXECUCOES = 30;

export function exigirTabelaDoAgente(tabela: string): void {
  if (!/^(winthor_|sync_)[a-z_]+$/.test(tabela)) {
    throw new Error(`escrita bloqueada: "${tabela}" nao e tabela do agente (winthor_*/sync_*)`);
  }
}

export interface Checkpoint {
  fonte: string;
  ultimo_valor: string | null; // cursor: data no formato do Oracle 'YYYY-MM-DD HH:MM:SS'
  ultima_chave: string | null;
  ultima_completa: string | null; // ISO: quando terminou a ultima carga completa
  ultima_execucao_ok: string | null; // ISO
  ultima_tentativa: string | null;
  status: string | null;
  ultimo_erro: string | null;
}

export interface Execucao {
  fonte: string;
  modo: ModoSync;
  origem: 'oracle' | 'mock';
  iniciado_em: string;
  finalizado_em: string;
  registros_lidos: number;
  registros_gravados: number;
  duracao_ms: number;
  status: string;
  erro: string | null;
}

export class Destino {
  constructor(
    readonly db: Client,
    readonly descricao: string,
  ) {}

  static abrir(cfg: Config): Destino {
    validarDestino(cfg);
    const url = cfg.destino.url;
    if (url.startsWith('file:')) fs.mkdirSync(path.dirname(url.slice('file:'.length)), { recursive: true });
    return new Destino(createClient({ url, authToken: cfg.destino.authToken }), descreverDestino(url));
  }

  fechar(): void {
    this.db.close();
  }

  async verificarMigracao(): Promise<void> {
    const rs = await this.db.execute(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_checkpoints'`);
    if (rs.rows.length === 0) throw new Error('tabelas do espelho nao existem neste destino: rode "npm run migrate" antes');
  }

  // Trava: banco que ja recebeu dado de uma origem (mock/oracle) nao recebe da outra. Sem
  // isso, trocar SYNC_MODE de mock pra oracle seguiria o checkpoint do mock (incremental em
  // vez de carga completa) e misturaria produto ficticio com real.
  async verificarOrigem(origem: 'mock' | 'oracle'): Promise<void> {
    const rs = await this.db.execute({ sql: `SELECT DISTINCT origem FROM sync_execucoes WHERE origem <> ?`, args: [origem] });
    if (rs.rows.length > 0) {
      throw new Error(
        `este banco ja tem dados de origem "${String(rs.rows[0].origem)}" e SYNC_MODE=${origem}. ` +
          'Use outro destino (TURSO_DATABASE_URL=file:...) ou apague o arquivo local e rode "npm run migrate".',
      );
    }
  }

  async hashes(tabela: string, chaves: string[]): Promise<Map<string, string>> {
    exigirTabelaDoAgente(tabela);
    const mapa = new Map<string, string>();
    for (let i = 0; i < chaves.length; i += LOTE_IN) {
      const parte = chaves.slice(i, i + LOTE_IN);
      const rs = await this.db.execute({
        sql: `SELECT chave, hash FROM ${tabela} WHERE chave IN (${parte.map(() => '?').join(', ')})`,
        args: parte,
      });
      for (const r of rs.rows) mapa.set(String(r.chave), String(r.hash));
    }
    return mapa;
  }

  stmtUpsert(def: DefTabela, linha: LinhaEspelho, agora: string): InStatement {
    exigirTabelaDoAgente(def.tabela);
    const cols = colunasDestino(def);
    const todas = ['chave', ...cols, 'hash', 'sincronizado_em'];
    const args: InValue[] = [linha.chave, ...cols.map((c) => linha.valores[c]), linha.hash, agora];
    return {
      sql:
        `INSERT INTO ${def.tabela} (${todas.join(', ')}) VALUES (${todas.map(() => '?').join(', ')})` +
        ` ON CONFLICT(chave) DO UPDATE SET ${todas.slice(1).map((c) => `${c} = excluded.${c}`).join(', ')}`,
      args,
    };
  }

  stmtCheckpointCursor(fonte: string, cursor: Cursor, agora: string): InStatement {
    return {
      sql:
        `INSERT INTO sync_checkpoints (fonte, ultimo_valor, ultima_chave, atualizado_em) VALUES (?, ?, ?, ?)` +
        ` ON CONFLICT(fonte) DO UPDATE SET ultimo_valor = excluded.ultimo_valor, ultima_chave = excluded.ultima_chave,` +
        ` atualizado_em = excluded.atualizado_em`,
      args: [fonte, cursor.dt, cursor.chave, agora],
    };
  }

  // Grava a pagina inteira (upserts + checkpoint) numa transacao so: ou entra tudo, ou nada.
  // Se cair no meio, o checkpoint continua apontando pra ultima pagina gravada.
  async gravarLote(stmts: InStatement[]): Promise<void> {
    if (stmts.length === 0) return;
    await this.db.batch(stmts, 'write');
  }

  async lerCheckpoints(): Promise<Map<string, Checkpoint>> {
    const rs = await this.db.execute(
      `SELECT fonte, ultimo_valor, ultima_chave, ultima_completa, ultima_execucao_ok, ultima_tentativa, status, ultimo_erro` +
        ` FROM sync_checkpoints`,
    );
    const mapa = new Map<string, Checkpoint>();
    for (const r of rs.rows as unknown as Checkpoint[]) mapa.set(String(r.fonte), { ...r });
    return mapa;
  }

  async marcarOk(fonte: string, agora: string, linhasGravadas: number, completa: boolean): Promise<void> {
    await this.db.execute({
      sql:
        `INSERT INTO sync_checkpoints (fonte, ultima_completa, ultima_execucao_ok, ultima_tentativa, status, ultimo_erro,` +
        ` linhas_ultima_execucao, atualizado_em) VALUES (?, ?, ?, ?, 'ok', NULL, ?, ?)` +
        ` ON CONFLICT(fonte) DO UPDATE SET` +
        ` ultima_completa = COALESCE(excluded.ultima_completa, sync_checkpoints.ultima_completa),` +
        ` ultima_execucao_ok = excluded.ultima_execucao_ok, ultima_tentativa = excluded.ultima_tentativa, status = 'ok',` +
        ` ultimo_erro = NULL, linhas_ultima_execucao = excluded.linhas_ultima_execucao, atualizado_em = excluded.atualizado_em`,
      args: [fonte, completa ? agora : null, agora, agora, linhasGravadas, agora],
    });
  }

  // so registra o erro: NAO mexe no cursor nem em ultima_completa (checkpoint fica no ultimo
  // ponto gravado; carga completa interrompida e refeita no proximo ciclo)
  async marcarErro(fonte: string, agora: string, erro: string): Promise<void> {
    await this.db.execute({
      sql:
        `INSERT INTO sync_checkpoints (fonte, ultima_tentativa, status, ultimo_erro, atualizado_em) VALUES (?, ?, 'erro', ?, ?)` +
        ` ON CONFLICT(fonte) DO UPDATE SET ultima_tentativa = excluded.ultima_tentativa, status = 'erro',` +
        ` ultimo_erro = excluded.ultimo_erro, atualizado_em = excluded.atualizado_em`,
      args: [fonte, agora, erro.slice(0, 1000), agora],
    });
  }

  async registrarExecucao(e: Execucao): Promise<void> {
    await this.db.execute({
      sql:
        `INSERT INTO sync_execucoes (fonte, modo, origem, iniciado_em, finalizado_em, registros_lidos, registros_gravados,` +
        ` duracao_ms, status, erro) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        e.fonte, e.modo, e.origem, e.iniciado_em, e.finalizado_em, e.registros_lidos, e.registros_gravados,
        e.duracao_ms, e.status, e.erro?.slice(0, 1000) ?? null,
      ],
    });
  }

  // historico de execucoes: guarda so os ultimos DIAS_HISTORICO_EXECUCOES dias
  async limparExecucoesAntigas(antesDe: string): Promise<number> {
    const rs = await this.db.execute({ sql: `DELETE FROM sync_execucoes WHERE iniciado_em < ?`, args: [antesDe] });
    return rs.rowsAffected;
  }
}
