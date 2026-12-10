// Log em linha: "2026-12-08 10:00:00 INFO  [pedidos] pagina 2: 500 lidas, 3 gravadas".
// Nunca logar senha/token: config so expoe destino via descreverDestino().
import { isoLocal } from './util/datas';

export type Nivel = 'INFO' | 'AVISO' | 'ERRO';

export interface Logger {
  info(msg: string): void;
  aviso(msg: string): void;
  erro(msg: string): void;
}

function escrever(nivel: Nivel, msg: string): void {
  const linha = `${isoLocal().slice(0, 19).replace('T', ' ')} ${nivel.padEnd(5)} ${msg}`;
  if (nivel === 'ERRO') console.error(linha);
  else console.log(linha);
}

export const logConsole: Logger = {
  info: (m) => escrever('INFO', m),
  aviso: (m) => escrever('AVISO', m),
  erro: (m) => escrever('ERRO', m),
};

export const logSilencioso: Logger = { info: () => {}, aviso: () => {}, erro: () => {} };

export function mensagemDeErro(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
