/**
 * Conversa com o app Android, que abre a versão web num WebView e oferece o que o navegador do
 * celular não tem: capturar a tela. O app publica `TelinhaAndroid` só para o endereço do Telinha.
 */

interface AndroidPort {
  postMessage(message: string): void;
  onmessage: ((event: { data: string }) => void) | null;
}

type Incoming =
  | { id: number; value?: unknown; error?: string }
  | { event: string; payload: unknown };

type Listener = (event: { payload: unknown }) => void;

/** A tela do celular: o Android pergunta o resto ao pedir a permissão. */
export const ANDROID_SCREEN_ID = "screen:0";
/** O que o app responde quando a pessoa recusa a permissão de captura. */
export const ANDROID_CANCELLED = "captura-cancelada";

const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: unknown) => void }>();
const listeners = new Map<string, Set<Listener>>();
let nextId = 1;

function port(): AndroidPort | null {
  if (typeof window === "undefined") return null;
  const found = (window as unknown as { TelinhaAndroid?: AndroidPort }).TelinhaAndroid;
  if (!found) return null;
  found.onmessage ??= ({ data }) => receive(data);
  return found;
}

function receive(data: string): void {
  const message = JSON.parse(data) as Incoming;
  if ("event" in message) {
    for (const listener of listeners.get(message.event) ?? []) listener({ payload: message.payload });
    return;
  }
  const call = pending.get(message.id);
  pending.delete(message.id);
  if (message.error !== undefined) call?.reject(message.error);
  else call?.resolve(message.value ?? null);
}

export function isAndroidApp(): boolean {
  return port() !== null;
}

/** Como o `invoke` do Tauri: a promessa é rejeitada com o texto do erro. */
export function androidInvoke<T>(command: string, args: object = {}): Promise<T> {
  const target = port();
  if (!target) return Promise.reject(new Error("O app Android não está disponível."));
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    target.postMessage(JSON.stringify({ id, command, args }));
  });
}

export async function androidListen<T>(
  name: string,
  listener: (event: { payload: T }) => void,
): Promise<() => void> {
  port();
  const group = listeners.get(name) ?? new Set<Listener>();
  listeners.set(name, group);
  group.add(listener as Listener);
  return () => group.delete(listener as Listener);
}
