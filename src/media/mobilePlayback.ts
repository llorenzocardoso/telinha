import { isTauriRuntime } from "../lib/runtime";

/**
 * Ganho extra do áudio das lives no celular (~+8 dB). O alto-falante do celular é fraco, o
 * iOS ignora `audio.volume` e o Chrome do Android toca WebRTC pelo canal de chamada, bem mais
 * baixo que o de mídia. Passar pelo Web Audio resolve os três; o limitador segura os picos.
 */
export const MOBILE_PLAYBACK_GAIN = 2.5;

interface AudioSessionLike {
  type: string;
}

function userAgent(): string {
  return typeof navigator === "undefined" ? "" : navigator.userAgent;
}

function isIOS(): boolean {
  const ua = userAgent();
  // O iPadOS se apresenta como Mac; o toque é o que o entrega.
  return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

export function isMobileWeb(): boolean {
  if (typeof navigator === "undefined" || isTauriRuntime()) return false;
  return /Android/i.test(userAgent()) || isIOS();
}

/**
 * No iOS o Web Audio obedece a chave de silencioso, ao contrário do <audio>. Só dá para usar
 * o reforço onde o Safari deixa pedir a sessão de "playback" (iOS 17+), que ignora a chave.
 */
function prepareAudioSession(): boolean {
  if (!isIOS()) return true;
  const session = (navigator as Navigator & { audioSession?: AudioSessionLike }).audioSession;
  if (!session) return false;
  try {
    session.type = "playback";
    return true;
  } catch {
    return false;
  }
}

let context: AudioContext | null = null;
let supported: boolean | null = null;

const UNLOCK_EVENTS = ["pointerdown", "touchend", "keydown"] as const;

function installUnlock(ctx: AudioContext) {
  // O celular só deixa o AudioContext tocar depois de um toque; qualquer toque na página serve.
  const unlock = () => {
    if (ctx.state === "running") return;
    void ctx.resume().catch(() => undefined);
  };
  const cleanup = () => {
    if (ctx.state !== "running") return;
    for (const name of UNLOCK_EVENTS) window.removeEventListener(name, unlock, true);
  };
  for (const name of UNLOCK_EVENTS) {
    window.addEventListener(name, unlock, { capture: true, passive: true });
  }
  ctx.addEventListener("statechange", cleanup);
}

/** O AudioContext compartilhado das lives no celular, ou null onde o reforço não se aplica. */
export function mobilePlaybackContext(): AudioContext | null {
  if (supported === false) return null;
  if (supported === null) {
    supported = isMobileWeb() && typeof AudioContext !== "undefined" && prepareAudioSession();
    if (!supported) return null;
  }
  if (!context) {
    try {
      context = new AudioContext();
    } catch {
      supported = false;
      return null;
    }
    installUnlock(context);
  }
  if (context.state !== "running") void context.resume().catch(() => undefined);
  return context;
}

/**
 * Cria o contexto cedo, na abertura do app: assim o toque em "Entrar na sala" ou "Assistir"
 * já o destrava, e o som chega reforçado desde o começo.
 */
export function primeMobilePlayback(): void {
  mobilePlaybackContext();
}

export interface PlaybackBoost {
  attach(stream: MediaStream): void;
  setVolume(volume: number): void;
  dispose(): void;
}

/**
 * Leva o áudio do <audio> para o Web Audio com ganho. Enquanto o contexto não puder tocar
 * (sem toque ainda, ligação no iOS), o próprio elemento toca, sem reforço, para nunca ficar
 * mudo. O elemento continua tocando mesmo silenciado: sem isso o Chrome entrega silêncio
 * ao Web Audio para streams remotas de WebRTC.
 */
export function createPlaybackBoost(element: HTMLAudioElement): PlaybackBoost | null {
  const ctx = mobilePlaybackContext();
  if (!ctx) return null;

  const gain = ctx.createGain();
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 3;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.25;
  gain.connect(limiter);
  limiter.connect(ctx.destination);

  let source: MediaStreamAudioSourceNode | null = null;
  let volume = 1;

  const route = () => {
    const boosted = ctx.state === "running" && source !== null;
    element.muted = boosted;
    gain.gain.value = boosted ? volume * MOBILE_PLAYBACK_GAIN : 0;
  };
  ctx.addEventListener("statechange", route);

  return {
    attach(stream) {
      source?.disconnect();
      try {
        source = ctx.createMediaStreamSource(stream);
        source.connect(gain);
      } catch {
        source = null;
      }
      route();
    },
    setVolume(next) {
      volume = Math.min(1, Math.max(0, next / 100));
      route();
    },
    dispose() {
      ctx.removeEventListener("statechange", route);
      source?.disconnect();
      source = null;
      gain.disconnect();
      limiter.disconnect();
      element.muted = false;
    },
  };
}

/** Só para os testes: esquece o contexto e a detecção feita. */
export function resetMobilePlaybackForTests(): void {
  context = null;
  supported = null;
}
