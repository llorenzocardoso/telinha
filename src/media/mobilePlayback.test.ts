// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MOBILE_PLAYBACK_GAIN,
  createPlaybackBoost,
  isMobileWeb,
  resetMobilePlaybackForTests,
} from "./mobilePlayback";

const ANDROID =
  "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

class FakeNode {
  connections: unknown[] = [];
  connect(target: unknown) {
    this.connections.push(target);
    return target;
  }
  disconnect = vi.fn(() => {
    this.connections = [];
  });
}

class FakeParam {
  value = 1;
}

class FakeGain extends FakeNode {
  gain = new FakeParam();
}

class FakeCompressor extends FakeNode {
  threshold = new FakeParam();
  knee = new FakeParam();
  ratio = new FakeParam();
  attack = new FakeParam();
  release = new FakeParam();
}

const contexts: FakeContext[] = [];
const current = () => contexts[contexts.length - 1] ?? null;

class FakeContext extends EventTarget {
  state: AudioContextState = "suspended";
  destination = new FakeNode();
  sources: FakeNode[] = [];

  constructor() {
    super();
    contexts.push(this);
  }

  resume() {
    return Promise.resolve();
  }

  createGain() {
    return new FakeGain();
  }

  createDynamicsCompressor() {
    return new FakeCompressor();
  }

  createMediaStreamSource() {
    const source = new FakeNode();
    this.sources.push(source);
    return source;
  }

  setState(state: AudioContextState) {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

function setUserAgent(value: string) {
  Object.defineProperty(navigator, "userAgent", { value, configurable: true });
}

const stream = {} as MediaStream;

beforeEach(() => {
  resetMobilePlaybackForTests();
  contexts.length = 0;
  vi.stubGlobal("AudioContext", FakeContext);
});

afterEach(() => {
  vi.unstubAllGlobals();
  setUserAgent(DESKTOP);
  delete (navigator as Navigator & { audioSession?: unknown }).audioSession;
});

describe("reforço do áudio no celular", () => {
  it("reconhece o celular pelo user agent", () => {
    setUserAgent(ANDROID);
    expect(isMobileWeb()).toBe(true);
    setUserAgent(IPHONE);
    expect(isMobileWeb()).toBe(true);
    setUserAgent(DESKTOP);
    expect(isMobileWeb()).toBe(false);
  });

  it("não mexe no áudio do desktop", () => {
    setUserAgent(DESKTOP);
    expect(createPlaybackBoost(document.createElement("audio"))).toBeNull();
    expect(current()).toBeNull();
  });

  it("deixa o elemento tocar até o contexto destravar, e então reforça", () => {
    setUserAgent(ANDROID);
    const element = document.createElement("audio");
    const boost = createPlaybackBoost(element)!;
    expect(boost).not.toBeNull();

    boost.setVolume(80);
    boost.attach(stream);
    // Sem toque ainda: o contexto está suspenso, então o som sai pelo próprio elemento.
    expect(element.muted).toBe(false);

    current()!.setState("running");
    expect(element.muted).toBe(true);
    const gain = current()!.sources[0]!.connections[0] as FakeGain;
    expect(gain.gain.value).toBeCloseTo(0.8 * MOBILE_PLAYBACK_GAIN);

    boost.setVolume(0);
    expect(gain.gain.value).toBe(0);

    // Uma ligação no iOS suspende o contexto: o elemento volta a tocar sozinho.
    current()!.setState("interrupted" as AudioContextState);
    expect(element.muted).toBe(false);

    boost.dispose();
    expect(current()!.sources[0]!.disconnect).toHaveBeenCalled();
  });

  it("no iOS sem sessão de áudio (chave de silencioso) fica no elemento", () => {
    setUserAgent(IPHONE);
    expect(createPlaybackBoost(document.createElement("audio"))).toBeNull();
  });

  it("no iOS com sessão de áudio pede playback e reforça", () => {
    setUserAgent(IPHONE);
    const session = { type: "auto" };
    Object.defineProperty(navigator, "audioSession", { value: session, configurable: true });
    expect(createPlaybackBoost(document.createElement("audio"))).not.toBeNull();
    expect(session.type).toBe("playback");
  });
});
