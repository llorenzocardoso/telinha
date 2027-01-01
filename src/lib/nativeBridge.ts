import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { androidInvoke, androidListen, isAndroidApp } from "./androidBridge";

/** Os comandos `native_share_*` são os mesmos no Windows (Rust) e no Android (Kotlin). */
export function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (isAndroidApp()) return androidInvoke<T>(command, args);
  return args ? tauriInvoke<T>(command, args) : tauriInvoke<T>(command);
}

export function listen<T>(
  name: string,
  listener: (event: { payload: T }) => void,
): Promise<() => void> {
  return isAndroidApp() ? androidListen(name, listener) : tauriListen<T>(name, listener);
}
