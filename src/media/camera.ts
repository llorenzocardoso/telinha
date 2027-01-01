import { isTauriRuntime } from "../lib/runtime";
import { createSyntheticStream } from "./displayShare";

const DEVICE_KEY = "telinha-camera-device";

export const CAMERA_MAX_BITRATE = 1_500_000;

/**
 * Navegadores embutidos (Instagram, Facebook, WebView de outros apps) às vezes nem mostram o
 * pedido de permissão: o getUserMedia fica pendurado para sempre e a tela fica preta. Passado
 * esse tempo sem resposta, desistimos e mandamos abrir no navegador de verdade.
 */
export const CAMERA_START_TIMEOUT_MS = 15_000;

const IN_APP_MESSAGE =
  "Este navegador dentro do app não libera a câmera. Abra o link no Chrome ou no Safari.";

/** Navegador embutido em outro app, onde câmera e permissões costumam não funcionar. */
export function isInAppBrowser(
  userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent,
): boolean {
  return /Instagram|FBAN|FBAV|FB_IAB|FBIOS|Line\/|MicroMessenger|TikTok|musical_ly|BytedanceWebview|Snapchat|; wv\)/i.test(
    userAgent,
  );
}

export interface CameraDevice {
  deviceId: string;
  label: string;
}

export function loadCameraDeviceId(): string | null {
  try {
    return localStorage.getItem(DEVICE_KEY) || null;
  } catch {
    return null;
  }
}

export function saveCameraDeviceId(deviceId: string | null): void {
  try {
    if (deviceId) {
      localStorage.setItem(DEVICE_KEY, deviceId);
    } else {
      localStorage.removeItem(DEVICE_KEY);
    }
  } catch {
  }
}

export function cameraConstraints(deviceId?: string | null): MediaStreamConstraints {
  const video: MediaTrackConstraints = {
    width: { ideal: 1280 },
    height: { ideal: 720 },
    frameRate: { ideal: 30 },
  };
  if (deviceId) {
    video.deviceId = { exact: deviceId };
  }
  return { video, audio: false };
}

export function describeCameras(
  devices: Pick<MediaDeviceInfo, "kind" | "deviceId" | "label">[],
): CameraDevice[] {
  return devices
    .filter((device) => device.kind === "videoinput" && device.deviceId)
    .map((device, index) => ({
      deviceId: device.deviceId,
      label:
        device.label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, "").trim() ||
        `Câmera ${index + 1}`,
    }));
}

export async function listCameras(): Promise<CameraDevice[]> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return [];
  }
  try {
    return describeCameras(await navigator.mediaDevices.enumerateDevices());
  } catch {
    return [];
  }
}

export function cameraErrorMessage(
  error: unknown,
  nativeRuntime = isTauriRuntime(),
  inAppBrowser = !nativeRuntime && isInAppBrowser(),
): string {
  const name = errorName(error);
  if (inAppBrowser && !["NotFoundError", "OverconstrainedError", "NotReadableError"].includes(name)) {
    return IN_APP_MESSAGE;
  }
  switch (name) {
    case "TimeoutError":
      return "O navegador não respondeu ao pedido da câmera. Se o link abriu dentro de outro app, abra no Chrome ou no Safari.";
    case "NotAllowedError":
    case "SecurityError":
      return nativeRuntime
        ? "O acesso à câmera foi negado. Libere a câmera nas configurações de privacidade do Windows."
        : "O acesso à câmera foi negado. Libere a câmera nas permissões do navegador para este site.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "Nenhuma câmera foi encontrada.";
    case "NotReadableError":
    case "AbortError":
      return "A câmera está em uso por outro aplicativo.";
    default:
      return "Não foi possível ligar a câmera.";
  }
}

export async function startCameraStream(
  deviceId?: string | null,
  options: { allowFallback?: boolean } = {},
): Promise<MediaStream> {
  if (import.meta.env.DEV && import.meta.env.VITE_E2E_MEDIA === "1") {
    return createSyntheticStream(30, "Câmera E2E", 640, 360);
  }
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("A câmera não está disponível neste dispositivo.");
  }

  try {
    return await withTimeout(
      navigator.mediaDevices.getUserMedia(cameraConstraints(deviceId)),
      CAMERA_START_TIMEOUT_MS,
    );
  } catch (error) {
    const missing = ["NotFoundError", "OverconstrainedError"].includes(errorName(error));
    if (deviceId && missing && (options.allowFallback ?? true)) {
      // A câmera escolhida foi desconectada: volta para a padrão do sistema.
      saveCameraDeviceId(null);
      return startCameraStream(null, { allowFallback: false });
    }
    throw Object.assign(new Error(cameraErrorMessage(error)), { cause: error });
  }
}

/** Rejeita com TimeoutError se a câmera não abrir a tempo; a que abrir atrasada é desligada. */
export function withTimeout(opening: Promise<MediaStream>, ms: number): Promise<MediaStream> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(Object.assign(new Error("A câmera não respondeu."), { name: "TimeoutError" }));
    }, ms);
    opening.then(
      (stream) => {
        clearTimeout(timer);
        if (timedOut) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        resolve(stream);
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (!timedOut) reject(error);
      },
    );
  });
}

function errorName(error: unknown): string {
  return error && typeof error === "object" && "name" in error ? String(error.name) : "";
}
