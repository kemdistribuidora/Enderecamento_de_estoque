// Confere o espelho contra um CSV da D860 exportado na mesma hora (passo 1 antes de o WMS
// trocar o arquivo pelo espelho). A D860 e um SELECT de PCPRODUT LEFT JOIN PCEST filial 1:
//   CODPROD; DESCRICAO; CODAUXILIAR; QTUNITCX; CODFILIAL; CODPROD; QTESTGER; UNIDADE
// O espelho tem as mesmas colunas (winthor_produtos + winthor_estoque), entao a lista
// "D860 do espelho" deve bater campo a campo. Diferenca de saldo pode ser so tempo entre o
// export e o ultimo ciclo do agente: por isso mostra a hora do espelho.
// So le: o CSV e o banco do espelho. Nao grava nada.
import type { Client } from '@libsql/client';

export interface LinhaD860 {
  codigo: string;
  nome: string;
  codigo_barras: string; // '' = sem EAN (igual ao CSV)
  qt_por_cx: number | null;
  filial: string | null; // null = sem PCEST na filial
  saldo: number; // sem PCEST = 0 (mesma regra do import do WMS)
  unidade: string | null; // null = CSV antigo sem a 8a coluna
}

export interface Diferenca {
  codigo: string;
  campo: keyof LinhaD860;
  d860: unknown;
  espelho: unknown;
}

export interface ResultadoComparacao {
  produtos_csv: number;
  produtos_espelho: number;
  iguais: number;
  diferencas: Diferenca[];
  so_no_csv: string[];
  so_no_espelho: number; // normal se o CSV foi filtrado (fornecedor/produto)
  linhas_invalidas: Array<{ linha: number; conteudo: string }>;
}

const TOLERANCIA = 1e-6;

// D860 sai em Windows-1252 as vezes: UTF-8 estrito primeiro, senao Windows-1252
export function decodificarCsv(buffer: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('windows-1252').decode(buffer);
  }
}

export function lerCsvD860(conteudo: string): { linhas: Map<string, LinhaD860>; invalidas: ResultadoComparacao['linhas_invalidas'] } {
  const linhas = new Map<string, LinhaD860>();
  const invalidas: ResultadoComparacao['linhas_invalidas'] = [];
  conteudo
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .forEach((crua, i) => {
      if (!crua.trim()) return;
      const campos = crua.split(';').map((c) => c.trim());
      while (campos.length > 7 && campos[campos.length - 1] === '') campos.pop();
      const [codigo, nome, ean, qtcx, filial, , saldo, unidade] = campos;
      const qt = qtcx ? Number(qtcx) : null;
      const sd = saldo ? Number(saldo) : 0;
      if ((campos.length !== 7 && campos.length !== 8) || !codigo || (qt !== null && !Number.isFinite(qt)) || !Number.isFinite(sd)) {
        invalidas.push({ linha: i + 1, conteudo: crua });
        return;
      }
      linhas.set(codigo, {
        codigo,
        nome: nome ?? '',
        codigo_barras: ean ?? '',
        qt_por_cx: qt,
        filial: filial || null,
        saldo: sd,
        unidade: campos.length === 8 && unidade ? unidade.toUpperCase() : null,
      });
    });
  return { linhas, invalidas };
}

// Mesma montagem que o backend vai usar no botao "Atualizar do WinThor"
export async function lerEspelhoD860(db: Client, filial: string): Promise<Map<string, LinhaD860>> {
  const rs = await db.execute({
    sql:
      `SELECT p.codprod, p.descricao, p.codauxiliar, p.qtunitcx, p.unidade, e.codfilial, e.qt_est_ger` +
      ` FROM winthor_produtos p LEFT JOIN winthor_estoque e ON e.codprod = p.codprod AND e.codfilial = ?`,
    args: [filial],
  });
  const mapa = new Map<string, LinhaD860>();
  for (const r of rs.rows) {
    const codigo = String(r.codprod);
    mapa.set(codigo, {
      codigo,
      nome: r.descricao == null ? '' : String(r.descricao),
      codigo_barras: r.codauxiliar == null ? '' : String(r.codauxiliar),
      qt_por_cx: r.qtunitcx == null ? null : Number(r.qtunitcx),
      filial: r.codfilial == null ? null : String(r.codfilial),
      saldo: r.qt_est_ger == null ? 0 : Number(r.qt_est_ger),
      unidade: r.unidade == null ? null : String(r.unidade).toUpperCase(),
    });
  }
  return mapa;
}

function iguais(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= TOLERANCIA;
  return a === b;
}

export function compararD860(csv: Map<string, LinhaD860>, espelho: Map<string, LinhaD860>): Omit<ResultadoComparacao, 'linhas_invalidas'> {
  const diferencas: Diferenca[] = [];
  const soNoCsv: string[] = [];
  let iguaisTotal = 0;
  for (const [codigo, d] of csv) {
    const e = espelho.get(codigo);
    if (!e) {
      soNoCsv.push(codigo);
      continue;
    }
    const campos: Array<keyof LinhaD860> = ['nome', 'codigo_barras', 'qt_por_cx', 'filial', 'saldo'];
    if (d.unidade !== null) campos.push('unidade'); // CSV antigo sem unidade: nao compara
    let algum = false;
    for (const campo of campos) {
      if (!iguais(d[campo], e[campo])) {
        diferencas.push({ codigo, campo, d860: d[campo], espelho: e[campo] });
        algum = true;
      }
    }
    if (!algum) iguaisTotal++;
  }
  const soNoEspelho = [...espelho.keys()].filter((c) => !csv.has(c)).length;
  return { produtos_csv: csv.size, produtos_espelho: espelho.size, iguais: iguaisTotal, diferencas, so_no_csv: soNoCsv, so_no_espelho: soNoEspelho };
}
