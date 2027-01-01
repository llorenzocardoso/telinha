import { describe, expect, it } from "vitest";
import { UplinkRecovery, type UplinkSample } from "./uplinkRecovery";

const sample = (change: Partial<UplinkSample> = {}): UplinkSample => ({
  limited: true,
  availableKbps: 1_800,
  maxKbps: 10_000,
  downscaled: true,
  ...change,
});

/** Os segundos em que algo acontece, com uma leitura a cada 2 s. */
function actionsOver(seconds: number, read: (second: number) => UplinkSample) {
  const recovery = new UplinkRecovery();
  const actions: [number, string][] = [];
  for (let second = 0; second <= seconds; second += 2) {
    const action = recovery.next(read(second), second * 1_000);
    if (action) actions.push([second, action]);
  }
  return actions;
}

describe("UplinkRecovery", () => {
  it("não mexe em nada enquanto a banda sobra", () => {
    expect(actionsOver(60, () => sample({ limited: false, downscaled: false }))).toEqual([]);
  });

  it("sonda a banda e solta a resolução quando ela volta", () => {
    const actions = actionsOver(20, (second) => sample({ availableKbps: second < 6 ? 1_800 : 6_000 }));
    expect(actions[0]).toEqual([0, "probe"]);
    expect(actions[1]).toEqual([6, "restore"]);
  });

  it("numa rede que segue ruim, as sondagens vão rareando até 30 s", () => {
    const seconds = actionsOver(120, () => sample()).map(([second]) => second);
    expect(seconds).toEqual([0, 6, 18, 42, 72, 102]);
  });
});
