import { CSSProperties, useState } from 'react';
import { EnderecoComStatus, MapaSetor, PrateleiraComPosicoes } from '../types';
import { formatarQtdCx } from '../utils/quantidade';
import { formatarData } from '../utils/data';
import { hexCorMarcador } from '../utils/corMarcador';

interface Props {
  mapa: MapaSetor;
  onSelect: (endereco: EnderecoComStatus) => void;
  enderecoDestacadoId?: number | null;
  idsCandidatos?: Set<number>;
}

// Prateleira cheia tem 24 colunas, com posicao quadrada. Setor com menos colunas ocupa a mesma
// largura com posicoes mais largas, mantendo a altura das linhas igual em todas as abas
// (celular e prateleira ampliada continuam quadradas).
const COLUNAS_PADRAO = 24;

function colunasDaPrateleira(p: PrateleiraComPosicoes): number {
  return Math.max(0, ...p.posicoes.map((e) => e.coluna ?? p.colunasAntes + e.posicao));
}

function CelulaPosicao({
  posicao,
  onClick,
  grande,
  destacado,
  candidato,
  candidatoPontilhado,
}: {
  posicao: EnderecoComStatus;
  onClick: (e: EnderecoComStatus) => void;
  grande?: boolean;
  destacado?: boolean;
  candidato?: boolean;
  candidatoPontilhado?: boolean;
}) {
  const ocupado = posicao.status === 'ocupado';
  const statusValidade = posicao.produto?.status_validade;
  const corMarcador = hexCorMarcador(posicao.produto?.cor_marcador);

  const corOcupado =
    statusValidade === 'emergencia'
      ? 'border-signal-red600 bg-signal-red100 text-signal-red600'
      : statusValidade === 'proximo'
        ? 'border-signal-amber600 bg-signal-amber100 text-signal-amber600'
        : 'border-steel-600 bg-concrete-200 text-ink-900';

  const corCandidato = destacado
    ? 'border-signal-green600 bg-signal-green100 text-signal-green600 ring-2 ring-signal-green600'
    : candidato
      ? `border-signal-green600 bg-signal-green100 text-signal-green600 ${candidatoPontilhado ? 'border-dashed' : ''}`
      : ocupado
        ? corOcupado
        : 'border-steel-300 bg-white text-steel-400';

  const tituloBase = ocupado
    ? `${posicao.codigo} — ${posicao.produto?.nome} · ${formatarQtdCx(
        posicao.produto?.quantidade ?? 0,
        posicao.produto?.qt_por_cx ?? null,
        posicao.produto?.unidade ?? null
      )} (vence ${formatarData(posicao.produto?.validade)}${
        statusValidade === 'emergencia'
          ? ' — EMERGÊNCIA'
          : statusValidade === 'proximo'
            ? ' — vence em breve'
            : ''
      })`
    : `${posicao.codigo} — livre`;

  return (
    <button
      onClick={() => onClick(posicao)}
      title={posicao.bloqueado ? `${tituloBase} — ⚠ ${posicao.bloqueio_motivo}` : tituloBase}
      className={`relative flex aspect-square min-w-0 sm:aspect-[var(--proporcao-celula,1)] items-center justify-center rounded-tag border-2 font-medium transition-transform hover:z-10 hover:scale-110 hover:opacity-90 ${
        grande ? 'text-base' : 'text-xs'
      } ${corCandidato}`}
    >
      {posicao.posicao}
      {/* marcador do produto: canto oposto ao "!" de bloqueio pra nao sobrepor */}
      {corMarcador && (
        <span
          className="absolute -left-1 -top-1 h-3.5 w-3.5 rounded-full ring-2 ring-white"
          style={{ backgroundColor: corMarcador }}
        />
      )}
      {posicao.bloqueado && (
        <span className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-signal-red600 text-[9px] leading-none text-white">
          !
        </span>
      )}
    </button>
  );
}

function BlocoPrateleira({
  posicoes,
  letraDono,
  ladoDono,
  onSelect,
  onExpandir,
  grande,
  idsDestacados,
  idsCandidatos,
  candidatoPontilhado,
  corredorAcima,
  colunasAntes = 0,
}: {
  posicoes: EnderecoComStatus[];
  colunasAntes?: number;
  letraDono: string;
  ladoDono: string;
  onSelect: (e: EnderecoComStatus) => void;
  onExpandir?: () => void;
  grande?: boolean;
  idsDestacados?: Set<number>;
  idsCandidatos?: Set<number>;
  candidatoPontilhado?: boolean;
  corredorAcima?: boolean;
}) {
  // andar 1 sempre colado no corredor da prateleira, como num mapa visto de cima
  const andares = Array.from(new Set(posicoes.map((p) => p.andar))).sort((a, b) =>
    corredorAcima ? a - b : b - a
  );
  // coluna = numero da posicao (nao a contagem): posicao inexistente no meio (passagem
  // entre corredores) vira buraco no lugar certo em vez de puxar as seguintes pra esquerda.
  // colunasAntes = passagem antes da posicao 1 (numeracao comeca do 1 depois dela).
  // coluna explicita = numeracao segue direto por cima de um buraco (ex: ...12, passagem, 13).
  const colunaDe = (p: EnderecoComStatus) => p.coluna ?? colunasAntes + p.posicao;
  const colunas = Math.max(...posicoes.map(colunaDe));
  const grade = andares.map((andar) =>
    Array.from({ length: colunas }, (_, i) => posicoes.find((x) => x.andar === andar && colunaDe(x) === i + 1))
  );
  // buracos vizinhos viram um retangulo tracejado so (ex: passagem 15/16 dos andares 1 e 2)
  const passagens: { linha: number; col: number; largura: number; altura: number }[] = [];
  const coberto = grade.map((linha) => linha.map(() => false));
  grade.forEach((linhaGrade, linha) =>
    linhaGrade.forEach((p, col) => {
      if (p || coberto[linha][col]) return;
      // vazio ate o fim da linha = quadro sem posicao, nao passagem: fica em branco
      if (!linhaGrade.slice(col).some(Boolean)) return;
      let largura = 1;
      while (col + largura < colunas && !linhaGrade[col + largura] && !coberto[linha][col + largura]) largura++;
      let altura = 1;
      while (
        linha + altura < grade.length &&
        Array.from({ length: largura }, (_, k) => col + k).every(
          (c) => !grade[linha + altura][c] && !coberto[linha + altura][c]
        )
      )
        altura++;
      for (let l = linha; l < linha + altura; l++) for (let c = col; c < col + largura; c++) coberto[l][c] = true;
      passagens.push({ linha, col, largura, altura });
    })
  );

  return (
    <div className="relative panel p-3">
      {onExpandir && (
        <button
          onClick={onExpandir}
          title="Ampliar prateleira"
          className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-tag border-2 border-steel-300 bg-concrete-100 text-xs text-ink-600 hover:bg-concrete-200 hover:text-ink-900"
        >
          ⤢
        </button>
      )}
      <div className="data-code mb-2 text-center text-xs font-semibold text-ink-600">
        {letraDono}
        {ladoDono}
      </div>
      <div
        className={`grid items-center ${grande ? 'gap-x-2 gap-y-3' : 'gap-x-1 gap-y-1.5'}`}
        style={{ gridTemplateColumns: `auto repeat(${colunas}, minmax(0, 1fr))` }}
      >
        {andares.flatMap((andar, linha) => [
          <span
            key={`andar-${andar}`}
            className={`data-code text-center text-steel-400 ${grande ? 'w-5 text-sm' : 'mr-1 w-4 text-[10px]'}`}
          >
            {andar}
          </span>,
          ...Array.from({ length: colunas }, (_, i) => {
            const p = grade[linha][i];
            if (p) {
              return (
                <CelulaPosicao
                  key={p.id}
                  posicao={p}
                  onClick={onSelect}
                  grande={grande}
                  destacado={idsDestacados?.has(p.id)}
                  candidato={idsCandidatos?.has(p.id)}
                  candidatoPontilhado={candidatoPontilhado}
                />
              );
            }
            const area = passagens.find((a) => a.linha === linha && a.col === i);
            if (!area) {
              // coberto por uma passagem ancorada antes, ou quadro sem posicao no fim da linha
              return coberto[linha][i] ? null : <span key={`vazio-${andar}-${i}`} />;
            }
            return (
              <div
                key={`passagem-${andar}-${i}`}
                title="Passagem (sem posição)"
                className="min-w-0 self-stretch rounded-tag border-2 border-dashed border-signal-amber600 bg-signal-amber100"
                style={{ gridColumn: `span ${area.largura}`, gridRow: `span ${area.altura}` }}
              />
            );
          }),
        ])}
      </div>
    </div>
  );
}

function ModalPrateleiraExpandida({
  prateleira,
  onClose,
  onSelect,
  idsDestacados,
  idsCandidatos,
  candidatoPontilhado,
  corredorAcima,
}: {
  prateleira: PrateleiraComPosicoes;
  onClose: () => void;
  onSelect: (e: EnderecoComStatus) => void;
  idsDestacados?: Set<number>;
  idsCandidatos?: Set<number>;
  candidatoPontilhado?: boolean;
  corredorAcima?: boolean;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="panel flex h-[92vh] w-[95vw] flex-col p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex shrink-0 items-center justify-between">
          <h3 className="font-display text-lg font-bold text-steel-900">
            Prateleira {prateleira.dono.letra}
            {prateleira.dono.lado}
          </h3>
          <button onClick={onClose} className="text-steel-400 hover:text-ink-900">
            ✕
          </button>
        </div>
        <div className="flex flex-1 items-center overflow-hidden">
          <div className="w-full">
            <BlocoPrateleira
              posicoes={prateleira.posicoes}
              colunasAntes={prateleira.colunasAntes}
              letraDono={prateleira.dono.letra}
              ladoDono={prateleira.dono.lado}
              onSelect={onSelect}
              grande
              idsDestacados={idsDestacados}
              idsCandidatos={idsCandidatos}
              candidatoPontilhado={candidatoPontilhado}
              corredorAcima={corredorAcima}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function FaixaCorredor({ letra, motor }: { letra: string; motor: string | null }) {
  return (
    <div className="flex h-8 items-center justify-center rounded-tag border-2 border-dashed border-signal-amber600 bg-signal-amber100">
      <span className="text-[10px] font-semibold tracking-wide text-signal-amber600">
        Corredor {letra}
        {motor && ` · ${motor}`}
      </span>
    </div>
  );
}

// Mesma grade do BlocoPrateleira (coluna do andar + posicoes), pra porta cair alinhada na passagem.
function FaixaParede({ rotulo, portaColuna, colunas }: { rotulo: string; portaColuna: number | null; colunas: number }) {
  const parede = 'flex items-center justify-center rounded-tag bg-steel-600 text-white';
  return (
    <div
      className="grid h-8 gap-x-1 px-3 text-[10px] font-semibold tracking-wide"
      style={{ gridTemplateColumns: `auto repeat(${colunas}, minmax(0, 1fr))` }}
    >
      <span className="mr-1 w-4" />
      {portaColuna === null ? (
        <span className={parede} style={{ gridColumn: `span ${colunas}` }}>
          {rotulo}
        </span>
      ) : (
        <>
          <span className={parede} style={{ gridColumn: `span ${portaColuna - 1}` }}>
            {rotulo}
          </span>
          <span
            className="flex items-center justify-center rounded-tag border-2 border-dashed border-steel-600 bg-white text-ink-600"
            style={{ gridColumn: 'span 2' }}
          >
            Porta
          </span>
          <span className={parede} style={{ gridColumn: `span ${colunas - portaColuna - 1}` }}>
            {rotulo}
          </span>
        </>
      )}
    </div>
  );
}

export default function MapaSetorView({ mapa, onSelect, enderecoDestacadoId, idsCandidatos }: Props) {
  const todasPosicoes = mapa.prateleiras.flatMap((p) => p.posicoes);
  const ocupados = todasPosicoes.filter((p) => p.status === 'ocupado').length;
  const colunasSetor = Math.max(0, ...mapa.prateleiras.map(colunasDaPrateleira));
  const proporcaoCelula = colunasSetor > 0 ? Math.max(1, COLUNAS_PADRAO / colunasSetor) : 1;
  const [prateleiraExpandida, setPrateleiraExpandida] = useState<PrateleiraComPosicoes | null>(null);

  const idsDestacados = new Set<number>(enderecoDestacadoId != null ? [enderecoDestacadoId] : []);
  const candidatoPontilhado = enderecoDestacadoId != null;

  // corredor da prateleira (mesma letra do dono) vem antes dela no empilhamento?
  const corredorAcima = (prateleira: PrateleiraComPosicoes) => {
    const corredor = mapa.corredores.find((c) => c.letra === prateleira.dono.letra);
    return corredor ? corredor.aposPrateleiraOrdem < prateleira.ordem : false;
  };

  return (
    <div className="panel p-4">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="font-display text-sm font-bold text-steel-900">{mapa.setor.nome}</h3>
        <span className="data-code text-xs text-ink-600">
          {ocupados}/{todasPosicoes.length} posições ocupadas
        </span>
      </div>
      <div
        className="flex flex-col gap-4"
        style={{ '--proporcao-celula': proporcaoCelula } as CSSProperties}
      >
        {mapa.prateleiras.map((prateleira) => (
          <div key={prateleira.id} className="flex flex-col gap-4">
            <BlocoPrateleira
              posicoes={prateleira.posicoes}
              colunasAntes={prateleira.colunasAntes}
              letraDono={prateleira.dono.letra}
              ladoDono={prateleira.dono.lado}
              onSelect={onSelect}
              onExpandir={() => setPrateleiraExpandida(prateleira)}
              idsDestacados={idsDestacados}
              idsCandidatos={idsCandidatos}
              candidatoPontilhado={candidatoPontilhado}
              corredorAcima={corredorAcima(prateleira)}
            />
            {mapa.corredores
              .filter((c) => c.aposPrateleiraOrdem === prateleira.ordem)
              .map((c) => (
                <FaixaCorredor key={c.letra} letra={c.letra} motor={c.motor} />
              ))}
            {prateleira.paredeDepois && (
              <FaixaParede
                rotulo={prateleira.paredeDepois}
                portaColuna={prateleira.portaColuna}
                colunas={colunasDaPrateleira(prateleira)}
              />
            )}
          </div>
        ))}
      </div>
      {prateleiraExpandida && (
        <ModalPrateleiraExpandida
          prateleira={prateleiraExpandida}
          onClose={() => setPrateleiraExpandida(null)}
          onSelect={onSelect}
          idsDestacados={idsDestacados}
          idsCandidatos={idsCandidatos}
          candidatoPontilhado={candidatoPontilhado}
          corredorAcima={corredorAcima(prateleiraExpandida)}
        />
      )}
    </div>
  );
}
