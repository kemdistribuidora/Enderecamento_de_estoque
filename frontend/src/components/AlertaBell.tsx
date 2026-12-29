import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertasCabecalho, buscarAlertas } from '../api/client';

// Economia de rows read no Turso (e de horas do Render): o sino roda em toda aba aberta, entao
// atualiza a cada 5 min, para quando a aba fica escondida e atualiza ao voltar pra ela
// (no maximo 1x por minuto) ou ao clicar no sino.
const INTERVALO_MS = 5 * 60_000;
const MINIMO_AO_VOLTAR_MS = 60_000;

export default function AlertaBell() {
  const navigate = useNavigate();
  const [aberto, setAberto] = useState(false);
  const [contagens, setContagens] = useState<AlertasCabecalho | null>(null);
  const ultimaCargaRef = useRef(0);

  function carregar() {
    ultimaCargaRef.current = Date.now();
    buscarAlertas()
      .then(setContagens)
      .catch(() => {}); // rede oscilando: tenta de novo no proximo ciclo
  }

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const parar = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const iniciar = () => {
      parar();
      timer = setInterval(carregar, INTERVALO_MS);
    };
    const aoMudarVisibilidade = () => {
      if (document.hidden) return parar();
      if (Date.now() - ultimaCargaRef.current >= MINIMO_AO_VOLTAR_MS) carregar();
      iniciar();
    };
    if (!document.hidden) {
      carregar();
      iniciar();
    }
    document.addEventListener('visibilitychange', aoMudarVisibilidade);
    return () => {
      parar();
      document.removeEventListener('visibilitychange', aoMudarVisibilidade);
    };
  }, []);

  // Emergencias de vencimento fora do sino enquanto a tela Validade esta oculta (voltando,
  // incluir a contagem no GET /dashboard/alertas, nao no /kpis).
  const total = contagens ? contagens.divergencias + contagens.bloqueios : 0;

  function irPara(rota: string) {
    setAberto(false);
    navigate(rota);
  }

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => {
          setAberto((v) => !v);
          carregar();
        }}
        className="relative rounded-tag p-1.5 text-steel-300 hover:bg-steel-700 hover:text-white"
        title="Alertas"
      >
        <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        {total > 0 && (
          <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-signal-red600 px-1 text-[10px] font-medium leading-none text-white">
            {total}
          </span>
        )}
      </button>

      {aberto && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setAberto(false)} />
          <div className="panel absolute right-0 z-20 mt-2 w-72 py-1 text-sm">
            {!contagens && <p className="px-3 py-2 text-steel-400">Carregando...</p>}
            {contagens && total === 0 && <p className="px-3 py-2 text-ink-600">Sem alertas no momento.</p>}
            {contagens && contagens.divergencias > 0 && (
              <ItemAlerta
                texto={`${contagens.divergencias} produto(s) com divergência de estoque`}
                onClick={() => irPara('/posicionamento')}
              />
            )}
            {contagens && contagens.bloqueios > 0 && (
              <ItemAlerta texto={`${contagens.bloqueios} posição(ões) bloqueada(s)`} onClick={() => irPara('/')} />
            )}
          </div>
        </>
      )}
    </div>
  );
}

function ItemAlerta({ texto, onClick }: { texto: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="block w-full px-3 py-2 text-left text-ink-900 hover:bg-concrete-100"
    >
      {texto}
    </button>
  );
}
