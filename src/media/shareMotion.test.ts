import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionMeter, followShareMotion, imageChanged } from "./shareMotion";

/** Compara a cada 250 ms durante `seconds`; `changes(i)` diz se a comparação i mudou. */
function run(meter: MotionMeter, from: number, seconds: number, changes: (index: number) => boolean) {
  for (let i = 0; i < seconds * 4; i++) meter.add(from + i * 250, changes(i));
  return from + seconds * 1_000;
}

describe("MotionMeter", () => {
  it("começa em movimento e só vira nitidez depois de 4 s parada", () => {
    const meter = new MotionMeter();
    const at = run(meter, 0, 4, () => false);
    expect(meter.current).toBe("motion");
    run(meter, at, 1, () => false);
    expect(meter.current).toBe("detail");
  });

  it("trocar de página de vez em quando é documento", () => {
    const meter = new MotionMeter();
    run(meter, 0, 12, (i) => i % 6 === 0);
    expect(meter.current).toBe("detail");
  });

  it("um jogo nunca deixa de ser movimento, mesmo com pausas curtas", () => {
    const meter = new MotionMeter();
    let at = run(meter, 0, 10, () => true);
    at = run(meter, at, 2, () => false);
    run(meter, at, 10, () => true);
    expect(meter.current).toBe("motion");
  });

  it("volta a movimento em cerca de 2 s quando o jogo ou o vídeo começa", () => {
    const meter = new MotionMeter();
    const at = run(meter, 0, 8, () => false);
    expect(meter.current).toBe("detail");
    run(meter, at, 2.25, () => true);
    expect(meter.current).toBe("motion");
  });

  it("funciona com o relógio lento de uma janela minimizada", () => {
    const meter = new MotionMeter();
    for (let second = 0; second < 8; second++) meter.add(second * 1_000, false);
    expect(meter.current).toBe("detail");
    for (let second = 8; second < 12; second++) meter.add(second * 1_000, true);
    expect(meter.current).toBe("motion");
  });
});

describe("imageChanged", () => {
  const image = (fill: number) => new Uint8ClampedArray(64 * 36 * 4).fill(fill);

  it("ignora o cursor e a digitação, percebe uma parte da tela mudando", () => {
    const cursor = image(20);
    for (let i = 0; i < 20; i++) cursor[i * 4] = 255;
    expect(imageChanged(image(20), cursor)).toBe(false);
    const video = image(20);
    for (let i = 0; i < 230; i++) video[i * 4] = 255;
    expect(imageChanged(image(20), video)).toBe(true);
    expect(imageChanged(image(20), image(24))).toBe(false);
  });
});

describe("followShareMotion", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sem suporte do navegador deixa a faixa como está", () => {
    vi.stubGlobal("MediaStreamTrackProcessor", undefined);
    const track = { contentHint: "motion" } as MediaStreamTrack;
    followShareMotion(track)();
    expect(track.contentHint).toBe("motion");
  });
});
