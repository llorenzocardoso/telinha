/** O que a live consegue enviar agora, lido das estatísticas da conexão. */
export interface UplinkSample {
  /** O codificador está reduzindo a imagem por falta de banda. */
  limited: boolean;
  availableKbps: number;
  maxKbps: number;
  /** A imagem sai menor que a tela capturada. */
  downscaled: boolean;
}

export type UplinkAction = "probe" | "restore" | null;

const MIN_INTERVAL_MS = 6_000;
const MAX_INTERVAL_MS = 30_000;
/** Com esta fração do teto a resolução cheia já se sustenta. */
const ENOUGH = 0.45;

/**
 * Depois de uma oscilação curta, o Chromium fica com a estimativa de banda presa no valor ruim e a
 * live continua em 540p por muito tempo com a rede já boa. Aqui se decide quando sondar a banda de
 * novo e quando soltar a resolução. Se a rede segue ruim, as sondagens vão rareando.
 */
export class UplinkRecovery {
  private nextAt = 0;
  private interval = MIN_INTERVAL_MS;
  private probedKbps = 0;

  next(sample: UplinkSample, now: number): UplinkAction {
    if (!sample.limited) {
      this.interval = MIN_INTERVAL_MS;
      this.probedKbps = 0;
      this.nextAt = now + MIN_INTERVAL_MS;
      return null;
    }
    if (now < this.nextAt) return null;
    if (sample.availableKbps >= sample.maxKbps * ENOUGH) {
      this.nextAt = now + MIN_INTERVAL_MS;
      return sample.downscaled ? "restore" : null;
    }
    const improved = sample.availableKbps > this.probedKbps * 1.3;
    this.interval = improved ? MIN_INTERVAL_MS : Math.min(this.interval * 2, MAX_INTERVAL_MS);
    this.probedKbps = sample.availableKbps;
    this.nextAt = now + this.interval;
    return "probe";
  }
}
