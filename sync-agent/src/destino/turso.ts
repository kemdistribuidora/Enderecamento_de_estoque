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
import type { DefTabela, LinhaEspelho } from '../entidades';
import type { Cursor } from '../fonte/tipos';

const LOTE_IN = 500;

export function exigirTabelaDoAgente(tabela: string): void {
  if (!/^(winthor_|sync_)[a-z_]+$/.test(tabela)) {
    throw new Error(`escrita bloqueada: "${tabela}" nao e tabela do agente (winthor_*/sync_*)`);
  }
}

// data/hora local da maquina do agente, mesmo formato das datas do WinThor
export function agoraLocal(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export interface Checkpoint {
  entidade: string;
  dt_ref: string | null;
  chave_ref: string | null;
  ultima_execucao_ok: string | null;
  ultima_tentativa: string | null;
  ultimo_erro: string | null;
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
    const rs = await this.db.execute(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_checkpoint'`);
    if (rs.rows.length === 0) throw new Error('tabelas do espelho nao existem neste destino: rode "npm run migrate" antes');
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

  async hashesItensDosPedidos(numpeds: string[]): Promise<Map<string, string>> {
    const mapa = new Map<string, string>();
    for (let i = 0; i < numpeds.length; i += LOTE_IN) {
      const parte = numpeds.slice(i, i + LOTE_IN);
      const rs = await this.db.execute({
        sql: `SELECT chave, hash FROM winthor_pedidos_itens WHERE numped IN (${parte.map(() => '?').join(', ')})`,
        args: parte,
      });
      for (const r of rs.rows) mapa.set(String(r.chave), String(r.hash));
    }
    return mapa;
  }

  stmtUpsert(def: DefTabela, linha: LinhaEspelho, agora: string): InStatement {
    exigirTabelaDoAgente(def.tabela);
    const cols = def.colunas.map((c) => c.destino);
    const todas = ['chave', ...cols, 'hash', 'sincronizado_em'];
    const args: InValue[] = [linha.chave, ...cols.map((c) => linha.valores[c]), linha.hash, agora];
    return {
      sql:
        `INSERT INTO ${def.tabela} (${todas.join(', ')}) VALUES (${todas.map(() => '?').join(', ')})` +
        ` ON CONFLICT(chave) DO UPDATE SET ${todas.slice(1).map((c) => `${c} = excluded.${c}`).join(', ')}`,
      args,
    };
  }

  stmtsExcluir(tabela: string, chaves: string[]): InStatement[] {
    exigirTabelaDoAgente(tabela);
    const stmts: InStatement[] = [];
    for (let i = 0; i < chaves.length; i += LOTE_IN) {
      const parte = chaves.slice(i, i + LOTE_IN);
      stmts.push({ sql: `DELETE FROM ${tabela} WHERE chave IN (${parte.map(() => '?').join(', ')})`, args: parte });
    }
    return stmts;
  }

  stmtCheckpointCursor(entidade: string, cursor: Cursor, agora: string): InStatement {
    return {
      sql:
        `INSERT INTO sync_checkpoint (entidade, dt_ref, chave_ref, atualizado_em) VALUES (?, ?, ?, ?)` +
        ` ON CONFLICT(entidade) DO UPDATE SET dt_ref = excluded.dt_ref, chave_ref = excluded.chave_ref, atualizado_em = excluded.atualizado_em`,
      args: [entidade, cursor.dt, cursor.chave, agora],
    };
  }

  // Grava a pagina inteira (upserts + exclusoes + checkpoint) numa transacao so: ou entra
  // tudo, ou nada. Se cair no meio, o checkpoint continua apontando pra ultima pagina gravada.
  async gravarLote(stmts: InStatement[]): Promise<void> {
    if (stmts.length === 0) return;
    await this.db.batch(stmts, 'write');
  }

  async lerCheckpoints(): Promise<Map<string, Checkpoint>> {
    const rs = await this.db.execute(
      `SELECT entidade, dt_ref, chave_ref, ultima_execucao_ok, ultima_tentativa, ultimo_erro FROM sync_checkpoint`,
    );
    const mapa = new Map<string, Checkpoint>();
    for (const r of rs.rows as unknown as Checkpoint[]) mapa.set(String(r.entidade), { ...r });
    return mapa;
  }

  async marcarOk(entidade: string, agora: string, linhasGravadas: number): Promise<void> {
    await this.db.execute({
      sql:
        `INSERT INTO sync_checkpoint (entidade, ultima_execucao_ok, ultima_tentativa, ultimo_erro, linhas_ultima_execucao, atualizado_em)` +
        ` VALUES (?, ?, ?, NULL, ?, ?) ON CONFLICT(entidade) DO UPDATE SET ultima_execucao_ok = excluded.ultima_execucao_ok,` +
        ` ultima_tentativa = excluded.ultima_tentativa, ultimo_erro = NULL, linhas_ultima_execucao = excluded.linhas_ultima_execucao,` +
        ` atualizado_em = excluded.atualizado_em`,
      args: [entidade, agora, agora, linhasGravadas, agora],
    });
  }

  // so registra o erro: NAO mexe em dt_ref/chave_ref (checkpoint fica no ultimo ponto gravado)
  async marcarErro(entidade: string, agora: string, erro: string): Promise<void> {
    await this.db.execute({
      sql:
        `INSERT INTO sync_checkpoint (entidade, ultima_tentativa, ultimo_erro, atualizado_em) VALUES (?, ?, ?, ?)` +
        ` ON CONFLICT(entidade) DO UPDATE SET ultima_tentativa = excluded.ultima_tentativa, ultimo_erro = excluded.ultimo_erro,` +
        ` atualizado_em = excluded.atualizado_em`,
      args: [entidade, agora, erro.slice(0, 1000), agora],
    });
  }

  async registrarExecucao(e: {
    iniciado_em: string;
    terminado_em: string;
    fonte: string;
    status: 'ok' | 'parcial' | 'falha';
    resumo: unknown;
    erro: string | null;
  }): Promise<void> {
    await this.db.execute({
      sql: `INSERT INTO sync_execucoes (iniciado_em, terminado_em, fonte, status, resumo, erro) VALUES (?, ?, ?, ?, ?, ?)`,
      args: [e.iniciado_em, e.terminado_em, e.fonte, e.status, JSON.stringify(e.resumo), e.erro?.slice(0, 1000) ?? null],
    });
  }
}
