// Configuracao do agente, toda vinda de variavel de ambiente (sync-agent/.env, fora do git).
// Padroes pensados pra ser seguro rodar sem pensar: fonte MOCK e destino arquivo local.
// Apontar pro Turso remoto exige SYNC_PERMITIR_REMOTO=1 explicito.
import path from 'path';
import dotenv from 'dotenv';
import type { NomeEntidade } from './entidades';

export const RAIZ_AGENTE = path.join(__dirname, '..');

export function carregarDotenv(): void {
  dotenv.config({ path: path.join(RAIZ_AGENTE, '.env'), quiet: true });
}

export interface ConfigOracle {
  usuario: string;
  senha: string;
  connectString: string; // host:porta/service
  schema: string | null; // dono das tabelas PC* (ALTER SESSION SET CURRENT_SCHEMA)
}

export interface Config {
  fonte: 'mock' | 'oracle';
  oracle: ConfigOracle | null; // null quando fonte = mock
  destino: { url: string; authToken: string | undefined; permitirRemoto: boolean };
  filial: string;
  tamanhoPagina: number;
  intervaloCicloMin: number;
  intervalosEntidadeMin: Record<NomeEntidade, number>;
  sobreposicaoMin: number;
  horario: { inicio: number; fim: number } | null; // minutos do dia; null = 24h
  produtosModo: 'incremental' | 'snapshot';
  pedidosDias: number;
  pedidosAbertosDiasMax: number;
  cargasDias: number;
  cargasAbertasDiasMax: number;
  mock: { pasta: string; hoje: string; falharNaPagina: number | null };
}

const INTERVALOS_PADRAO: Record<NomeEntidade, number> = {
  estoque: 10,
  pedidos: 10,
  cargas: 10,
  lotes: 30,
  produtos: 60,
  embalagens: 60,
};

type Env = Record<string, string | undefined>;

function texto(env: Env, nome: string, padrao = ''): string {
  return (env[nome] ?? padrao).trim();
}

function inteiro(env: Env, nome: string, padrao: number, min = 0): number {
  const bruto = texto(env, nome);
  if (bruto === '') return padrao;
  const n = Number(bruto);
  if (!Number.isInteger(n) || n < min) throw new Error(`${nome} invalido: "${bruto}" (esperado inteiro >= ${min})`);
  return n;
}

function obrigatorio(env: Env, nome: string): string {
  const v = texto(env, nome);
  if (!v) throw new Error(`${nome} nao definido no .env (obrigatorio com SYNC_FONTE=oracle)`);
  return v;
}

function minutosDoDia(hhmm: string, nome: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`${nome} invalido: "${hhmm}" (use HH:MM-HH:MM)`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export function carregarConfig(env: Env = process.env): Config {
  const fonte = texto(env, 'SYNC_FONTE', 'mock');
  if (fonte !== 'mock' && fonte !== 'oracle') throw new Error(`SYNC_FONTE invalido: "${fonte}" (mock | oracle)`);

  let oracle: ConfigOracle | null = null;
  if (fonte === 'oracle') {
    const schema = texto(env, 'WINTHOR_DB_SCHEMA');
    if (schema && !/^[A-Za-z][A-Za-z0-9_$#]*$/.test(schema)) throw new Error('WINTHOR_DB_SCHEMA invalido');
    oracle = {
      usuario: obrigatorio(env, 'WINTHOR_DB_USER'),
      senha: obrigatorio(env, 'WINTHOR_DB_PASSWORD'),
      connectString: `${obrigatorio(env, 'WINTHOR_DB_HOST')}:${inteiro(env, 'WINTHOR_DB_PORT', 1521, 1)}/${obrigatorio(env, 'WINTHOR_DB_SERVICE')}`,
      schema: schema ? schema.toUpperCase() : null,
    };
  }

  const horarioBruto = texto(env, 'SYNC_HORARIO', '06:00-20:00');
  let horario: Config['horario'] = null;
  if (horarioBruto) {
    const [ini, fim] = horarioBruto.split('-');
    horario = { inicio: minutosDoDia(ini ?? '', 'SYNC_HORARIO'), fim: minutosDoDia(fim ?? '', 'SYNC_HORARIO') };
  }

  const intervalosEntidadeMin = { ...INTERVALOS_PADRAO };
  for (const nome of Object.keys(intervalosEntidadeMin) as NomeEntidade[]) {
    intervalosEntidadeMin[nome] = inteiro(env, `SYNC_INTERVALO_${nome.toUpperCase()}_MIN`, INTERVALOS_PADRAO[nome], 1);
  }

  const produtosModo = texto(env, 'PRODUTOS_MODO', 'incremental');
  if (produtosModo !== 'incremental' && produtosModo !== 'snapshot') throw new Error('PRODUTOS_MODO invalido (incremental | snapshot)');

  const hoje = texto(env, 'MOCK_HOJE', '2026-12-08');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(hoje)) throw new Error('MOCK_HOJE invalido (YYYY-MM-DD)');
  const falha = inteiro(env, 'MOCK_FALHAR_NA_PAGINA', 0);

  return {
    fonte,
    oracle,
    destino: {
      url: texto(env, 'SYNC_DESTINO_URL', `file:${path.join(RAIZ_AGENTE, 'dados', 'espelho-local.sqlite')}`),
      authToken: texto(env, 'SYNC_DESTINO_TOKEN') || undefined,
      permitirRemoto: texto(env, 'SYNC_PERMITIR_REMOTO') === '1',
    },
    filial: texto(env, 'WINTHOR_FILIAL', '1'),
    tamanhoPagina: inteiro(env, 'SYNC_PAGINA', 500, 1),
    intervaloCicloMin: inteiro(env, 'SYNC_INTERVALO_MIN', 10, 1),
    intervalosEntidadeMin,
    sobreposicaoMin: inteiro(env, 'SYNC_SOBREPOSICAO_MIN', 10, 0),
    horario,
    produtosModo,
    pedidosDias: inteiro(env, 'PEDIDOS_DIAS', 15, 1),
    pedidosAbertosDiasMax: inteiro(env, 'PEDIDOS_ABERTOS_DIAS_MAX', 90, 1),
    cargasDias: inteiro(env, 'CARGAS_DIAS', 15, 1),
    cargasAbertasDiasMax: inteiro(env, 'CARGAS_ABERTAS_DIAS_MAX', 90, 1),
    mock: {
      pasta: texto(env, 'MOCK_PASTA', path.join(RAIZ_AGENTE, 'mock')),
      hoje,
      falharNaPagina: falha > 0 ? falha : null,
    },
  };
}

// Trava de seguranca: destino que nao e arquivo local (libsql://, https://, ws://) so com
// SYNC_PERMITIR_REMOTO=1. Evita apontar sem querer pro Turso de producao.
export function ehDestinoRemoto(url: string): boolean {
  return !url.startsWith('file:') && url !== ':memory:';
}

export function validarDestino(cfg: Config): void {
  if (ehDestinoRemoto(cfg.destino.url) && !cfg.destino.permitirRemoto) {
    throw new Error(
      'Destino remoto bloqueado: SYNC_DESTINO_URL nao e arquivo local. ' +
        'Para gravar no Turso remoto defina SYNC_PERMITIR_REMOTO=1 (so depois de aprovado).',
    );
  }
}

// Mostra a URL sem credencial (token nunca vai pro log).
export function descreverDestino(url: string): string {
  return url.replace(/\?.*$/, '').replace(/\/\/[^@/]*@/, '//***@');
}

export function dentroDoHorario(cfg: Config, agora = new Date()): boolean {
  if (!cfg.horario) return true;
  const m = agora.getHours() * 60 + agora.getMinutes();
  const { inicio, fim } = cfg.horario;
  return inicio <= fim ? m >= inicio && m < fim : m >= inicio || m < fim;
}
