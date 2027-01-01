const COLORS = 5;

function preferred(id: string): number {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % COLORS;
}

/**
 * A cor de cada pessoa da sala, calculada pelo id: todo mundo vê a mesma, sem combinar nada pela
 * rede. Ninguém repete cor enquanto houver uma livre.
 */
export function personColors(ids: Iterable<string>): Map<string, string> {
  const uses = new Array<number>(COLORS).fill(0);
  const colors = new Map<string, string>();
  for (const id of [...ids].sort()) {
    const least = Math.min(...uses);
    let index = preferred(id);
    while (uses[index]! > least) index = (index + 1) % COLORS;
    uses[index]! += 1;
    colors.set(id, `var(--person-${index + 1})`);
  }
  return colors;
}
