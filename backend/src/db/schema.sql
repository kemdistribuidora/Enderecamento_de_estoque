CREATE TABLE IF NOT EXISTS produtos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  codigo TEXT NOT NULL UNIQUE,
  nome TEXT NOT NULL,
  codigo_barras TEXT NOT NULL,
  peso_caixa REAL,
  -- unidades por caixa fechada, vindo do Winthor; NULL = produto sem embalagem em
  -- caixa conhecida. Saldo (estoque_erp_saldo.saldo / estoque_posicoes.quantidade)
  -- SEMPRE fica em UN -- qt_por_cx e so pra converter em CX na exibicao.
  qt_por_cx INTEGER,
  -- unidade de venda do Winthor (P.UNIDADE: UN, KG...), so rotulo na exibicao das
  -- quantidades. NULL = nao veio no import, exibe como UN.
  unidade TEXT,
  -- marcador visual escolhido no mapa (chave da paleta fixa do frontend, ex: "azul");
  -- NULL = sem marcador. Fica no produto, entao aparece em todas as posicoes dele.
  cor_marcador TEXT
);

CREATE TABLE IF NOT EXISTS setores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nome TEXT NOT NULL,
  ordem INTEGER NOT NULL UNIQUE
);

-- apos_prateleira_ordem = ordem da prateleira do mesmo setor logo antes deste corredor
-- na sequencia fisica (prateleira/corredor/prateleira/...). Antes so dava pra derivar
-- isso pelo indice (corredor[i] sempre depois de prateleira[i]), mas isso assumia
-- N corredores -> N+1 prateleiras sempre alternadas; com prateleiras extras (2+ juntas,
-- sem corredor entre elas) essa suposicao quebra, entao vira coluna explicita.
CREATE TABLE IF NOT EXISTS corredores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  setor_id INTEGER NOT NULL REFERENCES setores(id) ON DELETE CASCADE,
  letra TEXT NOT NULL,
  ordem INTEGER NOT NULL,
  apos_prateleira_ordem INTEGER NOT NULL DEFAULT 0,
  -- motor (evaporador) que fica no corredor, so rotulo no mapa. NULL = sem motor identificado.
  motor TEXT,
  UNIQUE (setor_id, letra),
  UNIQUE (setor_id, ordem)
);

-- ordem = posicao global da prateleira na sequencia fisica do setor (prateleira 0,
-- prateleira 1, ...), usada tambem em custoDistancia (endereco.service.ts) pra saber
-- o quao perto duas prateleiras estao. Nao assume mais 1 corredor entre cada par:
-- duas prateleiras podem ficar lado a lado sem corredor entre elas (ver corredores.apos_prateleira_ordem).
-- letra/lado = dona da prateleira (quem da o endereco). Pra prateleiras "padrao" (uma
-- entre cada corredor) segue a regra antiga -- corredor a esquerda lado D, excecao a
-- primeira (corredor[0] lado E) -- calculada e gravada na hora de criar (endereco.service.ts,
-- donoPrateleira). Prateleiras extras tem letra/lado definidos direto, sem formula.
CREATE TABLE IF NOT EXISTS prateleiras (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  setor_id INTEGER NOT NULL REFERENCES setores(id) ON DELETE CASCADE,
  ordem INTEGER NOT NULL,
  letra TEXT NOT NULL DEFAULT '',
  lado TEXT NOT NULL DEFAULT 'D' CHECK (lado IN ('E', 'D')),
  -- colunas vazias (passagem) desenhadas antes da posicao 1 no mapa, sem endereco nelas.
  -- Ex: AD/BE comecam com passagem de 2 colunas, mas a numeracao comeca do 1 depois dela.
  colunas_antes INTEGER NOT NULL DEFAULT 0,
  -- parede logo depois da prateleira (rotulo no mapa) e a 1a das 2 colunas da porta nela.
  -- NULL = sem parede.
  parede_depois TEXT,
  porta_coluna INTEGER,
  UNIQUE (setor_id, ordem)
);

-- bloqueado/bloqueio_motivo = flag informativo (posicao ou produto nela com problema --
-- avaria, aguardando qualidade, prateleira quebrada etc). NAO trava ocupar/liberar/retirar:
-- so mostra alerta visual pra quem opera decidir o que fazer. Vale mesmo com endereco livre
-- (ex: prateleira com defeito fisico, sem produto nenhum).
CREATE TABLE IF NOT EXISTS enderecos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prateleira_id INTEGER NOT NULL REFERENCES prateleiras(id) ON DELETE CASCADE,
  corredor TEXT NOT NULL,
  lado TEXT NOT NULL CHECK (lado IN ('E', 'D')),
  andar INTEGER NOT NULL,
  posicao INTEGER NOT NULL,
  -- coluna fisica no mapa (contando colunas_antes da prateleira). NULL = colunas_antes + posicao.
  -- Preenchida quando a numeracao segue direto por cima de um buraco (ex: AD andar 1:
  -- ...12, passagem, 13... enquanto o andar 3 tem 13/14 em cima da passagem).
  coluna INTEGER,
  codigo TEXT NOT NULL UNIQUE,
  bloqueado INTEGER NOT NULL DEFAULT 0,
  bloqueio_motivo TEXT,
  UNIQUE (prateleira_id, andar, posicao)
);

-- status (livre/ocupado) NAO fica coluna aqui: eh derivado da presenca em estoque_posicoes,
-- assim evita dessincronia entre coluna e realidade.
-- validade aqui = validade da unidade que vence primeiro naquele pallet/posicao
-- (nao eh mais dado mestre do produto: mesmo produto pode ter lotes com validades diferentes)
CREATE TABLE IF NOT EXISTS estoque_posicoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  produto_id INTEGER NOT NULL REFERENCES produtos(id) ON DELETE CASCADE,
  endereco_id INTEGER NOT NULL UNIQUE REFERENCES enderecos(id) ON DELETE CASCADE,
  quantidade INTEGER NOT NULL DEFAULT 0,
  validade TEXT NOT NULL,
  lote TEXT,
  criado_em TEXT
);

CREATE INDEX IF NOT EXISTS idx_produtos_nome ON produtos(nome);
CREATE INDEX IF NOT EXISTS idx_produtos_codigo ON produtos(codigo);
CREATE INDEX IF NOT EXISTS idx_estoque_produto ON estoque_posicoes(produto_id);
CREATE INDEX IF NOT EXISTS idx_corredores_setor ON corredores(setor_id);
CREATE INDEX IF NOT EXISTS idx_prateleiras_setor ON prateleiras(setor_id);
CREATE INDEX IF NOT EXISTS idx_enderecos_prateleira ON enderecos(prateleira_id);

-- Saldo importado do Winthor (ERP), so pra conferencia/reconciliacao contra a
-- ocupacao fisica em estoque_posicoes. NUNCA usado como fonte de posicao fisica.
-- saldo (e as quantidades de estoque_posicoes/movimentacoes/contagens) pode ser
-- fracionado (produto KG, ate 6 casas): coluna declarada INTEGER, mas afinidade INTEGER do
-- SQLite guarda 1684.089 como REAL sem cortar (so converte quando nao perde valor).
-- Tabela nao e recriada so pra trocar o tipo declarado (Turso remoto ja tem dados).
CREATE TABLE IF NOT EXISTS estoque_erp_saldo (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  produto_id INTEGER NOT NULL REFERENCES produtos(id) ON DELETE CASCADE,
  filial TEXT NOT NULL,
  saldo INTEGER NOT NULL,
  atualizado_em TEXT NOT NULL,
  UNIQUE (produto_id, filial)
);

-- Historico de entrada/saida. Saida NAO apaga o rastro: nasce com status 'standby'
-- (endereco ja fica livre de verdade, mas da pra desfazer enquanto ninguem reocupou
-- aquele endereco -- protege contra erro de digitacao). 'revertida' = foi desfeita.
-- Sem usuario/login no sistema ainda, entao sem coluna de quem fez -- soh o que e quando.
-- transferencia_endereco_id != NULL = par saida/entrada de um mover pallet (aponta pro
-- OUTRO endereco da transferencia). Nao e' consumo real, entao fica fora de giro/curva ABC.
CREATE TABLE IF NOT EXISTS movimentacoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tipo TEXT NOT NULL CHECK (tipo IN ('entrada', 'saida')),
  produto_id INTEGER NOT NULL REFERENCES produtos(id) ON DELETE CASCADE,
  endereco_id INTEGER NOT NULL REFERENCES enderecos(id) ON DELETE CASCADE,
  quantidade INTEGER NOT NULL,
  validade TEXT NOT NULL,
  lote TEXT,
  status TEXT NOT NULL DEFAULT 'confirmada' CHECK (status IN ('confirmada', 'standby', 'revertida')),
  criado_em TEXT NOT NULL,
  transferencia_endereco_id INTEGER REFERENCES enderecos(id) ON DELETE SET NULL,
  -- so na saida de /liberar: data de entrada do pallet (estoque_posicoes.criado_em), pro
  -- desfazer devolver a posicao com a mesma data da etiqueta
  posicao_criado_em TEXT
);

CREATE INDEX IF NOT EXISTS idx_movimentacoes_produto ON movimentacoes(produto_id);
CREATE INDEX IF NOT EXISTS idx_movimentacoes_endereco ON movimentacoes(endereco_id);
CREATE INDEX IF NOT EXISTS idx_movimentacoes_criado_em ON movimentacoes(criado_em);

-- Contagem ciclica (inventario rotativo): registro de toda contagem fisica feita, mesmo
-- quando bate com o sistema (divergencia = 0) -- serve de log/auditoria de que aquela
-- posicao foi conferida. Quando divergencia != 0, a rota tambem ajusta estoque_posicoes.quantidade
-- na hora e gera uma movimentacao normal (entrada/saida) refletindo o ajuste.
CREATE TABLE IF NOT EXISTS contagens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endereco_id INTEGER NOT NULL REFERENCES enderecos(id) ON DELETE CASCADE,
  produto_id INTEGER NOT NULL REFERENCES produtos(id) ON DELETE CASCADE,
  quantidade_sistema INTEGER NOT NULL,
  quantidade_contada INTEGER NOT NULL,
  divergencia INTEGER NOT NULL,
  criado_em TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contagens_endereco ON contagens(endereco_id);
CREATE INDEX IF NOT EXISTS idx_contagens_criado_em ON contagens(criado_em);

-- Historico dos uploads do arquivo Winthor (D860): 1 linha por import confirmado, com os
-- totais por status da reconciliacao. Arquivo pode ser parcial (filtrado por produto/
-- fornecedor), entao produto fora do arquivo nao aparece aqui e nao teve saldo alterado.
CREATE TABLE IF NOT EXISTS importacoes_saldo (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  criado_em TEXT NOT NULL,
  nome_arquivo TEXT,
  linhas_lidas INTEGER NOT NULL,
  linhas_bloqueadas INTEGER NOT NULL,
  produtos_arquivo INTEGER NOT NULL,
  produtos_novos INTEGER NOT NULL,
  novo INTEGER NOT NULL,
  sem_mudanca INTEGER NOT NULL,
  entrou INTEGER NOT NULL,
  saiu INTEGER NOT NULL,
  sobra INTEGER NOT NULL
);

-- Foto de cada produto do arquivo no momento do import: saldo antes/depois e como ficou
-- a conta posicionado + nao_posicionado = saldo_novo (sobra > 0 quando o posicionado
-- passa do saldo -- algo saiu no Winthor e nao foi retirado da posicao).
-- codigo/nome copiados (nao so FK) pra historico continuar legivel mesmo se produto mudar.
CREATE TABLE IF NOT EXISTS importacoes_saldo_itens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  importacao_id INTEGER NOT NULL REFERENCES importacoes_saldo(id) ON DELETE CASCADE,
  produto_id INTEGER REFERENCES produtos(id) ON DELETE SET NULL,
  codigo TEXT NOT NULL,
  nome TEXT NOT NULL,
  saldo_anterior REAL,
  saldo_novo REAL NOT NULL,
  posicionado REAL NOT NULL,
  nao_posicionado REAL NOT NULL,
  sobra REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('novo', 'sem_mudanca', 'entrou', 'saiu', 'sobra')),
  -- 1 = sobra baixada automatico no confirmar (produto estava numa posicao so)
  baixa_automatica INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_importacoes_itens_importacao ON importacoes_saldo_itens(importacao_id);

-- Fila de impressao de etiqueta: o coletor (celular) nao alcanca a impressora da rede local
-- e o backend (Render) tambem nao. Celular grava o job aqui; a tela "Estacao de impressao"
-- aberta no PC da impressora busca os pendentes e imprime pelo navegador.
-- dados = JSON com o mesmo formato de DadosEtiqueta do frontend (foto do pallet na hora da
-- entrada, pra etiqueta sair igual mesmo se produto/posicao mudarem depois).
CREATE TABLE IF NOT EXISTS etiquetas_impressao (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dados TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente' CHECK (status IN ('pendente', 'impressa')),
  criado_em TEXT NOT NULL,
  impresso_em TEXT
);

CREATE INDEX IF NOT EXISTS idx_etiquetas_status ON etiquetas_impressao(status);
