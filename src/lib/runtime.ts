import { isAndroidApp } from "./androidBridge";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * Navegadores de celular não têm `getDisplayMedia`: dá para assistir, não para transmitir. O app
 * Android captura por fora do navegador.
 */
export function canCaptureScreen(): boolean {
  if (isTauriRuntime() || isAndroidApp()) return true;
  return typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";
}
