/** Contadores acumulados de uma faixa recebida, como o getStats entrega. */
export interface InboundCounters {
  packetsReceived: number;
  packetsLost: number;
  /** Só a carga útil: pacotes de preenchimento não contam como imagem chegando. */
  bytesReceived: number;
  framesDecoded: number;
}

/** Abaixo disso, entre duas leituras, a fonte pode só estar parada (documento, tela fixa). */
const FROZEN_MIN_BYTES = 10_000;
/** Leituras seguidas (a cada 2 s) recebendo dados sem nenhuma imagem nova. */
const FROZEN_CHECKS = 2;

interface Progress extends InboundCounters {
  stuckChecks: number;
}

export interface InboundSummary {
  /** Perda desde a leitura anterior, não desde o começo da live. */
  packetLossPercent?: number;
  /** Alguma faixa recebe dados, mas a imagem não anda. */
  frozen: boolean;
}

/**
 * Compara leituras seguidas das faixas de vídeo de uma conexão. Os contadores do WebRTC são
 * acumulados: lidos direto, uma perda do começo pesa a live inteira e uma perda de agora demora
 * a aparecer; e uma live que travou depois do primeiro quadro parece estar saudável.
 */
export class InboundProgress {
  private tracks = new Map<string, Progress>();

  update(current: ReadonlyMap<string, InboundCounters>): InboundSummary {
    let received = 0;
    let lost = 0;
    let frozen = false;
    const next = new Map<string, Progress>();

    for (const [id, counters] of current) {
      const known = this.tracks.get(id);
      // Contador que andou para trás é uma faixa nova com o mesmo id: começa do zero.
      const previous = known && counters.packetsReceived >= known.packetsReceived ? known : undefined;
      received += counters.packetsReceived - (previous?.packetsReceived ?? 0);
      // Um pacote atrasado que chega depois diminui a perda acumulada; não vira perda negativa.
      lost += Math.max(0, counters.packetsLost - Math.max(0, previous?.packetsLost ?? 0));

      const stuck =
        previous !== undefined &&
        counters.framesDecoded === previous.framesDecoded &&
        counters.bytesReceived - previous.bytesReceived >= FROZEN_MIN_BYTES;
      const stuckChecks = stuck ? previous.stuckChecks + 1 : 0;
      if (stuckChecks >= FROZEN_CHECKS) frozen = true;
      next.set(id, { ...counters, stuckChecks });
    }

    this.tracks = next;
    const total = received + lost;
    return { packetLossPercent: total > 0 ? (lost / total) * 100 : undefined, frozen };
  }
}
