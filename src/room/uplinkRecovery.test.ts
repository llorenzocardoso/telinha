import { describe, expect, it } from "vitest";
import { UplinkRecovery, type UplinkSample } from "./uplinkRecovery";

const sample = (change: Partial<UplinkSample> = {}): UplinkSample => ({
  limited: true,
  overloaded: false,
  availableKbps: 1_800,
  maxKbps: 10_000,
  ...change,
});

describe("UplinkRecovery", () => {
  it("com banda de sobra mantém a resolução e não mexe em nada", () => {
    const recovery = new UplinkRecovery();
    for (let second = 0; second < 60; second += 2) {
      expect(recovery.next(sample({ availableKbps: 8_000 }), second * 1_000)).toEqual({
        keepResolution: true,
        probe: false,
      });
    }
  });

  it("na rede fraca protege a fluidez e só volta atrás com folga", () => {
    const recovery = new UplinkRecovery();
    const keep = (availableKbps: number) => recovery.next(sample({ availableKbps }), 0).keepResolution;
    expect(keep(4_200)).toBe(true);
    expect(keep(1_800)).toBe(false);
    expect(keep(4_200)).toBe(false);
    expect(keep(5_000)).toBe(true);
  });

  it("quando o computador não dá conta, para de insistir na resolução", () => {
    const recovery = new UplinkRecovery();
    recovery.next(sample({ availableKbps: 9_000, overloaded: true }), 0);
    expect(recovery.next(sample({ availableKbps: 9_000 }), 60_000).keepResolution).toBe(false);
  });

  it("numa rede que segue ruim, as sondagens vão rareando até 30 s", () => {
    const recovery = new UplinkRecovery();
    const seconds = [];
    for (let second = 0; second <= 120; second += 2) {
      if (recovery.next(sample(), second * 1_000).probe) seconds.push(second);
    }
    expect(seconds).toEqual([0, 6, 12, 24, 48, 78, 108]);
  });
});
