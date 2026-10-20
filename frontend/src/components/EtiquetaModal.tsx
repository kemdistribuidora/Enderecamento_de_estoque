import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import JsBarcode from 'jsbarcode';
import { calcularPesoTotal, formatarQtdCx } from '../utils/quantidade';
import { formatarData } from '../utils/data';

export interface DadosEtiqueta {
  enderecoCodigo: string;
  produtoNome: string;
  produtoCodigo: string;
  codigoBarras: string;
  pesoCaixa: number | null;
  qtPorCx: number | null;
  unidade?: string | null;
  quantidade: number;
  validade: string;
  lote: string | null;
  criadoEm: string | null;
}

interface Props {
  dados: DadosEtiqueta;
  onClose: () => void;
}


export default function EtiquetaModal({ dados, onClose }: Props) {
  const [observacao, setObservacao] = useState('');

  return createPortal(
    <div
      id="etiqueta-portal-root"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 print:static print:bg-transparent print:p-0"
      onClick={onClose}
    >
      <div
        className="etiqueta-fora-impressao flex max-h-[92vh] w-full max-w-2xl flex-col rounded-soft border border-steel-600 bg-white shadow-lg shadow-steel-900/20"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b-2 border-steel-600/25 px-5 py-3">
          <h2 className="font-display text-xl font-bold text-steel-900">
            Etiqueta — <span className="data-code">{dados.enderecoCodigo}</span>
          </h2>
          <button onClick={onClose} className="text-steel-400 hover:text-steel-900">
            ✕
          </button>
        </div>

        <div className="overflow-auto p-5">
          <label className="mb-3 block text-sm">
            <span className="mb-1 block font-medium text-ink-600">Observação (opcional, entra na etiqueta)</span>
            <input
              value={observacao}
              onChange={(e) => setObservacao(e.target.value)}
              className="input"
              placeholder="Deixe em branco pra anotar à mão depois de imprimir"
            />
          </label>

          <p className="mb-2 text-xs text-steel-400">Pré-visualização (impressão sai em paisagem, ocupando a folha toda)</p>

          <div className="flex justify-center bg-concrete-100 p-4">
            <FolhaEtiqueta dados={dados} observacao={observacao} />
          </div>

          <button
            type="button"
            onClick={() => window.print()}
            className="btn-primary mt-4 w-full"
          >
            Imprimir etiqueta
          </button>
        </div>
      </div>

      <EstiloImpressaoEtiqueta />
    </div>,
    document.body
  );
}

// Layout da etiqueta em si. Usado pelo modal acima e pela Estacao de impressao (PC que
// imprime as etiquetas vindas do coletor). Pra sair sozinho na folha, tem que estar dentro
// de um #etiqueta-portal-root fora do #root, junto com <EstiloImpressaoEtiqueta />.
export function FolhaEtiqueta({ dados, observacao }: { dados: DadosEtiqueta; observacao: string }) {
  const svgRef = useRef<SVGSVGElement>(null);

  const pesoTotal = calcularPesoTotal(dados.quantidade, dados.qtPorCx, dados.pesoCaixa);

  useEffect(() => {
    if (!svgRef.current) return;
    const valor = dados.codigoBarras?.trim() || dados.produtoCodigo;
    try {
      JsBarcode(svgRef.current, valor, {
        format: 'CODE128',
        width: 2,
        height: 60,
        displayValue: false,
        margin: 0,
      });
    } catch {
      // codigo com caracteres invalidos pro formato -- deixa svg vazio, numero grande ainda aparece embaixo
    }
  }, [dados.codigoBarras, dados.produtoCodigo]);

  return (
    <div
      id="etiqueta-print"
      className="flex h-[382px] w-[600px] border-2 border-slate-800 bg-white text-slate-900"
    >
      <div className="etq-col-dados flex w-[230px] flex-col border-r-2 border-slate-800">
        <div className="etq-obs flex-1 border-b-2 border-slate-800 p-2">
          <div className="etq-obs-label text-xs font-semibold text-slate-500">Observação</div>
          <div className="etq-obs-texto whitespace-pre-wrap text-sm">{observacao}</div>
        </div>
        <LinhaEtiqueta label="Endereço" valor={dados.enderecoCodigo} />
        <LinhaEtiqueta label="Dt Entrada" valor={formatarData(dados.criadoEm)} />
        <LinhaEtiqueta label="Lote" valor={dados.lote ?? '—'} />
        <LinhaEtiqueta label="Quantidade" valor={formatarQtdCx(dados.quantidade, dados.qtPorCx, dados.unidade)} />
        <LinhaEtiqueta
          label="Peso"
          valor={pesoTotal != null ? `${pesoTotal.toFixed(2)} KG` : dados.pesoCaixa == null ? 'cadastrar peso da caixa' : 'sem qtd/caixa'}
          ultima
        />
      </div>

      <div className="flex flex-1 flex-col items-center justify-between p-3">
        <div className="text-center leading-tight">
          <div className="etq-data-label text-xs font-semibold text-slate-500">Dt Validade</div>
          <div className="etq-data-valor text-6xl font-bold">{formatarData(dados.validade)}</div>
        </div>

        <div className="text-center leading-tight">
          <div className="etq-data-label text-xs font-semibold text-slate-500">Produto</div>
          <div className="etq-data-valor text-3xl font-bold leading-snug">{`${dados.produtoNome} (${dados.produtoCodigo})`}</div>
        </div>

        <svg ref={svgRef} className="etq-barcode w-full" />
        <div className="etq-num-barras text-center text-xl font-bold tracking-wider">
          {dados.codigoBarras?.trim() || dados.produtoCodigo}
        </div>
      </div>
    </div>
  );
}

export function EstiloImpressaoEtiqueta() {
  return (
    <style>{`
      @page { size: A4 landscape; margin: 10mm; }
      @media print {
        html, body { margin: 0; }
        #root { display: none !important; }
        #etiqueta-portal-root * { visibility: hidden; }
        #etiqueta-print, #etiqueta-print * { visibility: visible; }
        #etiqueta-print {
          position: fixed;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%) scale(1.7);
          transform-origin: center;
        }
        .etiqueta-fora-impressao { box-shadow: none; }
      }
    `}</style>
  );
}

function LinhaEtiqueta({ label, valor, ultima }: { label: string; valor: string; ultima?: boolean }) {
  return (
    <div className={`etq-linha px-2 py-1 text-xs ${ultima ? '' : 'border-b border-slate-300'}`}>
      <span className="font-semibold text-slate-500">{label}:</span> {valor}
    </div>
  );
}
