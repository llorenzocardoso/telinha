/** O que a live consegue enviar agora, lido das estatísticas da conexão. */
export interface UplinkSample {
  /** O codificador está reduzindo a imagem por falta de banda. */
  limited: boolean;
  /** O computador não dá conta de codificar nesta resolução. */
  overloaded: boolean;
  availableKbps: number;
  maxKbps: number;
}

export interface UplinkPlan {
  /** Mandar a resolução escolhida, em vez de trocar resolução por fluidez. */
  keepResolution: boolean;
  /** Medir a banda de novo. */
  probe: boolean;
}

const MIN_INTERVAL_MS = 6_000;
const MAX_INTERVAL_MS = 30_000;
/** Abaixo disto a resolução cheia custaria quadros e travadas. */
const keepAbove = (maxKbps: number) => Math.max(maxKbps * 0.2, Math.min(4_000, maxKbps * 0.4));
/** E só volta a ser mantida com folga, para não ficar indo e vindo. */
const returnAbove = (maxKbps: number) => Math.max(maxKbps * 0.3, Math.min(6_000, maxKbps * 0.45));
/** Daqui para cima a banda não é mais o problema: medir de novo não ajuda. */
const COMFORTABLE = 0.45;

/**
 * Sem ajuda, o Chromium troca 1440p por 1080p em qualquer cena agitada, mesmo com internet de sobra,
 * e depois de uma oscilação curta fica com a estimativa de banda presa no valor ruim. Aqui se decide
 * quando manter a resolução escolhida e quando sondar a banda outra vez. Se a rede segue ruim, as
 * sondagens vão rareando.
 */
export class UplinkRecovery {
  private nextAt = 0;
  private interval = MIN_INTERVAL_MS;
  private probedKbps = 0;
  private overloaded = false;
  keepResolution = true;

  next(sample: UplinkSample, now: number): UplinkPlan {
    // Sobrecarga não passa sozinha: insistir faria a live engasgar de tempos em tempos.
    this.overloaded ||= sample.overloaded;
    const share = sample.availableKbps / sample.maxKbps;
    const needed = this.keepResolution ? keepAbove(sample.maxKbps) : returnAbove(sample.maxKbps);
    this.keepResolution = !this.overloaded && sample.availableKbps >= needed;
    return { keepResolution: this.keepResolution, probe: this.shouldProbe(sample, share, now) };
  }

  private shouldProbe(sample: UplinkSample, share: number, now: number): boolean {
    const constrained = sample.limited || !this.keepResolution;
    if (!constrained || this.overloaded || share >= COMFORTABLE) {
      this.interval = MIN_INTERVAL_MS;
      this.probedKbps = 0;
      return false;
    }
    if (now < this.nextAt) return false;
    const improved = sample.availableKbps > this.probedKbps * 1.3;
    // A primeira sondagem costuma cair no meio da oscilação: a segunda não espera mais que ela.
    this.interval = improved ? MIN_INTERVAL_MS / 2 : Math.min(this.interval * 2, MAX_INTERVAL_MS);
    this.probedKbps = sample.availableKbps;
    this.nextAt = now + Math.max(this.interval, MIN_INTERVAL_MS);
    return true;
  }
}
