import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { BrowserQRCodeSvgWriter } from '@zxing/browser';
import { buscarMapaSetor, buscarSetores } from '../api/client';
import { MapaSetor, Setor } from '../types';

// Etiquetas QR fixas das posicoes: o QR guarda so o codigo da posicao (ex AD0102), que ja
// e' unico e fixo no banco. Imprime em folha A4 (3 x 4 por folha), recorta e cola na posicao.
// O coletor (celular) le esse QR na Saida e abre a tela da posicao.
const PREVIA_MAX = 6;
// espera o React desenhar os QRs no portal antes de chamar window.print()
const ESPERA_RENDER_MS = 300;

interface EtiquetaPosicao {
  codigo: string;
  setor: string;
}

function rotuloPrateleira(dono: { letra: string; lado: 'E' | 'D' }) {
  return `${dono.letra}${dono.lado}`;
}

export default function EtiquetasQrPage() {
  const [setores, setSetores] = useState<Setor[]>([]);
  const [setorAtivoId, setSetorAtivoId] = useState<number | null>(null);
  const [mapa, setMapa] = useState<MapaSetor | null>(null);
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState('');
  // prateleiras desmarcadas (padrao: todas marcadas)
  const [desmarcadas, setDesmarcadas] = useState<Set<number>>(new Set());
  const [imprimindo, setImprimindo] = useState(false);

  useEffect(() => {
    buscarSetores()
      .then((lista) => {
        setSetores(lista);
        setSetorAtivoId(lista[0]?.id ?? null);
      })
      .catch((err: any) => setErro(err.message ?? 'Erro ao carregar setores.'));
  }, []);

  useEffect(() => {
    if (setorAtivoId === null) return;
    setCarregando(true);
    setDesmarcadas(new Set());
    buscarMapaSetor(setorAtivoId)
      .then((m) => {
        setMapa(m);
        setErro('');
      })
      .catch((err: any) => setErro(err.message ?? 'Erro ao carregar o setor.'))
      .finally(() => setCarregando(false));
  }, [setorAtivoId]);

  const etiquetas = useMemo<EtiquetaPosicao[]>(() => {
    if (!mapa) return [];
    return mapa.prateleiras
      .filter((p) => !desmarcadas.has(p.id))
      .flatMap((p) => p.posicoes.map((e) => ({ codigo: e.codigo, setor: mapa.setor.nome })))
      .sort((a, b) => a.codigo.localeCompare(b.codigo));
  }, [mapa, desmarcadas]);

  useEffect(() => {
    if (!imprimindo) return;
    const fim = () => setImprimindo(false);
    window.addEventListener('afterprint', fim);
    const timer = setTimeout(() => window.print(), ESPERA_RENDER_MS);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('afterprint', fim);
    };
  }, [imprimindo]);

  function alternar(prateleiraId: number) {
    setDesmarcadas((prev) => {
      const nova = new Set(prev);
      if (nova.has(prateleiraId)) nova.delete(prateleiraId);
      else nova.add(prateleiraId);
      return nova;
    });
  }

  const prateleiras = mapa?.prateleiras ?? [];
  const todasMarcadas = desmarcadas.size === 0;
  const folhas = Math.ceil(etiquetas.length / 12);

  return (
    <div className="space-y-4">
      <div className="border-b-2 border-steel-600/25 pb-4">
        <h1 className="page-title">Etiquetas QR das posições</h1>
        <p className="mt-1 text-sm text-ink-600">
          Cada posição tem um QR fixo (o código dela). Imprima, recorte e cole na posição. No celular, a Saída do Coletor lê esse QR e
          abre a posição.
        </p>
      </div>

      <div className="flex flex-wrap gap-1.5 border-b-2 border-steel-600/25 pb-3">
        {setores.map((s) => (
          <button
            key={s.id}
            onClick={() => setSetorAtivoId(s.id)}
            className={`whitespace-nowrap rounded-tag px-3 py-1.5 text-sm font-medium transition-colors ${
              setorAtivoId === s.id ? 'bg-steel-900 text-white' : 'border border-steel-600/25 bg-white text-ink-600 hover:bg-concrete-200'
            }`}
          >
            {s.nome}
          </button>
        ))}
      </div>

      {erro && <p className="text-sm text-signal-red600">{erro}</p>}
      {carregando && <p className="text-sm text-steel-400">Carregando...</p>}

      {!carregando && mapa && (
        <>
          <div className="panel space-y-2 p-4">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-medium text-ink-600">Prateleiras</p>
              <button
                type="button"
                onClick={() => setDesmarcadas(todasMarcadas ? new Set(prateleiras.map((p) => p.id)) : new Set())}
                className="text-sm text-rust-600 underline"
              >
                {todasMarcadas ? 'Desmarcar todas' : 'Marcar todas'}
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              {prateleiras.map((p) => (
                <label
                  key={p.id}
                  className={`flex cursor-pointer items-center gap-1.5 rounded-tag border px-2.5 py-1 text-sm ${
                    desmarcadas.has(p.id) ? 'border-steel-300 bg-white text-steel-400' : 'border-steel-900 bg-concrete-100 text-ink-900'
                  }`}
                >
                  <input type="checkbox" checked={!desmarcadas.has(p.id)} onChange={() => alternar(p.id)} />
                  <span className="data-code font-semibold">{rotuloPrateleira(p.dono)}</span>
                  <span className="text-xs text-steel-400">({p.posicoes.length})</span>
                </label>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={() => setImprimindo(true)} disabled={etiquetas.length === 0 || imprimindo} className="btn-primary">
              {imprimindo ? 'Abrindo impressão...' : `Imprimir ${etiquetas.length} etiquetas`}
            </button>
            {etiquetas.length > 0 && (
              <span className="text-sm text-ink-600">
                {folhas} {folhas === 1 ? 'folha' : 'folhas'} A4 (12 por folha)
              </span>
            )}
          </div>

          {etiquetas.length > 0 && (
            <div>
              <p className="mb-2 text-sm text-steel-400">
                Prévia{etiquetas.length > PREVIA_MAX ? ` (primeiras ${PREVIA_MAX})` : ''}:
              </p>
              <div className="flex flex-wrap gap-3">
                {etiquetas.slice(0, PREVIA_MAX).map((e) => (
                  <div key={e.codigo} className="w-40 rounded-tag border border-dashed border-steel-300 bg-white p-2 text-center">
                    <QrPosicao codigo={e.codigo} />
                    <p className="data-code text-xl font-bold text-ink-900">{e.codigo}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {imprimindo &&
        createPortal(
          <>
            <EstiloImpressaoQr />
            <div id="qr-folha-print">
              {etiquetas.map((e) => (
                <div key={e.codigo} className="qr-celula">
                  <QrPosicao codigo={e.codigo} />
                  <div className="qr-codigo">{e.codigo}</div>
                  <div className="qr-setor">{e.setor}</div>
                </div>
              ))}
            </div>
          </>,
          document.body
        )}
    </div>
  );
}

function QrPosicao({ codigo }: { codigo: string }) {
  const svg = useMemo(() => {
    const el = new BrowserQRCodeSvgWriter().write(codigo, 200, 200);
    // sem isso o navegador suaviza a borda de cada quadradinho e aparecem linhas brancas entre eles
    el.setAttribute('shape-rendering', 'crispEdges');
    return el.outerHTML;
  }, [codigo]);
  return <div className="qr-svg [&>svg]:h-auto [&>svg]:w-full" dangerouslySetInnerHTML={{ __html: svg }} />;
}

function EstiloImpressaoQr() {
  return (
    <style>{`
      @page { size: A4 portrait; margin: 10mm; }
      @media screen { #qr-folha-print { display: none; } }
      @media print {
        html, body { margin: 0; background: #fff; }
        #root { display: none !important; }
        #qr-folha-print {
          display: grid;
          grid-template-columns: repeat(3, 1fr);
          grid-auto-rows: 68mm;
        }
        .qr-celula {
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          border: 0.3mm dashed #999;
          break-inside: avoid;
          page-break-inside: avoid;
        }
        .qr-celula .qr-svg { width: 48mm; }
        .qr-celula .qr-svg svg { width: 100%; height: auto; display: block; }
        .qr-codigo { font-family: monospace; font-size: 22pt; font-weight: bold; line-height: 1.1; color: #000; }
        .qr-setor { font-size: 8pt; color: #555; }
      }
    `}</style>
  );
}
