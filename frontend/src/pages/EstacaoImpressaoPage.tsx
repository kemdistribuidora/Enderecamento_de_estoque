import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  buscarEtiquetasPendentes,
  buscarEtiquetasRecentes,
  EtiquetaFila,
  marcarEtiquetaImpressa,
  reimprimirEtiqueta,
} from '../api/client';
import { EstiloImpressaoEtiqueta, FolhaEtiqueta } from '../components/EtiquetaModal';
import { formatarDataHora } from '../utils/data';
import { formatarQtdCx } from '../utils/quantidade';

// Estacao de impressao: fica aberta no PC ligado na impressora. Busca a fila de etiquetas
// gravada pelo coletor (celular) e imprime uma por vez pelo navegador. Com o Chrome aberto
// com --kiosk-printing a impressao vai direto pra impressora padrao, sem dialogo.
const INTERVALO_FILA_MS = 3000;
// lista de recentes so e informativa: recarrega depois de imprimir/reimprimir e a cada 1 min
// (nao a cada 3 s: le ate 30 linhas por vez no Turso, com o PC ligado o dia todo)
const INTERVALO_RECENTES_MS = 60_000;
// espera o React desenhar a etiqueta (codigo de barras) antes de chamar window.print()
const ESPERA_RENDER_MS = 300;

export default function EstacaoImpressaoPage() {
  const [ativa, setAtiva] = useState(false);
  const [atual, setAtual] = useState<EtiquetaFila | null>(null);
  const [recentes, setRecentes] = useState<EtiquetaFila[]>([]);
  const [erro, setErro] = useState('');
  // tamanho da fila vindo da consulta de pendentes (3 s); null = estacao pausada, usa recentes
  const [naFila, setNaFila] = useState<number | null>(null);
  const imprimindoRef = useRef(false);

  const carregarRecentes = useCallback(() => {
    buscarEtiquetasRecentes()
      .then(setRecentes)
      .catch(() => {});
  }, []);

  const buscarProxima = useCallback(async () => {
    if (imprimindoRef.current) return;
    try {
      const pendentes = await buscarEtiquetasPendentes();
      setErro('');
      setNaFila(pendentes.length);
      if (pendentes.length > 0 && !imprimindoRef.current) {
        imprimindoRef.current = true;
        setAtual(pendentes[0]);
      }
    } catch (err: any) {
      setErro(err instanceof TypeError ? 'Servidor não respondeu. Tentando de novo...' : err.message);
    }
  }, []);

  useEffect(() => {
    carregarRecentes();
  }, [carregarRecentes]);

  useEffect(() => {
    if (!ativa) return;
    buscarProxima();
    const timerFila = setInterval(buscarProxima, INTERVALO_FILA_MS);
    const timerRecentes = setInterval(carregarRecentes, INTERVALO_RECENTES_MS);
    return () => {
      clearInterval(timerFila);
      clearInterval(timerRecentes);
    };
  }, [ativa, buscarProxima, carregarRecentes]);

  // etiqueta desenhada no portal -> imprime -> marca impressa -> pega a proxima
  useEffect(() => {
    if (!atual) return;
    const timer = setTimeout(async () => {
      window.print();
      try {
        await marcarEtiquetaImpressa(atual.id);
      } catch (err: any) {
        setErro(`Etiqueta ${atual.id} saiu, mas não foi marcada como impressa: ${err.message}`);
      }
      imprimindoRef.current = false;
      setAtual(null);
      carregarRecentes(); // proxima da fila sai no proximo ciclo do intervalo
    }, ESPERA_RENDER_MS);
    return () => clearTimeout(timer);
  }, [atual, carregarRecentes]);

  async function handleReimprimir(id: number) {
    try {
      await reimprimirEtiqueta(id);
      carregarRecentes();
    } catch (err: any) {
      setErro(err.message ?? 'Erro ao reimprimir.');
    }
  }

  const pendentes = ativa && naFila != null ? naFila : recentes.filter((e) => e.status === 'pendente').length;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="page-title">Estação de Impressão</h1>
        <button type="button" onClick={() => setAtiva((a) => !a)} className={ativa ? 'btn-secondary' : 'btn-primary'}>
          {ativa ? 'Pausar' : 'Ativar estação'}
        </button>
      </div>

      <div className="panel p-4">
        {ativa ? (
          <p className="font-semibold text-signal-green600">
            ● Ativa, imprimindo etiquetas do coletor{atual ? ` (imprimindo ${atual.dados.enderecoCodigo}...)` : ''}
          </p>
        ) : (
          <p className="font-semibold text-signal-amber600">● Pausada. Clique em "Ativar estação" para começar a imprimir.</p>
        )}
        <p className="mt-1 text-sm text-ink-600">{pendentes} na fila</p>
        {erro && <p className="mt-2 text-sm text-signal-red600">{erro}</p>}
      </div>

      <details className="panel p-4 text-sm text-ink-600">
        <summary className="cursor-pointer font-semibold text-ink-900">Como configurar este PC (uma vez)</summary>
        <ol className="mt-3 list-decimal space-y-2 pl-5">
          <li>Deixe a impressora das etiquetas como impressora padrão do Windows.</li>
          <li>
            Crie um atalho do Chrome e, em Propriedades &gt; Destino, adicione no final:
            <code className="mt-1 block break-all rounded-tag bg-concrete-200 p-2 text-xs">
              --kiosk-printing --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows
            </code>
            O primeiro imprime direto, sem abrir a janela de impressão. Os outros evitam que o Chrome deixe a página lenta quando
            ela fica atrás de outras janelas.
          </li>
          <li>Feche todas as janelas do Chrome e abra pelo atalho novo.</li>
          <li>Entre nesta tela e clique em "Ativar estação". Deixe a aba aberta.</li>
        </ol>
      </details>

      <div className="panel overflow-x-auto">
        <table className="table-plate">
          <thead>
            <tr>
              <th>Enviada</th>
              <th>Posição</th>
              <th>Produto</th>
              <th>Quantidade</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {recentes.length === 0 && (
              <tr>
                <td colSpan={6} className="text-center text-steel-400">
                  Nenhuma etiqueta enviada ainda.
                </td>
              </tr>
            )}
            {recentes.map((e) => (
              <tr key={e.id}>
                <td>{formatarDataHora(e.criado_em)}</td>
                <td className="data-code">{e.dados.enderecoCodigo}</td>
                <td>{e.dados.produtoNome}</td>
                <td>{formatarQtdCx(e.dados.quantidade, e.dados.qtPorCx, e.dados.unidade)}</td>
                <td>
                  {e.status === 'impressa' ? (
                    <span className="tag-green">Impressa {formatarDataHora(e.impresso_em)}</span>
                  ) : (
                    <span className="tag-amber">Na fila</span>
                  )}
                </td>
                <td>
                  {e.status === 'impressa' && (
                    <button type="button" onClick={() => handleReimprimir(e.id)} className="btn-secondary">
                      Reimprimir
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {atual &&
        createPortal(
          // fora da tela no monitor; na impressao o EstiloImpressaoEtiqueta esconde o #root e mostra so a etiqueta
          <div id="etiqueta-portal-root" className="fixed left-[-10000px] top-0">
            <FolhaEtiqueta dados={atual.dados} observacao="" />
            <EstiloImpressaoEtiqueta />
          </div>,
          document.body
        )}
    </div>
  );
}
