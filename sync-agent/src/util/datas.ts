// Datas do agente.
//
// Dois formatos, cada um com seu papel:
// - "Oracle local" 'YYYY-MM-DD HH:MM:SS': como o TO_CHAR da consulta devolve. E o formato do
//   cursor/checkpoint (vai direto de volta pro Oracle em TO_DATE), entao nao e convertido.
// - ISO 8601 com fuso 'YYYY-MM-DDTHH:MM:SS-03:00': o que vai pras colunas de data do espelho
//   e pros campos de controle (sincronizado_em, ultima_execucao_ok...). O WinThor grava
//   horario de Brasilia, que nao tem horario de verao desde 2019: fuso fixo -03:00.
//
// Toda a aritmetica e feita sobre o texto, em UTC, pra nao depender do fuso da maquina.

export const FUSO_WINTHOR = '-03:00';

const RE_ORACLE = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/;

const p2 = (n: number) => String(n).padStart(2, '0');

// 'YYYY-MM-DD HH:MM:SS' (ou so 'YYYY-MM-DD') do Oracle -> ISO com fuso de Brasilia
export function oracleParaIso(s: string): string {
  const m = RE_ORACLE.exec(s.trim());
  if (!m) throw new Error(`data fora do formato YYYY-MM-DD[ HH:MM:SS]: "${s}"`);
  return `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}${FUSO_WINTHOR}`;
}

// HORAMON/MINUTOMON, HORAFAT/MINUTOFAT (colunas NUMBER separadas) -> 'HH:MM'.
// null se qualquer parte faltar ou estiver fora da faixa.
export function horaMinuto(hora: unknown, minuto: unknown): string | null {
  if (hora === null || hora === undefined || minuto === null || minuto === undefined) return null;
  const h = Number(hora);
  const mi = Number(minuto);
  if (!Number.isInteger(h) || !Number.isInteger(mi) || h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return `${p2(h)}:${p2(mi)}`;
}

// DATE sem hora util (DATAMON, DTFAT) + HORA/MINUTO separados -> ISO com fuso
export function dataComHoraParaIso(data: string | null, hora: unknown, minuto: unknown): string | null {
  if (!data) return null;
  const hm = horaMinuto(hora, minuto);
  const dia = oracleParaIso(data).slice(0, 10);
  return `${dia}T${hm ?? '00:00'}:00${FUSO_WINTHOR}`;
}

// Data/hora da maquina do agente em ISO com o fuso da propria maquina (na Kem: -03:00).
export function isoLocal(d = new Date()): string {
  const off = -d.getTimezoneOffset();
  const sinal = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}` +
    `T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}` +
    `${sinal}${p2(Math.floor(abs / 60))}:${p2(abs % 60)}`
  );
}

// Dia local (YYYY-MM-DD) de um ISO com fuso: e so o prefixo, porque o ISO ja esta no fuso local.
export function diaDoIso(iso: string): string {
  return iso.slice(0, 10);
}

export function diaLocal(d = new Date()): string {
  return isoLocal(d).slice(0, 10);
}

// Cursor Oracle menos N minutos (margem contra commit atrasado). Aritmetica em UTC sobre o texto.
export function subtrairMinutos(dt: string, minutos: number): string {
  const m = RE_ORACLE.exec(dt);
  if (!m || m[4] === undefined) throw new Error(`checkpoint com data invalida: "${dt}"`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - minutos * 60_000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

// 'HH:MM' -> minutos do dia
export function minutosDoDia(hhmm: string, nome: string): number {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`${nome} invalido: "${hhmm}" (use HH:MM)`);
  return Number(m[1]) * 60 + Number(m[2]);
}

export interface Faixa {
  inicio: number; // minutos do dia
  fim: number;
}

// fim exclusivo; faixa que atravessa a meia-noite (22:00-02:00) tambem funciona
export function dentroDaFaixa(faixa: Faixa, d: Date): boolean {
  const m = d.getHours() * 60 + d.getMinutes();
  return faixa.inicio <= faixa.fim ? m >= faixa.inicio && m < faixa.fim : m >= faixa.inicio || m < faixa.fim;
}
