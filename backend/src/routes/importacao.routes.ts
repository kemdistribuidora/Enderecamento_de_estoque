import { ErroHttp, routerAsync } from '../utils/http';
import { integracaoWinthorAtiva } from '../utils/flags';
import { ErroConfigWinthor, lerConfigWinthor, salvarConfigWinthor } from '../services/config-winthor.service';
import {
  confirmarDoEspelho,
  ErroEspelho,
  normalizarFiltros,
  previaDoEspelho,
  statusEspelho,
} from '../services/winthor-espelho.service';
import { lerPedido, pedirBusca, statusAgente } from '../services/winthor-pedidos.service';
import {
  confirmarImportacao,
  ErroImportacao,
  itensImportacao,
  listarImportacoes,
  previaImportacao,
  ultimaAtualizacaoSaldo,
} from '../services/importacao-winthor.service';

export const importacaoRouter = routerAsync();

function lerCsv(body: any): string | null {
  const csv = body?.csv;
  return typeof csv === 'string' && csv.trim().length > 0 ? csv : null;
}

// POST /api/importacao/winthor/previa { csv } -> reconciliacao arquivo x estoque, NAO grava
importacaoRouter.post('/winthor/previa', async (req, res) => {
  const csv = lerCsv(req.body);
  if (!csv) return res.status(400).json({ erro: 'csv (conteudo do arquivo) e obrigatorio' });
  try {
    res.json(await previaImportacao(csv));
  } catch (e: any) {
    res.status(500).json({ erro: e?.message ?? 'Erro ao processar arquivo' });
  }
});

// POST /api/importacao/winthor/confirmar { csv, nome_arquivo } -> recalcula e grava tudo
// numa transacao (cadastro + saldo + historico)
importacaoRouter.post('/winthor/confirmar', async (req, res) => {
  const csv = lerCsv(req.body);
  if (!csv) return res.status(400).json({ erro: 'csv (conteudo do arquivo) e obrigatorio' });
  const nomeArquivo = typeof req.body?.nome_arquivo === 'string' ? req.body.nome_arquivo : null;
  try {
    res.json(await confirmarImportacao(csv, nomeArquivo));
  } catch (e: any) {
    const status = e instanceof ErroImportacao ? 400 : 500;
    res.status(status).json({ erro: e?.message ?? 'Erro ao gravar importacao' });
  }
});

// GET /api/importacao/winthor/ultima -> { atualizado_em } do saldo mais recente (ou null)
importacaoRouter.get('/winthor/ultima', async (_req, res) => {
  res.json({ atualizado_em: await ultimaAtualizacaoSaldo() });
});

// GET /api/importacao/winthor/historico -> ultimos imports confirmados
importacaoRouter.get('/winthor/historico', async (_req, res) => {
  res.json(await listarImportacoes());
});

// GET /api/importacao/winthor/historico/:id -> foto por produto daquele import
importacaoRouter.get('/winthor/historico/:id', async (req, res) => {
  res.json(await itensImportacao(Number(req.params.id)));
});

// ---------------------------------------------------------------------------------------------
// Espelho do WinThor (tabelas winthor_* do sync-agent) no lugar do CSV da D860. Tudo desligado
// por WINTHOR_INTEGRACAO_ATIVA: status responde { ativa: false } (a tela esconde o botao) e o
// resto responde 404, sem tocar no banco.

function exigirIntegracao(): void {
  if (!integracaoWinthorAtiva()) throw new ErroHttp(404, 'Integracao com o WinThor desligada');
}

async function comErroEspelho<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ErroEspelho || e instanceof ErroImportacao || e instanceof ErroConfigWinthor) {
      throw new ErroHttp(e instanceof ErroEspelho ? 409 : 400, e.message);
    }
    throw e;
  }
}

// GET /api/importacao/winthor/espelho/status -> { ativa, agente?, espelho?, config? }
importacaoRouter.get('/winthor/espelho/status', async (_req, res) => {
  if (!integracaoWinthorAtiva()) return res.json({ ativa: false });
  const [agente, espelho, config] = await Promise.all([statusAgente(), statusEspelho(), lerConfigWinthor()]);
  res.json({ ativa: true, agente, espelho, config });
});

// POST /api/importacao/winthor/espelho/buscar -> pedido pro agente consultar o WinThor agora
// (ou o pedido em andamento, se ja tem um). A tela acompanha por GET .../pedido/:id.
importacaoRouter.post('/winthor/espelho/buscar', async (_req, res) => {
  exigirIntegracao();
  res.json(await comErroEspelho(() => pedirBusca()));
});

// GET /api/importacao/winthor/espelho/pedido/:id -> { id, status, erro, ... }
importacaoRouter.get('/winthor/espelho/pedido/:id', async (req, res) => {
  exigirIntegracao();
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new ErroHttp(400, 'id invalido');
  res.json(await comErroEspelho(() => lerPedido(id)));
});

// POST /api/importacao/winthor/espelho/previa { codprod?, codfornec? } -> igual previa do CSV, NAO grava
importacaoRouter.post('/winthor/espelho/previa', async (req, res) => {
  exigirIntegracao();
  res.json(await comErroEspelho(() => previaDoEspelho(normalizarFiltros(req.body ?? {}))));
});

// POST /api/importacao/winthor/espelho/confirmar { codprod?, codfornec? } -> recalcula e grava
importacaoRouter.post('/winthor/espelho/confirmar', async (req, res) => {
  exigirIntegracao();
  res.json(await comErroEspelho(() => confirmarDoEspelho(normalizarFiltros(req.body ?? {}))));
});

// GET/PUT /api/importacao/winthor/config { sem_baixa_inicio?, sem_baixa_fim? }
importacaoRouter.get('/winthor/config', async (_req, res) => {
  exigirIntegracao();
  res.json(await lerConfigWinthor());
});

importacaoRouter.put('/winthor/config', async (req, res) => {
  exigirIntegracao();
  res.json(await comErroEspelho(() => salvarConfigWinthor(req.body ?? {})));
});
