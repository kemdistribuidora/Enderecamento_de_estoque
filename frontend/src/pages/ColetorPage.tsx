import { FormEvent, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  baixarParcialEndereco,
  buscarEnderecoPorCodigo,
  buscarEtiqueta,
  buscarProdutoDetalhe,
  buscarProdutoPorCodigoBarras,
  buscarProdutos,
  enfileirarEtiqueta,
  liberarEndereco,
  ocuparEndereco,
  reimprimirEtiqueta,
} from '../api/client';
import CameraScannerModal from '../components/CameraScannerModal';
import ScannerInput from '../components/ScannerInput';
import type { DadosEtiqueta } from '../components/EtiquetaModal';
import { EnderecoComStatus, Produto, ProdutoComPosicoes } from '../types';
import { DATA_MAX, DATA_MIN, formatarData, isDataIsoValida } from '../utils/data';
import { formatarQtdCx } from '../utils/quantidade';
import { BADGE_STATUS_VALIDADE, ROTULO_STATUS_VALIDADE } from '../utils/statusValidade';

// Coletor movel (celular do operador): fora do layout com menu lateral, tela cheia e botoes
// grandes. Entrada grava a posicao e manda a etiqueta pra fila da Estacao de impressao (PC
// da impressora); Saida le o codigo de barras da caixa e da baixa na posicao escolhida.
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

      <label className="block text-sm">
        <span className="mb-1 block font-medium text-ink-600">Posição</span>
        <input
          value={codigoEndereco}
          onChange={(e) => setCodigoEndereco(e.target.value.toUpperCase())}
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          className="input data-code text-lg"
          placeholder="Ex: AD0102"
        />
        <StatusPosicao conferencia={conferencia} />
      </label>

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

function SaidaColetor() {
  const [camaraAberta, setCamaraAberta] = useState(true);
  const [produto, setProduto] = useState<ProdutoComPosicoes | null>(null);
  const [escolhidaId, setEscolhidaId] = useState<number | null>(null);
  const [parcial, setParcial] = useState(false);
  const [qtdParcial, setQtdParcial] = useState('');
  const [carregando, setCarregando] = useState(false);
  const [salvando, setSalvando] = useState(false);
  const [erro, setErro] = useState('');
  const [aviso, setAviso] = useState('');

  async function handleCodigo(codigo: string) {
    setCarregando(true);
    setErro('');
    setAviso('');
    setProduto(null);
    try {
      // etiqueta usa o proprio codigo do produto quando nao tem EAN cadastrado
      const achado = await buscarProdutoPorCodigoBarras(codigo).catch(async () => {
        const lista = await buscarProdutos(codigo);
        const exato = lista.find((p) => p.codigo === codigo);
        if (!exato) throw new Error(`Nenhum produto com o código ${codigo}.`);
        return exato;
      });
      const detalhe = await buscarProdutoDetalhe(achado.id);
      if (detalhe.posicoes.length === 0) {
        setErro(`${detalhe.nome} não está em nenhuma posição.`);
        return;
      }
      setProduto(detalhe);
      setEscolhidaId(detalhe.posicoes[0].endereco_id); // FEFO: vence primeiro ja vem selecionada
      setParcial(false);
      setQtdParcial('');
    } catch (err: any) {
      setErro(err.message ?? 'Código não encontrado.');
    } finally {
      setCarregando(false);
    }
  }

  async function handleBaixa() {
    if (!produto) return;
    const posicao = produto.posicoes.find((p) => p.endereco_id === escolhidaId);
    if (!posicao) return;

    let qtd = posicao.quantidade;
    if (parcial) {
      qtd = Number(qtdParcial.replace(',', '.'));
      if (!qtd || qtd <= 0 || qtd > posicao.quantidade) {
        setErro(`Quantidade deve ser entre 0 e ${posicao.quantidade}.`);
        return;
      }
    }

    setSalvando(true);
    setErro('');
    try {
      if (parcial && qtd < posicao.quantidade) {
        await baixarParcialEndereco(posicao.endereco_id, qtd);
      } else {
        await liberarEndereco(posicao.endereco_id);
      }
      setAviso(
        `✓ Saída de ${formatarQtdCx(qtd, produto.qt_por_cx, produto.unidade)} de ${produto.nome} na posição ${posicao.codigo_endereco}`
      );
      setProduto(null);
    } catch (err: any) {
      setErro(err.message ?? 'Erro ao dar saída.');
    } finally {
      setSalvando(false);
    }
  }

  return (
    <div className="space-y-4">
      {aviso && <p className="panel p-3 text-sm font-medium text-signal-green600">{aviso}</p>}

      {!produto && (
        <>
          <button
            type="button"
            onClick={() => setCamaraAberta(true)}
            className="flex h-24 w-full items-center justify-center gap-2 rounded-soft bg-steel-900 font-display text-2xl font-bold uppercase tracking-wide text-white shadow-md active:bg-steel-700"
          >
            📷 Ler código
          </button>
          <div>
            <p className="mb-1 text-sm text-ink-600">Ou digite o código de barras:</p>
            <ScannerInput onScan={handleCodigo} autoFocus={false} placeholder="Código de barras..." />
          </div>
        </>
      )}

      {carregando && <p className="text-sm text-steel-400">Buscando produto...</p>}
      {erro && <p className="text-sm text-signal-red600">{erro}</p>}

      {produto && (
        <div className="space-y-3">
          <div className="panel p-3">
            <p className="font-semibold text-ink-900">{produto.nome}</p>
            <p className="data-code text-xs text-steel-400">{produto.codigo}</p>
          </div>

          <p className="text-sm font-medium text-ink-600">Escolha a posição:</p>
          <ul className="space-y-2">
            {produto.posicoes.map((p, i) => (
              <li key={p.endereco_id}>
                <button
                  type="button"
                  onClick={() => setEscolhidaId(p.endereco_id)}
                  className={`w-full rounded-soft border-2 bg-white p-3 text-left ${
                    escolhidaId === p.endereco_id ? 'border-rust-600' : 'border-steel-300/60'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="data-code text-lg font-bold text-ink-900">{p.codigo_endereco}</span>
                    {i === 0 && <span className="tag-amber">Vence primeiro</span>}
                  </div>
                  <div className="mt-1 text-sm text-ink-600">
                    {formatarQtdCx(p.quantidade, produto.qt_por_cx, produto.unidade)} · vence {formatarData(p.validade)} · lote {p.lote ?? '—'}
                  </div>
                  {p.status_validade !== 'normal' && (
                    <span className={`mt-1 ${BADGE_STATUS_VALIDADE[p.status_validade]}`}>{ROTULO_STATUS_VALIDADE[p.status_validade]}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setParcial(false)}
              className={`flex-1 rounded-soft border-2 py-2 text-sm font-semibold ${!parcial ? 'border-rust-600 bg-rust-100/40 text-ink-900' : 'border-steel-300 bg-white text-steel-700'}`}
            >
              Pallet inteiro
            </button>
            <button
              type="button"
              onClick={() => setParcial(true)}
              className={`flex-1 rounded-soft border-2 py-2 text-sm font-semibold ${parcial ? 'border-rust-600 bg-rust-100/40 text-ink-900' : 'border-steel-300 bg-white text-steel-700'}`}
            >
              Parte
            </button>
          </div>

          {parcial && (
            <label className="block text-sm">
              <span className="mb-1 block font-medium text-ink-600">Quantidade a retirar ({produto.unidade || 'UN'})</span>
              <input inputMode="decimal" value={qtdParcial} onChange={(e) => setQtdParcial(e.target.value)} className="input text-lg" autoFocus />
            </label>
          )}

          <button type="button" onClick={handleBaixa} disabled={salvando} className="btn-primary w-full py-4 text-base">
            {salvando ? 'Salvando...' : 'Confirmar saída'}
          </button>
          <button type="button" onClick={() => setProduto(null)} className="btn-secondary w-full py-3">
            Cancelar
          </button>
        </div>
      )}

      {camaraAberta && (
        <CameraScannerModal
          onDecode={(codigo) => {
            setCamaraAberta(false);
            handleCodigo(codigo.trim());
          }}
          onClose={() => setCamaraAberta(false)}
        />
      )}
    </div>
  );
}
