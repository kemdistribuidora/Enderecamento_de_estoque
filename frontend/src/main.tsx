import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import App from './App';
import PinGate from './components/PinGate';
import ColetorPage from './pages/ColetorPage';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <PinGate>
        <Routes>
          {/* coletor (celular) fica fora do layout com menu lateral */}
          <Route path="/coletor" element={<ColetorPage />} />
          <Route path="/*" element={<App />} />
        </Routes>
      </PinGate>
    </BrowserRouter>
  </React.StrictMode>
);
