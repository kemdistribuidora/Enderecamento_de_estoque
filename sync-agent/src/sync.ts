// Um ciclo de sincronizacao (secao 8.2 do docs/INTEGRACAO_WINTHOR.md): para cada etapa
// devida, em ordem fixa, le paginas da fonte, compara hash com o espelho e grava so o que
// mudou, pagina por pagina.
//
// Modo de cada etapa:
// - completa: 1a execucao, 1a vez no dia (reconciliacao diaria) ou --completa. Le tudo da
//   filial, inclusive linha com data de alteracao NULL. Interrompida = refeita do zero no
//   proximo ciclo (volume da filial e pequeno).
// - incremental: so linhas alteradas desde o checkpoint menos SYNC_MARGEM_CHECKPOINT_MINUTOS
//   (a data do Oracle nao e a data do commit: transacao longa grava linha com data anterior
//   ao checkpoint). Reler a margem e inofensivo: hash igual = nao grava.
//
// Garantias:
// - Cada pagina (upserts + checkpoint) grava numa transacao do destino: se o Oracle ou o
//   Turso cair no meio, o checkpoint aponta pra ultima pagina gravada INTEIRA. Etapa com erro
//   nunca avanca checkpoint alem do que foi gravado, nem marca carga completa.
// - Erro de conexao com o Oracle descarta a conexao e interrompe o ciclo (proximo ciclo
//   reconecta); erro de uma etapa (ex.: ORA-00904) nao impede as outras.
import type { InStatement } from '@libsql/client';
import type { Config } from './config';
import { DIAS_HISTORICO_EXECUCOES, type Checkpoint, type Destino } from './destino/turso';
import { ENTIDADES, TABELAS, mapearLinha, type LinhaEspelho, type ModoSync, type NomeEntidade } from './entidades';
import { CHAVE_INICIAL, DT_INICIAL, compararCursor, type Cursor, type FonteDados } from './fonte/tipos';
import { mensagemDeErro, type Logger } from './log';
import { diaDoIso, diaLocal, isoLocal, subtrairMinutos } from './util/datas';

export interface OpcoesCiclo {
  forcar?: boolean; // ignora o intervalo da etapa (produtos de hora em hora)
  completa?: boolean; // forca carga completa nas etapas do ciclo
  etapas?: NomeEntidade[];
  deveParar?: () => boolean;
  agora?: Date; // so pra teste: "hoje" das decisoes de agenda
}

export interface ResumoEntidade {
  entidade: NomeEntidade;
  modo: ModoSync;
  status: 'ok' | 'erro' | 'interrompida' | 'pulada';
  paginas: number;
  lidas: number;
  gravadas: number;
  duracao_ms: number;
  erro?: string;
}

export interface ResumoCiclo {
  status: 'ok' | 'parcial' | 'falha' | 'nada_a_fazer';
  entidades: ResumoEntidade[];
}

// folga pra um ciclo de 30-60 s nao perder a hora cheia por alguns segundos
const TOLERANCIA_INTERVALO_MS = 20_000;

export function precisaCompleta(ck: Checkpoint | undefined, agora: Date, forcada = false): boolean {
  if (forcada) return true;
  if (!ck?.ultima_completa || !ck.ultimo_valor) return true; // nunca terminou uma completa
  return diaDoIso(ck.ultima_completa) !== diaLocal(agora); // reconciliacao 1x por dia
}

export function entidadeVencida(cfg: Config, nome: NomeEntidade, ck: Checkpoint | undefined, agora: Date): boolean {
  const intervaloMin = cfg.intervaloEtapaMin[nome];
  if (intervaloMin === 0 || !ck?.ultima_execucao_ok) return true;
  const passou = agora.getTime() - Date.parse(ck.ultima_execucao_ok);
  return !(passou >= 0) || passou >= intervaloMin * 60_000 - TOLERANCIA_INTERVALO_MS;
}

// null = etapa nao roda neste ciclo
export function modoDoCiclo(
  cfg: Config,
  nome: NomeEntidade,
  ck: Checkpoint | undefined,
  agora: Date,
  opcoes: Pick<OpcoesCiclo, 'forcar' | 'completa'> = {},
): ModoSync | null {
  if (precisaCompleta(ck, agora, opcoes.completa)) return 'completa';
  if (nome === 'produtos' && cfg.produtosModo === 'completa') return null; // so a completa diaria
  if (opcoes.forcar || entidadeVencida(cfg, nome, ck, agora)) return 'incremental';
  return null;
}

export async function executarCiclo(
  fonte: FonteDados,
  destino: Destino,
  cfg: Config,
  log: Logger,
  opcoes: OpcoesCiclo = {},
): Promise<ResumoCiclo> {
  const deveParar = opcoes.deveParar ?? (() => false);
  const agora = opcoes.agora ?? new Date();
  const checkpoints = await destino.lerCheckpoints();
  const candidatas = ENTIDADES.filter((n) => !opcoes.etapas || opcoes.etapas.includes(n));
  const devidas: Array<[NomeEntidade, ModoSync]> = [];
  for (const nome of candidatas) {
    const modo = modoDoCiclo(cfg, nome, checkpoints.get(nome), agora, opcoes);
    if (modo) devidas.push([nome, modo]);
  }
  if (devidas.length === 0) return { status: 'nada_a_fazer', entidades: [] };

  const resumos: ResumoEntidade[] = [];
  let abortar = false;
  try {
    await fonte.abrir();
  } catch (e) {
    const erro = `nao conectou na fonte: ${mensagemDeErro(e)}`;
    log.erro(`[ciclo] ${erro}`);
    await fonte.fechar().catch(() => {});
    for (const [nome, modo] of devidas) {
      const r = { ...resumoVazio(nome, modo, 'erro'), erro };
      resumos.push(r);
      await registrarErro(destino, fonte, log, r, isoLocal(agora));
    }
    return { status: 'falha', entidades: resumos };
  }

  for (const [nome, modo] of devidas) {
    if (abortar || deveParar()) {
      resumos.push(resumoVazio(nome, modo, abortar ? 'pulada' : 'interrompida'));
      continue;
    }
    const r = await sincronizarEntidade(fonte, destino, cfg, log, nome, modo, checkpoints.get(nome), agora, deveParar);
    resumos.push(r);
    if (r.status === 'erro' && fonte.ehErroConexao(r.erro)) {
      log.erro(`[ciclo] conexao com a fonte caiu em ${nome}: demais etapas ficam pro proximo ciclo`);
      await fonte.fechar().catch(() => {});
      abortar = true;
    }
  }

  if (resumos.some((r) => r.modo === 'completa' && r.status === 'ok')) {
    const limite = isoLocal(new Date(agora.getTime() - DIAS_HISTORICO_EXECUCOES * 86_400_000));
    try {
      await destino.limparExecucoesAntigas(limite);
    } catch (e) {
      log.aviso(`[ciclo] nao limpou historico de execucoes: ${mensagemDeErro(e)}`);
    }
  }

  const comErro = resumos.filter((r) => r.status !== 'ok').length;
  const status: ResumoCiclo['status'] = comErro === 0 ? 'ok' : comErro === resumos.length ? 'falha' : 'parcial';
  return { status, entidades: resumos };
}

function resumoVazio(entidade: NomeEntidade, modo: ModoSync, status: ResumoEntidade['status']): ResumoEntidade {
  return { entidade, modo, status, paginas: 0, lidas: 0, gravadas: 0, duracao_ms: 0 };
}

async function registrarErro(destino: Destino, fonte: FonteDados, log: Logger, r: ResumoEntidade, inicio: string): Promise<void> {
  try {
    await destino.marcarErro(r.entidade, inicio, r.erro ?? 'erro');
    await destino.registrarExecucao({
      fonte: r.entidade, modo: r.modo, origem: fonte.nome, iniciado_em: inicio, finalizado_em: isoLocal(),
      registros_lidos: r.lidas, registros_gravados: r.gravadas, duracao_ms: r.duracao_ms, status: r.status, erro: r.erro ?? null,
    });
  } catch (e) {
    log.erro(`[${r.entidade}] nao registrou o erro no destino: ${mensagemDeErro(e)}`);
  }
}

async function sincronizarEntidade(
  fonte: FonteDados,
  destino: Destino,
  cfg: Config,
  log: Logger,
  nome: NomeEntidade,
  modo: ModoSync,
  ck: Checkpoint | undefined,
  agora: Date,
  deveParar: () => boolean,
): Promise<ResumoEntidade> {
  const t0 = Date.now();
  const inicio = isoLocal(agora);
  const r = resumoVazio(nome, modo, 'ok');
  const def = TABELAS[nome];

  let cursor: Cursor = { dt: DT_INICIAL, chave: CHAVE_INICIAL };
  let cursorSalvo: Cursor | null = ck?.ultimo_valor ? { dt: ck.ultimo_valor, chave: ck.ultima_chave ?? CHAVE_INICIAL } : null;
  let dtMin: string | null = null;
  if (modo === 'incremental') {
    dtMin = subtrairMinutos(cursorSalvo!.dt, cfg.margemCheckpointMin);
    cursor = { dt: DT_INICIAL, chave: CHAVE_INICIAL };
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
        const pagina = await fonte.lerPagina({ entidade: nome, modo, apos: cursor, limite: cfg.tamanhoPagina, dtMin });
        if (pagina.length === 0) break;
        r.paginas++;
        r.lidas += pagina.length;

        const linhas = pagina.map((l) => mapearLinha(def, l));
        exigirChavesUnicas(nome, linhas);
        const existentes = await destino.hashes(def.tabela, linhas.map((l) => l.chave));
        const mudaram = linhas.filter((l) => existentes.get(l.chave) !== l.hash);
        const stmts: InStatement[] = mudaram.map((l) => destino.stmtUpsert(def, l, inicio));

        const ultima = pagina[pagina.length - 1];
        const novo: Cursor = { dt: String(ultima.DT_REF), chave: ultima.CHAVE_REF };
        if (compararCursor(novo, cursor) <= 0) throw new Error(`[${nome}] fonte devolveu pagina fora de ordem (cursor nao avancou)`);
        // checkpoint so anda pra frente (a margem rele linhas antigas; a completa recomeca do zero)
        const avancou = !cursorSalvo || compararCursor(novo, cursorSalvo) > 0;
        if (avancou) stmts.push(destino.stmtCheckpointCursor(nome, novo, inicio));

        await destino.gravarLote(stmts);
        if (avancou) cursorSalvo = novo;
        r.gravadas += mudaram.length;
        cursor = novo;
        if (pagina.length < cfg.tamanhoPagina) break;
      }
    } finally {
      await fonte.terminarLeitura().catch(() => {});
    }
    if (r.status === 'ok') await destino.marcarOk(nome, inicio, r.gravadas, modo === 'completa');
  } catch (e) {
    r.status = 'erro';
    r.erro = mensagemDeErro(e);
  }
  r.duracao_ms = Date.now() - t0;

  const texto = `[${nome}] ${modo} ${r.status}: ${r.lidas} lidas, ${r.gravadas} gravadas, ${r.paginas} pagina(s), ${r.duracao_ms} ms`;
  if (r.status === 'erro') {
    log.erro(`${texto} | ${r.erro}`);
    await registrarErro(destino, fonte, log, r, inicio);
  } else {
    // ciclo sem mudanca nao vira linha de historico (economia de escrita no Turso)
    if (r.gravadas > 0 || modo === 'completa' || r.status !== 'ok') {
      log.info(texto);
      try {
        await destino.registrarExecucao({
          fonte: nome, modo, origem: fonte.nome, iniciado_em: inicio, finalizado_em: isoLocal(),
          registros_lidos: r.lidas, registros_gravados: r.gravadas, duracao_ms: r.duracao_ms, status: r.status, erro: null,
        });
      } catch (e) {
        log.erro(`[${nome}] nao registrou execucao no destino: ${mensagemDeErro(e)}`);
      }
    }
  }
  return r;
}

function exigirChavesUnicas(nome: string, linhas: LinhaEspelho[]): void {
  const vistas = new Set<string>();
  for (const l of linhas) {
    if (vistas.has(l.chave)) throw new Error(`[${nome}] chave repetida na pagina: ${l.chave}. Revisar chave em oracle/consultas.ts`);
    vistas.add(l.chave);
  }
}
