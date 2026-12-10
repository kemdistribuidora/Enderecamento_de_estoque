// Teste da reconciliacao saldo Winthor x estoque fisico. Roda SEMPRE num banco SQLite
// temporario proprio (sobrescreve TURSO_DATABASE_URL antes de carregar o client), entao
// nunca toca data.sqlite nem o Turso de producao.
// Uso: npm run test:reconciliacao
import fs from 'fs';
import os from 'os';
import path from 'path';

const arquivoDb = path.join(os.tmpdir(), `teste-reconciliacao-${Date.now()}.sqlite`);
process.env.TURSO_DATABASE_URL = `file:${arquivoDb}`;
delete process.env.TURSO_AUTH_TOKEN;
// comeca com a integracao WinThor desligada (como em producao hoje); liga no bloco do espelho
process.env.WINTHOR_INTEGRACAO_ATIVA = 'false';

let falhas = 0;
function verificar(condicao: boolean, descricao: string) {
  if (condicao) console.log(`  ok   ${descricao}`);
  else {
    falhas++;
    console.error(`  FALHA ${descricao}`);
  }
}

async function main() {
  const { db, initSchema } = await import('../db/client');
  const svc = await import('../services/importacao-winthor.service');
  const { arredondarQtd } = await import('../utils/quantidade');
  await initSchema();

  const saldoDe = async (codigo: string) => {
    const rs = await db.execute({
      sql: `SELECT ROUND(SUM(s.saldo), 6) as total, COUNT(*) as n FROM estoque_erp_saldo s JOIN produtos p ON p.id = s.produto_id WHERE p.codigo = ?`,
      args: [codigo],
    });
    const r = rs.rows[0] as any;
    return Number(r.n) === 0 ? null : Number(r.total);
  };
  const ocupar = async (codigo: string, endereco: string, quantidade: number, validade: string) => {
    await db.execute({
      sql: `INSERT INTO estoque_posicoes (produto_id, endereco_id, quantidade, validade, criado_em)
            VALUES ((SELECT id FROM produtos WHERE codigo = ?), (SELECT id FROM enderecos WHERE codigo = ?), ?, ?, ?)`,
      args: [codigo, endereco, quantidade, validade, new Date().toISOString()],
    });
  };
  const item = (previa: any, codigo: string) => previa.itens.find((i: any) => i.codigo === codigo);
  const regraCentral = (previa: any) =>
    previa.itens.every((i: any) => arredondarQtd(i.posicionado + i.nao_posicionado - i.sobra) === i.saldo_novo);

  console.log('arredondamento');
  verificar(arredondarQtd(10.3 - 0.1) === 10.2, '10.3 - 0.1 = 10.2');
  verificar(arredondarQtd(0.3 - 0.1 - 0.2) === 0, '0.3 - 0.1 - 0.2 = 0');
  verificar(Object.is(arredondarQtd(-0.0000001), 0), '-0.0000001 vira 0 (sem -0)');
  verificar(arredondarQtd(0.10009) === 0.10009, 'mantem 5 casas do Winthor (.10009)');

  console.log('formato Oracle: decimal sem zero antes do ponto (linhas reais do D860)');
  const oracle = svc.parsearArquivoWinthor(
    [
      '1974;QUEIJO PARMESÃO EM CUNHAS KG;1974;.5;1;1974;1',
      '1975;QUEIJO PRATO (LANCHE) PÇ 2,5KG;;2.5;1;1975;0',
      '2005;QUEIJO MUSS. FATIADO LATSUL 2 KG;2005;2;1;2005;.10009',
      '2072;FILE PEITO FRANGO SEARA KG;7894904986446;16;1;2072;-.24',
      '895;COXA C/ SOBRE DE FRANGO CANCAO KG;895;18;1;895;-.07991',
      'X1;QT CX NEGATIVA;1;-.5;1;X1;1',
      'X2;SALDO SO PONTO;1;1;1;X2;.',
    ].join('\n')
  );
  const porCodigo = new Map(oracle.produtos.map((p) => [p.codigo, p]));
  verificar(oracle.produtos.length === 5, '5 linhas reais aceitas');
  verificar(porCodigo.get('1974')?.qt_por_cx === 0.5 && porCodigo.get('1975')?.qt_por_cx === 2.5, 'qt_por_cx fracionado .5 e 2.5');
  verificar(porCodigo.get('2005')?.saldo === 0.10009, 'saldo .10009');
  verificar(porCodigo.get('2072')?.saldo === -0.24 && porCodigo.get('895')?.saldo === -0.07991, 'saldo negativo -.24 e -.07991');
  verificar(oracle.avisos.filter((a) => a.includes('negativo')).length === 2, 'aviso pros 2 saldos negativos');
  verificar(oracle.bloqueadas.length === 2, 'qt_por_cx negativo e saldo "." sozinho continuam bloqueados');

  console.log('import 1: carga inicial (arquivo no formato real do D860)');
  const arquivo1 = [
    'A;PRODUTO A;7890000000011;10;1;A;100',
    'B;SOBRECOXA KG;17896295389230;18;1;B;1684.089',
    'C;PRODUTO C SEM SALDO;333;;;;',
    'D;PRODUTO D;444;6;1;D;50',
    'K;PRODUTO K;555;1;1;K;20',
    'L;PRODUTO L;556;1;1;L;30',
    'M;PRODUTO M;557;1;1;M;8',
    'N;PRODUTO N;558;1;1;N;4',
    'O;PRODUTO O KG;559;18;1;O;683.589',
  ].join('\r\n');
  const previa1 = await svc.previaImportacao(arquivo1);
  verificar(previa1.totais.novo === 9 && previa1.totais.produtos_novos === 9, '9 produtos novos');
  verificar((await saldoDe('A')) === null, 'previa nao grava nada');
  await svc.confirmarImportacao(arquivo1, 'arquivo1.csv');
  verificar((await saldoDe('A')) === 100, 'A saldo 100');
  verificar((await saldoDe('B')) === 1684.089, 'B saldo fracionado 1684.089 exato');
  verificar((await saldoDe('C')) === 0, 'C sem saldo no Winthor grava 0 (nao some da reconciliacao)');

  // posiciona: A parcial, B inteiro em 2 pallets fracionados, D inteiro, C posicionado sem saldo, K parcial
  await ocupar('A', 'ESP-01', 60, '2027-01-01');
  await ocupar('B', 'ESP-02', 1000.5, '2027-01-01');
  await ocupar('B', 'ESP-03', 683.589, '2027-02-01');
  await ocupar('D', 'ESP-04', 30, '2026-10-01');
  await ocupar('D', 'ESP-05', 20, '2027-03-01');
  await ocupar('C', 'ESP-06', 5, '2027-01-01');
  await ocupar('K', 'ESP-07', 10, '2027-01-01');
  await ocupar('L', 'ESP-08', 30, '2027-01-01');
  await ocupar('M', 'ESP-09', 8, '2027-01-01');
  await ocupar('N', 'ESP-10', 4, '2027-01-01');
  await ocupar('O', 'ESP-11', 683.589, '2027-01-01');
  const posicaoDe = async (codigo: string) => {
    const rs = await db.execute({
      sql: `SELECT e.codigo, ep.quantidade FROM estoque_posicoes ep JOIN produtos p ON p.id = ep.produto_id JOIN enderecos e ON e.id = ep.endereco_id WHERE p.codigo = ? ORDER BY e.codigo`,
      args: [codigo],
    });
    return (rs.rows as any[]).map((r) => `${r.codigo}=${Number(r.quantidade)}`).join(',');
  };

  console.log('import 2: arquivo parcial com todos os casos');
  const arquivo2 = [
    'A;PRODUTO A;7890000000011;10;1;A;130', // entrou +30
    'B;SOBRECOXA KG;17896295389230;18;1;B;1684.089', // sem mudanca, soma fracionada tem que bater
    'D;PRODUTO D;444;6;1;D;40', // Winthor caiu 10, nao posicionado 0 -> sobra 10
    'E;PRODUTO E NOVO;666;;1;E;7', // novo
    'F;PRODUTO F;777;;1;F;5',
    'F;PRODUTO F;777;;1;F;5', // repetido igual -> 1 vez + aviso
    'G;PRODUTO G;888;;1;G;5',
    'G;PRODUTO G;888;;1;G;6', // repetido diferente -> bloqueia as 2
    'H;PRODUTO H;999;;1;H;1,5', // virgula -> bloqueia
    'I;PRODUTO I;111;;1;I', // 6 campos -> bloqueia
    'J;PRODUTO J;222;;1;X;3', // coluna 6 diferente -> bloqueia
    'K;PRODUTO K;555;1;1;K;15', // saiu 5, absorvido pelo nao posicionado (10 -> 5)
    'L;PRODUTO L;556;1;1;L;25', // sobra 5 numa posicao so -> baixa automatica (posicao fica 25)
    'M;PRODUTO M;557;1;1;M;0', // sobra 8 numa posicao so, saldo 0 -> baixa automatica libera a posicao
    'N;PRODUTO N;558;1;1;N;-1', // saldo negativo -> sobra 5 so alerta, nunca baixa automatico
    'O;PRODUTO O KG;559;18;1;O;600.1', // fracionado: sobra 83.489 numa posicao so -> posicao fica 600.1
    '', // linha vazia ignorada
    // C fora do arquivo: nao pode ser tocado
  ].join('\n');
  const previa2 = await svc.previaImportacao(arquivo2);
  verificar(regraCentral(previa2), 'posicionado + nao_posicionado - sobra = arquivo, pra todo item');
  const a = item(previa2, 'A');
  verificar(a.status === 'entrou' && a.delta === 30 && a.nao_posicionado_antes === 40 && a.nao_posicionado === 70, 'A entrou +30, nao posicionado 40 -> 70');
  const b = item(previa2, 'B');
  verificar(b.status === 'sem_mudanca' && b.posicionado === 1684.089 && b.nao_posicionado === 0 && b.sobra === 0, 'B fracionado bate exato, sem sobra falsa');
  const d = item(previa2, 'D');
  verificar(d.status === 'sobra' && d.sobra === 10 && d.nao_posicionado === 0, 'D sobra 10 (saiu no Winthor, posicao nao retirada)');
  verificar(d.posicoes.length === 2 && d.posicoes[0].endereco_codigo === 'ESP-04', 'D lista posicoes com validade mais antiga primeiro');
  verificar(!d.baixa_automatica, 'D em 2 posicoes: sem baixa automatica (so alerta)');
  const l = item(previa2, 'L');
  verificar(l.status === 'sobra' && l.sobra === 5 && l.baixa_automatica, 'L sobra 5 numa posicao so: baixa automatica');
  verificar(item(previa2, 'M').sobra === 8 && item(previa2, 'M').baixa_automatica, 'M sobra 8 com saldo 0: baixa automatica');
  verificar(item(previa2, 'N').status === 'sobra' && !item(previa2, 'N').baixa_automatica, 'N saldo negativo: sem baixa automatica');
  verificar(previa2.totais.sobra === 5 && previa2.totais.sobra_automatica === 3, '5 sobras, 3 automaticas');
  verificar((await posicaoDe('L')) === 'ESP-08=30', 'previa nao baixa posicao');
  const k = item(previa2, 'K');
  verificar(k.status === 'saiu' && k.delta === -5 && k.nao_posicionado_antes === 10 && k.nao_posicionado === 5 && k.sobra === 0, 'K saiu 5, reduz nao posicionado 10 -> 5');
  verificar(item(previa2, 'E').status === 'novo' && item(previa2, 'E').produto_novo, 'E produto novo');
  verificar(previa2.itens.filter((i: any) => i.codigo === 'F').length === 1 && previa2.avisos.some((x) => x.includes('F')), 'F repetido igual conta 1 vez com aviso');
  verificar(!item(previa2, 'G') && previa2.bloqueadas.filter((x) => x.conteudo.startsWith('G;')).length === 2, 'G repetido com saldo diferente: as 2 linhas bloqueadas');
  verificar(previa2.bloqueadas.some((x) => x.conteudo.startsWith('H;') && x.motivo.includes('saldo invalido')), 'H saldo com virgula bloqueado');
  verificar(previa2.bloqueadas.some((x) => x.conteudo.startsWith('I;')), 'I com 6 campos bloqueado');
  verificar(previa2.bloqueadas.some((x) => x.conteudo.startsWith('J;')), 'J coluna 6 diferente bloqueado');
  verificar(!item(previa2, 'C'), 'C fora do arquivo nao aparece');
  verificar(previa2.totais.produtos_fora_arquivo === 1, '1 produto cadastrado fora do arquivo (C)');
  verificar(previa2.totais.linhas_lidas === 16, '16 linhas lidas (vazia nao conta)');

  console.log('atomicidade: falha no meio nao grava nada');
  await db.execute(`ALTER TABLE importacoes_saldo_itens RENAME TO itens_tmp`);
  let falhou = false;
  try {
    await svc.confirmarImportacao(arquivo2, 'arquivo2.csv');
  } catch {
    falhou = true;
  }
  await db.execute(`ALTER TABLE itens_tmp RENAME TO importacoes_saldo_itens`);
  verificar(falhou, 'confirmacao falhou');
  verificar((await saldoDe('A')) === 100 && (await saldoDe('E')) === null, 'nenhum saldo/produto gravado pela confirmacao que falhou');
  verificar((await posicaoDe('L')) === 'ESP-08=30' && (await posicaoDe('M')) === 'ESP-09=8', 'nenhuma baixa automatica pela confirmacao que falhou');

  console.log('import 2 confirmado');
  const { importacao_id } = await svc.confirmarImportacao(arquivo2, 'arquivo2.csv');
  verificar((await saldoDe('A')) === 130, 'A saldo 130');
  verificar((await saldoDe('D')) === 40, 'D saldo 40');
  verificar((await saldoDe('K')) === 15, 'K saldo 15');
  verificar((await saldoDe('E')) === 7, 'E cadastrado com saldo 7');
  verificar((await saldoDe('C')) === 0, 'C intocado (continua 0)');
  verificar((await saldoDe('G')) === null && (await saldoDe('H')) === null, 'bloqueados nao gravados');
  const posD = await db.execute(`SELECT COUNT(*) as n FROM estoque_posicoes ep JOIN produtos p ON p.id = ep.produto_id WHERE p.codigo = 'D'`);
  verificar(Number((posD.rows[0] as any).n) === 2, 'sobra em 2+ posicoes nao mexe nas posicoes (so alerta)');
  verificar((await posicaoDe('L')) === 'ESP-08=25', 'L baixa automatica: posicao 30 -> 25');
  verificar((await posicaoDe('M')) === '', 'M baixa automatica: posicao liberada (saldo 0)');
  verificar((await posicaoDe('N')) === 'ESP-10=4', 'N saldo negativo: posicao intocada');
  verificar((await posicaoDe('O')) === 'ESP-11=600.1', 'O fracionado: posicao 683.589 -> 600.1');
  const movsAuto = await db.execute(`
    SELECT p.codigo, m.quantidade, m.status FROM movimentacoes m JOIN produtos p ON p.id = m.produto_id
    WHERE m.tipo = 'saida' ORDER BY p.codigo`);
  verificar(
    (movsAuto.rows as any[]).map((r) => `${r.codigo}:${Number(r.quantidade)}:${r.status}`).join(',') === 'L:5:confirmada,M:8:confirmada,O:83.489:confirmada',
    'saida confirmada gravada so pra L (5), M (8) e O (83.489)'
  );

  const historico = await svc.listarImportacoes();
  verificar(historico.length === 2 && historico[0].id === importacao_id, '2 imports no historico (o que falhou nao entrou)');
  verificar(historico[0].sobra === 5 && historico[0].sobra_automatica === 3 && historico[0].entrou === 1 && historico[0].saiu === 1 && historico[0].novo === 2, 'totais do historico');
  const itensHist = await svc.itensImportacao(importacao_id);
  verificar(itensHist.length === previa2.itens.length && itensHist[0].status === 'sobra', 'itens do historico, sobra primeiro');
  verificar(
    itensHist.filter((i) => i.baixa_automatica).map((i) => i.codigo).sort().join(',') === 'L,M,O',
    'historico marca baixa automatica em L e M'
  );

  console.log('import 3: mesmo arquivo de novo = nada muda');
  const previa3 = await svc.previaImportacao(arquivo2);
  verificar(item(previa3, 'A').status === 'sem_mudanca' && item(previa3, 'K').status === 'sem_mudanca', 'reimportar e idempotente');
  verificar(item(previa3, 'D').status === 'sobra', 'sobra continua ate alguem baixar a posicao');
  verificar(item(previa3, 'L').status === 'sem_mudanca' && item(previa3, 'M').status === 'sem_mudanca', 'L e M sem sobra depois da baixa automatica');

  // -------------------------------------------------------------------------------------------
  console.log('integracao WinThor desligada: nada muda');
  const cfgSvc = await import('../services/config-winthor.service');
  const espelhoSvc = await import('../services/winthor-espelho.service');
  const horario = await import('../utils/horario');
  const tabelaExiste = async (nome: string) =>
    (await db.execute({ sql: `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`, args: [nome] })).rows.length > 0;
  verificar((await cfgSvc.motivoSemBaixaAutomatica(new Date('2026-12-10T18:00:00-03:00'))) === null, 'flag desligada: baixa automatica normal mesmo as 18:00');
  verificar(!(await tabelaExiste('config_integracao_winthor')), 'flag desligada: tabela de config nao e criada');
  verificar(previa3.baixa_automatica_suspensa === null, 'previa do CSV sem suspensao com flag desligada');

  console.log('horario de Brasilia (servidor em UTC)');
  const utc2130 = new Date('2026-12-10T21:30:00Z'); // 18:30 em Brasilia
  verificar(horario.horaBrasilia(utc2130) === '18:30' && horario.diaBrasilia(utc2130) === '2026-12-10', '21:30 UTC = 18:30 Brasilia');
  verificar(horario.diaBrasilia(new Date('2026-12-11T02:00:00Z')) === '2026-12-10', '02:00 UTC ainda e o dia anterior em Brasilia');
  const naJanela = (h: string) => horario.dentroDaJanela('17:30', '07:00', new Date(`2026-12-10T${h}:00-03:00`));
  verificar(naJanela('17:30') && naJanela('23:59') && naJanela('00:00') && naJanela('06:59'), 'janela 17:30-07:00 atravessa meia-noite');
  verificar(!naJanela('07:00') && !naJanela('12:00') && !naJanela('17:29'), 'fora da janela de dia');
  verificar(horario.dentroDaJanela('08:00', '12:00', new Date('2026-12-10T09:00:00-03:00')), 'janela no mesmo dia');

  console.log('integracao ligada: config');
  process.env.WINTHOR_INTEGRACAO_ATIVA = 'true';
  const cfg0 = await cfgSvc.lerConfigWinthor();
  verificar(cfg0.sem_baixa_inicio === '17:30' && cfg0.sem_baixa_fim === '07:00', 'padrao: janela 17:30-07:00');
  let erroCfg = '';
  try {
    await cfgSvc.salvarConfigWinthor({ sem_baixa_inicio: '18:00', sem_baixa_fim: '7:30' });
  } catch (e: any) {
    erroCfg = e instanceof cfgSvc.ErroConfigWinthor ? e.message : 'outro erro';
  }
  verificar(erroCfg.includes('HH:MM'), 'hora fora do formato HH:MM recusada');
  verificar((await cfgSvc.lerConfigWinthor()).sem_baixa_inicio === '17:30', 'config invalida nao grava nada');
  verificar((await cfgSvc.motivoSemBaixaAutomatica(new Date('2026-12-10T18:00:00-03:00'))) !== null, '18:00 dentro da janela: baixa suspensa');
  verificar((await cfgSvc.motivoSemBaixaAutomatica(new Date('2026-12-10T10:00:00-03:00'))) === null, '10:00 fora da janela: baixa normal');

  console.log('janela sem baixa vale pro CSV');
  const agoraReal = new Date();
  await cfgSvc.salvarConfigWinthor({
    sem_baixa_inicio: horario.horaBrasilia(agoraReal),
    sem_baixa_fim: horario.horaBrasilia(new Date(agoraReal.getTime() + 2 * 3_600_000)),
  });
  await ocupar('E', 'ESP-12', 10, '2027-01-01'); // E tem saldo 7: sobra 3 numa posicao so
  const previaCsvJanela = await svc.previaImportacao('E;PRODUTO E NOVO;666;;1;E;7');
  verificar(item(previaCsvJanela, 'E').status === 'sobra' && !item(previaCsvJanela, 'E').baixa_automatica, 'CSV na janela: sobra so alerta');
  verificar(!!previaCsvJanela.baixa_automatica_suspensa && previaCsvJanela.totais.sobra_automatica === 0, 'previa do CSV avisa a suspensao');
  await svc.confirmarImportacao('E;PRODUTO E NOVO;666;;1;E;7', 'janela.csv');
  verificar((await posicaoDe('E')) === 'ESP-12=10', 'CSV confirmado na janela nao baixa a posicao');
  await cfgSvc.salvarConfigWinthor({ sem_baixa_inicio: '17:30', sem_baixa_fim: '07:00' });

  console.log('espelho: tabelas ausentes / sem carga');
  const t18 = new Date('2026-12-10T18:00:00-03:00');
  const st0 = await espelhoSvc.statusEspelho(t18);
  verificar(!st0.utilizavel && (st0.motivo ?? '').includes('nao existe'), 'sem as tabelas winthor_*: recusa com motivo');
  const migration = fs.readFileSync(path.join(__dirname, '../../../sync-agent/migrations/001_espelho_winthor.sql'), 'utf8');
  await db.executeMultiple(migration);
  const st1 = await espelhoSvc.statusEspelho(t18);
  verificar(!st1.utilizavel && (st1.motivo ?? '').includes('Nenhuma busca'), 'tabelas vazias: recusa (nenhuma busca feita)');

  // espelho: 9001/9002 fornecedor 10, 9003/9004/9005 fornecedor 20
  const sinc = '2026-12-10T17:55:00-03:00';
  const wp = (codprod: string, descricao: string, ean: string | null, qtunitcx: number | null, unidade: string, codfornec: string) =>
    db.execute({
      sql: `INSERT INTO winthor_produtos (chave, codprod, descricao, unidade, qtunitcx, codauxiliar, codfornec, hash, sincronizado_em)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'h', ?)`,
      args: [codprod, codprod, descricao, unidade, qtunitcx, ean, codfornec, sinc],
    });
  const we = (codprod: string, saldo: number) =>
    db.execute({
      sql: `INSERT INTO winthor_estoque (chave, codfilial, codprod, qt_est_ger, hash, sincronizado_em) VALUES (?, '1', ?, ?, 'h', ?)
            ON CONFLICT(chave) DO UPDATE SET qt_est_ger = excluded.qt_est_ger`,
      args: [`1|${codprod}`, codprod, saldo, sinc],
    });
  await wp('9001', 'PRODUTO ESPELHO 1', '7890000090011', 12, 'cx', '10');
  await wp('9002', 'PRODUTO ESPELHO 2 KG', null, 18, 'KG', '10');
  await wp('9003', 'PRODUTO ESPELHO 3', '7890000090033', 6, 'UN', '20');
  await wp('9004', 'PRODUTO SEM PCEST', '7890000090044', 1, 'UN', '20');
  await wp('9005', 'QT CX ZERO', '7890000090055', 0, 'UN', '20');
  await we('9001', 50);
  await we('9002', 12.345);
  await we('9003', -2);
  await we('9005', 1);
  // filial 2 nao entra (D860 e so filial 1)
  await db.execute(`INSERT INTO winthor_estoque (chave, codfilial, codprod, qt_est_ger, hash, sincronizado_em) VALUES ('2|9004', '2', '9004', 999, 'h', '${sinc}')`);
  const checkpoint = (fonte: string, ok: string, status = 'ok') =>
    db.execute({
      sql: `INSERT INTO sync_checkpoints (fonte, ultima_execucao_ok, status, atualizado_em) VALUES (?, ?, ?, ?)
            ON CONFLICT(fonte) DO UPDATE SET ultima_execucao_ok = excluded.ultima_execucao_ok, status = excluded.status`,
      args: [fonte, ok, status, ok],
    });
  await checkpoint('estoque', sinc);
  await checkpoint('produtos', '2026-12-10T17:10:00-03:00');

  console.log('espelho: status e idade');
  const st2 = await espelhoSvc.statusEspelho(t18);
  verificar(st2.utilizavel && st2.idade_minutos === 5 && st2.aviso === null, 'sincronizado ha 5 min: utilizavel');
  verificar(!(await espelhoSvc.statusEspelho(new Date('2026-12-10T18:11:00-03:00'))).utilizavel, '16 min sem sincronizar: recusa');
  await checkpoint('estoque', sinc, 'erro');
  verificar(((await espelhoSvc.statusEspelho(t18)).motivo ?? '').includes('erro'), 'ultima execucao com erro: recusa');
  await checkpoint('estoque', sinc);
  await checkpoint('produtos', '2026-12-10T13:00:00-03:00');
  const st3 = await espelhoSvc.statusEspelho(t18);
  verificar(st3.utilizavel && !!st3.aviso, 'produtos atrasado (5h): usa, com aviso');
  await checkpoint('produtos', '2026-12-10T17:10:00-03:00');

  console.log('espelho: mesma consulta da D860');
  const tudo = await espelhoSvc.produtosDoEspelho({});
  const ep = new Map(tudo.produtos.map((p) => [p.codigo, p]));
  verificar(tudo.linhasLidas === 5 && tudo.produtos.length === 4, '5 produtos lidos, 4 validos');
  verificar(tudo.bloqueadas.length === 1 && tudo.bloqueadas[0].conteudo.startsWith('9005;') && tudo.bloqueadas[0].motivo.includes('qt_por_cx'), '9005 qt_por_cx 0 bloqueado (igual CSV)');
  verificar(ep.get('9002')?.codigo_barras === '' && ep.get('9002')?.saldo === 12.345, 'EAN nulo vira vazio, saldo fracionado');
  verificar(ep.get('9001')?.unidade === 'CX' && ep.get('9001')?.qt_por_cx === 12 && ep.get('9001')?.filial === '1', 'unidade maiuscula, qt_por_cx, filial 1');
  verificar(ep.get('9004')?.saldo === 0 && ep.get('9004')?.filial === null, 'sem PCEST na filial 1: saldo 0 (filial 2 ignorada)');
  verificar(tudo.avisos.some((a) => a.includes('9003') && a.includes('negativo')), 'aviso de saldo negativo');

  console.log('espelho: filtros produto e fornecedor');
  const f10 = await espelhoSvc.produtosDoEspelho(espelhoSvc.normalizarFiltros({ codfornec: '10' }));
  verificar(f10.produtos.map((p) => p.codigo).join(',') === '9001,9002', 'fornecedor 10: 9001 e 9002');
  const f3 = await espelhoSvc.produtosDoEspelho(espelhoSvc.normalizarFiltros({ codprod: ' 0009003 ' }));
  verificar(f3.produtos.map((p) => p.codigo).join(',') === '9003', 'produto 0009003 (espaco e zero a esquerda) acha 9003');
  const fAmbos = await espelhoSvc.produtosDoEspelho(espelhoSvc.normalizarFiltros({ codprod: '9003', codfornec: '10' }));
  verificar(fAmbos.linhasLidas === 0, 'produto + fornecedor que nao batem: nada');
  const erroDe = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      return '';
    } catch (e: any) {
      return e instanceof espelhoSvc.ErroEspelho ? e.message : `OUTRO: ${e?.message}`;
    }
  };
  verificar((await erroDe(async () => espelhoSvc.normalizarFiltros({ codfornec: '10;DROP' }))).includes('invalido'), 'fornecedor nao numerico recusado');
  verificar((await erroDe(() => espelhoSvc.previaDoEspelho({ codprod: '99999' }, t18))).includes('Nenhum produto 99999'), 'produto inexistente: erro claro');
  verificar((await erroDe(() => espelhoSvc.previaDoEspelho({}, new Date('2026-12-10T19:00:00-03:00')))).includes('desatualizados'), 'previa com espelho velho recusa');

  console.log('espelho: previa e confirmar');
  const t10 = new Date('2026-12-10T10:00:00-03:00');
  await checkpoint('estoque', '2026-12-10T09:58:00-03:00');
  await checkpoint('produtos', '2026-12-10T09:30:00-03:00');
  const pe1 = await espelhoSvc.previaDoEspelho({ codfornec: '10' }, t10);
  verificar(pe1.totais.novo === 2 && pe1.espelho.idade_minutos === 2 && pe1.filtros.codfornec === '10', 'previa do fornecedor 10: 2 novos');
  verificar((await saldoDe('9001')) === null, 'previa do espelho nao grava');
  const c1 = await espelhoSvc.confirmarDoEspelho({ codfornec: '10' }, t10);
  verificar((await saldoDe('9001')) === 50 && (await saldoDe('9002')) === 12.345 && (await saldoDe('9003')) === null, 'confirmar grava so o fornecedor 10');
  verificar((await saldoDe('A')) === 130, 'produto fora do filtro intocado');
  const hist1 = (await svc.listarImportacoes())[0];
  verificar(hist1.id === c1.importacao_id && hist1.nome_arquivo === 'WinThor (dados de 09:58) fornecedor 10', `historico: "${hist1.nome_arquivo}"`);
  const prod9002 = await db.execute(`SELECT codigo_barras, unidade, qt_por_cx FROM produtos WHERE codigo = '9002'`);
  verificar((prod9002.rows[0] as any).codigo_barras === '' && (prod9002.rows[0] as any).unidade === 'KG', 'cadastro criado do espelho');

  console.log('espelho: janela sem baixa automatica');
  await ocupar('9001', 'ESP-13', 50, '2027-01-01');
  await we('9001', 40); // saiu 10 no WinThor, posicao unica com 50 -> sobra 10
  await checkpoint('estoque', '2026-12-10T17:58:00-03:00');
  const pe18 = await espelhoSvc.previaDoEspelho({ codprod: '9001' }, t18);
  verificar(item(pe18, '9001').sobra === 10 && !item(pe18, '9001').baixa_automatica && !!pe18.baixa_automatica_suspensa, '18:00: sobra so alerta, com motivo');
  await espelhoSvc.confirmarDoEspelho({ codprod: '9001' }, t18);
  verificar((await posicaoDe('9001')) === 'ESP-13=50', '18:00: confirmar nao baixa a posicao');
  await checkpoint('estoque', '2026-12-11T07:58:00-03:00');
  await checkpoint('produtos', '2026-12-11T07:30:00-03:00');
  const t8 = new Date('2026-12-11T08:00:00-03:00');
  const pe8 = await espelhoSvc.previaDoEspelho({ codprod: '9001' }, t8);
  verificar(item(pe8, '9001').baixa_automatica && pe8.baixa_automatica_suspensa === null, '08:00 do dia seguinte: baixa automatica volta');
  await espelhoSvc.confirmarDoEspelho({ codprod: '9001' }, t8);
  verificar((await posicaoDe('9001')) === 'ESP-13=40', '08:00: posicao 50 -> 40');

  console.log('busca sob demanda (pedido pro agente)');
  const pedidosSvc = await import('../services/winthor-pedidos.service');
  const t9 = new Date('2026-12-11T09:00:00-03:00');
  const sa0 = await pedidosSvc.statusAgente(t9);
  verificar(!sa0.online && (sa0.motivo ?? '').includes('migration 002'), 'sem migration 002: busca indisponivel, com motivo');
  const migration2 = fs.readFileSync(path.join(__dirname, '../../../sync-agent/migrations/002_pedidos_sob_demanda.sql'), 'utf8');
  await db.executeMultiple(migration2);
  verificar(((await pedidosSvc.statusAgente(t9)).motivo ?? '').includes('nunca foi ligado'), 'agente nunca ligado: avisa');
  const sinal = (iso: string) =>
    db.execute({
      sql: `INSERT INTO sync_agente (id, ultimo_sinal) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET ultimo_sinal = excluded.ultimo_sinal`,
      args: [iso],
    });
  await sinal('2026-12-11T08:55:00-03:00');
  verificar(((await erroDe(() => pedidosSvc.pedirBusca(t9))) ?? '').includes('fora do ar'), 'sem sinal ha 5 min: recusa o pedido (fora do ar)');
  verificar((await db.execute(`SELECT COUNT(*) AS n FROM sync_pedidos`)).rows[0].n === 0, 'agente fora do ar: nenhum pedido gravado');
  await sinal('2026-12-11T08:59:30-03:00');
  verificar((await pedidosSvc.statusAgente(t9)).online, 'sinal ha 30 s: online');
  const ped1 = await pedidosSvc.pedirBusca(t9);
  verificar(ped1.status === 'pendente' && ped1.pedido_em === '2026-12-11T09:00:00-03:00', `pedido gravado pendente em horario de Brasilia (${ped1.pedido_em})`);
  const ped2 = await pedidosSvc.pedirBusca(new Date('2026-12-11T09:00:20-03:00'));
  verificar(ped2.id === ped1.id, 'segundo clique reaproveita o pedido em andamento');
  await db.execute({ sql: `UPDATE sync_pedidos SET status = 'ok', resumo = 'estoque incremental ok' WHERE id = ?`, args: [ped1.id] });
  const lido = await pedidosSvc.lerPedido(ped1.id);
  verificar(lido.status === 'ok' && lido.resumo === 'estoque incremental ok', 'tela le o pedido concluido');
  const ped3 = await pedidosSvc.pedirBusca(new Date('2026-12-11T09:01:00-03:00'));
  verificar(ped3.id !== ped1.id && ped3.status === 'pendente', 'pedido anterior concluido: novo clique cria outro');
  await sinal('2026-12-11T09:04:00-03:00');
  const ped4 = await pedidosSvc.pedirBusca(new Date('2026-12-11T09:04:30-03:00'));
  verificar(ped4.id !== ped3.id, 'pendente velho (agente nao pegou em 2 min) nao e reaproveitado');
  verificar((await erroDe(() => pedidosSvc.lerPedido(99999))).includes('nao encontrada'), 'pedido inexistente: erro claro');


  db.close();
  try {
    fs.rmSync(arquivoDb, { force: true });
  } catch {
    // Windows pode manter o arquivo travado logo apos o close; fica na pasta temp do SO
  }
  console.log(falhas === 0 ? '\nTUDO OK' : `\n${falhas} FALHA(S)`);
  process.exit(falhas === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
