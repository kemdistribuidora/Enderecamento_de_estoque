import { emTransacao } from './client';
import { formatarEndereco, Lado } from '../services/endereco.service';

const NOME_SETOR = 'Câmara Congelados';
const ANDARES = 4;
const COLUNAS = 15;
// Passagem que atravessa a camara: colunas 9/10 sem posicao nos andares 1 e 2 (3 e 4 passam
// por cima). A numeracao segue direto (...8, passagem, 9...), igual AD/BE dos resfriados.
const PASSAGEM_COLUNAS = [9, 10];
const PASSAGEM_ANDARES = [1, 2];

// Ordem do desenho, do fundo (Motor 07) ate a porta das docas (Motor 02).
const CORREDORES: { letra: string; motor: string; aposPrateleiraOrdem: number }[] = [
  { letra: 'F', motor: 'Motor 07', aposPrateleiraOrdem: 0 },
  { letra: 'G', motor: 'Motor 06', aposPrateleiraOrdem: 2 },
  { letra: 'H', motor: 'Motor 05', aposPrateleiraOrdem: 4 },
  { letra: 'I', motor: 'Motor 04', aposPrateleiraOrdem: 6 },
  { letra: 'J', motor: 'Motor 03', aposPrateleiraOrdem: 8 },
  { letra: 'K', motor: 'Motor 02', aposPrateleiraOrdem: 9 },
];

interface PrateleiraDef {
  letra: string;
  lado: Lado;
  semPassagem?: boolean;
  // andar em que a coluna 15 nao tem posicao (quadro em branco no desenho)
  andarSemUltimaColuna: number;
  paredeDepois?: string;
}

// Comentario = numeros da prateleira no desenho original.
const PRATELEIRAS: PrateleiraDef[] = [
  { letra: 'F', lado: 'E', semPassagem: true, andarSemUltimaColuna: 1 }, // 1-59
  { letra: 'F', lado: 'D', andarSemUltimaColuna: 1 }, // 61-116
  { letra: 'G', lado: 'E', andarSemUltimaColuna: 1 }, // 117-171
  { letra: 'G', lado: 'D', andarSemUltimaColuna: 1 }, // 173-228
  { letra: 'H', lado: 'E', andarSemUltimaColuna: 1 }, // 229-283
  { letra: 'H', lado: 'D', andarSemUltimaColuna: 1 }, // 285-340
  { letra: 'I', lado: 'E', andarSemUltimaColuna: 1 }, // 341-395
  { letra: 'I', lado: 'D', andarSemUltimaColuna: 1, paredeDepois: 'Parede divisão' }, // 397-452
  { letra: 'J', lado: 'E', andarSemUltimaColuna: 1 }, // 453-507
  // K: no desenho o quadro em branco fica na linha mais longe do corredor
  { letra: 'K', lado: 'E', andarSemUltimaColuna: 4 }, // 509-564
  { letra: 'K', lado: 'D', andarSemUltimaColuna: 4, paredeDepois: 'Parede' }, // 565-619
];

// Migracao aditiva: cria o setor dos congelados (609 posicoes) em banco que ainda nao tem.
// Tudo numa transacao: ou o setor entra inteiro ou nao entra, e duas instancias subindo
// juntas nao duplicam (a segunda ja enxerga o setor pronto).
export async function garantirSetorCongelado(): Promise<void> {
  await emTransacao(async (tx) => {
    const existe = await tx.execute({ sql: `SELECT id FROM setores WHERE nome = ?`, args: [NOME_SETOR] });
    if (existe.rows.length > 0) return;

    const setor = await tx.execute({
      sql: `INSERT INTO setores (nome, ordem) SELECT ?, COALESCE(MAX(ordem), -1) + 1 FROM setores`,
      args: [NOME_SETOR],
    });
    const setorId = Number(setor.lastInsertRowid);

    for (const [ordem, c] of CORREDORES.entries()) {
      await tx.execute({
        sql: `INSERT INTO corredores (setor_id, letra, ordem, apos_prateleira_ordem, motor) VALUES (?, ?, ?, ?, ?)`,
        args: [setorId, c.letra, ordem, c.aposPrateleiraOrdem, c.motor],
      });
    }

    for (const [ordem, p] of PRATELEIRAS.entries()) {
      const prateleira = await tx.execute({
        sql: `INSERT INTO prateleiras (setor_id, ordem, letra, lado, parede_depois, porta_coluna) VALUES (?, ?, ?, ?, ?, ?)`,
        args: [setorId, ordem, p.letra, p.lado, p.paredeDepois ?? null, p.paredeDepois ? PASSAGEM_COLUNAS[0] : null],
      });
      const prateleiraId = Number(prateleira.lastInsertRowid);

      const valores: (string | number | null)[] = [];
      let total = 0;
      for (let andar = 1; andar <= ANDARES; andar++) {
        let posicao = 0;
        for (let coluna = 1; coluna <= COLUNAS; coluna++) {
          if (!p.semPassagem && PASSAGEM_ANDARES.includes(andar) && PASSAGEM_COLUNAS.includes(coluna)) continue;
          if (coluna === COLUNAS && andar === p.andarSemUltimaColuna) continue;
          posicao++;
          const codigo = formatarEndereco(p.letra, p.lado, andar, posicao);
          valores.push(prateleiraId, p.letra, p.lado, andar, posicao, posicao === coluna ? null : coluna, codigo);
          total++;
        }
      }
      await tx.execute({
        sql:
          `INSERT INTO enderecos (prateleira_id, corredor, lado, andar, posicao, coluna, codigo) VALUES ` +
          Array(total).fill('(?, ?, ?, ?, ?, ?, ?)').join(', '),
        args: valores,
      });
    }
  });
}
