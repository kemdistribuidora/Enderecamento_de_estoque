export type StatusValidade = 'emergencia' | 'proximo' | 'normal';

export interface Produto {
  id: number;
  codigo: string;
  nome: string;
  codigo_barras: string;
  peso_caixa: number | null;
  qt_por_cx: number | null;
  unidade: string | null;
}

export interface ProdutoComPosicoes extends Produto {
  posicoes: Array<{
    endereco_id: number;
    codigo_endereco: string;
    quantidade: number;
    setor_id: number;
    validade: string;
    lote: string | null;
    status_validade: StatusValidade;
  }>;
}

export interface EnderecoComStatus {
  id: number;
  prateleira_id: number;
  corredor: string;
  lado: 'E' | 'D';
  andar: number;
  posicao: number;
  coluna?: number | null; // coluna fisica no mapa quando difere de colunasAntes + posicao
  codigo: string;
  bloqueado: boolean;
  bloqueio_motivo: string | null;
  status: 'livre' | 'ocupado';
  produto: {
    id: number;
    codigo: string;
    nome: string;
    codigo_barras: string;
    peso_caixa: number | null;
    qt_por_cx: number | null;
    unidade: string | null;
    cor_marcador: string | null;
    quantidade: number;
    validade: string;
    lote: string | null;
    criado_em: string | null;
    status_validade: StatusValidade;
  } | null;
}

export interface Setor {
  id: number;
  nome: string;
  ordem: number;
}

export interface PrateleiraComPosicoes {
  id: number;
  ordem: number;
  dono: { letra: string; lado: 'E' | 'D' };
  colunasAntes: number; // passagem desenhada antes da posicao 1
  paredeDepois: string | null; // rotulo da parede logo depois da prateleira
  portaColuna: number | null; // 1a das 2 colunas da porta nessa parede
  posicoes: EnderecoComStatus[];
}

export interface MapaSetor {
  setor: Setor;
  corredores: Array<{ letra: string; aposPrateleiraOrdem: number; motor: string | null }>;
  prateleiras: PrateleiraComPosicoes[];
}

export interface KpisDashboard {
  acuracia_estoque: { status: 'ok' | 'sem_dados'; percentual: number | null; total_produtos: number; produtos_com_divergencia: number };
  ocupacao_por_setor: Array<{ setor_id: number; setor_nome: string; total_enderecos: number; ocupados: number; percentual: number | null }>;
  giro_medio: { status: 'ok' | 'sem_dados'; valor: number | null; produtos_com_giro: number };
  vencimento: { emergencias: number; proximos: number };
}
