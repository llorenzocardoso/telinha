import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cameraConstraints,
  cameraErrorMessage,
  describeCameras,
  isInAppBrowser,
  withTimeout,
} from "./camera";

describe("câmera", () => {
  it("pede 720p sem áudio e só fixa o dispositivo quando há um escolhido", () => {
    const fallback = cameraConstraints(null);
    expect(fallback.audio).toBe(false);
    expect(fallback.video).toMatchObject({ width: { ideal: 1280 }, frameRate: { ideal: 30 } });
    expect(fallback.video).not.toHaveProperty("deviceId");

    expect(cameraConstraints("cam-2").video).toMatchObject({ deviceId: { exact: "cam-2" } });
  });

  it("lista apenas câmeras e dá nome às que vêm sem rótulo", () => {
    expect(
      describeCameras([
        { kind: "audioinput", deviceId: "mic", label: "Microfone" },
        { kind: "videoinput", deviceId: "a", label: "Integrated Camera (04f2:b6d0)" },
        { kind: "videoinput", deviceId: "b", label: "" },
        { kind: "videoinput", deviceId: "", label: "" },
      ]),
    ).toEqual([
      { deviceId: "a", label: "Integrated Camera" },
      { deviceId: "b", label: "Câmera 2" },
    ]);
  });

  it("traduz as falhas mais comuns do getUserMedia", () => {
    expect(cameraErrorMessage({ name: "NotAllowedError" })).toContain("negado");
    expect(cameraErrorMessage({ name: "NotAllowedError" }, true)).toContain("Windows");
    expect(cameraErrorMessage({ name: "NotAllowedError" }, false)).toContain("navegador");
    expect(cameraErrorMessage({ name: "NotReadableError" })).toContain("em uso");
    expect(cameraErrorMessage({ name: "NotFoundError" })).toContain("Nenhuma câmera");
    expect(cameraErrorMessage(new Error("x"))).toBe("Não foi possível ligar a câmera.");
    expect(cameraErrorMessage({ name: "TimeoutError" }, false, false)).toContain("não respondeu");
  });

  it("manda abrir no navegador de verdade quando está dentro de outro app", () => {
    expect(cameraErrorMessage({ name: "NotAllowedError" }, false, true)).toContain("Chrome ou no Safari");
    expect(cameraErrorMessage({ name: "TimeoutError" }, false, true)).toContain("Chrome ou no Safari");
    // Sem câmera ou câmera ocupada não é culpa do navegador embutido.
    expect(cameraErrorMessage({ name: "NotFoundError" }, false, true)).toContain("Nenhuma câmera");
  });

  it("reconhece navegadores embutidos pelo user agent", () => {
    const chromeAndroid =
      "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
    const webView =
      "Mozilla/5.0 (Linux; Android 14; Pixel 7; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0 Mobile Safari/537.36";
    const instagram =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 340.0";
    const safari =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
    expect(isInAppBrowser(chromeAndroid)).toBe(false);
    expect(isInAppBrowser(safari)).toBe(false);
    expect(isInAppBrowser(webView)).toBe(true);
    expect(isInAppBrowser(instagram)).toBe(true);
  });

  describe("tempo limite para abrir", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const fakeStream = () => {
      const stop = vi.fn();
      return { stream: { getTracks: () => [{ stop }] } as unknown as MediaStream, stop };
    };

    it("desiste quando o navegador não responde e desliga a câmera que abrir atrasada", async () => {
      let open!: (stream: MediaStream) => void;
      const result = withTimeout(new Promise((resolve) => (open = resolve)), 1000);
      const settled = expect(result).rejects.toMatchObject({ name: "TimeoutError" });
      await vi.advanceTimersByTimeAsync(1000);
      await settled;

      const late = fakeStream();
      open(late.stream);
      await vi.runAllTimersAsync();
      expect(late.stop).toHaveBeenCalled();
    });

    it("entrega a câmera que abre a tempo", async () => {
      const ok = fakeStream();
      await expect(withTimeout(Promise.resolve(ok.stream), 1000)).resolves.toBe(ok.stream);
      expect(ok.stop).not.toHaveBeenCalled();
    });
  });
});
