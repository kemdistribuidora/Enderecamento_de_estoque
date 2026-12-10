-- Agente sob demanda: o WMS nao consulta o Oracle direto (IP liberado so pra rede da Kem).
-- O backend grava um pedido aqui quando o operador clica "Buscar no WinThor"; o agente
-- (servico no servidor da Kem, "npm run sob-demanda") le os pedidos pendentes a cada poucos
-- segundos, sincroniza estoque + produtos e marca o pedido como ok/erro.
-- O Oracle so e consultado quando existe pedido.

CREATE TABLE IF NOT EXISTS sync_pedidos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pedido_em TEXT NOT NULL,                     -- ISO -03:00
  status TEXT NOT NULL DEFAULT 'pendente',     -- pendente | executando | ok | erro | expirado
  iniciado_em TEXT,
  concluido_em TEXT,
  resumo TEXT,                                 -- ex: "estoque incremental ok (31 lidas, 2 gravadas); ..."
  erro TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_pedidos_status ON sync_pedidos (status, id);

-- Sinal de vida do agente (1 linha): o backend avisa "agente fora do ar" na hora, sem esperar
-- o pedido expirar.
CREATE TABLE IF NOT EXISTS sync_agente (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ultimo_sinal TEXT NOT NULL,                  -- ISO -03:00
  iniciado_em TEXT,
  maquina TEXT
);
