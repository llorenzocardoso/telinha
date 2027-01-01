import { describe, expect, it } from "vitest";
import { personColors } from "./personColor";

describe("personColors", () => {
  it("não depende da ordem em que cada um enxerga a sala", () => {
    expect(personColors(["c", "a", "b"])).toEqual(personColors(["b", "c", "a"]));
  });

  it("não repete cor até a quinta pessoa e depois reparte por igual", () => {
    const ids = Array.from({ length: 10 }, (_, i) => `pessoa-${i * 5}`);
    expect(new Set(personColors(ids.slice(0, 5)).values()).size).toBe(5);
    const uses = new Map<string, number>();
    for (const color of personColors(ids).values()) uses.set(color, (uses.get(color) ?? 0) + 1);
    expect([...uses.values()]).toEqual([2, 2, 2, 2, 2]);
  });
});
