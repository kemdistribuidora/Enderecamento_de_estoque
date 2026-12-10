// Agente sob demanda: em vez de consultar o Oracle a cada minuto, fica esperando pedido.
// O backend grava em sync_pedidos quando o operador clica "Buscar no WinThor"; aqui, a cada
// SYNC_PEDIDOS_INTERVALO_SEGUNDOS, le os pendentes no Turso (consulta minima, nao toca no
// Oracle), roda UM ciclo de sincronizacao (estoque + produtos, incremental; completa na 1a vez
// do dia) e marca o pedido como ok/erro. Conexao com o Oracle e fechada logo depois: nenhuma
// sessao parada no WinThor entre pedidos.
// Sinal de vida em sync_agente a cada INTERVALO_SINAL_MS: o backend avisa "agente fora do ar"
// na hora em vez de esperar o pedido expirar.
import os from 'os';
import type { Config } from './config';
import type { Destino } from './destino/turso';
import type { FonteDados } from './fonte/tipos';
import { mensagemDeErro, type Logger } from './log';
import { executarCiclo, type ResumoCiclo } from './sync';
import { isoLocal } from './util/datas';

// pedido mais velho que isso ninguem esta mais esperando na tela: nao consulta o Oracle por ele
export const PEDIDO_EXPIRA_MS = 2 * 60_000;
export const INTERVALO_SINAL_MS = 60_000;

export interface ResultadoPedidos {
  atendidos: number[]; // ids marcados ok/erro nesta rodada
  expirados: number[];
  status: 'ok' | 'erro' | null; // null = nada pendente
  resumo: string | null;
}

export async function registrarSinal(destino: Destino, agora: Date, iniciadoEm: string | null = null): Promise<void> {
  const iso = isoLocal(agora);
  await destino.db.execute({
    sql:
      `INSERT INTO sync_agente (id, ultimo_sinal, iniciado_em, maquina) VALUES (1, ?, ?, ?)` +
      ` ON CONFLICT(id) DO UPDATE SET ultimo_sinal = excluded.ultimo_sinal,` +
      ` iniciado_em = COALESCE(excluded.iniciado_em, sync_agente.iniciado_em), maquina = excluded.maquina`,
    args: [iso, iniciadoEm, os.hostname()],
  });
}

// Agente caiu no meio de um pedido (queda de energia, restart do servico): quem estava
// "executando" nunca vai terminar. Chamado so na partida (instancia unica pelo lock).
export async function encerrarPedidosOrfaos(destino: Destino, agora: Date): Promise<number> {
  const rs = await destino.db.execute({
    sql: `UPDATE sync_pedidos SET status = 'erro', concluido_em = ?, erro = 'agente reiniciou no meio da busca' WHERE status = 'executando'`,
    args: [isoLocal(agora)],
  });
  return rs.rowsAffected;
}

function descreverCiclo(r: ResumoCiclo): string {
  if (r.entidades.length === 0) return 'nada a sincronizar';
  return r.entidades
    .map((e) => `${e.entidade} ${e.modo} ${e.status} (${e.lidas} lidas, ${e.gravadas} gravadas)${e.erro ? `: ${e.erro}` : ''}`)
    .join('; ');
}

// Uma rodada: expira pedidos velhos, pega TODOS os pendentes de uma vez (varios cliques =
// uma consulta so), sincroniza e conclui. Sem pendente = so 1 SELECT no Turso.
export async function atenderPedidos(
  fonte: FonteDados,
  destino: Destino,
  cfg: Config,
  log: Logger,
  agora = new Date(),
  deveParar: () => boolean = () => false,
): Promise<ResultadoPedidos> {
  const vazio: ResultadoPedidos = { atendidos: [], expirados: [], status: null, resumo: null };
  const rs = await destino.db.execute(`SELECT id, pedido_em FROM sync_pedidos WHERE status = 'pendente' ORDER BY id LIMIT 50`);
  if (rs.rows.length === 0) return vazio;

  const expirados: number[] = [];
  const validos: number[] = [];
  for (const r of rs.rows) {
    const idade = agora.getTime() - Date.parse(String(r.pedido_em));
    (Number.isFinite(idade) && idade > PEDIDO_EXPIRA_MS ? expirados : validos).push(Number(r.id));
  }
  const inicio = isoLocal(agora);
  const lista = (ids: number[]) => ids.map(() => '?').join(', ');
  if (expirados.length) {
    await destino.db.execute({
      sql: `UPDATE sync_pedidos SET status = 'expirado', concluido_em = ? WHERE status = 'pendente' AND id IN (${lista(expirados)})`,
      args: [inicio, ...expirados],
    });
    log.aviso(`[pedidos] ${expirados.length} pedido(s) expirado(s) sem atender (agente parado mais de ${PEDIDO_EXPIRA_MS / 60_000} min)`);
  }
  if (validos.length === 0) return { ...vazio, expirados };

  await destino.db.execute({
    sql: `UPDATE sync_pedidos SET status = 'executando', iniciado_em = ? WHERE status = 'pendente' AND id IN (${lista(validos)})`,
    args: [inicio, ...validos],
  });

  let status: 'ok' | 'erro' = 'erro';
  let resumo: string;
  let erro: string | null = null;
  try {
    const r = await executarCiclo(fonte, destino, cfg, log, { forcar: true, agora, deveParar });
    resumo = descreverCiclo(r);
    if (r.status === 'ok' || r.status === 'nada_a_fazer') status = 'ok';
    else erro = r.entidades.filter((e) => e.status !== 'ok').map((e) => `${e.entidade}: ${e.erro ?? e.status}`).join('; ');
  } catch (e) {
    resumo = 'falhou antes de sincronizar';
    erro = mensagemDeErro(e);
  } finally {
    await fonte.fechar().catch(() => {}); // sem sessao parada no WinThor entre pedidos
  }

  await destino.db.execute({
    sql:
      `UPDATE sync_pedidos SET status = ?, concluido_em = ?, resumo = ?, erro = ?` +
      ` WHERE status = 'executando' AND id IN (${lista(validos)})`,
    args: [status, isoLocal(), resumo.slice(0, 1000), erro?.slice(0, 1000) ?? null, ...validos],
  });
  const texto = `[pedidos] #${validos.join(',')} ${status}: ${resumo}`;
  if (status === 'ok') log.info(texto);
  else log.erro(`${texto} | ${erro}`);
  return { atendidos: validos, expirados, status, resumo };
}
