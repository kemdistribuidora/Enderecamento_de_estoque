// Feature flags (variavel de ambiente). Desligadas por padrao: codigo novo chega em
// producao sem mudar nada ate alguem ligar a flag no Render.

// Integracao direta com o WinThor: o WMS le as tabelas espelho (winthor_*) gravadas pelo
// sync-agent em vez do CSV da D860. Ver docs/INTEGRACAO_WINTHOR.md.
export function integracaoWinthorAtiva(): boolean {
  return process.env.WINTHOR_INTEGRACAO_ATIVA === 'true';
}
