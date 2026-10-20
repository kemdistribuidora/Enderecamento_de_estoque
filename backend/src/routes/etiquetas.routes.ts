import { ErroHttp, routerAsync } from '../utils/http';
import { db } from '../db/client';

export const etiquetasRouter = routerAsync();

// Quantas etiquetas a Estacao de impressao mostra na lista de recentes
const LIMITE_RECENTES = 30;

function paraEtiqueta(r: any) {
  return {
    id: Number(r.id),
    dados: JSON.parse(r.dados),
    status: r.status as 'pendente' | 'impressa',
    criado_em: r.criado_em,
    impresso_em: r.impresso_em ?? null,
  };
}

// POST /api/etiquetas { dados } -> coloca etiqueta na fila (status pendente)
etiquetasRouter.post('/', async (req, res) => {
  const dados = (req.body ?? {}).dados;
  if (!dados || typeof dados !== 'object' || !dados.enderecoCodigo || !dados.produtoCodigo) {
    return res.status(400).json({ erro: 'dados da etiqueta sao obrigatorios' });
  }

  const info = await db.execute({
    sql: `INSERT INTO etiquetas_impressao (dados, status, criado_em) VALUES (?, 'pendente', ?)`,
    args: [JSON.stringify(dados), new Date().toISOString()],
  });
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

// GET /api/etiquetas/pendentes -> fila da Estacao, mais antiga primeiro
etiquetasRouter.get('/pendentes', async (_req, res) => {
  const rs = await db.execute(`SELECT * FROM etiquetas_impressao WHERE status = 'pendente' ORDER BY id`);
  res.json((rs.rows as any[]).map(paraEtiqueta));
});

// GET /api/etiquetas -> ultimas etiquetas (pendentes e impressas), mais nova primeiro
etiquetasRouter.get('/', async (_req, res) => {
  const rs = await db.execute({
    sql: `SELECT * FROM etiquetas_impressao ORDER BY id DESC LIMIT ?`,
    args: [LIMITE_RECENTES],
  });
  res.json((rs.rows as any[]).map(paraEtiqueta));
});

// GET /api/etiquetas/:id -> celular consulta se ja saiu na impressora
etiquetasRouter.get('/:id', async (req, res) => {
  const rs = await db.execute({ sql: `SELECT * FROM etiquetas_impressao WHERE id = ?`, args: [Number(req.params.id)] });
  const r = rs.rows[0];
  if (!r) throw new ErroHttp(404, 'Etiqueta nao encontrada');
  res.json(paraEtiqueta(r));
});

// POST /api/etiquetas/:id/impressa -> Estacao avisa que mandou pra impressora
etiquetasRouter.post('/:id/impressa', async (req, res) => {
  const resultado = await db.execute({
    sql: `UPDATE etiquetas_impressao SET status = 'impressa', impresso_em = ? WHERE id = ?`,
    args: [new Date().toISOString(), Number(req.params.id)],
  });
  if (resultado.rowsAffected === 0) throw new ErroHttp(404, 'Etiqueta nao encontrada');
  res.json({ ok: true });
});

// POST /api/etiquetas/:id/reimprimir -> volta pra fila (papel acabou, saiu borrada...)
etiquetasRouter.post('/:id/reimprimir', async (req, res) => {
  const resultado = await db.execute({
    sql: `UPDATE etiquetas_impressao SET status = 'pendente', impresso_em = NULL WHERE id = ?`,
    args: [Number(req.params.id)],
  });
  if (resultado.rowsAffected === 0) throw new ErroHttp(404, 'Etiqueta nao encontrada');
  res.json({ ok: true });
});
