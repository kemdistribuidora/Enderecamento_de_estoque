// Atualizacao do saldo a partir do espelho do WinThor (tabelas winthor_* gravadas pelo
// sync-agent) em vez do CSV da rotina D860. Mesma consulta da D860 (validada: 1093/1094 iguais,
// ver docs/INTEGRACAO_WINTHOR.md 9.1): PCPRODUT LEFT JOIN PCEST na filial 1, saldo = QTESTGER,
// filtros opcionais por produto e por fornecedor. A reconciliacao e a mesma do CSV
// (importacao-winthor.service.ts).
// Espelho velho nao serve: se o agente parou (PC desligado, Oracle fora), o saldo seria de
// horas atras e geraria sobra/baixa falsa. Mais de LIMITE_MINUTOS sem sincronizar o estoque,
// ou ultima execucao com erro = recusa, e a tela manda usar o CSV.
// O app so LE as tabelas winthor_* e sync_checkpoints; quem grava e o agente.
import { db } from '../db/client';
import { arredondarQtd } from '../utils/quantidade';
import { horaBrasilia } from '../utils/horario';
import {
  ArquivoParseado,
  confirmarDeProdutos,
  LinhaBloqueada,
  PreviaImportacao,
  previaDeProdutos,
  ProdutoArquivo,
} from './importacao-winthor.service';
import { motivoSemBaixaAutomatica } from './config-winthor.service';

export const LIMITE_MINUTOS = 15;
const FILIAL = '1'; // mesma filial fixa da D860 (E.CODFILIAL = 1)
const PRODUTOS_AVISO_HORAS = 3; // produtos sincroniza de hora em hora
const TABELAS = ['winthor_produtos', 'winthor_estoque', 'sync_checkpoints'];
const REGEX_CODIGO = /^\d{1,12}$/;

export class ErroEspelho extends Error {}

export interface StatusEspelho {
  utilizavel: boolean;
  motivo: string | null; // por que nao da pra usar (null quando utilizavel)
  aviso: string | null; // usavel, mas com ressalva
  estoque_sincronizado_em: string | null; // ISO -03:00, ultima execucao ok do agente (estoque)
  produtos_sincronizado_em: string | null;
  idade_minutos: number | null;
  limite_minutos: number;
}

export interface FiltrosEspelho {
  codprod?: string | null;
  codfornec?: string | null;
}

export async function statusEspelho(agora = new Date()): Promise<StatusEspelho> {
  const base: StatusEspelho = {
    utilizavel: false,
    motivo: null,
    aviso: null,
    estoque_sincronizado_em: null,
    produtos_sincronizado_em: null,
    idade_minutos: null,
    limite_minutos: LIMITE_MINUTOS,
  };

  const tabelas = await db.execute({
    sql: `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${TABELAS.map(() => '?').join(',')})`,
    args: TABELAS,
  });
  if (tabelas.rows.length < TABELAS.length) {
    return { ...base, motivo: 'Espelho do WinThor ainda nao existe neste banco (migration do sync-agent nao aplicada).' };
  }

  const rs = await db.execute(
    `SELECT fonte, ultima_execucao_ok, status, ultimo_erro FROM sync_checkpoints WHERE fonte IN ('estoque', 'produtos')`
  );
  const ck = new Map<string, any>();
  for (const r of rs.rows as any[]) ck.set(String(r.fonte), r);
  const estoque = ck.get('estoque');
  const produtos = ck.get('produtos');
  const status: StatusEspelho = {
    ...base,
    estoque_sincronizado_em: estoque?.ultima_execucao_ok ?? null,
    produtos_sincronizado_em: produtos?.ultima_execucao_ok ?? null,
  };

  if (!status.estoque_sincronizado_em || !status.produtos_sincronizado_em) {
    return { ...status, motivo: 'Agente de sincronizacao ainda nao completou a primeira carga do WinThor.' };
  }
  const idadeMs = agora.getTime() - Date.parse(status.estoque_sincronizado_em);
  status.idade_minutos = Number.isFinite(idadeMs) ? Math.max(0, Math.floor(idadeMs / 60_000)) : null;

  if (estoque?.status === 'erro') {
    return { ...status, motivo: 'Ultima sincronizacao do estoque com o WinThor deu erro. Use o arquivo CSV ate o agente voltar.' };
  }
  if (status.idade_minutos == null || status.idade_minutos > LIMITE_MINUTOS) {
    return {
      ...status,
      motivo:
        `Dados do WinThor desatualizados (ultima sincronizacao ha ${status.idade_minutos ?? '?'} min, limite ${LIMITE_MINUTOS}). ` +
        `Agente parado ou sem acesso ao WinThor: use o arquivo CSV.`,
    };
  }

  const idadeProdutosMs = agora.getTime() - Date.parse(status.produtos_sincronizado_em);
  if (produtos?.status === 'erro' || !(idadeProdutosMs <= PRODUTOS_AVISO_HORAS * 3_600_000)) {
    status.aviso = 'Cadastro de produtos do WinThor com sincronizacao atrasada: produto cadastrado nas ultimas horas pode nao aparecer.';
  }
  return { ...status, utilizavel: true };
}

function normalizarFiltro(valor: unknown, campo: string): string | null {
  if (valor == null) return null;
  const s = String(valor).trim();
  if (!s) return null;
  if (!REGEX_CODIGO.test(s)) throw new ErroEspelho(`${campo} invalido: "${s}" (so numeros)`);
  return String(Number(s)); // codprod/codfornec no espelho sao sem zero a esquerda, igual TO_CHAR da D860
}

export function normalizarFiltros(entrada: { codprod?: unknown; codfornec?: unknown }): FiltrosEspelho {
  return {
    codprod: normalizarFiltro(entrada.codprod, 'Codigo do produto'),
    codfornec: normalizarFiltro(entrada.codfornec, 'Codigo do fornecedor'),
  };
}

// Equivalente a parsearArquivoWinthor, lendo o espelho. Mesmas travas do CSV: nome vazio ou
// qt_por_cx <= 0 bloqueia o produto (cadastro estranho no WinThor e corrigido la, nao aqui).
export async function produtosDoEspelho(filtros: FiltrosEspelho): Promise<ArquivoParseado> {
  const codprod = filtros.codprod ?? null;
  const codfornec = filtros.codfornec ?? null;
  const rs = await db.execute({
    sql: `
      SELECT p.codprod, p.descricao, p.codauxiliar, p.qtunitcx, p.unidade, e.codfilial, e.qt_est_ger
      FROM winthor_produtos p
      LEFT JOIN winthor_estoque e ON e.codprod = p.codprod AND e.codfilial = ?
      WHERE (? IS NULL OR p.codprod = ?) AND (? IS NULL OR p.codfornec = ?)
      ORDER BY CAST(p.codprod AS INTEGER)
    `,
    args: [FILIAL, codprod, codprod, codfornec, codfornec],
  });

  const produtos: ProdutoArquivo[] = [];
  const bloqueadas: LinhaBloqueada[] = [];
  const avisos: string[] = [];
  (rs.rows as any[]).forEach((r, i) => {
    const linha = i + 1;
    const codigo = String(r.codprod);
    const nome = r.descricao == null ? '' : String(r.descricao).trim();
    const codigoBarras = r.codauxiliar == null ? '' : String(r.codauxiliar);
    const qtPorCxBruto = r.qtunitcx == null ? null : Number(r.qtunitcx);
    const filial = r.codfilial == null ? null : String(r.codfilial);
    const saldo = r.qt_est_ger == null ? 0 : arredondarQtd(Number(r.qt_est_ger));
    const unidade = r.unidade == null || !String(r.unidade).trim() ? null : String(r.unidade).trim().toUpperCase();
    const conteudo = [codigo, nome, codigoBarras, qtPorCxBruto ?? '', filial ?? '', filial ? codigo : '', filial ? saldo : '', unidade ?? ''].join(';');

    if (!nome) return void bloqueadas.push({ linha, conteudo, motivo: 'nome vazio' });
    if (qtPorCxBruto != null && !(qtPorCxBruto > 0)) {
      return void bloqueadas.push({ linha, conteudo, motivo: `qt_por_cx invalido: "${qtPorCxBruto}"` });
    }
    if (saldo < 0) avisos.push(`Produto ${codigo} com saldo negativo no Winthor (${saldo})`);
    produtos.push({
      linha,
      conteudo,
      codigo,
      nome,
      codigo_barras: codigoBarras,
      qt_por_cx: qtPorCxBruto == null ? null : arredondarQtd(qtPorCxBruto),
      unidade,
      filial,
      saldo,
    });
  });

  return { produtos, bloqueadas, avisos, linhasLidas: rs.rows.length };
}

export interface PreviaEspelho extends PreviaImportacao {
  espelho: StatusEspelho;
  filtros: FiltrosEspelho;
}

async function prepararEspelho(filtros: FiltrosEspelho, agora: Date) {
  const status = await statusEspelho(agora);
  if (!status.utilizavel) throw new ErroEspelho(status.motivo ?? 'Espelho do WinThor indisponivel.');
  const parse = await produtosDoEspelho(filtros);
  if (parse.linhasLidas === 0) {
    const alvo = filtros.codprod
      ? `produto ${filtros.codprod}`
      : filtros.codfornec
        ? `produto do fornecedor ${filtros.codfornec}`
        : 'produto';
    throw new ErroEspelho(`Nenhum ${alvo} encontrado no WinThor.`);
  }
  if (status.aviso) parse.avisos.unshift(status.aviso);
  const opcoes = { semBaixaAutomatica: await motivoSemBaixaAutomatica(agora) };
  return { status, parse, opcoes };
}

export async function previaDoEspelho(filtros: FiltrosEspelho, agora = new Date()): Promise<PreviaEspelho> {
  const { status, parse, opcoes } = await prepararEspelho(filtros, agora);
  const previa = await previaDeProdutos(parse, opcoes);
  return { ...previa, espelho: status, filtros };
}

// Nome gravado no historico de importacoes (coluna nome_arquivo): de onde veio + hora do dado.
export function nomeImportacaoEspelho(status: StatusEspelho, filtros: FiltrosEspelho, automatico: string | null): string {
  const horaDado = status.estoque_sincronizado_em ? horaBrasilia(new Date(status.estoque_sincronizado_em)) : '?';
  const partes = [automatico ? `WinThor automatico ${automatico}` : 'WinThor', `(dados de ${horaDado})`];
  if (filtros.codprod) partes.push(`produto ${filtros.codprod}`);
  if (filtros.codfornec) partes.push(`fornecedor ${filtros.codfornec}`);
  return partes.join(' ');
}

// automatico = 'HH:MM' do horario configurado (agendador) ou null (botao na tela)
export async function confirmarDoEspelho(
  filtros: FiltrosEspelho,
  automatico: string | null = null,
  agora = new Date()
): Promise<{ importacao_id: number; previa: PreviaEspelho }> {
  const { status, parse, opcoes } = await prepararEspelho(filtros, agora);
  const nome = nomeImportacaoEspelho(status, filtros, automatico);
  const { importacao_id, previa } = await confirmarDeProdutos(parse, nome, opcoes);
  return { importacao_id, previa: { ...previa, espelho: status, filtros } };
}
