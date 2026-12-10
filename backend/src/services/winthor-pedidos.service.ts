// Busca no WinThor sob demanda. O backend (Render) nao alcanca o Oracle: o banco so aceita IP
// liberado pela TOTVS (rede da Kem). Quem consulta e o sync-agent rodando como servico num
// servidor da Kem ("npm run sob-demanda"). O botao "Buscar no WinThor" grava um pedido em
// sync_pedidos; o agente olha a fila a cada poucos segundos, sincroniza o espelho e marca o
// pedido ok/erro; a tela acompanha o pedido e, com ok, abre a previa (winthor-espelho.service).
// Tabelas sync_pedidos e sync_agente: migration 002 do sync-agent. Aqui o backend so insere
// pedido e le status; o resto e do agente.
import { db } from '../db/client';
import { isoBrasilia } from '../utils/horario';
import { ErroEspelho } from './winthor-espelho.service';

// agente manda sinal a cada 60 s: 3 min sem sinal = fora do ar
export const LIMITE_SINAL_MS = 3 * 60_000;
// mesmo prazo do agente (sob-demanda.ts PEDIDO_EXPIRA_MS): pedido mais velho que isso nao e reaproveitado
const PEDIDO_ATIVO_MS = 2 * 60_000;

export type StatusPedido = 'pendente' | 'executando' | 'ok' | 'erro' | 'expirado';

export interface PedidoBusca {
  id: number;
  status: StatusPedido;
  pedido_em: string;
  iniciado_em: string | null;
  concluido_em: string | null;
  resumo: string | null;
  erro: string | null;
}

export interface StatusAgente {
  online: boolean;
  ultimo_sinal: string | null; // ISO -03:00
  motivo: string | null; // por que nao da pra buscar (null quando online)
}

async function tabelasExistem(): Promise<boolean> {
  const rs = await db.execute(
    `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('sync_pedidos', 'sync_agente')`
  );
  return Number((rs.rows[0] as any).n) === 2;
}

export async function statusAgente(agora = new Date()): Promise<StatusAgente> {
  if (!(await tabelasExistem())) {
    return { online: false, ultimo_sinal: null, motivo: 'Busca no WinThor ainda nao instalada neste banco (migration 002 do sync-agent).' };
  }
  const rs = await db.execute(`SELECT ultimo_sinal FROM sync_agente WHERE id = 1`);
  const ultimo = (rs.rows[0] as any)?.ultimo_sinal ?? null;
  if (!ultimo) return { online: false, ultimo_sinal: null, motivo: 'Agente do WinThor nunca foi ligado. Use o arquivo CSV.' };
  const idade = agora.getTime() - Date.parse(ultimo);
  if (!(idade <= LIMITE_SINAL_MS)) {
    return {
      online: false,
      ultimo_sinal: ultimo,
      motivo: 'Agente do WinThor fora do ar (servidor da Kem desligado ou sem internet). Use o arquivo CSV.',
    };
  }
  return { online: true, ultimo_sinal: ultimo, motivo: null };
}

function paraPedido(r: any): PedidoBusca {
  return {
    id: Number(r.id),
    status: String(r.status) as StatusPedido,
    pedido_em: String(r.pedido_em),
    iniciado_em: r.iniciado_em ?? null,
    concluido_em: r.concluido_em ?? null,
    resumo: r.resumo ?? null,
    erro: r.erro ?? null,
  };
}

export async function lerPedido(id: number): Promise<PedidoBusca> {
  const rs = await db.execute({ sql: `SELECT * FROM sync_pedidos WHERE id = ?`, args: [id] });
  if (rs.rows.length === 0) throw new ErroEspelho(`Busca ${id} nao encontrada.`);
  return paraPedido(rs.rows[0]);
}

// Grava o pedido. Se ja tem um pendente/executando recente (outro clique, outro operador),
// devolve esse: o agente atende todos de uma vez, sem consultar o Oracle duas vezes.
export async function pedirBusca(agora = new Date()): Promise<PedidoBusca> {
  const agente = await statusAgente(agora);
  if (!agente.online) throw new ErroEspelho(agente.motivo ?? 'Agente do WinThor fora do ar.');

  const ativo = await db.execute(
    `SELECT * FROM sync_pedidos WHERE status IN ('pendente', 'executando') ORDER BY id DESC LIMIT 1`
  );
  const r = ativo.rows[0] as any;
  if (r && agora.getTime() - Date.parse(String(r.pedido_em)) <= PEDIDO_ATIVO_MS) return paraPedido(r);

  const ins = await db.execute({
    sql: `INSERT INTO sync_pedidos (pedido_em, status) VALUES (?, 'pendente')`,
    args: [isoBrasilia(agora)],
  });
  return lerPedido(Number(ins.lastInsertRowid));
}
