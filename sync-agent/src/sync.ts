// Um ciclo de sincronizacao: para cada entidade "vencida" (intervalo proprio), le paginas da
// fonte, compara hash com o espelho e grava so o que mudou, pagina por pagina.
//
// Garantias:
// - Cada pagina (upserts + itens + checkpoint) grava numa transacao do destino: se o Oracle
//   ou o Turso cair no meio, o checkpoint aponta pra ultima pagina gravada INTEIRA.
// - Incremental retoma do checkpoint menos SYNC_SOBREPOSICAO_MIN (data do Oracle nao e data
//   de commit: transacao longa pode gravar linha com data anterior ao checkpoint). Reler e
//   inofensivo: hash igual = nao grava.
// - Erro de conexao com o Oracle interrompe o ciclo (proximo ciclo tenta de novo); erro de
//   uma entidade (ex.: coluna que nao existe) nao impede as outras.
import type { InStatement } from '@libsql/client';
import type { Config } from './config';
import { agoraLocal, type Checkpoint, type Destino } from './destino/turso';
import { ENTIDADES, TABELAS, mapearLinha, modoDaEntidade, type LinhaEspelho, type ModoSync, type NomeEntidade } from './entidades';
import { CHAVE_INICIAL, DT_INICIAL, compararCursor, type Cursor, type FonteDados } from './fonte/tipos';
import { DATA_NULA } from './oracle/consultas';
import { mensagemDeErro, type Logger } from './log';

export interface OpcoesCiclo {
  forcar?: boolean; // ignora intervalo por entidade e rele itens de todos os pedidos da janela
  entidades?: NomeEntidade[];
  deveParar?: () => boolean;
}

export interface ResumoEntidade {
  entidade: NomeEntidade;
  modo: ModoSync;
  status: 'ok' | 'erro' | 'interrompida' | 'pulada';
  paginas: number;
  lidas: number;
  gravadas: number;
  itens_lidos: number;
  itens_gravados: number;
  itens_excluidos: number;
  duracao_ms: number;
  erro?: string;
}

export interface ResumoCiclo {
  status: 'ok' | 'parcial' | 'falha' | 'nada_a_fazer';
  entidades: ResumoEntidade[];
}

const TOLERANCIA_INTERVALO_MS = 60_000;

function dataLocal(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s);
  if (!m) return new Date(0);
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

// aritmetica em UTC sobre o texto: nao depende do fuso da maquina
export function subtrairMinutos(dt: string, minutos: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(dt);
  if (!m) throw new Error(`checkpoint com data invalida: "${dt}"`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - minutos * 60_000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

export function entidadeVencida(cfg: Config, nome: NomeEntidade, ck: Checkpoint | undefined, agora: Date): boolean {
  if (!ck?.ultima_execucao_ok) return true;
  const passou = agora.getTime() - dataLocal(ck.ultima_execucao_ok).getTime();
  return passou >= cfg.intervalosEntidadeMin[nome] * 60_000 - TOLERANCIA_INTERVALO_MS;
}

export async function executarCiclo(
  fonte: FonteDados,
  destino: Destino,
  cfg: Config,
  log: Logger,
  opcoes: OpcoesCiclo = {},
): Promise<ResumoCiclo> {
  const deveParar = opcoes.deveParar ?? (() => false);
  const inicio = agoraLocal();
  const checkpoints = await destino.lerCheckpoints();
  const candidatas = opcoes.entidades ?? ENTIDADES;
  const devidas = candidatas.filter((n) => opcoes.forcar || entidadeVencida(cfg, n, checkpoints.get(n), new Date()));
  if (devidas.length === 0) {
    log.info('[ciclo] nenhuma entidade vencida, nada a fazer');
    return { status: 'nada_a_fazer', entidades: [] };
  }
  log.info(`[ciclo] fonte=${fonte.nome} destino=${destino.descricao} entidades=${devidas.join(',')}`);

  const resumos: ResumoEntidade[] = [];
  let erroGeral: string | null = null;
  try {
    await fonte.abrir();
  } catch (e) {
    erroGeral = `nao conectou na fonte: ${mensagemDeErro(e)}`;
    log.erro(`[ciclo] ${erroGeral}`);
    for (const n of devidas) resumos.push(resumoVazio(n, modoDaEntidade(n, cfg.produtosModo), 'pulada'));
  }

  if (!erroGeral) {
    try {
      let abortar = false;
      for (const nome of devidas) {
        const modo = modoDaEntidade(nome, cfg.produtosModo);
        if (abortar || deveParar()) {
          resumos.push(resumoVazio(nome, modo, abortar ? 'pulada' : 'interrompida'));
          continue;
        }
        const r = await sincronizarEntidade(fonte, destino, cfg, log, nome, modo, checkpoints.get(nome), opcoes, deveParar);
        resumos.push(r);
        if (r.status === 'erro' && fonte.ehErroConexao(r.erro)) {
          erroGeral = `conexao com a fonte caiu em ${nome}`;
          log.erro(`[ciclo] ${erroGeral}: demais entidades ficam pro proximo ciclo`);
          abortar = true;
        }
      }
    } finally {
      await fonte.fechar();
    }
  }

  const comErro = resumos.filter((r) => r.status !== 'ok').length;
  const status: ResumoCiclo['status'] = comErro === 0 ? 'ok' : comErro === resumos.length ? 'falha' : 'parcial';
  try {
    await destino.registrarExecucao({ iniciado_em: inicio, terminado_em: agoraLocal(), fonte: fonte.nome, status, resumo: resumos, erro: erroGeral });
  } catch (e) {
    log.erro(`[ciclo] nao registrou execucao no destino: ${mensagemDeErro(e)}`);
  }
  const total = resumos.reduce((s, r) => s + r.gravadas + r.itens_gravados + r.itens_excluidos, 0);
  log.info(`[ciclo] fim: ${status}, ${total} linhas gravadas/excluidas`);
  return { status, entidades: resumos };
}

function resumoVazio(entidade: NomeEntidade, modo: ModoSync, status: ResumoEntidade['status']): ResumoEntidade {
  return { entidade, modo, status, paginas: 0, lidas: 0, gravadas: 0, itens_lidos: 0, itens_gravados: 0, itens_excluidos: 0, duracao_ms: 0 };
}

async function sincronizarEntidade(
  fonte: FonteDados,
  destino: Destino,
  cfg: Config,
  log: Logger,
  nome: NomeEntidade,
  modo: ModoSync,
  ck: Checkpoint | undefined,
  opcoes: OpcoesCiclo,
  deveParar: () => boolean,
): Promise<ResumoEntidade> {
  const t0 = Date.now();
  const inicioEntidade = agoraLocal();
  const r = resumoVazio(nome, modo, 'ok');
  const def = TABELAS[nome];

  // ponto de partida
  let cursor: Cursor = { dt: '', chave: CHAVE_INICIAL };
  let cursorSalvo: Cursor | null = null;
  let cargaInicial = false;
  if (modo === 'incremental') {
    if (!ck?.dt_ref) {
      cargaInicial = true;
      cursor = { dt: DT_INICIAL, chave: CHAVE_INICIAL };
    } else if (ck.dt_ref === DATA_NULA) {
      // carga inicial interrompida ainda nas linhas sem data: continua de onde parou
      cargaInicial = true;
      cursor = cursorSalvo = { dt: ck.dt_ref, chave: ck.chave_ref ?? CHAVE_INICIAL };
    } else {
      cursorSalvo = { dt: ck.dt_ref, chave: ck.chave_ref ?? CHAVE_INICIAL };
      cursor = { dt: subtrairMinutos(ck.dt_ref, cfg.sobreposicaoMin), chave: CHAVE_INICIAL };
    }
    log.info(`[${nome}] incremental ${cargaInicial ? '(carga inicial)' : `a partir de ${cursor.dt}`}`);
  } else {
    log.info(`[${nome}] ${modo}`);
  }

  try {
    await fonte.iniciarLeitura(nome);
    try {
      for (;;) {
        if (deveParar()) {
          r.status = 'interrompida';
          log.aviso(`[${nome}] interrompida a pedido, checkpoint fica na ultima pagina gravada`);
          break;
        }
        const pagina = await fonte.lerPagina({ entidade: nome, modo, apos: cursor, limite: cfg.tamanhoPagina, cargaInicial });
        if (pagina.length === 0) break;
        r.paginas++;
        r.lidas += pagina.length;

        const linhas = pagina.map((l) => mapearLinha(def, l));
        exigirChavesUnicas(nome, linhas);
        const existentes = await destino.hashes(def.tabela, linhas.map((l) => l.chave));
        const mudaram = linhas.filter((l) => existentes.get(l.chave) !== l.hash);
        const agora = agoraLocal();
        const stmts: InStatement[] = mudaram.map((l) => destino.stmtUpsert(def, l, agora));

        if (nome === 'pedidos') {
          // itens so dos pedidos novos/alterados (mudanca de item muda VLTOTAL/NUMITENS/POSICAO
          // no cabecalho); --forcar rele itens de todos os pedidos da janela
          const alvo = (opcoes.forcar ? linhas : mudaram).map((l) => String(l.valores.numped));
          stmts.push(...(await prepararItens(fonte, destino, alvo, agora, r)));
        }

        const ultima = pagina[pagina.length - 1];
        const novo: Cursor = { dt: modo === 'incremental' ? String(ultima.DT_REF) : '', chave: ultima.CHAVE_REF };
        if (compararCursor(novo, cursor) <= 0) throw new Error(`[${nome}] fonte devolveu pagina fora de ordem (cursor nao avancou)`);
        const avancouCheckpoint = modo === 'incremental' && (!cursorSalvo || compararCursor(novo, cursorSalvo) > 0);
        if (avancouCheckpoint) stmts.push(destino.stmtCheckpointCursor(nome, novo, agora));

        await destino.gravarLote(stmts);
        if (avancouCheckpoint) cursorSalvo = novo;
        r.gravadas += mudaram.length;
        log.info(
          `[${nome}] pagina ${r.paginas}: ${pagina.length} lidas, ${mudaram.length} gravadas` +
            (nome === 'pedidos' ? ` (itens: ${r.itens_lidos} lidos, ${r.itens_gravados} gravados, ${r.itens_excluidos} excluidos ate aqui)` : '') +
            (modo === 'incremental' ? `, cursor ${novo.dt} / ${novo.chave}` : ''),
        );
        cursor = novo;
        if (pagina.length < cfg.tamanhoPagina) break;
      }
    } finally {
      await fonte.terminarLeitura().catch(() => {});
    }
    if (r.status === 'ok') await destino.marcarOk(nome, inicioEntidade, r.gravadas + r.itens_gravados + r.itens_excluidos);
  } catch (e) {
    r.status = 'erro';
    r.erro = mensagemDeErro(e);
    log.erro(`[${nome}] falhou: ${r.erro}`);
    try {
      await destino.marcarErro(nome, agoraLocal(), r.erro);
    } catch (e2) {
      log.erro(`[${nome}] nao registrou o erro no destino: ${mensagemDeErro(e2)}`);
    }
  }
  r.duracao_ms = Date.now() - t0;
  log.info(`[${nome}] ${r.status}: ${r.lidas} lidas, ${r.gravadas} gravadas em ${r.duracao_ms} ms`);
  return r;
}

function exigirChavesUnicas(nome: string, linhas: LinhaEspelho[]): void {
  const vistas = new Set<string>();
  for (const l of linhas) {
    // chave repetida = hipotese de chave errada (ex.: PCEMBALAGEM com mesmo EAN 2x na filial)
    if (vistas.has(l.chave)) throw new Error(`[${nome}] chave repetida na pagina: ${l.chave}. Revisar chave em oracle/consultas.ts`);
    vistas.add(l.chave);
  }
}

// Itens dos pedidos informados: upsert dos novos/alterados e exclusao dos que sumiram do
// pedido no WinThor (item cortado/removido).
async function prepararItens(
  fonte: FonteDados,
  destino: Destino,
  numpeds: string[],
  agora: string,
  r: ResumoEntidade,
): Promise<InStatement[]> {
  if (numpeds.length === 0) return [];
  const def = TABELAS.pedidos_itens;
  const linhas: LinhaEspelho[] = [];
  for (let i = 0; i < numpeds.length; i += 1000) {
    const brutas = await fonte.lerItensPedidos(numpeds.slice(i, i + 1000));
    linhas.push(...brutas.map((l) => mapearLinha(def, l)));
  }
  exigirChavesUnicas('pedidos_itens', linhas);
  r.itens_lidos += linhas.length;
  const existentes = await destino.hashesItensDosPedidos(numpeds);
  const vindas = new Set(linhas.map((l) => l.chave));
  const mudaram = linhas.filter((l) => existentes.get(l.chave) !== l.hash);
  const sumiram = [...existentes.keys()].filter((k) => !vindas.has(k));
  r.itens_gravados += mudaram.length;
  r.itens_excluidos += sumiram.length;
  return [...mudaram.map((l) => destino.stmtUpsert(def, l, agora)), ...destino.stmtsExcluir(def.tabela, sumiram)];
}
