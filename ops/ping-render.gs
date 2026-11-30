/**
 * Keep-alive dos servicos Render (plano free) SO no horario de expediente.
 *
 * Onde roda: Google Apps Script (script.google.com), nao no repo/Render.
 * Setup:
 *   1. script.google.com > Novo projeto > colar este arquivo.
 *   2. Ajustar URLS (portal kem) se precisar.
 *   3. Configuracoes do projeto > Fuso horario = (GMT-03:00) Sao Paulo.
 *   4. Rodar `instalarGatilho` uma vez (autorizar acesso).
 *   5. DESLIGAR os monitores do UptimeRobot (senao continua 24h).
 *
 * Conta da cota (750 h/mes, workspace inteiro):
 *   ~12,1 h/dia por servico (08:00 ate ~20:05, sono do Render apos 15 min).
 *   2 servicos x seg-sab (~27 dias) ~= 650 h. OK.
 *   2 servicos x 7 dias (31 dias)   ~= 750 h. ESTOURA. Nao incluir domingo.
 */

const URLS = [
  'https://enderecamento-de-estoque.onrender.com/api/health', // Endereco_estoque_
  // 'https://SEU-PORTAL-KEM.onrender.com/',                // portal kem
];

const HORA_INICIO = 8;  // primeiro ping 08:00
const HORA_FIM = 20;    // ultimo ping antes das 20:00 (exclusivo)
const DIAS = [1, 2, 3, 4, 5, 6]; // 0=dom ... 6=sab

function pingar() {
  const agora = new Date();
  const tz = 'America/Sao_Paulo';
  const hora = Number(Utilities.formatDate(agora, tz, 'H'));
  const dia = Number(Utilities.formatDate(agora, tz, 'u')) % 7; // u: 1=seg..7=dom

  if (!DIAS.includes(dia) || hora < HORA_INICIO || hora >= HORA_FIM) return;

  URLS.forEach(function (url) {
    try {
      const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
      console.log(url + ' -> ' + r.getResponseCode());
    } catch (e) {
      console.warn(url + ' -> erro: ' + e);
    }
  });
}

/** Rodar 1x. Cria gatilho a cada 10 min (Render dorme com 15 min sem acesso). */
function instalarGatilho() {
  removerGatilhos();
  ScriptApp.newTrigger('pingar').timeBased().everyMinutes(10).create();
}

/** Desliga o ping. */
function removerGatilhos() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'pingar'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
}
