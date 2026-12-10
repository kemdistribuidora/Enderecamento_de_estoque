// Configuracao do agente, toda vinda de variavel de ambiente (sync-agent/.env, fora do git).
// Nomes seguem a secao 2.1 do docs/INTEGRACAO_WINTHOR.md.
// Padroes pensados pra ser seguro rodar sem pensar: SYNC_MODE=mock e destino arquivo local.
// Apontar pro Turso remoto exige SYNC_PERMITIR_REMOTO=1 explicito.
import path from 'path';
import dotenv from 'dotenv';
import type { NomeEntidade } from './entidades';
import { dentroDaFaixa, minutosDoDia, type Faixa } from './util/datas';

export const RAIZ_AGENTE = path.join(__dirname, '..');
export const ARQUIVO_LOCK = path.join(RAIZ_AGENTE, 'dados', 'agente.lock');

export function carregarDotenv(): void {
  dotenv.config({ path: path.join(RAIZ_AGENTE, '.env'), quiet: true });
}

export interface ConfigOracle {
  usuario: string;
  senha: string;
  connectString: string; // host:1521/service_name
  callTimeoutMs: number;
}

export interface Config {
  modo: 'mock' | 'oracle';
  oracle: ConfigOracle | null; // null quando modo = mock
  destino: { url: string; authToken: string | undefined; permitirRemoto: boolean };
  filial: string;
  tamanhoPagina: number;
  intervaloSeg: number;
  intervaloOndaSeg: number;
  intervaloPedidosSeg: number; // modo sob-demanda: de quanto em quanto tempo olha se tem pedido
  janelaOnda: Faixa;
  horario: Faixa | null; // null = 24h
  // 0 = roda em todo ciclo
  intervaloEtapaMin: Record<NomeEntidade, number>;
  margemCheckpointMin: number;
  produtosModo: 'incremental' | 'completa';
  mock: { pasta: string; falharNaPagina: number | null };
}

const INTERVALO_ETAPA_PADRAO: Record<NomeEntidade, number> = {
  estoque: 0,
  produtos: 60,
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
  if (!v) throw new Error(`${nome} nao definido no .env (obrigatorio com SYNC_MODE=oracle)`);
  return v;
}

function faixa(env: Env, nomeInicio: string, nomeFim: string, inicio: string, fim: string): Faixa {
  return {
    inicio: minutosDoDia(texto(env, nomeInicio, inicio), nomeInicio),
    fim: minutosDoDia(texto(env, nomeFim, fim), nomeFim),
  };
}

export function carregarConfig(env: Env = process.env): Config {
  const modo = texto(env, 'SYNC_MODE', 'mock');
  if (modo !== 'mock' && modo !== 'oracle') throw new Error(`SYNC_MODE invalido: "${modo}" (mock | oracle)`);

  let oracle: ConfigOracle | null = null;
  if (modo === 'oracle') {
    const connectString = obrigatorio(env, 'WINTHOR_DB_CONNECT_STRING');
    if (!/^[^\s/:]+:\d+\/\S+$/.test(connectString)) {
      throw new Error('WINTHOR_DB_CONNECT_STRING invalido (formato host:1521/service_name)');
    }
    oracle = {
      usuario: obrigatorio(env, 'WINTHOR_DB_USER'),
      senha: obrigatorio(env, 'WINTHOR_DB_PASSWORD'),
      connectString,
      callTimeoutMs: inteiro(env, 'ORACLE_CALL_TIMEOUT_MS', 30_000, 1000),
    };
  }

  // fora desta faixa o loop nao consulta Oracle nem Turso. Padrao cobre a janela de onda
  // (ate 20:30) com folga. Vazio = 24h.
  const horarioBruto = texto(env, 'SYNC_HORARIO', '06:00-21:00');
  let horario: Faixa | null = null;
  if (horarioBruto) {
    const [ini, fim] = horarioBruto.split('-');
    horario = { inicio: minutosDoDia(ini ?? '', 'SYNC_HORARIO'), fim: minutosDoDia(fim ?? '', 'SYNC_HORARIO') };
  }

  const intervaloEtapaMin = { ...INTERVALO_ETAPA_PADRAO };
  for (const nome of Object.keys(intervaloEtapaMin) as NomeEntidade[]) {
    intervaloEtapaMin[nome] = inteiro(env, `SYNC_INTERVALO_${nome.toUpperCase()}_MINUTOS`, INTERVALO_ETAPA_PADRAO[nome], 0);
  }

  const produtosModo = texto(env, 'PRODUTOS_MODO', 'incremental');
  if (produtosModo !== 'incremental' && produtosModo !== 'completa') throw new Error('PRODUTOS_MODO invalido (incremental | completa)');

  const falha = inteiro(env, 'MOCK_FALHAR_NA_PAGINA', 0);

  return {
    modo,
    oracle,
    destino: {
      url: texto(env, 'TURSO_DATABASE_URL') || `file:${path.join(RAIZ_AGENTE, 'dados', 'espelho-local.sqlite')}`,
      authToken: texto(env, 'TURSO_AUTH_TOKEN') || undefined,
      permitirRemoto: texto(env, 'SYNC_PERMITIR_REMOTO') === '1',
    },
    filial: texto(env, 'WINTHOR_FILIAL', '1'),
    tamanhoPagina: inteiro(env, 'SYNC_PAGINA', 500, 1),
    intervaloSeg: inteiro(env, 'SYNC_INTERVALO_SEGUNDOS', 60, 5),
    intervaloOndaSeg: inteiro(env, 'SYNC_INTERVALO_ONDA_SEGUNDOS', 30, 5),
    intervaloPedidosSeg: inteiro(env, 'SYNC_PEDIDOS_INTERVALO_SEGUNDOS', 5, 2),
    janelaOnda: faixa(env, 'SYNC_JANELA_ONDA_INICIO', 'SYNC_JANELA_ONDA_FIM', '17:30', '20:30'),
    horario,
    intervaloEtapaMin,
    margemCheckpointMin: inteiro(env, 'SYNC_MARGEM_CHECKPOINT_MINUTOS', 5, 0),
    produtosModo,
    mock: {
      pasta: texto(env, 'MOCK_PASTA') || path.join(RAIZ_AGENTE, 'mock'),
      falharNaPagina: falha > 0 ? falha : null,
    },
  };
}

// Trava de seguranca: destino que nao e arquivo local (libsql://, https://, ws://) so com
// SYNC_PERMITIR_REMOTO=1. Evita apontar sem querer pro Turso de producao (o nome
// TURSO_DATABASE_URL e o mesmo do backend: se o shell tiver a variavel de producao, a trava segura).
export function ehDestinoRemoto(url: string): boolean {
  return !url.startsWith('file:') && url !== ':memory:';
}

export function validarDestino(cfg: Config): void {
  if (ehDestinoRemoto(cfg.destino.url) && !cfg.destino.permitirRemoto) {
    throw new Error(
      'Destino remoto bloqueado: TURSO_DATABASE_URL nao e arquivo local. ' +
        'Para gravar no Turso remoto defina SYNC_PERMITIR_REMOTO=1 (so depois de aprovado).',
    );
  }
}

// Mostra a URL sem credencial (token nunca vai pro log).
export function descreverDestino(url: string): string {
  return url.replace(/\?.*$/, '').replace(/\/\/[^@/]*@/, '//***@');
}

// So o host: a connection string completa (com service name) nunca vai pro log.
export function descreverOracle(connectString: string): string {
  return `${connectString.split(':')[0]}:***`;
}

export function dentroDoHorario(cfg: Config, agora = new Date()): boolean {
  return !cfg.horario || dentroDaFaixa(cfg.horario, agora);
}

// 30 s na janela de onda (faturamento das cargas), 60 s no resto do dia
export function intervaloDoCicloSeg(cfg: Config, agora = new Date()): number {
  return dentroDaFaixa(cfg.janelaOnda, agora) ? cfg.intervaloOndaSeg : cfg.intervaloSeg;
}
