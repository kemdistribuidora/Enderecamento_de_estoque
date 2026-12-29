import { routerAsync } from '../utils/http';
import { db } from '../db/client';
import { calcularStatusValidade } from '../services/validade.service';
import { EnderecoComStatus, MapaSetor, Setor } from '../types';

export const mapaRouter = routerAsync();

// GET /api/mapa/setores -> lista de setores (pras abas de departamento)
mapaRouter.get('/setores', async (_req, res) => {
  const rs = await db.execute(`SELECT id, nome, ordem FROM setores ORDER BY ordem`);
  const setores: Setor[] = (rs.rows as any[]).map((r) => ({ id: Number(r.id), nome: r.nome, ordem: Number(r.ordem) }));
  res.json(setores);
});

// GET /api/mapa/:setorId -> mapa integral do setor: corredores + prateleiras em sequencia,
// pronto pra desenhar prateleira/corredor/prateleira/corredor/... empilhado.
mapaRouter.get('/:setorId', async (req, res) => {
  const setorId = Number(req.params.setorId);

  const setorRs = await db.execute({ sql: `SELECT id, nome, ordem FROM setores WHERE id = ?`, args: [setorId] });
  const setorRow = setorRs.rows[0] as any;
  if (!setorRow) {
    return res.status(404).json({ erro: 'Setor nao encontrado' });
  }
  const setor: Setor = { id: Number(setorRow.id), nome: setorRow.nome, ordem: Number(setorRow.ordem) };

  const corredoresRs = await db.execute({
    sql: `SELECT letra, apos_prateleira_ordem, motor FROM corredores WHERE setor_id = ? ORDER BY ordem`,
    args: [setorId],
  });
  const corredores = (corredoresRs.rows as any[]).map((r) => ({
    letra: r.letra as string,
    aposPrateleiraOrdem: Number(r.apos_prateleira_ordem),
    motor: (r.motor ?? null) as string | null,
  }));

  const prateleirasRs = await db.execute({
    sql: `SELECT id, ordem, letra, lado, colunas_antes, parede_depois, porta_coluna FROM prateleiras WHERE setor_id = ? ORDER BY ordem`,
    args: [setorId],
  });
  const prateleirasRows = prateleirasRs.rows as any[];
  const prateleiraIds = prateleirasRows.map((r) => Number(r.id));

  const enderecosPorPrateleira: Record<number, EnderecoComStatus[]> = {};
  if (prateleiraIds.length > 0) {
    const placeholders = prateleiraIds.map(() => '?').join(',');
    const enderecosRs = await db.execute({
      sql: `
        SELECT
          e.id, e.prateleira_id, e.corredor, e.lado, e.andar, e.posicao, e.coluna, e.codigo, e.bloqueado, e.bloqueio_motivo,
          ep.quantidade as quantidade, ep.validade as validade, ep.lote as lote, ep.criado_em as criado_em,
          p.id as produto_id, p.codigo as produto_codigo, p.nome as produto_nome, p.codigo_barras as produto_codigo_barras, p.peso_caixa as produto_peso_caixa, p.qt_por_cx as produto_qt_por_cx, p.unidade as produto_unidade, p.cor_marcador as produto_cor_marcador
        FROM enderecos e
        LEFT JOIN estoque_posicoes ep ON ep.endereco_id = e.id
        LEFT JOIN produtos p ON p.id = ep.produto_id
        WHERE e.prateleira_id IN (${placeholders})
        ORDER BY e.andar DESC, e.posicao
      `,
      args: prateleiraIds,
    });

    for (const r of enderecosRs.rows as any[]) {
      const prateleiraId = Number(r.prateleira_id);
      if (!enderecosPorPrateleira[prateleiraId]) enderecosPorPrateleira[prateleiraId] = [];
      enderecosPorPrateleira[prateleiraId].push({
        id: Number(r.id),
        prateleira_id: prateleiraId,
        corredor: r.corredor,
        lado: r.lado,
        andar: Number(r.andar),
        posicao: Number(r.posicao),
        coluna: r.coluna == null ? null : Number(r.coluna),
        codigo: r.codigo,
        bloqueado: Boolean(r.bloqueado),
        bloqueio_motivo: r.bloqueio_motivo ?? null,
        status: r.produto_id ? 'ocupado' : 'livre',
        produto: r.produto_id
          ? {
              id: Number(r.produto_id),
              codigo: r.produto_codigo,
              nome: r.produto_nome,
              codigo_barras: r.produto_codigo_barras,
              peso_caixa: r.produto_peso_caixa != null ? Number(r.produto_peso_caixa) : null,
              qt_por_cx: r.produto_qt_por_cx != null ? Number(r.produto_qt_por_cx) : null,
              unidade: r.produto_unidade ?? null,
              cor_marcador: r.produto_cor_marcador ?? null,
              quantidade: Number(r.quantidade),
              validade: r.validade,
              lote: r.lote ?? null,
              criado_em: r.criado_em ?? null,
              status_validade: calcularStatusValidade(r.validade),
            }
          : null,
      });
    }
  }

  const mapa: MapaSetor = {
    setor,
    corredores,
    prateleiras: prateleirasRows.map((r) => ({
      id: Number(r.id),
      ordem: Number(r.ordem),
      dono: { letra: r.letra as string, lado: r.lado as 'E' | 'D' },
      colunasAntes: Number(r.colunas_antes ?? 0),
      paredeDepois: r.parede_depois ?? null,
      portaColuna: r.porta_coluna == null ? null : Number(r.porta_coluna),
      posicoes: enderecosPorPrateleira[Number(r.id)] ?? [],
    })),
  };

  res.json(mapa);
});
