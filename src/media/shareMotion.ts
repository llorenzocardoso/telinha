/** Miniatura usada só para saber se a imagem mudou. */
const WIDTH = 64;
const HEIGHT = 36;
const SAMPLE_MS = 250;
/** Diferença, num canal de cor, a partir da qual um ponto da miniatura mudou. */
const PIXEL_CHANGE = 8;
/** Parte da miniatura que precisa mudar: cursor e digitação ficam abaixo disso. */
const AREA_CHANGE = 0.03;
/** Movimento contínuo: quase todas as comparações dos últimos 2 s mudaram. */
const MOVING_WINDOW_MS = 2_000;
const MOVING_SHARE = 0.75;
/** Parada: quase nenhuma mudou nos últimos 4 s (trocar de página conta como parada). */
const STILL_WINDOW_MS = 4_000;
const STILL_SHARE = 0.25;

export type ShareMotion = "motion" | "detail";

/** Quanto da miniatura mudou o bastante para valer como imagem nova. */
export function imageChanged(previous: Uint8ClampedArray, next: Uint8ClampedArray): boolean {
  let changed = 0;
  for (let i = 0; i < next.length; i += 4) {
    const delta = Math.max(
      Math.abs(next[i]! - previous[i]!),
      Math.abs(next[i + 1]! - previous[i + 1]!),
      Math.abs(next[i + 2]! - previous[i + 2]!),
    );
    if (delta > PIXEL_CHANGE) changed += 1;
  }
  return changed >= (next.length / 4) * AREA_CHANGE;
}

/**
 * Decide o que proteger quando a internet aperta: fluidez (jogo, vídeo) ou nitidez (documento,
 * código). Uma live é tratada como movimento até mostrar que não é, e volta a ser movimento bem
 * mais rápido do que deixa de ser.
 */
export class MotionMeter {
  private samples: { at: number; changed: boolean }[] = [];
  private since: number | null = null;
  current: ShareMotion = "motion";

  add(at: number, changed: boolean): ShareMotion {
    this.since ??= at;
    this.samples.push({ at, changed });
    this.samples = this.samples.filter((sample) => at - sample.at < STILL_WINDOW_MS);
    if (this.current === "motion") {
      if (at - this.since >= STILL_WINDOW_MS && this.share(at, STILL_WINDOW_MS) <= STILL_SHARE) {
        this.switchTo("detail", at);
      }
    } else if (at - this.since >= MOVING_WINDOW_MS && this.share(at, MOVING_WINDOW_MS) >= MOVING_SHARE) {
      this.switchTo("motion", at);
    }
    return this.current;
  }

  private share(at: number, window: number): number {
    const recent = this.samples.filter((sample) => at - sample.at < window);
    return recent.filter((sample) => sample.changed).length / Math.max(1, recent.length);
  }

  private switchTo(next: ShareMotion, at: number): void {
    this.current = next;
    this.since = at;
  }
}

interface FrameReader {
  read: () => Promise<{ done: boolean; value?: VideoFrame }>;
  cancel: () => Promise<void>;
}

type ProcessorConstructor = new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => {
  readable: { getReader: () => FrameReader };
};

/**
 * Mantém o `contentHint` da tela de acordo com o que ela mostra, sem ninguém escolher nada. Lê os
 * quadros direto da captura, então funciona com a janela do app minimizada. Onde o navegador não
 * oferece isso, a faixa fica como está (movimento).
 */
export function followShareMotion(track: MediaStreamTrack): () => void {
  const Processor = (globalThis as { MediaStreamTrackProcessor?: ProcessorConstructor })
    .MediaStreamTrackProcessor;
  const canvas = Processor ? document.createElement("canvas") : null;
  const context = canvas?.getContext("2d", { willReadFrequently: true });
  if (!Processor || !canvas || !context) return () => undefined;
  canvas.width = WIDTH;
  canvas.height = HEIGHT;

  const reader = new Processor({ track, maxBufferSize: 1 }).readable.getReader();
  const meter = new MotionMeter();
  let previous: Uint8ClampedArray | null = null;
  let reading = false;
  let changed = false;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    window.clearInterval(timer);
    void reader.cancel().catch(() => undefined);
  };

  const sample = async () => {
    reading = true;
    try {
      const { done, value } = await reader.read();
      if (done || !value) return stop();
      try {
        if (stopped) return;
        context.drawImage(value, 0, 0, WIDTH, HEIGHT);
      } finally {
        value.close();
      }
      const next = context.getImageData(0, 0, WIDTH, HEIGHT).data;
      changed = previous !== null && imageChanged(previous, next);
      previous = next;
    } catch {
      stop();
    } finally {
      reading = false;
    }
  };

  const timer = window.setInterval(() => {
    if (track.readyState === "ended") return stop();
    // Uma tela parada pode nem mandar quadros: a leitura fica esperando e conta como sem mudança.
    const hint = meter.add(performance.now(), changed);
    changed = false;
    if (track.contentHint !== hint) track.contentHint = hint;
    if (!reading) void sample();
  }, SAMPLE_MS);
  return stop;
}
