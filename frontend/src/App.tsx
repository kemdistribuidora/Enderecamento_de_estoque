import { useState } from 'react';
import { Route, Routes } from 'react-router-dom';
import Sidebar from './components/Sidebar';
import AlertaBell from './components/AlertaBell';
import MapaPage from './pages/MapaPage';
import CadastroPage from './pages/CadastroPage';
import ImportacaoPage from './pages/ImportacaoPage';
import PosicionamentoPage from './pages/PosicionamentoPage';
import HistoricoPage from './pages/HistoricoPage';
import CurvaAbcPage from './pages/CurvaAbcPage';
import ValidadePage from './pages/ValidadePage';
import DashboardPage from './pages/DashboardPage';
import ContagemPage from './pages/ContagemPage';
import EstoqueTotalPage from './pages/EstoqueTotalPage';
import EstacaoImpressaoPage from './pages/EstacaoImpressaoPage';
import EtiquetasQrPage from './pages/EtiquetasQrPage';

export default function App() {
  const [collapsed, setCollapsed] = useState(false);

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-concrete-100">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b-4 border-rust-600 bg-steel-900 px-4 text-concrete-100">
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="rounded-tag p-1.5 text-steel-300 hover:bg-steel-700 hover:text-white"
          title={collapsed ? 'Expandir menu' : 'Recolher menu'}
        >
          <svg
            className="h-5 w-5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
        <img src="/logo.png" alt="Logo" className="h-9 w-9" />
        <span className="whitespace-nowrap font-display text-xl font-bold">
          Endereçamento de Estoque
        </span>
        <div className="ml-auto">
          <AlertaBell />
        </div>
      </header>
      <div className="flex min-h-0 flex-1">
        <Sidebar collapsed={collapsed} onExpand={() => setCollapsed(false)} />
        <main className="min-w-0 flex-1 overflow-y-auto px-5 py-5 sm:px-8 sm:py-6">
          <Routes>
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/" element={<MapaPage />} />
            <Route path="/cadastro" element={<CadastroPage />} />
            <Route path="/importacao" element={<ImportacaoPage />} />
            <Route path="/posicionamento" element={<PosicionamentoPage />} />
            <Route path="/historico" element={<HistoricoPage />} />
            <Route path="/curva-abc" element={<CurvaAbcPage />} />
            <Route path="/validade" element={<ValidadePage />} />
            <Route path="/contagem" element={<ContagemPage />} />
            <Route path="/estoque-total" element={<EstoqueTotalPage />} />
            <Route path="/estacao-impressao" element={<EstacaoImpressaoPage />} />
            <Route path="/etiquetas-qr" element={<EtiquetasQrPage />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}
