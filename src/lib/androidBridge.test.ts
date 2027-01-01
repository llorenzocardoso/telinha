import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { androidInvoke, androidListen, isAndroidApp } from "./androidBridge";

interface FakePort {
  sent: { id: number; command: string; args: object }[];
  postMessage(message: string): void;
  onmessage: ((event: { data: string }) => void) | null;
}

describe("androidBridge", () => {
  let port: FakePort;
  const reply = (message: object) => port.onmessage!({ data: JSON.stringify(message) });

  beforeEach(() => {
    port = {
      sent: [],
      onmessage: null,
      postMessage(message) {
        this.sent.push(JSON.parse(message));
      },
    };
    vi.stubGlobal("window", { TelinhaAndroid: port });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("só existe dentro do app", () => {
    expect(isAndroidApp()).toBe(true);
    vi.stubGlobal("window", {});
    expect(isAndroidApp()).toBe(false);
  });

  it("entrega cada resposta a quem perguntou, mesmo fora de ordem", async () => {
    const first = androidInvoke<string>("um");
    const second = androidInvoke<string>("dois", { a: 1 });
    expect(port.sent[1]).toMatchObject({ command: "dois", args: { a: 1 } });
    reply({ id: port.sent[1]!.id, value: "segundo" });
    reply({ id: port.sent[0]!.id, error: "falhou" });
    await expect(second).resolves.toBe("segundo");
    await expect(first).rejects.toBe("falhou");
  });

  it("repassa os eventos até alguém parar de ouvir", async () => {
    const heard = vi.fn();
    const stop = await androidListen("native-share-state", heard);
    reply({ event: "native-share-state", payload: { state: "connected" } });
    stop();
    reply({ event: "native-share-state", payload: { state: "failed" } });
    expect(heard.mock.calls).toEqual([[{ payload: { state: "connected" } }]]);
  });
});
