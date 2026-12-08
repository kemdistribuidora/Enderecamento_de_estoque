// CLI do agente.
//   npm run migrate           cria/atualiza tabelas espelho no destino
//   npm run sync:once         um ciclo (--forcar ignora intervalos; --entidade=estoque,pedidos)
//   npm run sync:loop         ciclos a cada SYNC_INTERVALO_MIN, so dentro de SYNC_HORARIO
//   npm run status            checkpoints, ultimas execucoes, linhas por tabela
//   npm run testar:conexao    (fonte oracle) conecta e le 1 linha de cada consulta
import { carregarConfig, carregarDotenv, dentroDoHorario, type Config } from './config';
import { aplicarMigracoes } from './destino/migracoes';
import { Destino } from './destino/turso';
import { ENTIDADES, TABELAS, modoDaEntidade, type NomeEntidade } from './entidades';
import { FonteMock, carregarDadosMock } from './fonte/mock';
import { FonteOracle } from './fonte/oracle';
import { CHAVE_INICIAL, DT_INICIAL, type FonteDados } from './fonte/tipos';
import { logConsole as log, mensagemDeErro } from './log';
import type { ContextoConsulta } from './oracle/consultas';
import { executarCiclo } from './sync';

function contexto(cfg: Config): ContextoConsulta {
  return {
    filial: cfg.filial,
    pedidosDias: cfg.pedidosDias,
    pedidosAbertosDiasMax: cfg.pedidosAbertosDiasMax,
    cargasDias: cfg.cargasDias,
    cargasAbertasDiasMax: cfg.cargasAbertasDiasMax,
    hoje: cfg.mock.hoje,
  };
}

export function criarFonte(cfg: Config): FonteDados {
  if (cfg.fonte === 'oracle') return new FonteOracle(cfg.oracle!, contexto(cfg));
  return new FonteMock(carregarDadosMock(cfg.mock.pasta), contexto(cfg), cfg.mock.falharNaPagina);
}

function lerArgs(argv: string[]): { forcar: boolean; entidades?: NomeEntidade[] } {
  const forcar = argv.includes('--forcar');
  const arg = argv.find((a) => a.startsWith('--entidade='));
  if (!arg) return { forcar };
  const entidades = arg.slice('--entidade='.length).split(',').map((s) => s.trim()) as NomeEntidade[];
  for (const e of entidades) if (!ENTIDADES.includes(e)) throw new Error(`entidade desconhecida: ${e} (${ENTIDADES.join(', ')})`);
  return { forcar, entidades };
}

async function cmdMigrate(cfg: Config): Promise<void> {
  const destino = Destino.abrir(cfg);
  try {
    log.info(`[migrate] destino ${destino.descricao}`);
    await aplicarMigracoes(destino, log);
  } finally {
    destino.fechar();
  }
}

async function cmdOnce(cfg: Config, argv: string[]): Promise<number> {
  const args = lerArgs(argv);
  const destino = Destino.abrir(cfg);
  try {
    await destino.verificarMigracao();
    const r = await executarCiclo(criarFonte(cfg), destino, cfg, log, args);
    return r.status === 'ok' || r.status === 'nada_a_fazer' ? 0 : 1;
  } finally {
    destino.fechar();
  }
}

async function cmdLoop(cfg: Config): Promise<void> {
  const destino = Destino.abrir(cfg);
  await destino.verificarMigracao();
  const fonte = criarFonte(cfg);
  let parar = false;
  let acordar: (() => void) | null = null;
  const pedirParada = () => {
    if (parar) process.exit(1); // segundo Ctrl+C: sai na hora
    parar = true;
    log.aviso('[loop] parando: termina a pagina atual e sai (Ctrl+C de novo forca)');
    acordar?.();
  };
  process.on('SIGINT', pedirParada);
  process.on('SIGTERM', pedirParada);

  log.info(`[loop] fonte=${cfg.fonte} destino=${destino.descricao} intervalo=${cfg.intervaloCicloMin} min horario=${process.env.SYNC_HORARIO ?? '06:00-20:00'}`);
  let avisouForaDoHorario = false;
  while (!parar) {
    if (dentroDoHorario(cfg)) {
      avisouForaDoHorario = false;
      try {
        await executarCiclo(fonte, destino, cfg, log, { deveParar: () => parar });
      } catch (e) {
        // ex.: Turso fora do ar ao ler checkpoints: so loga, proximo ciclo tenta de novo
        log.erro(`[loop] ciclo falhou: ${mensagemDeErro(e)}`);
      }
    } else if (!avisouForaDoHorario) {
      log.info('[loop] fora do SYNC_HORARIO, aguardando (sem consultar Oracle nem Turso)');
      avisouForaDoHorario = true;
    }
    if (parar) break;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, cfg.intervaloCicloMin * 60_000);
      acordar = () => {
        clearTimeout(t);
        resolve();
      };
    });
    acordar = null;
  }
  destino.fechar();
  log.info('[loop] encerrado');
}

async function cmdStatus(cfg: Config): Promise<void> {
  const destino = Destino.abrir(cfg);
  try {
    await destino.verificarMigracao();
    console.log(`Destino: ${destino.descricao}\n\nCheckpoints:`);
    const cks = await destino.lerCheckpoints();
    for (const nome of ENTIDADES) {
      const ck = cks.get(nome);
      console.log(
        `  ${nome.padEnd(11)} modo=${modoDaEntidade(nome, cfg.produtosModo).padEnd(11)} intervalo=${cfg.intervalosEntidadeMin[nome]}min` +
          ` ultima_ok=${ck?.ultima_execucao_ok ?? '-'}` +
          (ck?.dt_ref ? ` cursor=${ck.dt_ref} / ${ck.chave_ref}` : '') +
          (ck?.ultimo_erro ? `\n              ULTIMO ERRO (${ck.ultima_tentativa}): ${ck.ultimo_erro}` : ''),
      );
    }
    console.log('\nLinhas no espelho:');
    for (const def of Object.values(TABELAS)) {
      const rs = await destino.db.execute(`SELECT COUNT(*) AS n FROM ${def.tabela}`);
      console.log(`  ${def.tabela.padEnd(24)} ${rs.rows[0].n}`);
    }
    console.log('\nUltimas execucoes:');
    const ex = await destino.db.execute(`SELECT iniciado_em, terminado_em, fonte, status, erro FROM sync_execucoes ORDER BY id DESC LIMIT 5`);
    for (const r of ex.rows) console.log(`  ${r.iniciado_em} -> ${r.terminado_em} ${r.fonte} ${r.status}${r.erro ? ` | ${r.erro}` : ''}`);
  } finally {
    destino.fechar();
  }
}

// Valida as hipoteses de coluna: le 1 linha de cada consulta e mostra o erro exato
// (ex.: ORA-00904 invalid identifier = coluna com nome errado). Nao grava nada em lugar nenhum.
async function cmdTestarConexao(cfg: Config): Promise<number> {
  if (cfg.fonte !== 'oracle') {
    log.aviso('testar-conexao so faz sentido com SYNC_FONTE=oracle');
    return 1;
  }
  const fonte = new FonteOracle(cfg.oracle!, contexto(cfg));
  let falhas = 0;
  try {
    await fonte.abrir();
    log.info(`[conexao] ok: ${JSON.stringify(await fonte.diagnostico())}`);
    let numped: string | null = null;
    for (const nome of ENTIDADES) {
      try {
        await fonte.iniciarLeitura(nome);
        const modo = modoDaEntidade(nome, cfg.produtosModo);
        const linhas = await fonte.lerPagina({
          entidade: nome,
          modo,
          apos: { dt: modo === 'incremental' ? DT_INICIAL : '', chave: CHAVE_INICIAL },
          limite: 1,
          cargaInicial: true,
        });
        if (nome === 'pedidos' && linhas[0]) numped = String(linhas[0].NUMPED);
        log.info(`[${nome}] ok: ${linhas.length ? JSON.stringify(linhas[0]) : '(nenhuma linha no filtro)'}`);
      } catch (e) {
        falhas++;
        log.erro(`[${nome}] ${mensagemDeErro(e)}`);
      } finally {
        await fonte.terminarLeitura().catch(() => {});
      }
    }
    if (numped) {
      try {
        const itens = await fonte.lerItensPedidos([numped]);
        log.info(`[pedidos_itens] ok: ${itens.length} itens no pedido ${numped}`);
      } catch (e) {
        falhas++;
        log.erro(`[pedidos_itens] ${mensagemDeErro(e)}`);
      }
    }
  } catch (e) {
    log.erro(`[conexao] ${mensagemDeErro(e)}`);
    return 1;
  } finally {
    await fonte.fechar();
  }
  log.info(falhas === 0 ? '[conexao] todas as consultas ok' : `[conexao] ${falhas} consulta(s) com erro: ajustar src/oracle/consultas.ts`);
  return falhas === 0 ? 0 : 1;
}

async function main(): Promise<void> {
  carregarDotenv();
  const [comando, ...resto] = process.argv.slice(2);
  const cfg = carregarConfig();
  switch (comando) {
    case 'migrate':
      return cmdMigrate(cfg);
    case 'once':
      process.exitCode = await cmdOnce(cfg, resto);
      return;
    case 'loop':
      return cmdLoop(cfg);
    case 'status':
      return cmdStatus(cfg);
    case 'testar-conexao':
      process.exitCode = await cmdTestarConexao(cfg);
      return;
    default:
      console.log('uso: tsx src/index.ts <migrate | once [--forcar] [--entidade=a,b] | loop | status | testar-conexao>');
      process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((e) => {
    log.erro(mensagemDeErro(e));
    process.exitCode = 1;
  });
}
