// Aplica sync-agent/migrations/*.sql em ordem de nome, uma vez cada (controle em
// sync_migracoes). So roda por comando explicito ("npm run migrate") e passa pela mesma
// trava de destino: Turso remoto so com SYNC_PERMITIR_REMOTO=1.
// Estes arquivos NAO estao no backend/src/db/schema.sql de proposito: o backend aplica o
// schema.sql em todo boot, entao colocar la criaria as tabelas em producao no proximo deploy.
import fs from 'fs';
import path from 'path';
import { RAIZ_AGENTE } from '../config';
import type { Logger } from '../log';
import { isoLocal } from '../util/datas';
import type { Destino } from './turso';

export const PASTA_MIGRACOES = path.join(RAIZ_AGENTE, 'migrations');

export async function aplicarMigracoes(destino: Destino, log: Logger, pasta = PASTA_MIGRACOES): Promise<string[]> {
  await destino.db.execute(
    `CREATE TABLE IF NOT EXISTS sync_migracoes (nome TEXT PRIMARY KEY, aplicada_em TEXT NOT NULL)`,
  );
  const aplicadas = new Set(
    (await destino.db.execute(`SELECT nome FROM sync_migracoes`)).rows.map((r) => String(r.nome)),
  );
  const arquivos = fs.readdirSync(pasta).filter((f) => f.endsWith('.sql')).sort();
  const novas: string[] = [];
  for (const arquivo of arquivos) {
    if (aplicadas.has(arquivo)) continue;
    const sql = fs.readFileSync(path.join(pasta, arquivo), 'utf-8');
    log.info(`[migrate] aplicando ${arquivo}`);
    await destino.db.executeMultiple(sql);
    await destino.db.execute({
      sql: `INSERT INTO sync_migracoes (nome, aplicada_em) VALUES (?, ?)`,
      args: [arquivo, isoLocal()],
    });
    novas.push(arquivo);
  }
  if (novas.length === 0) log.info('[migrate] nada a aplicar, destino ja atualizado');
  return novas;
}
