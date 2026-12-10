// Trava de somente leitura no lado do agente (alem do usuario KEMREAD ja ser read-only no
// banco): todo SQL enviado ao Oracle passa por aqui antes. Aceita so SELECT/WITH e os
// comandos de sessao que nao gravam nada (SET TRANSACTION READ ONLY, ALTER SESSION de NLS).
// Qualquer outra coisa lanca erro e nem chega no banco. Sem CURRENT_SCHEMA: as tabelas sao
// lidas pelos sinonimos, o nome do esquema da TOTVS nao entra no codigo.

const PALAVRAS_PROIBIDAS = [
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT', 'DROP', 'CREATE', 'ALTER', 'TRUNCATE',
  'RENAME', 'GRANT', 'REVOKE', 'COMMIT', 'SAVEPOINT', 'LOCK', 'EXEC', 'EXECUTE', 'CALL',
  'BEGIN', 'DECLARE', 'COMMENT', 'PURGE', 'FLASHBACK', 'ANALYZE', 'AUDIT',
];

const COMANDOS_DE_SESSAO = [
  /^SET TRANSACTION READ ONLY$/,
  /^ALTER SESSION SET NLS_(SORT|COMP) = BINARY$/,
];

function normalizar(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''") // conteudo de literal nao conta como palavra-chave
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();
}

export function garantirSomenteLeitura(sql: string): void {
  const n = normalizar(sql);
  if (COMANDOS_DE_SESSAO.some((re) => re.test(n))) return;
  if (n.includes(';')) throw new Error('SQL bloqueado (somente leitura): mais de um comando');
  if (!/^(SELECT|WITH)\b/.test(n)) throw new Error('SQL bloqueado (somente leitura): so SELECT/WITH');
  if (/\bFOR UPDATE\b/.test(n)) throw new Error('SQL bloqueado (somente leitura): FOR UPDATE trava linhas');
  for (const p of PALAVRAS_PROIBIDAS) {
    if (new RegExp(`\\b${p}\\b`).test(n)) throw new Error(`SQL bloqueado (somente leitura): contem ${p}`);
  }
}
