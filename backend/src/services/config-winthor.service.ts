// Configuracao da integracao com o WinThor, editavel pelo app (tela de importacao):
//   - sem_baixa_inicio/fim: janela em que a baixa automatica da sobra fica desligada, pra CSV
//     e espelho. Depois do faturamento (~17:30) o QTESTGER ja desconta carga faturada que ainda
//     esta fisicamente no armazem: baixar a "sobra" nessa hora tiraria do endereco produto que
//     ainda esta la.
// Tabela criada sob demanda (CREATE IF NOT EXISTS) e so com WINTHOR_INTEGRACAO_ATIVA=true:
// com a flag desligada nada aqui roda e o banco de producao nao muda.
import { db } from '../db/client';
import { integracaoWinthorAtiva } from '../utils/flags';
import { dentroDaJanela, REGEX_HORA } from '../utils/horario';

export interface ConfigIntegracaoWinthor {
  sem_baixa_inicio: string;
  sem_baixa_fim: string;
  atualizado_em: string | null;
}

export class ErroConfigWinthor extends Error {}

const PADRAO = { sem_baixa_inicio: '17:30', sem_baixa_fim: '07:00' };

let tabelaGarantida = false;

async function garantirTabela(): Promise<void> {
  if (tabelaGarantida) return;
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS config_integracao_winthor (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sem_baixa_inicio TEXT NOT NULL DEFAULT '${PADRAO.sem_baixa_inicio}',
        sem_baixa_fim TEXT NOT NULL DEFAULT '${PADRAO.sem_baixa_fim}',
        atualizado_em TEXT
      )`,
      `INSERT OR IGNORE INTO config_integracao_winthor (id) VALUES (1)`,
    ],
    'write'
  );
  tabelaGarantida = true;
}

export async function lerConfigWinthor(): Promise<ConfigIntegracaoWinthor> {
  await garantirTabela();
  const rs = await db.execute(`SELECT * FROM config_integracao_winthor WHERE id = 1`);
  const r = rs.rows[0] as any;
  return {
    sem_baixa_inicio: r?.sem_baixa_inicio ?? PADRAO.sem_baixa_inicio,
    sem_baixa_fim: r?.sem_baixa_fim ?? PADRAO.sem_baixa_fim,
    atualizado_em: r?.atualizado_em ?? null,
  };
}

export interface EntradaConfigWinthor {
  sem_baixa_inicio?: unknown;
  sem_baixa_fim?: unknown;
}

function validarHora(valor: unknown, campo: string): string {
  const h = typeof valor === 'string' ? valor.trim() : '';
  if (!REGEX_HORA.test(h)) throw new ErroConfigWinthor(`${campo} invalido: use HH:MM (ex: 17:30)`);
  return h;
}

export async function salvarConfigWinthor(entrada: EntradaConfigWinthor): Promise<ConfigIntegracaoWinthor> {
  const atual = await lerConfigWinthor();

  const inicio = entrada.sem_baixa_inicio !== undefined ? validarHora(entrada.sem_baixa_inicio, 'Inicio da janela') : atual.sem_baixa_inicio;
  const fim = entrada.sem_baixa_fim !== undefined ? validarHora(entrada.sem_baixa_fim, 'Fim da janela') : atual.sem_baixa_fim;

  await db.execute({
    sql: `UPDATE config_integracao_winthor
      SET sem_baixa_inicio = ?, sem_baixa_fim = ?, atualizado_em = ? WHERE id = 1`,
    args: [inicio, fim, new Date().toISOString()],
  });
  return lerConfigWinthor();
}

// Motivo pra desligar a baixa automatica agora; null = baixa normal. Flag desligada = sempre
// null, sem ler banco (comportamento de hoje).
export async function motivoSemBaixaAutomatica(agora = new Date()): Promise<string | null> {
  if (!integracaoWinthorAtiva()) return null;
  const cfg = await lerConfigWinthor();
  if (!dentroDaJanela(cfg.sem_baixa_inicio, cfg.sem_baixa_fim, agora)) return null;
  return (
    `Baixa automatica da sobra desligada entre ${cfg.sem_baixa_inicio} e ${cfg.sem_baixa_fim}: ` +
    `nesse horario o saldo do WinThor ja desconta carga faturada que ainda esta no armazem. ` +
    `Sobras ficam so como alerta.`
  );
}
