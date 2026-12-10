// Uma instancia do agente por vez (regra 8.2.5 do docs/INTEGRACAO_WINTHOR.md): dois agentes
// gravando o mesmo espelho brigariam pelo checkpoint.
//
// Arquivo de lock com o PID. Criacao exclusiva ('wx'): se ja existe, confere se o processo
// dono ainda esta vivo. Lock de processo morto (queda de energia, kill) e tomado.
import fs from 'fs';
import path from 'path';

export class LockOcupado extends Error {}

function processoVivo(pid: number): boolean {
  try {
    process.kill(pid, 0); // sinal 0 = so verifica, nao mata
    return true;
  } catch (e) {
    // EPERM = existe, mas e de outro usuario
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface Lock {
  liberar(): void;
}

export function adquirirLock(arquivo: string): Lock {
  fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    try {
      const fd = fs.openSync(arquivo, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      let liberado = false;
      const liberar = () => {
        if (liberado) return;
        liberado = true;
        try {
          if (fs.readFileSync(arquivo, 'utf-8').trim() === String(process.pid)) fs.unlinkSync(arquivo);
        } catch {
          /* ja removido */
        }
      };
      process.once('exit', liberar);
      return { liberar };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(arquivo, 'utf-8').trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && processoVivo(pid)) {
        throw new LockOcupado(`outra instancia do agente ja esta rodando (PID ${pid}, lock ${arquivo})`);
      }
      // lock orfao (processo morreu sem liberar) ou ilegivel: remove e tenta de novo
      fs.rmSync(arquivo, { force: true });
    }
  }
  throw new LockOcupado(`nao conseguiu criar o lock ${arquivo}`);
}
