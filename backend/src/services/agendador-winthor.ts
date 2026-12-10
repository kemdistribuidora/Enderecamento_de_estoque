// Atualizacao automatica do saldo a partir do espelho do WinThor nos horarios configurados
// pelo app (config_integracao_winthor.horarios_automaticos). So roda com
// WINTHOR_INTEGRACAO_ATIVA=true (iniciado em index.ts).
// Render free dorme sem acesso: horario que passou com o servidor dormindo roda quando ele
// acordar (mesmo dia). Varios horarios perdidos = roda 1 vez so (o espelho e foto do saldo
// atual, rodar 2x seguidas nao muda nada). Horario de ontem nao e recuperado.
// Falha (espelho velho, agente parado) nao marca o horario como feito: tenta de novo a cada
// minuto ate dar certo ou chegar o proximo horario, e loga so quando o erro muda.
import {
  lerConfigWinthor,
  registrarExecucaoAutomatica,
  ConfigIntegracaoWinthor,
} from './config-winthor.service';
import { confirmarDoEspelho } from './winthor-espelho.service';
import { diaBrasilia, horaBrasilia, minutosDaHora } from '../utils/horario';

const INTERVALO_MS = 60_000;

// Horario mais recente de hoje que ja passou e ainda nao foi feito: 'YYYY-MM-DD HH:MM'
export function horarioPendente(cfg: Pick<ConfigIntegracaoWinthor, 'horarios_automaticos' | 'ultimo_slot_automatico'>, agora: Date): string | null {
  const dia = diaBrasilia(agora);
  const minutoAgora = minutosDaHora(horaBrasilia(agora));
  const vencidos = cfg.horarios_automaticos.filter((h) => minutosDaHora(h) <= minutoAgora);
  if (vencidos.length === 0) return null;
  const slot = `${dia} ${vencidos[vencidos.length - 1]}`;
  return cfg.ultimo_slot_automatico && cfg.ultimo_slot_automatico >= slot ? null : slot;
}

let rodando = false;

// Exportado pro teste. Devolve o que fez (ou null se nao tinha nada pra fazer).
export async function verificarAgendamento(agora = new Date()): Promise<string | null> {
  if (rodando) return null;
  rodando = true;
  try {
    const cfg = await lerConfigWinthor();
    const slot = horarioPendente(cfg, agora);
    if (!slot) return null;
    const hora = slot.slice(11);
    try {
      const { importacao_id, previa } = await confirmarDoEspelho({}, hora, agora);
      const t = previa.totais;
      const resultado = `ok ${slot}: importacao #${importacao_id}, ${t.produtos_arquivo} produtos, ${t.sobra} sobras`;
      await registrarExecucaoAutomatica(slot, resultado, true);
      console.log(`[winthor] atualizacao automatica ${resultado}`);
      return resultado;
    } catch (e) {
      const resultado = `erro ${slot}: ${e instanceof Error ? e.message : String(e)}`;
      if (resultado !== cfg.ultimo_resultado_automatico) {
        await registrarExecucaoAutomatica(slot, resultado, false);
        console.error(`[winthor] atualizacao automatica ${resultado}`);
      }
      return resultado;
    }
  } finally {
    rodando = false;
  }
}

export function iniciarAgendadorWinthor(): void {
  const tick = () => {
    verificarAgendamento().catch((e) => console.error('[winthor] agendador:', e instanceof Error ? e.message : e));
  };
  setTimeout(tick, 15_000); // deixa o boot terminar
  setInterval(tick, INTERVALO_MS).unref();
  console.log('[winthor] integracao ativa: agendador de atualizacao automatica ligado');
}
