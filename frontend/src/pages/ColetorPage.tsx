import { FormEvent, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  baixarParcialEndereco,
  buscarEnderecoPorCodigo,
  buscarEtiqueta,
  buscarProdutoDetalhe,
  buscarProdutos,
  enfileirarEtiqueta,
  liberarEndereco,
  ocuparEndereco,
  reimprimirEtiqueta,
} from '../api/client';
import CameraScannerModal from '../components/CameraScannerModal';
import type { DadosEtiqueta } from '../components/EtiquetaModal';
import { EnderecoComStatus, Produto, ProdutoComPosicoes } from '../types';
import { DATA_MAX, DATA_MIN, formatarData, isDataIsoValida } from '../utils/data';
import { formatarQtdCx } from '../utils/quantidade';
import { BADGE_STATUS_VALIDADE, ROTULO_STATUS_VALIDADE } from '../utils/statusValidade';

// Coletor movel (celular do operador): fora do layout com menu lateral, tela cheia e botoes
// grandes. Entrada grava a posicao e manda a etiqueta pra fila da Estacao de impressao (PC
// da impressora); Saida le o QR code colado na posicao e da baixa nela.
type Modo = 'inicio' | 'entrada' | 'saida';

// tempo entre consultas do status da etiqueta na fila (celular esperando o PC imprimir)
const INTERVALO_STATUS_ETIQUETA_MS = 2500;
const MAX_RESULTADOS_BUSCA = 20;

export default function ColetorPage() {
  const [modo, setModo] = useState<Modo>('inicio');

  return (
    <div className="min-h-screen bg-concrete-100">
      <header className="sticky top-0 z-10 flex h-14 items-center gap-3 border-b-4 border-rust-600 bg-steel-900 px-4 text-concrete-100">
        {modo === 'inicio' ? (
          <img src="/logo.png" alt="Logo" className="h-8 w-8" />
        ) : (
          <button type="button" onClick={() => setModo('inicio')} className="-ml-1 px-1 text-2xl leading-none text-steel-300">
            ←
          </button>
        )}
        <span className="font-display text-xl font-bold">
          {modo === 'inicio' ? 'Coletor' : modo === 'entrada' ? 'Entrada' : 'Saída'}
        </span>
      </header>

      <main className="mx-auto max-w-md px-4 py-5">
        {modo === 'inicio' && (
          <div className="space-y-4">
            <button
              type="button"
              onClick={() => setModo('entrada')}
              className="flex h-32 w-full items-center justify-center rounded-soft bg-rust-600 font-display text-3xl font-bold uppercase tracking-wide text-white shadow-md active:bg-rust-700"
            >
              Entrada
            </button>
            <button
              type="button"
              onClick={() => setModo('saida')}
              className="flex h-32 w-full items-center justify-center rounded-soft bg-steel-900 font-display text-3xl font-bold uppercase tracking-wide text-white shadow-md active:bg-steel-700"
            >
              Saída
            </button>
            <Link to="/" className="block pt-4 text-center text-sm text-steel-400 underline">
              Abrir sistema completo
            </Link>
          </div>
        )}
        {modo === 'entrada' && <EntradaColetor />}
        {modo === 'saida' && <SaidaColetor />}
      </main>
    </div>
  );
}

type ConferenciaEndereco =
  | { estado: 'vazio' }
  | { estado: 'buscando' }
  | { estado: 'erro'; mensagem: string }
  | { estado: 'ok'; endereco: EnderecoComStatus };

function EntradaColetor() {
  const [produto, setProduto] = useState<Produto | null>(null);
  const [quantidade, setQuantidade] = useState('');
  const [validade, setValidade] = useState('');
  const [lote, setLote] = useState('');
  const [codigoEndereco, setCodigoEndereco] = useState('');
  const [camaraAberta, setCamaraAberta] = useState(false);
  const [conferencia, setConferencia] = useState<ConferenciaEndereco>({ estado: 'vazio' });
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState('');
  const [concluida, setConcluida] = useState<{ dados: DadosEtiqueta; etiquetaId: number | null } | null>(null);

  // confere o codigo digitado enquanto o operador escreve (existe? livre? bloqueado?)
  useEffect(() => {
    const codigo = codigoEndereco.trim().toUpperCase();
    if (!codigo) {
      setConferencia({ estado: 'vazio' });
      return;
    }
    setConferencia({ estado: 'buscando' });
    let cancelado = false;
    const timer = setTimeout(() => {
      buscarEnderecoPorCodigo(codigo)
        .then((endereco) => !cancelado && setConferencia({ estado: 'ok', endereco }))
        .catch((err: any) => {
          if (cancelado) return;
          const naoExiste = String(err.message).toLowerCase().includes('nao encontrado');
          setConferencia({ estado: 'erro', mensagem: naoExiste ? `Posição ${codigo} não existe` : err.message });
        });
    }, 400);
    return () => {
      cancelado = true;
      clearTimeout(timer);
    };
  }, [codigoEndereco]);

  function novaEntrada() {
    setProduto(null);
    setQuantidade('');
    setValidade('');
    setLote('');
    setCodigoEndereco('');
    setCamaraAberta(false);
    setErro('');
    setConcluida(null);
  }

  async function handleSalvar(e: FormEvent) {
    e.preventDefault();
    if (!produto) return;
    const qtd = Number(quantidade.replace(',', '.'));
    if (!qtd || qtd <= 0) {
      setErro('Informe a quantidade.');
      return;
    }
    if (!isDataIsoValida(validade)) {
      setErro('Validade inválida. Confira dia, mês e ano.');
      return;
    }
    if (conferencia.estado !== 'ok' || conferencia.endereco.status !== 'livre') {
      setErro('Digite uma posição livre.');
      return;
    }
    const endereco = conferencia.endereco;
    if (endereco.bloqueado && !window.confirm(`Posição ${endereco.codigo} está bloqueada (${endereco.bloqueio_motivo ?? 'sem motivo'}). Guardar mesmo assim?`)) {
      return;
    }

    setSalvando(true);
    setErro('');
    try {
      const loteLimpo = lote.trim() || null;
      const resultado = await ocuparEndereco(endereco.id, produto.id, qtd, validade, loteLimpo);
      const dados: DadosEtiqueta = {
        enderecoCodigo: endereco.codigo,
        produtoNome: produto.nome,
        produtoCodigo: produto.codigo,
        codigoBarras: produto.codigo_barras,
        pesoCaixa: produto.peso_caixa,
        qtPorCx: produto.qt_por_cx,
        unidade: produto.unidade,
        quantidade: qtd,
        validade,
        lote: loteLimpo,
        criadoEm: resultado.criado_em,
      };
      // entrada ja esta gravada: se a fila falhar, a tela de concluido oferece reenviar
      const etiqueta = await enfileirarEtiqueta(dados).catch(() => null);
      setConcluida({ dados, etiquetaId: etiqueta?.id ?? null });
    } catch (err: any) {
      setErro(err.message ?? 'Erro ao salvar entrada.');
    } finally {
      setSalvando(false);
    }
  }

  if (concluida) {
    return <EntradaConcluida dados={concluida.dados} etiquetaIdInicial={concluida.etiquetaId} onNova={novaEntrada} />;
  }

  if (!produto) {
    return <EscolherProduto onEscolher={setProduto} />;
  }

  const qtdNumero = Number(quantidade.replace(',', '.'));

  return (
    <form onSubmit={handleSalvar} className="space-y-4">
      <div className="panel flex items-start justify-between gap-3 p-3">
        <div className="min-w-0">
          <p className="font-semibold text-ink-900">{produto.nome}</p>
          <p className="data-code text-xs text-steel-400">
            {produto.codigo} · {produto.codigo_barras}
          </p>
        </div>
        <button type="button" onClick={() => setProduto(null)} className="shrink-0 text-sm text-rust-600 underline">
          Trocar
        </button>
      </div>

      <label className="block text-sm">
        <span className="mb-1 block font-medium text-ink-600">Quantidade ({produto.unidade || 'UN'})</span>
        <input
          inputMode="decimal"
          value={quantidade}
          onChange={(e) => setQuantidade(e.target.value)}
          className="input text-lg"
          autoFocus
        />
        {qtdNumero > 0 && produto.qt_por_cx ? (
          <span className="mt-1 block text-xs text-steel-400">= {formatarQtdCx(qtdNumero, produto.qt_por_cx, produto.unidade)}</span>
        ) : null}
      </label>

      <label className="block text-sm">
        <span className="mb-1 block font-medium text-ink-600">Validade</span>
        <input type="date" min={DATA_MIN} max={DATA_MAX} value={validade} onChange={(e) => setValidade(e.target.value)} className="input text-lg" />
      </label>

      <label className="block text-sm">
        <span className="mb-1 block font-medium text-ink-600">Lote (opcional)</span>
        <input value={lote} onChange={(e) => setLote(e.target.value)} className="input text-lg" />
      </label>

      <div className="text-sm">
        <span className="mb-1 block font-medium text-ink-600">Posição</span>
        <button
          type="button"
          onClick={() => setCamaraAberta(true)}
          className="mb-2 flex h-16 w-full items-center justify-center gap-2 rounded-soft bg-steel-900 font-display text-xl font-bold uppercase tracking-wide text-white shadow-md active:bg-steel-700"
        >
          📷 Ler QR da posição
        </button>
        <input
          value={codigoEndereco}
          onChange={(e) => setCodigoEndereco(e.target.value.toUpperCase())}
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          className="input data-code text-lg"
          placeholder="Ou digite. Ex: AD0102"
          aria-label="Código da posição"
        />
        <StatusPosicao conferencia={conferencia} />
      </div>

      {camaraAberta && (
        <CameraScannerModal
          apenasQr
          titulo="Ler QR da posição"
          onDecode={(codigo) => {
            setCamaraAberta(false);
            // mesma conferencia do digitado (existe? livre? bloqueada?) roda pelo useEffect
            setCodigoEndereco(codigo.trim().toUpperCase());
          }}
          onClose={() => setCamaraAberta(false)}
        />
      )}

      {erro && <p className="text-sm text-signal-red600">{erro}</p>}

      <button
        type="submit"
        disabled={salvando || conferencia.estado !== 'ok' || conferencia.endereco.status !== 'livre'}
        className="btn-primary w-full py-4 text-base"
      >
        {salvando ? 'Salvando...' : 'Salvar e imprimir'}
      </button>
    </form>
  );
}

function StatusPosicao({ conferencia }: { conferencia: ConferenciaEndereco }) {
  if (conferencia.estado === 'vazio') return null;
  if (conferencia.estado === 'buscando') return <span className="mt-1 block text-xs text-steel-400">Conferindo...</span>;
  if (conferencia.estado === 'erro') return <span className="mt-1 block text-sm font-medium text-signal-red600">{conferencia.mensagem}</span>;

  const { endereco } = conferencia;
  if (endereco.status === 'ocupado') {
    return (
      <span className="mt-1 block text-sm font-medium text-signal-red600">
        Ocupada por {endereco.produto?.nome} ({endereco.produto?.codigo})
      </span>
    );
  }
  if (endereco.bloqueado) {
    return (
      <span className="mt-1 block text-sm font-medium text-signal-amber600">
        {endereco.codigo} livre, mas bloqueada: {endereco.bloqueio_motivo ?? 'sem motivo'}
      </span>
    );
  }
  return <span className="mt-1 block text-sm font-medium text-signal-green600">{endereco.codigo} livre ✓</span>;
}

function EscolherProduto({ onEscolher }: { onEscolher: (p: Produto) => void }) {
  const [busca, setBusca] = useState('');
  const [resultados, setResultados] = useState<ProdutoComPosicoes[]>([]);
  const [buscando, setBuscando] = useState(false);
  const [erro, setErro] = useState('');

  useEffect(() => {
    const termo = busca.trim();
    if (termo.length < 2) {
      setResultados([]);
      return;
    }
    let cancelado = false;
    setBuscando(true);
    const timer = setTimeout(() => {
      buscarProdutos(termo)
        .then((lista) => {
          if (cancelado) return;
          setResultados(lista.slice(0, MAX_RESULTADOS_BUSCA));
          setErro('');
        })
        .catch((err: any) => !cancelado && setErro(err.message ?? 'Erro na busca.'))
        .finally(() => !cancelado && setBuscando(false));
    }, 300);
    return () => {
      cancelado = true;
      clearTimeout(timer);
    };
  }, [busca]);

  return (
    <div className="space-y-3">
      <label className="block text-sm">
        <span className="mb-1 block font-medium text-ink-600">Produto</span>
        <input
          value={busca}
          onChange={(e) => setBusca(e.target.value)}
          className="input text-lg"
          placeholder="Nome, código ou código de barras"
          autoFocus
        />
      </label>
      {buscando && <p className="text-sm text-steel-400">Buscando...</p>}
      {erro && <p className="text-sm text-signal-red600">{erro}</p>}
      {!buscando && busca.trim().length >= 2 && resultados.length === 0 && !erro && (
        <p className="text-sm text-steel-400">Nenhum produto encontrado.</p>
      )}
      <ul className="space-y-2">
        {resultados.map((p) => (
          <li key={p.id}>
            <button type="button" onClick={() => onEscolher(p)} className="panel w-full p-3 text-left active:bg-concrete-200">
              <span className="block font-semibold text-ink-900">{p.nome}</span>
              <span className="data-code block text-xs text-steel-400">
                {p.codigo} · {p.codigo_barras}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function EntradaConcluida({ dados, etiquetaIdInicial, onNova }: { dados: DadosEtiqueta; etiquetaIdInicial: number | null; onNova: () => void }) {
  const [etiquetaId, setEtiquetaId] = useState(etiquetaIdInicial);
  const [impressa, setImpressa] = useState(false);
  const [erro, setErro] = useState(etiquetaIdInicial == null ? 'Entrada salva, mas a etiqueta não foi para a fila.' : '');
  const [enviando, setEnviando] = useState(false);

  // acompanha a fila ate a Estacao de impressao marcar como impressa
  useEffect(() => {
    if (etiquetaId == null || impressa) return;
    const timer = setInterval(() => {
      buscarEtiqueta(etiquetaId)
        .then((e) => e.status === 'impressa' && setImpressa(true))
        .catch(() => {}); // rede oscilando no galpao: tenta de novo no proximo ciclo
    }, INTERVALO_STATUS_ETIQUETA_MS);
    return () => clearInterval(timer);
  }, [etiquetaId, impressa]);

  async function handleImprimirDeNovo() {
    setEnviando(true);
    setErro('');
    try {
      if (etiquetaId == null) {
        setEtiquetaId((await enfileirarEtiqueta(dados)).id);
      } else {
        await reimprimirEtiqueta(etiquetaId);
      }
      setImpressa(false);
    } catch (err: any) {
      setErro(err.message ?? 'Erro ao enviar etiqueta.');
    } finally {
      setEnviando(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="panel space-y-1 p-4">
        <p className="text-lg font-semibold text-signal-green600">✓ Entrada salva</p>
        <p className="text-sm text-ink-900">{dados.produtoNome}</p>
        <p className="text-sm text-ink-600">
          Posição <strong className="data-code">{dados.enderecoCodigo}</strong> · {formatarQtdCx(dados.quantidade, dados.qtPorCx, dados.unidade)} · vence{' '}
          {formatarData(dados.validade)}
        </p>
      </div>

      <div className="panel p-4 text-center">
        {etiquetaId == null ? (
          <p className="text-sm text-signal-red600">{erro}</p>
        ) : impressa ? (
          <p className="text-lg font-semibold text-signal-green600">Etiqueta impressa ✓</p>
        ) : (
          <p className="text-sm text-ink-600">Aguardando impressão no PC...</p>
        )}
        {etiquetaId != null && erro && <p className="mt-1 text-sm text-signal-red600">{erro}</p>}
      </div>

      <button type="button" onClick={onNova} className="btn-primary w-full py-4 text-base">
        Nova entrada
      </button>
      <button type="button" onClick={handleImprimirDeNovo} disabled={enviando} className="btn-secondary w-full py-3">
        {enviando ? 'Enviando...' : etiquetaId == null ? 'Enviar etiqueta' : 'Reimprimir etiqueta'}
      </button>
    </div>
  );
}

// Saida: operador le o QR colado na posicao (guarda so o codigo, ex AD0102) e cai na tela
// daquela posicao, igual clicar nela no mapa do PC. Antes lia o codigo de barras da caixa,
// mas o mesmo produto esta em varias posicoes e o operador tinha que escolher na lista.
function SaidaColetor() {
  const [camaraAberta, setCamaraAberta] = useState(true);
  const [endereco, setEndereco] = useState<EnderecoComStatus | null>(null);
  const [digitado, setDigitado] = useState('');
  const [carregando, setCarregando] = useState(false);
  const [erro, setErro] = useState('');
  const [aviso, setAviso] = useState('');

  async function abrirPosicao(lido: string) {
    const codigo = lido.trim().toUpperCase();
    if (!codigo) return;
    setCarregando(true);
    setErro('');
    setAviso('');
    try {
      setEndereco(await buscarEnderecoPorCodigo(codigo));
      setDigitado('');
    } catch (err: any) {
      const naoExiste = String(err.message).toLowerCase().includes('nao encontrado');
      setErro(naoExiste ? `"${codigo}" não é uma posição. Leia o QR code colado na posição.` : err.message ?? 'Erro ao buscar a posição.');
    } finally {
      setCarregando(false);
    }
  }

  function lerOutra() {
    setEndereco(null);
    setErro('');
    setCamaraAberta(true);
  }

  if (endereco) {
    return (
      <TelaPosicaoSaida
        endereco={endereco}
        onConcluida={(mensagem) => {
          setEndereco(null);
          setAviso(mensagem);
        }}
        onLerOutra={lerOutra}
      />
    );
  }

  return (
    <div className="space-y-4">
      {aviso && <p className="panel border-l-4 border-l-signal-green600 p-3 text-base font-medium text-signal-green600">{aviso}</p>}

      <p className="text-center text-sm text-ink-600">Aponte a câmera para o QR code colado na posição.</p>
      <button
        type="button"
        onClick={() => setCamaraAberta(true)}
        className="flex h-28 w-full items-center justify-center gap-2 rounded-soft bg-steel-900 font-display text-2xl font-bold uppercase tracking-wide text-white shadow-md active:bg-steel-700"
      >
        📷 Ler QR da posição
      </button>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          abrirPosicao(digitado);
        }}
        className="space-y-1"
      >
        <p className="text-sm text-ink-600">Ou digite a posição:</p>
        <div className="flex gap-2">
          <input
            value={digitado}
            onChange={(e) => setDigitado(e.target.value.toUpperCase())}
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            className="input data-code flex-1 text-lg"
            placeholder="Ex: AD0102"
          />
          <button type="submit" disabled={!digitado.trim() || carregando} className="btn-primary px-5">
            Abrir
          </button>
        </div>
      </form>

      {carregando && <p className="text-sm text-steel-400">Buscando posição...</p>}
      {erro && <p className="text-base font-medium text-signal-red600">{erro}</p>}

      {camaraAberta && (
        <CameraScannerModal
          apenasQr
          titulo="Ler QR da posição"
          onDecode={(codigo) => {
            setCamaraAberta(false);
            abrirPosicao(codigo);
          }}
          onClose={() => setCamaraAberta(false)}
        />
      )}
    </div>
  );
}

type AcaoSaida = null | 'tudo' | 'parte';

function TelaPosicaoSaida({
  endereco,
  onConcluida,
  onLerOutra,
}: {
  endereco: EnderecoComStatus;
  onConcluida: (mensagem: string) => void;
  onLerOutra: () => void;
}) {
  const produto = endereco.produto;
  const [acao, setAcao] = useState<AcaoSaida>(null);
  const [qtdParte, setQtdParte] = useState('');
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState('');
  // FEFO: outra posicao do mesmo produto que vence antes desta (so aviso, nao trava)
  const [venceAntes, setVenceAntes] = useState<{ codigo: string; validade: string } | null>(null);

  useEffect(() => {
    if (!produto) return;
    let ativo = true;
    buscarProdutoDetalhe(produto.id)
      .then((detalhe) => {
        if (!ativo) return;
        // posicoes ja vem ordenadas por validade: a primeira que vence antes e' a mais antiga
        const anterior = detalhe.posicoes.find((p) => p.endereco_id !== endereco.id && p.validade < produto.validade);
        setVenceAntes(anterior ? { codigo: anterior.codigo_endereco, validade: anterior.validade } : null);
      })
      .catch(() => {}); // aviso e' extra: sem rede pra ele, segue sem
    return () => {
      ativo = false;
    };
  }, [endereco.id, produto?.id]);

  const bannerBloqueio = endereco.bloqueado && (
    <div className="rounded-soft border-2 border-signal-red600 bg-white p-3 text-sm text-signal-red600">
      <strong>⚠ Posição bloqueada:</strong> {endereco.bloqueio_motivo ?? 'sem motivo'}
    </div>
  );

  if (!produto) {
    return (
      <div className="space-y-4">
        <div className="panel p-4 text-center">
          <p className="data-code text-4xl font-bold text-ink-900">{endereco.codigo}</p>
          <p className="mt-2 text-lg font-semibold text-steel-700">Posição livre</p>
          <p className="text-sm text-ink-600">Não tem nada para retirar aqui.</p>
        </div>
        {bannerBloqueio}
        <button type="button" onClick={onLerOutra} className="btn-primary w-full py-4 text-base">
          📷 Ler outra posição
        </button>
      </div>
    );
  }

  const total = produto.quantidade;
  const rotulo = produto.unidade || 'UN';
  const qtdNumero = Number(qtdParte.replace(',', '.'));
  const qtdParteValida = qtdNumero > 0 && qtdNumero <= total;

  async function retirar(qtd: number) {
    if (!produto) return;
    setSalvando(true);
    setErro('');
    try {
      const retirada = formatarQtdCx(qtd, produto.qt_por_cx, produto.unidade);
      if (qtd < total) {
        const r = await baixarParcialEndereco(endereco.id, qtd);
        const restante = formatarQtdCx(r.quantidade_restante, produto.qt_por_cx, produto.unidade);
        onConcluida(`✓ Retirado ${retirada} de ${produto.nome} da posição ${endereco.codigo}. Ficou ${restante} lá.`);
      } else {
        await liberarEndereco(endereco.id);
        onConcluida(`✓ Retirado ${retirada} de ${produto.nome}. Posição ${endereco.codigo} agora está livre.`);
      }
    } catch (err: any) {
      setErro(err.message ?? 'Erro ao retirar.');
    } finally {
      setSalvando(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="panel space-y-3 p-4">
        <p className="data-code text-center text-4xl font-bold text-ink-900">{endereco.codigo}</p>
        <div>
          <p className="text-lg font-semibold leading-snug text-ink-900">{produto.nome}</p>
          <p className="data-code text-xs text-steel-400">{produto.codigo}</p>
        </div>
        <dl className="grid grid-cols-2 gap-2 text-sm">
          <div className="col-span-2 rounded-tag bg-concrete-100 p-2">
            <dt className="text-xs text-steel-400">Quantidade na posição</dt>
            <dd className="text-xl font-bold text-ink-900">{formatarQtdCx(total, produto.qt_por_cx, produto.unidade)}</dd>
          </div>
          <div className="rounded-tag bg-concrete-100 p-2">
            <dt className="text-xs text-steel-400">Validade</dt>
            <dd className="font-semibold text-ink-900">{formatarData(produto.validade)}</dd>
          </div>
          <div className="rounded-tag bg-concrete-100 p-2">
            <dt className="text-xs text-steel-400">Lote</dt>
            <dd className="font-semibold text-ink-900">{produto.lote ?? '—'}</dd>
          </div>
        </dl>
        {produto.status_validade !== 'normal' && (
          <span className={BADGE_STATUS_VALIDADE[produto.status_validade]}>{ROTULO_STATUS_VALIDADE[produto.status_validade]}</span>
        )}
      </div>

      {bannerBloqueio}

      {venceAntes && (
        <div className="rounded-soft border-2 border-signal-amber600 bg-white p-3 text-sm text-ink-900">
          <strong className="text-signal-amber600">⚠ Atenção:</strong> a posição <strong className="data-code">{venceAntes.codigo}</strong> tem
          esse produto vencendo antes ({formatarData(venceAntes.validade)}). Se der, retire de lá primeiro.
        </div>
      )}

      {erro && <p className="text-base font-medium text-signal-red600">{erro}</p>}

      {acao === null && (
        <div className="space-y-3">
          <button type="button" onClick={() => setAcao('tudo')} className="btn-primary w-full py-5 text-lg">
            Retirar tudo
          </button>
          <button
            type="button"
            onClick={() => {
              setQtdParte('');
              setAcao('parte');
            }}
            className="btn-secondary w-full py-5 text-lg"
          >
            Retirar parte
          </button>
          <button type="button" onClick={onLerOutra} className="w-full py-3 text-sm text-steel-400 underline">
            Ler outra posição
          </button>
        </div>
      )}

      {acao === 'tudo' && (
        <div className="panel space-y-3 border-2 border-rust-600 p-4">
          <p className="text-base text-ink-900">
            Retirar <strong>todo o pallet</strong> ({formatarQtdCx(total, produto.qt_por_cx, produto.unidade)}) da posição{' '}
            <strong className="data-code">{endereco.codigo}</strong>?
          </p>
          <button type="button" onClick={() => retirar(total)} disabled={salvando} className="btn-primary w-full py-4 text-base">
            {salvando ? 'Salvando...' : 'Sim, retirar tudo'}
          </button>
          <button type="button" onClick={() => setAcao(null)} disabled={salvando} className="btn-secondary w-full py-3">
            Voltar
          </button>
        </div>
      )}

      {acao === 'parte' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!qtdParteValida) {
              setErro(`Digite uma quantidade entre 0 e ${total} ${rotulo}.`);
              return;
            }
            retirar(qtdNumero);
          }}
          className="panel space-y-3 border-2 border-rust-600 p-4"
        >
          <label className="block text-sm">
            <span className="mb-1 block font-medium text-ink-600">
              Quantas {rotulo} vai retirar? (tem {total})
            </span>
            <input inputMode="decimal" value={qtdParte} onChange={(e) => setQtdParte(e.target.value)} className="input text-2xl" autoFocus />
          </label>
          {qtdParteValida && (
            <p className="text-sm text-ink-600">
              Retirando {formatarQtdCx(qtdNumero, produto.qt_por_cx, produto.unidade)}. Fica{' '}
              <strong>{formatarQtdCx(Math.round((total - qtdNumero) * 1e6) / 1e6, produto.qt_por_cx, produto.unidade)}</strong> na posição.
            </p>
          )}
          {qtdNumero > total && <p className="text-sm font-medium text-signal-red600">Mais do que tem na posição ({total} {rotulo}).</p>}
          <button type="submit" disabled={salvando || !qtdParteValida} className="btn-primary w-full py-4 text-base">
            {salvando ? 'Salvando...' : 'Confirmar retirada'}
          </button>
          <button type="button" onClick={() => setAcao(null)} disabled={salvando} className="btn-secondary w-full py-3">
            Voltar
          </button>
        </form>
      )}
    </div>
  );
}
