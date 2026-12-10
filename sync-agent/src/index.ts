// CLI do agente.
//   npm run migrate           cria/atualiza tabelas espelho no destino
//   npm run sync:once         um ciclo (--forcar ignora intervalo; --completa forca carga completa;
//                             --etapa=estoque,produtos)
//   npm run sync:loop         ciclo a cada SYNC_INTERVALO_SEGUNDOS (SYNC_INTERVALO_ONDA_SEGUNDOS na
//                             janela de onda), so dentro de SYNC_HORARIO
//   npm run sob-demanda      (producao) espera pedido do WMS em sync_pedidos e so entao consulta
//                             o Oracle; sinal de vida em sync_agente. Roda como servico (systemd)
//   npm run status            checkpoints, ultimas execucoes, linhas por tabela
//   npm run testar:conexao    (SYNC_MODE=oracle) conecta e le 1 linha de cada consulta
//   npm run comparar:d860 -- arquivo.csv   confere o espelho contra um CSV da D860
import fs from 'fs';
import { compararD860, decodificarCsv, lerCsvD860, lerEspelhoD860 } from './comparar-d860';
import { ARQUIVO_LOCK, carregarConfig, carregarDotenv, dentroDoHorario, descreverOracle, intervaloDoCicloSeg, type Config } from './config';
import { aplicarMigracoes } from './destino/migracoes';
import { Destino } from './destino/turso';
import { ENTIDADES, TABELAS, type NomeEntidade } from './entidades';
import { FonteMock, carregarDadosMock } from './fonte/mock';
import { FonteOracle } from './fonte/oracle';
import { CHAVE_INICIAL, DT_INICIAL, type FonteDados } from './fonte/tipos';
import { logConsole as log, mensagemDeErro } from './log';
import { INTERVALO_SINAL_MS, atenderPedidos, encerrarPedidosOrfaos, registrarSinal } from './sob-demanda';
import { executarCiclo, modoDoCiclo } from './sync';
import { corrigirEncoding, temEncodingDuplo } from './util/encoding';
import { isoLocal } from './util/datas';
import { adquirirLock } from './util/lock';

export function criarFonte(cfg: Config): FonteDados {
  const ctx = { filial: cfg.filial };
  if (cfg.modo === 'oracle') return new FonteOracle(cfg.oracle!, ctx);
  return new FonteMock(carregarDadosMock(cfg.mock.pasta), ctx, { falharNaPagina: cfg.mock.falharNaPagina });
}

function lerArgs(argv: string[]): { forcar: boolean; completa: boolean; etapas?: NomeEntidade[] } {
  const forcar = argv.includes('--forcar');
  const completa = argv.includes('--completa');
  const arg = argv.find((a) => a.startsWith('--etapa='));
  if (!arg) return { forcar, completa };
  const etapas = arg.slice('--etapa='.length).split(',').map((s) => s.trim()) as NomeEntidade[];
  for (const e of etapas) if (!ENTIDADES.includes(e)) throw new Error(`etapa desconhecida: ${e} (${ENTIDADES.join(', ')})`);
  return { forcar, completa, etapas };
}

function descreverFonte(cfg: Config): string {
  return cfg.modo === 'oracle' ? `oracle ${descreverOracle(cfg.oracle!.connectString)}` : 'mock';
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
  const lock = adquirirLock(ARQUIVO_LOCK);
  const destino = Destino.abrir(cfg);
  const fonte = criarFonte(cfg);
  try {
    await destino.verificarMigracao();
    await destino.verificarOrigem(cfg.modo);
    log.info(`[once] fonte=${descreverFonte(cfg)} destino=${destino.descricao}`);
    const r = await executarCiclo(fonte, destino, cfg, log, args);
    if (r.status === 'nada_a_fazer') log.info('[once] nenhuma etapa devida (use --forcar ou --completa)');
    else log.info(`[once] fim ${r.status}: ${r.entidades.map((e) => `${e.entidade} ${e.modo} ${e.status} (${e.lidas} lidas, ${e.gravadas} gravadas)`).join('; ')}`);
    return r.status === 'ok' || r.status === 'nada_a_fazer' ? 0 : 1;
  } finally {
    await fonte.fechar();
    destino.fechar();
    lock.liberar();
  }
}

async function cmdLoop(cfg: Config): Promise<void> {
  const lock = adquirirLock(ARQUIVO_LOCK);
  const destino = Destino.abrir(cfg);
  await destino.verificarMigracao();
  await destino.verificarOrigem(cfg.modo);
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

  log.info(
    `[loop] fonte=${descreverFonte(cfg)} destino=${destino.descricao} intervalo=${cfg.intervaloSeg}s` +
      ` (onda ${cfg.intervaloOndaSeg}s) horario=${process.env.SYNC_HORARIO ?? '06:00-21:00'}`,
  );
  let foraDoHorario = false;
  while (!parar) {
    if (dentroDoHorario(cfg)) {
      foraDoHorario = false;
      try {
        await executarCiclo(fonte, destino, cfg, log, { deveParar: () => parar });
      } catch (e) {
        // ex.: Turso fora do ar ao ler checkpoints: so loga, proximo ciclo tenta de novo
        log.erro(`[loop] ciclo falhou: ${mensagemDeErro(e)}`);
      }
    } else if (!foraDoHorario) {
      foraDoHorario = true;
      await fonte.fechar(); // nao deixa sessao parada no WinThor fora do expediente
      log.info('[loop] fora do SYNC_HORARIO, aguardando (sem consultar Oracle nem Turso)');
    }
    if (parar) break;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, intervaloDoCicloSeg(cfg) * 1000);
      acordar = () => {
        clearTimeout(t);
        resolve();
      };
    });
    acordar = null;
  }
  await fonte.fechar();
  destino.fechar();
  lock.liberar();
  log.info('[loop] encerrado');
}

async function cmdSobDemanda(cfg: Config): Promise<void> {
  const lock = adquirirLock(ARQUIVO_LOCK);
  const destino = Destino.abrir(cfg);
  await destino.verificarMigracao();
  await destino.verificarOrigem(cfg.modo);
  const temPedidos = await destino.db.execute(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_pedidos'`);
  if (temPedidos.rows.length === 0) throw new Error('tabela sync_pedidos nao existe neste destino: rode "npm run migrate" antes');
  const fonte = criarFonte(cfg);
  let parar = false;
  let acordar: (() => void) | null = null;
  const pedirParada = () => {
    if (parar) process.exit(1);
    parar = true;
    log.aviso('[sob-demanda] parando: termina a busca atual e sai');
    acordar?.();
  };
  process.on('SIGINT', pedirParada);
  process.on('SIGTERM', pedirParada); // systemctl stop

  const partida = new Date();
  const orfaos = await encerrarPedidosOrfaos(destino, partida);
  if (orfaos) log.aviso(`[sob-demanda] ${orfaos} pedido(s) que estavam executando marcados como erro (agente reiniciou)`);
  await registrarSinal(destino, partida, isoLocal(partida));
  let ultimoSinal = partida.getTime();
  log.info(`[sob-demanda] fonte=${descreverFonte(cfg)} destino=${destino.descricao} olhando pedidos a cada ${cfg.intervaloPedidosSeg}s`);

  let ultimoErro = '';
  while (!parar) {
    try {
      const agora = new Date();
      if (agora.getTime() - ultimoSinal >= INTERVALO_SINAL_MS) {
        await registrarSinal(destino, agora);
        ultimoSinal = agora.getTime();
      }
      await atenderPedidos(fonte, destino, cfg, log, agora, () => parar);
      if (ultimoErro) log.info('[sob-demanda] destino voltou');
      ultimoErro = '';
    } catch (e) {
      // ex.: Turso fora do ar: loga so quando a mensagem muda, tenta de novo no proximo giro
      const msg = mensagemDeErro(e);
      if (msg !== ultimoErro) log.erro(`[sob-demanda] ${msg}`);
      ultimoErro = msg;
    }
    if (parar) break;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, cfg.intervaloPedidosSeg * 1000);
      acordar = () => {
        clearTimeout(t);
        resolve();
      };
    });
    acordar = null;
  }
  await fonte.fechar();
  destino.fechar();
  lock.liberar();
  log.info('[sob-demanda] encerrado');
}

async function cmdStatus(cfg: Config): Promise<void> {
  const destino = Destino.abrir(cfg);
  try {
    await destino.verificarMigracao();
    console.log(`Destino: ${destino.descricao}\n\nCheckpoints:`);
    const cks = await destino.lerCheckpoints();
    for (const nome of ENTIDADES) {
      const ck = cks.get(nome);
      const proximo = modoDoCiclo(cfg, nome, ck, new Date()) ?? 'aguardando intervalo';
      console.log(
        `  ${nome.padEnd(9)} status=${ck?.status ?? '-'} proximo=${proximo}` +
          ` ultima_ok=${ck?.ultima_execucao_ok ?? '-'} ultima_completa=${ck?.ultima_completa ?? '-'}` +
          (ck?.ultimo_valor ? `\n            checkpoint=${ck.ultimo_valor} / ${ck.ultima_chave}` : '') +
          (ck?.ultimo_erro ? `\n            ULTIMO ERRO (${ck.ultima_tentativa}): ${ck.ultimo_erro}` : ''),
      );
    }
    console.log('\nLinhas no espelho:');
    for (const def of Object.values(TABELAS)) {
      const rs = await destino.db.execute(`SELECT COUNT(*) AS n FROM ${def.tabela}`);
      console.log(`  ${def.tabela.padEnd(18)} ${rs.rows[0].n}`);
    }
    console.log('\nUltimas execucoes (so as que gravaram, completas e erros):');
    const ex = await destino.db.execute(
      `SELECT fonte, modo, iniciado_em, registros_lidos, registros_gravados, duracao_ms, status, erro FROM sync_execucoes ORDER BY id DESC LIMIT 10`,
    );
    for (const r of ex.rows) {
      console.log(
        `  ${r.iniciado_em} ${String(r.fonte).padEnd(9)} ${String(r.modo).padEnd(11)} ${r.status}` +
          ` lidas=${r.registros_lidos} gravadas=${r.registros_gravados} ${r.duracao_ms}ms${r.erro ? ` | ${r.erro}` : ''}`,
      );
    }
  } finally {
    destino.fechar();
  }
}

// Confere as consultas no banco real: le 1 linha de cada etapa (completa e incremental) e
// mostra o erro exato (ex.: ORA-00904 invalid identifier = coluna com nome errado). Mostra
// tambem amostras de texto acentuado (pendencia 6: encoding pelo driver). Nao grava nada.
async function cmdTestarConexao(cfg: Config): Promise<number> {
  if (cfg.modo !== 'oracle') {
    log.aviso('testar-conexao so faz sentido com SYNC_MODE=oracle');
    return 1;
  }
  const fonte = new FonteOracle(cfg.oracle!, { filial: cfg.filial });
  let falhas = 0;
  const ontem = new Date(Date.now() - 86_400_000).toISOString().slice(0, 19).replace('T', ' ');
  try {
    await fonte.abrir();
    log.info(`[conexao] ok: ${JSON.stringify(await fonte.diagnostico())}`);
    for (const nome of ENTIDADES) {
      for (const modo of ['completa', 'incremental'] as const) {
        try {
          await fonte.iniciarLeitura(nome);
          const linhas = await fonte.lerPagina({
            entidade: nome,
            modo,
            apos: { dt: DT_INICIAL, chave: CHAVE_INICIAL },
            limite: 1,
            dtMin: modo === 'incremental' ? ontem : null,
          });
          log.info(`[${nome}/${modo}] ok: ${linhas.length ? JSON.stringify(linhas[0]) : '(nenhuma linha no filtro)'}`);
        } catch (e) {
          falhas++;
          log.erro(`[${nome}/${modo}] ${mensagemDeErro(e)}`);
        } finally {
          await fonte.terminarLeitura().catch(() => {});
        }
      }
    }
    try {
      const amostras = await fonte.amostrasDeAcento();
      if (amostras.length === 0) log.info('[encoding] nenhuma amostra com acento encontrada');
      for (const a of amostras) {
        log.info(
          `[encoding] ${a.origem}: "${a.texto}"` +
            (temEncodingDuplo(a.texto) ? ` -> ENCODING DUPLO, corrigido: "${corrigirEncoding(a.texto)}"` : ' (ok, sem correcao)'),
        );
      }
    } catch (e) {
      log.aviso(`[encoding] amostra falhou (nao bloqueia): ${mensagemDeErro(e)}`);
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

async function cmdCompararD860(cfg: Config, argv: string[]): Promise<number> {
  const arquivo = argv.find((a) => !a.startsWith('--'));
  if (!arquivo) {
    log.erro('uso: npm run comparar:d860 -- caminho/arquivo.csv');
    return 1;
  }
  const { linhas: csv, invalidas } = lerCsvD860(decodificarCsv(fs.readFileSync(arquivo)));
  const destino = Destino.abrir(cfg);
  try {
    await destino.verificarMigracao();
    const espelho = await lerEspelhoD860(destino.db, cfg.filial);
    const horaEspelho = (await destino.db.execute(`SELECT MAX(sincronizado_em) AS h FROM winthor_estoque`)).rows[0]?.h ?? '-';
    const r = compararD860(csv, espelho);
    console.log(`Destino: ${destino.descricao} (estoque sincronizado ate ${horaEspelho})`);
    console.log(`CSV: ${r.produtos_csv} produtos | espelho: ${r.produtos_espelho} produtos | iguais: ${r.iguais}`);
    console.log(`So no CSV: ${r.so_no_csv.length}${r.so_no_csv.length ? ` (${r.so_no_csv.slice(0, 20).join(', ')})` : ''}`);
    console.log(`So no espelho: ${r.so_no_espelho} (normal se o CSV foi filtrado por produto/fornecedor)`);
    if (invalidas.length) console.log(`Linhas invalidas no CSV: ${invalidas.length} (ex.: linha ${invalidas[0].linha}: ${invalidas[0].conteudo})`);
    const porCampo = new Map<string, number>();
    for (const d of r.diferencas) porCampo.set(d.campo, (porCampo.get(d.campo) ?? 0) + 1);
    console.log(`Diferencas: ${r.diferencas.length}${porCampo.size ? ` (${[...porCampo].map(([c, n]) => `${c}: ${n}`).join(', ')})` : ''}`);
    for (const d of r.diferencas.slice(0, 50)) {
      console.log(`  ${d.codigo.padStart(6)} ${String(d.campo).padEnd(13)} D860=${JSON.stringify(d.d860)} espelho=${JSON.stringify(d.espelho)}`);
    }
    if (r.diferencas.length > 50) console.log(`  ... mais ${r.diferencas.length - 50}`);
    if (porCampo.has('saldo')) console.log('Saldo diferente pode ser so tempo: exporte a D860 e rode "npm run sync:once" logo em seguida.');
    return r.diferencas.length === 0 && r.so_no_csv.length === 0 && invalidas.length === 0 ? 0 : 1;
  } finally {
    destino.fechar();
  }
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
    case 'sob-demanda':
      return cmdSobDemanda(cfg);
    case 'status':
      return cmdStatus(cfg);
    case 'testar-conexao':
      process.exitCode = await cmdTestarConexao(cfg);
      return;
    case 'comparar-d860':
      process.exitCode = await cmdCompararD860(cfg, resto);
      return;
    default:
      console.log('uso: tsx src/index.ts <migrate | once [--forcar] [--completa] [--etapa=a,b] | loop | sob-demanda | status | testar-conexao | comparar-d860 arquivo.csv>');
      process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((e) => {
    log.erro(mensagemDeErro(e));
    process.exitCode = 1;
  });
}
