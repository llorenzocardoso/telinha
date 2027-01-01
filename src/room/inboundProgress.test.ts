import { describe, expect, it } from "vitest";
import { InboundProgress, type InboundCounters } from "./inboundProgress";

const track = (values: Partial<InboundCounters>) =>
  new Map([
    ["v", { packetsReceived: 0, packetsLost: 0, bytesReceived: 0, framesDecoded: 0, ...values }],
  ]);

describe("perda de pacotes", () => {
  it("mede só o que se perdeu desde a leitura anterior", () => {
    const progress = new InboundProgress();
    expect(progress.update(track({ packetsReceived: 900, packetsLost: 100 })).packetLossPercent).toBe(10);
    // A rede melhorou: a perda do começo não conta mais.
    expect(progress.update(track({ packetsReceived: 1900, packetsLost: 100 })).packetLossPercent).toBe(0);
    // Piorou agora: aparece inteira, sem ser diluída pelo histórico.
    expect(progress.update(track({ packetsReceived: 1980, packetsLost: 120 })).packetLossPercent).toBe(20);
  });

  it("não fica negativa nem inventa perda quando nada chegou", () => {
    const progress = new InboundProgress();
    progress.update(track({ packetsReceived: 100, packetsLost: 10 }));
    expect(progress.update(track({ packetsReceived: 200, packetsLost: 5 })).packetLossPercent).toBe(0);
    expect(progress.update(track({ packetsReceived: 200, packetsLost: 5 })).packetLossPercent).toBeUndefined();
  });

  it("recomeça quando os contadores voltam do zero", () => {
    const progress = new InboundProgress();
    progress.update(track({ packetsReceived: 5000, packetsLost: 500 }));
    expect(progress.update(track({ packetsReceived: 90, packetsLost: 10 })).packetLossPercent).toBe(10);
  });
});

describe("imagem travada", () => {
  it("acusa dados chegando sem imagem nova em duas leituras seguidas", () => {
    const progress = new InboundProgress();
    progress.update(track({ bytesReceived: 100_000, framesDecoded: 50 }));
    expect(progress.update(track({ bytesReceived: 200_000, framesDecoded: 50 })).frozen).toBe(false);
    expect(progress.update(track({ bytesReceived: 300_000, framesDecoded: 50 })).frozen).toBe(true);
    expect(progress.update(track({ bytesReceived: 400_000, framesDecoded: 51 })).frozen).toBe(false);
  });

  it("não confunde tela parada com live travada", () => {
    const progress = new InboundProgress();
    for (let i = 0; i < 10; i += 1) {
      const still = track({ bytesReceived: 100_000 + i * 500, framesDecoded: 50 });
      expect(progress.update(still).frozen).toBe(false);
    }
  });

  it("vê a tela travada mesmo com a câmera da mesma pessoa andando", () => {
    const progress = new InboundProgress();
    const both = (step: number) =>
      new Map([
        ["tela", { packetsReceived: step, packetsLost: 0, bytesReceived: step * 50_000, framesDecoded: 9 }],
        ["camera", { packetsReceived: step, packetsLost: 0, bytesReceived: step * 50_000, framesDecoded: step * 30 }],
      ]);
    progress.update(both(1));
    progress.update(both(2));
    expect(progress.update(both(3)).frozen).toBe(true);
  });
});
