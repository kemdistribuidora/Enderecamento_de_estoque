// Horario de Brasilia independente do fuso do servidor: o Render roda em UTC, entao
// "17:30" da janela sem baixa automatica tem que ser
// calculado em America/Sao_Paulo, nunca com getHours() do servidor.
// Brasil sem horario de verao desde 2019: offset fixo -03:00 pra montar um instante.
const FUSO = 'America/Sao_Paulo';
const OFFSET = '-03:00';

const formatador = new Intl.DateTimeFormat('en-CA', {
  timeZone: FUSO,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function partes(d: Date): Record<string, string> {
  const r: Record<string, string> = {};
  for (const p of formatador.formatToParts(d)) r[p.type] = p.value;
  return r;
}

export const REGEX_HORA = /^([01]\d|2[0-3]):[0-5]\d$/;

export function minutosDaHora(hhmm: string): number {
  if (!REGEX_HORA.test(hhmm)) throw new Error(`hora invalida: "${hhmm}" (use HH:MM)`);
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
}

// 'YYYY-MM-DD' em Brasilia
export function diaBrasilia(d = new Date()): string {
  const p = partes(d);
  return `${p.year}-${p.month}-${p.day}`;
}

// 'HH:MM' em Brasilia
export function horaBrasilia(d = new Date()): string {
  const p = partes(d);
  return `${p.hour}:${p.minute}`;
}

// instante de um dia/hora de Brasilia
export function momentoBrasilia(dia: string, hhmm: string): Date {
  return new Date(`${dia}T${hhmm}:00${OFFSET}`);
}

// inicio inclusivo, fim exclusivo; atravessa a meia-noite quando inicio > fim (17:30-07:00)
export function dentroDaJanela(inicio: string, fim: string, d = new Date()): boolean {
  const m = minutosDaHora(horaBrasilia(d));
  const i = minutosDaHora(inicio);
  const f = minutosDaHora(fim);
  if (i === f) return false; // janela vazia
  return i < f ? m >= i && m < f : m >= i || m < f;
}

// 'YYYY-MM-DDTHH:MM:SS-03:00' (mesmo formato das datas que o sync-agent grava)
export function isoBrasilia(d = new Date()): string {
  return new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(0, 19) + OFFSET;
}
