import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  BellOff,
  Link,
  LogOut,
  Monitor,
  RefreshCw,
  Settings,
  Square,
  Video,
  VideoOff,
} from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import type { RoomSession } from "../lib/api";
import { inviteLink } from "../lib/trayLive";
import { buildDiscordPresence, useDiscordStatusMode } from "../lib/discordPresence";
import { isAndroidApp } from "../lib/androidBridge";
import { canCaptureScreen } from "../lib/runtime";
import { createPlaybackBoost, type PlaybackBoost } from "../media/mobilePlayback";
import {
  ConnectionState,
  isRecoveringMessage,
  useTelinhaRoom,
  type ScreenShareInfo,
  type ShareQuality,
} from "../hooks/useTelinhaRoom";
import { ErrorNotice } from "../components/ConnectionStatus";
import { areSoundsEnabled, setSoundsEnabled } from "../lib/sounds";
import {
  addWatching,
  mosaicColumns,
  parseWatchVolumes,
  pruneWatching,
  removeWatching,
  setWatchVolume,
} from "../lib/watch";
import { ScreenSharePicker } from "../components/ScreenSharePicker";
import { isDiagnosticsShortcut } from "../lib/diagnosticsShortcut";
import { CameraSettings } from "../components/CameraSettings";
import { CameraGrid } from "../components/CameraGrid";
import { CameraStrip } from "../components/CameraStrip";
import { VideoTile } from "../components/VideoTile";
import { LiveControls } from "../components/LiveControls";
import { SwitchSourceDialog } from "../components/SwitchSourceDialog";
import { RoomLayout } from "../components/RoomLayout";
import { WaitingBar, WaitingStage } from "../components/WaitingStage";
import { describeParticipants } from "../room/participants";
import {
  Avatar,
  Button,
  ConnectionIndicator,
  Dock,
  IconButton,
  RoomCode,
} from "../components/ui";

interface RoomScreenProps {
  session: RoomSession;
  onLeave: () => void;
  onSessionRefresh?: (session: RoomSession) => void;
  onUpdateRequired?: () => void;
  onSharingChange?: (sharing: boolean) => void;
  openPicker?: boolean;
  onPickerOpened?: () => void;
  trayStartRequest?: boolean;
  onTrayStartHandled?: () => void;
}

const VOLUMES_KEY = "telinha-watch-volumes";

/** "1080p · 60 fps" para o rótulo da prévia; "Original" quando não há limite de altura. */
function describeShareQuality(quality: ShareQuality | null): string {
  if (!quality) return "";
  const resolution = quality.maxHeight && quality.maxHeight > 0 ? `${quality.maxHeight}p` : "Original";
  return `${resolution} · ${quality.fps} fps`;
}

interface RoomToast {
  id: number;
  kind: "live" | "ended" | "copied" | "copy-failed" | "error";
  name: string;
  shareId?: string;
}

export function RoomScreen({
  session,
  onLeave,
  onSessionRefresh,
  onUpdateRequired,
  onSharingChange,
  openPicker,
  onPickerOpened,
  trayStartRequest,
  onTrayStartHandled,
}: RoomScreenProps) {
  const [diagnosticsCopied, setDiagnosticsCopied] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [cameraSettingsOpen, setCameraSettingsOpen] = useState(false);
  const [focusedCameraId, setFocusedCameraId] = useState<string | null>(null);
  const [focusedShareId, setFocusedShareId] = useState<string | null>(null);
  const [watchingIds, setWatchingIds] = useState<string[]>([]);
  // Volume de cada transmissão nesta sala, por participante.
  const [volumes, setVolumes] = useState<Record<string, number>>({});
  // Último volume usado com cada nome, para a pessoa voltar no mesmo nível em outra sessão.
  const [rememberedVolumes, setRememberedVolumes] = useState(() =>
    parseWatchVolumes(localStorage.getItem(VOLUMES_KEY)),
  );
  const [chromeVisible, setChromeVisible] = useState(true);
  const [controlsLocked, setControlsLocked] = useState(false);
  const [watchFullscreen, setWatchFullscreen] = useState(() => {
    return localStorage.getItem("telinha-watch-fullscreen") === "1";
  });
  const [roomSounds, setRoomSounds] = useState(areSoundsEnabled);
  // Qualidade escolhida no picker, só para o rótulo da prévia.
  const [shareQuality, setShareQuality] = useState<ShareQuality | null>(null);
  const [liveSince, setLiveSince] = useState<number | null>(null);
  const [toasts, setToasts] = useState<RoomToast[]>([]);
  const knownLives = useRef<Map<string, string>>(new Map());
  const toastSeq = useRef(0);
  const hideTimer = useRef<number | null>(null);
  const codeRef = useRef(session.code);
  const isSharingRef = useRef(false);
  const stopShareRef = useRef<() => Promise<void>>(async () => undefined);
  const {
    connectionState,
    isSharing,
    isCameraOn,
    cameraSupported,
    screenShares,
    cameras,
    participants,
    watcherCounts,
    watcherIds,
    connectionQuality,
    copyDiagnostics,
    retryConnections,
    startShare,
    stopShare,
    changeShare,
    nativeShare,
    startCamera,
    stopCamera,
    applyCameraDevice,
    setWatchingShare,
    error,
  } = useTelinhaRoom(session, { onSessionRefresh, onUpdateRequired });

  useEffect(() => {
    onSharingChange?.(isSharing || isCameraOn);
  }, [isSharing, isCameraOn, onSharingChange]);

  // O selo "Ao vivo" conta o tempo no ar; o relógio em si mora no selo.
  useEffect(() => {
    if (!isSharing) {
      setLiveSince(null);
      return;
    }
    setLiveSince((current) => current ?? Date.now());
  }, [isSharing]);

  // Status do Discord: "Ao vivo no Telinha" com o botão do convite (ou sem, conforme a opção).
  const discordStatus = useDiscordStatusMode();
  const joinedAtRef = useRef<{ code: string; at: number } | null>(null);
  useEffect(() => {
    if (joinedAtRef.current?.code !== session.code) {
      joinedAtRef.current = { code: session.code, at: Date.now() };
    }
    const presence = buildDiscordPresence({
      mode: discordStatus,
      code: session.code,
      live: isSharing,
      since: isSharing ? liveSince : joinedAtRef.current.at,
    });
    void invoke("set_discord_presence", { presence }).catch(() => undefined);
  }, [session.code, discordStatus, isSharing, liveSince]);
  useEffect(
    () => () => {
      void invoke("set_discord_presence", { presence: null }).catch(() => undefined);
    },
    [],
  );
  const localId = session.participantId;
  const remoteShares = screenShares.filter((share) => share.participantIdentity !== localId);
  const localShare = screenShares.find((share) => share.participantIdentity === localId);
  const watchingShares = watchingIds
    .map((id) => remoteShares.find((share) => share.participantIdentity === id))
    .filter((share): share is NonNullable<typeof share> => Boolean(share));
  const watching = watchingShares.length > 0 && !pickerOpen;
  const hosting = isSharing && !watching && !pickerOpen;
  const multiWatch = watchingShares.length > 1;
  // Lado a lado: a live em foco ocupa a janela toda. Só vale enquanto ela segue sendo assistida.
  const focusedShare = multiWatch
    ? (watchingShares.find((share) => share.participantIdentity === focusedShareId) ?? null)
    : null;
  useEffect(() => {
    if (focusedShareId && !focusedShare) setFocusedShareId(null);
  }, [focusedShareId, focusedShare]);
  const toggleShareFocus = useCallback(
    (id: string) => setFocusedShareId((current) => (current === id ? null : id)),
    [],
  );
  const hasCameras = cameras.length > 0;
  // Sem nenhuma transmissão no ar, as câmeras ocupam o palco (grade); com live, flutuam.
  const cameraStage = hasCameras && !isSharing && remoteShares.length === 0;
  const toggleCameraFocus = useCallback(
    (id: string) => setFocusedCameraId((current) => (current === id ? null : id)),
    [],
  );
  // A câmera em foco que saiu da sala deixa de valer.
  useEffect(() => {
    if (focusedCameraId && !cameras.some((camera) => camera.participantIdentity === focusedCameraId)) {
      setFocusedCameraId(null);
    }
  }, [cameras, focusedCameraId]);
  const remoteShareKey = remoteShares
    .map((share) => `${share.participantIdentity}\t${share.participantName}`)
    .join("\0");

  useEffect(() => {
    codeRef.current = session.code;
    isSharingRef.current = isSharing;
    stopShareRef.current = stopShare;
  });

  useEffect(() => {
    if (trayStartRequest) {
      onTrayStartHandled?.();
      if (isSharingRef.current) return;
      setPickerOpen(true);
    }
  }, [trayStartRequest, onTrayStartHandled]);

  useEffect(() => {
    if (openPicker) {
      onPickerOpened?.();
      setPickerOpen(true);
    }
  }, [openPicker, onPickerOpened]);

  useEffect(() => {
    const available = remoteShareKey
      ? remoteShareKey.split("\0").map((entry) => entry.split("\t")[0] ?? "")
      : [];
    setWatchingIds((current) => {
      const next = pruneWatching(current, available);
      return next.length === current.length && next.every((id, index) => id === current[index])
        ? current
        : next;
    });
  }, [remoteShareKey]);

  useEffect(() => {
    const next = new Map<string, string>();
    if (remoteShareKey) {
      for (const entry of remoteShareKey.split("\0")) {
        const [id, name] = entry.split("\t");
        if (id) next.set(id, name || "Alguém");
      }
    }
    const previous = knownLives.current;
    if (previous.size > 0) {
      for (const [id, name] of next) {
        if (!previous.has(id)) {
          toastSeq.current += 1;
          const idn = toastSeq.current;
          setToasts((current) => [...current, { id: idn, kind: "live", name, shareId: id }]);
          window.setTimeout(() => {
            setToasts((current) => current.filter((toast) => toast.id !== idn));
          }, 6000);
        }
      }
      for (const [id, name] of previous) {
        if (!next.has(id)) {
          toastSeq.current += 1;
          const idn = toastSeq.current;
          setToasts((current) => [...current, { id: idn, kind: "ended", name }]);
          window.setTimeout(() => {
            setToasts((current) => current.filter((toast) => toast.id !== idn));
          }, 4000);
        }
      }
    }
    knownLives.current = next;
  }, [remoteShareKey]);

  useEffect(() => {
    const layout = pickerOpen
      ? "picker"
      : watching
        ? watchFullscreen
          ? "watch"
          : multiWatch
            ? "watch-dual"
            : "watch-window"
        : hosting
          ? "host"
          : hasCameras
            ? "lobby-cameras"
            : "lobby";
    void invoke("set_window_layout", { layout }).catch(() => undefined);
  }, [pickerOpen, watching, hosting, watchFullscreen, multiWatch, hasCameras]);

  useEffect(() => {
    localStorage.setItem("telinha-watch-fullscreen", watchFullscreen ? "1" : "0");
  }, [watchFullscreen]);

  useEffect(() => {
    localStorage.setItem(VOLUMES_KEY, JSON.stringify(rememberedVolumes));
  }, [rememberedVolumes]);

  const watchedRef = useRef<string[]>([]);
  useEffect(() => {
    const previous = watchedRef.current;
    for (const id of watchingIds) {
      if (!previous.includes(id)) {
        setWatchingShare(id, true);
      }
    }
    for (const id of previous) {
      if (!watchingIds.includes(id)) {
        setWatchingShare(id, false);
      }
    }
    watchedRef.current = watchingIds;
  }, [setWatchingShare, watchingIds]);

  useEffect(() => {
    return () => {
      for (const id of watchedRef.current) {
        setWatchingShare(id, false);
      }
    };
  }, [setWatchingShare]);

  useEffect(() => {
    if (!watching) {
      setChromeVisible(true);
      if (hideTimer.current) {
        window.clearTimeout(hideTimer.current);
      }
      return;
    }

    function scheduleHide() {
      if (hideTimer.current) {
        window.clearTimeout(hideTimer.current);
      }
      if (controlsLocked) {
        setChromeVisible(true);
        return;
      }
      hideTimer.current = window.setTimeout(() => {
        setChromeVisible(false);
      }, 2000);
    }

    function onMove() {
      setChromeVisible(true);
      scheduleHide();
    }

    scheduleHide();
    window.addEventListener("mousemove", onMove);
    return () => {
      window.removeEventListener("mousemove", onMove);
      if (hideTimer.current) {
        window.clearTimeout(hideTimer.current);
      }
    };
  }, [controlsLocked, watching]);

  const closeCameraSettings = useCallback(() => {
    setCameraSettingsOpen(false);
    void applyCameraDevice();
  }, [applyCameraDevice]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        if (cameraSettingsOpen) {
          closeCameraSettings();
          return;
        }
        if (pickerOpen) {
          setPickerOpen(false);
          return;
        }
        if (watching && watchFullscreen) {
          setWatchFullscreen(false);
          return;
        }
        if (watching) {
          setWatchingIds([]);
        }
      }
      if (event.key === "F11" && watching) {
        event.preventDefault();
        setWatchFullscreen((open) => !open);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [cameraSettingsOpen, closeCameraSettings, pickerOpen, watching, watchFullscreen]);

  function pushToast(kind: RoomToast["kind"], message: string) {
    toastSeq.current += 1;
    const idn = toastSeq.current;
    setToasts((current) => [...current, { id: idn, kind, name: message }]);
    window.setTimeout(() => {
      setToasts((current) => current.filter((toast) => toast.id !== idn));
    }, 3000);
  }

  async function copyToClipboard(text: string): Promise<boolean> {
    try {
      await invoke("copy_to_clipboard", { text });
      return true;
    } catch {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    }
  }

  async function copyWithToast(text: string, successMessage: string) {
    const ok = await copyToClipboard(text);
    pushToast(ok ? "copied" : "copy-failed", ok ? successMessage : "Não foi possível copiar");
  }

  const copyWithToastRef = useRef(copyWithToast);
  copyWithToastRef.current = copyWithToast;

  // Ctrl+Shift+D copia o diagnóstico a qualquer momento (útil ao comparar a qualidade de lives).
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (!isDiagnosticsShortcut(event)) return;
      event.preventDefault();
      void copyWithToastRef.current(copyDiagnostics(), "Diagnóstico copiado");
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [copyDiagnostics]);

  useEffect(() => {
    let cancelled = false;
    const unlisteners: Array<() => void> = [];
    const handlers: Array<[string, () => void]> = [
      ["tray-copy-link", () => void copyWithToastRef.current(inviteLink(codeRef.current), "Link de compartilhamento copiado")],
      ["tray-copy-code", () => void copyWithToastRef.current(codeRef.current, "Código copiado")],
      [
        "tray-stop-live",
        () => {
          if (isSharingRef.current) void stopShareRef.current();
        },
      ],
    ];
    for (const [event, handler] of handlers) {
      listen(event, handler)
        .then((fn) => {
          if (cancelled) fn();
          else unlisteners.push(fn);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
      unlisteners.forEach((fn) => fn());
    };
  }, []);

  async function copyDiagnosticReport() {
    const text = copyDiagnostics();
    try {
      await invoke("copy_to_clipboard", { text });
    } catch {
      await navigator.clipboard.writeText(text);
    }
    setDiagnosticsCopied(true);
    window.setTimeout(() => setDiagnosticsCopied(false), 2000);
  }

  const connected = connectionState === ConnectionState.Connected;
  const reconnecting = connectionState === ConnectionState.Reconnecting;
  const localViewers = watcherCounts[localId] ?? 0;
  const shareSummary = describeShareQuality(shareQuality);

  /** O RoomCode quer saber se a cópia deu certo para dar o retorno no próprio botão. */
  const copyRoomCode = useCallback(() => copyToClipboard(session.code), [session.code]);

  const people = useMemo(
    () =>
      describeParticipants({
        people: participants,
        localId,
        watching: watchingIds,
        watchers: watcherIds[localId] ?? [],
      }),
    [participants, localId, watchingIds, watcherIds],
  );

  const colorOf = (id: string | undefined) => people.find((person) => person.id === id)?.color;
  /** A moldura de uma tela tem a cor de quem a mostra. */
  const personStyle = (id: string) => ({ "--person": colorOf(id) }) as React.CSSProperties;

  function shareVolume(share: ScreenShareInfo): number {
    return volumes[share.participantIdentity] ?? rememberedVolumes[share.participantName] ?? 100;
  }

  function changeShareVolume(share: ScreenShareInfo, volume: number) {
    setVolumes((current) => setWatchVolume(current, share.participantIdentity, volume));
    setRememberedVolumes((current) => setWatchVolume(current, share.participantName, volume));
  }

  function watchShare(id: string) {
    setWatchingIds((current) =>
      current.includes(id) ? removeWatching(current, id) : addWatching(current, id),
    );
  }

  function stopWatching(id?: string) {
    if (!id) {
      setWatchingIds([]);
      return;
    }
    setWatchingIds((current) => removeWatching(current, id));
  }

  function watchAll() {
    setWatchingIds(remoteShares.map((share) => share.participantIdentity));
  }

  function watchOnly(id: string) {
    setWatchingIds([id]);
  }

  function toggleRoomSounds() {
    const next = !roomSounds;
    setRoomSounds(next);
    setSoundsEnabled(next);
  }

  function toggleCamera() {
    if (isCameraOn) {
      stopCamera();
      return;
    }
    void startCamera();
  }

  const cameraReady = connected && cameraSupported;
  const cameraLabel = isCameraOn ? "Desligar câmera" : "Ligar câmera";
  const cameraHint = cameraSupported
    ? cameraLabel
    : "O servidor desta sala ainda não aceita câmera";
  const cameraIcon = isCameraOn ? (
    <Video aria-hidden="true" strokeWidth={2.2} />
  ) : (
    <VideoOff aria-hidden="true" strokeWidth={2.2} />
  );
  const openCameraSettings = () => setCameraSettingsOpen(true);
  const cameraSettings = cameraSettingsOpen ? (
    <CameraSettings onClose={closeCameraSettings} />
  ) : null;

  function toggleOwnShare() {
    if (isSharing) {
      void stopShare();
      return;
    }
    if (!canCaptureScreen()) {
      pushToast("error", "Este navegador não compartilha tela. Use um computador para transmitir.");
      return;
    }
    setPickerOpen(true);
  }

  if (pickerOpen && isSharing) {
    return (
      <SwitchSourceDialog
        native={nativeShare}
        onCancel={() => setPickerOpen(false)}
        onSwitch={async (sourceId) => {
          await changeShare(sourceId);
          setPickerOpen(false);
        }}
      />
    );
  }

  if (pickerOpen) {
    return (
      <ScreenSharePicker
        onCancel={() => setPickerOpen(false)}
        onShare={async (sourceId, quality) => {
          await startShare(sourceId, quality);
          setShareQuality(quality);
          await copyWithToast(inviteLink(session.code), "Link de compartilhamento copiado");
          setPickerOpen(false);
        }}
      />
    );
  }

  if (watching) {
    return (
      <div
        className={`screen watch ${watchFullscreen ? "is-full" : "is-window"} ${
          multiWatch ? "is-mosaic" : ""
        } ${chromeVisible ? "chrome-on" : "chrome-off"}`}
      >
        {watchingShares.map(
          (share) =>
            share.stream && (
              <WatchAudio
                key={share.participantIdentity}
                stream={share.stream}
                volume={shareVolume(share)}
              />
            ),
        )}

        {/* O vídeo ocupa a janela inteira; nada de barra fixa. */}
        <div
          className="watch-video"
          data-count={watchingShares.length}
          data-focused={focusedShare ? "true" : undefined}
          style={
            multiWatch
              ? {
                  gridTemplateColumns: `repeat(${focusedShare ? 1 : mosaicColumns(watchingShares.length)}, minmax(0, 1fr))`,
                }
              : undefined
          }
        >
          {watchingShares.map((share) => {
            const focused = focusedShare?.participantIdentity === share.participantIdentity;
            return (
              <div
                key={share.participantIdentity}
                // As outras lives seguem montadas (e com o som), só saem da tela.
                className={`watch-pane ${focusedShare && !focused ? "is-hidden" : ""}`}
                style={personStyle(share.participantIdentity)}
              >
                {multiWatch && (
                  <button
                    type="button"
                    className="watch-pane-focus"
                    aria-pressed={focused}
                    aria-label={
                      focused
                        ? `Voltar ao lado a lado (${share.participantName})`
                        : `Focar na tela de ${share.participantName}`
                    }
                    onClick={() => toggleShareFocus(share.participantIdentity)}
                  />
                )}
                {share.stream ? (
                  <VideoTile stream={share.stream} active />
                ) : (
                  <div className="watch-pane-empty">
                    <p>Conectando…</p>
                  </div>
                )}
                {multiWatch && (
                  <span className="watch-pane-name">{share.participantName}</span>
                )}
              </div>
            );
          })}
        </div>

        {/* Dois selos flutuantes: o que está na tela e o código da sala. */}
        <div className="watch-badges">
          <span className="watch-badge">
            {multiWatch && !focusedShare ? (
              <Monitor aria-hidden="true" strokeWidth={1.8} />
            ) : (
              <Avatar
                name={(focusedShare ?? watchingShares[0])?.participantName ?? "?"}
                color={colorOf((focusedShare ?? watchingShares[0])?.participantIdentity)}
                live
              />
            )}
            {multiWatch && !focusedShare
              ? `${watchingShares.length} transmissões`
              : `Tela de ${(focusedShare ?? watchingShares[0])?.participantName ?? ""}`}
          </span>
        </div>

        <div className="watch-status">
          <ConnectionIndicator quality={connectionQuality} />
          {isSharing && (
            <span className="watch-self">Sua tela está ao vivo · {localViewers} assistindo</span>
          )}
          <RoomCode code={session.code} onCopy={copyRoomCode} />
        </div>

        <CameraStrip
          cameras={cameras}
          onOpenSettings={openCameraSettings}
          focusedId={focusedCameraId}
          onFocus={toggleCameraFocus}
        />

        <LiveControls
          volumes={watchingShares.map((share) => ({
            id: share.participantIdentity,
            name: multiWatch ? share.participantName : undefined,
            volume: shareVolume(share),
            onChange: (next: number) => changeShareVolume(share, next),
          }))}
          choices={remoteShares.map((share) => ({
            id: share.participantIdentity,
            name: share.participantName,
            color: colorOf(share.participantIdentity),
            active: watchingIds.includes(share.participantIdentity),
          }))}
          fullscreen={watchFullscreen}
          connected={connected}
          isSharing={isSharing}
          cameraOn={isCameraOn}
          cameraReady={cameraReady}
          cameraLabel={cameraHint}
          sideBySide={multiWatch}
          onWatchOnly={watchOnly}
          onWatchAll={watchAll}
          onToggleFullscreen={() => setWatchFullscreen((open) => !open)}
          onToggleShare={toggleOwnShare}
          onSwitchShare={isAndroidApp() ? undefined : () => setPickerOpen(true)}
          onToggleCamera={toggleCamera}
          onStopWatching={() => stopWatching()}
          onLeaveRoom={onLeave}
          onLockChange={setControlsLocked}
        />

        {error && (
          <ErrorNotice
            error={error}
            recovering={isRecoveringMessage(error)}
            copied={diagnosticsCopied}
            onCopy={() => void copyDiagnosticReport()}
            onRetry={() => void retryConnections()}
            overlay
          />
        )}
        <ToastStack
          toasts={toasts}
          onWatch={(id) => {
            watchShare(id);
            setToasts((current) => current.filter((toast) => toast.shareId !== id));
          }}
        />
        {cameraSettings}
      </div>
    );
  }

  const stage = cameraStage ? (
    <CameraGrid
      cameras={cameras}
      focusedId={focusedCameraId}
      onFocus={toggleCameraFocus}
      onOpenSettings={openCameraSettings}
    />
  ) : isSharing ? (
    <div className="stage-preview" data-testid="live-preview" style={personStyle(localId)}>
      {localShare?.stream ? (
        <VideoTile stream={localShare.stream} active />
      ) : (
        <div className="stage-placeholder">
          <p>Preparando a prévia...</p>
        </div>
      )}
      <span className="stage-preview-label">
        Prévia da sua tela{shareSummary ? ` · ${shareSummary}` : ""}
      </span>
    </div>
  ) : remoteShares.length > 0 ? (
    <WaitingStage
      mood="happy"
      title={
        remoteShares.length === 1
          ? `${remoteShares[0]!.participantName} está ao vivo`
          : `${remoteShares.length} telas ao vivo`
      }
      hint={remoteShares.length === 1 ? "Entre para ver a tela." : "Escolha uma ou veja lado a lado."}
    >
      {remoteShares.map((share) => (
        <WaitingBar
          key={share.participantIdentity}
          action={
            <Button variant="primary" onClick={() => watchOnly(share.participantIdentity)}>
              Assistir
            </Button>
          }
        >
          <Avatar name={share.participantName} color={colorOf(share.participantIdentity)} live />
          <strong>Tela de {share.participantName}</strong>
        </WaitingBar>
      ))}
      {remoteShares.length > 1 && (
        <Button variant="tonal" onClick={watchAll}>
          Ver lado a lado
        </Button>
      )}
    </WaitingStage>
  ) : (
    <WaitingStage
      title={people.length > 1 ? "Quem mostra a tela?" : "Chama a galera"}
      hint={
        people.length > 1
          ? "A sala está pronta. Falta alguém compartilhar."
          : "Quem abrir este link chega direto na sua sala."
      }
    >
      <WaitingBar
        action={
          <Button
            variant="tonal"
            icon={<Link strokeWidth={2} />}
            onClick={() => void copyWithToast(inviteLink(session.code), "Convite copiado")}
          >
            Copiar convite
          </Button>
        }
      >
        {/* Sem espaço, o endereço some e o código fica inteiro. */}
        <span className="waiting-link">
          <span>{inviteLink("").replace(/^https?:\/\//, "")}</span>
          <b>{session.code}</b>
        </span>
      </WaitingBar>
    </WaitingStage>
  );

  // A dock é igual nas duas telas: só o botão do meio troca de verbo.
  const dock = (
    <Dock label="Controles da sala" variant="fixed">
      <Button
        variant="primary"
        size="lg"
        icon={isSharing ? <Square strokeWidth={1.8} fill="currentColor" /> : <Monitor strokeWidth={1.8} />}
        disabled={!connected}
        onClick={toggleOwnShare}
      >
        {isSharing ? "Parar transmissão" : "Compartilhar tela"}
      </Button>
      {isSharing && !isAndroidApp() && (
        <IconButton
          label="Trocar o que compartilha"
          icon={<RefreshCw aria-hidden="true" strokeWidth={1.8} />}
          size="lg"
          disabled={!connected}
          onClick={() => setPickerOpen(true)}
        />
      )}
      <IconButton
        label={cameraHint}
        icon={cameraIcon}
        size="lg"
        active={isCameraOn}
        disabled={!cameraReady}
        onClick={toggleCamera}
      />
      <IconButton
        label="Escolher câmera"
        icon={<Settings aria-hidden="true" strokeWidth={1.8} />}
        size="lg"
        onClick={openCameraSettings}
      />
      <IconButton
        label="Copiar convite"
        icon={<Link aria-hidden="true" strokeWidth={1.8} />}
        size="lg"
        onClick={() => void copyWithToast(inviteLink(session.code), "Convite copiado")}
      />
      <IconButton
        label={roomSounds ? "Silenciar avisos da sala" : "Ativar avisos da sala"}
        icon={
          roomSounds ? (
            <Bell aria-hidden="true" strokeWidth={1.8} />
          ) : (
            <BellOff aria-hidden="true" strokeWidth={1.8} />
          )
        }
        size="lg"
        onClick={toggleRoomSounds}
      />
      <IconButton
        label="Sair da sala"
        icon={<LogOut aria-hidden="true" strokeWidth={1.8} />}
        size="lg"
        variant="danger"
        onClick={onLeave}
      />
    </Dock>
  );

  return (
    <RoomLayout
      code={session.code}
      onCopyCode={copyRoomCode}
      connectionQuality={connectionQuality}
      liveSince={isSharing && liveSince !== null ? liveSince : undefined}
      people={people}
      stage={stage}
      dock={dock}
      onWatch={watchOnly}
    >
      {!cameraStage && (
        <CameraStrip
          cameras={cameras}
          onOpenSettings={openCameraSettings}
          focusedId={focusedCameraId}
          onFocus={toggleCameraFocus}
        />
      )}
      {reconnecting && <p className="room-banner">A conexão caiu. Tentando de novo...</p>}
      {error && (
        <ErrorNotice
          error={error}
          recovering={isRecoveringMessage(error)}
          copied={diagnosticsCopied}
          onCopy={() => void copyDiagnosticReport()}
          onRetry={() => void retryConnections()}
        />
      )}
      <ToastStack toasts={toasts} onWatch={watchShare} />
      {cameraSettings}
    </RoomLayout>
  );
}

function ToastStack({
  toasts,
  onWatch,
}: {
  toasts: RoomToast[];
  onWatch: (shareId: string) => void;
}) {
  if (toasts.length === 0) return null;
  return (
    <div className="room-toasts">
      {toasts.map((toast) => (
        <div key={toast.id} className={`room-toast ${toast.kind}`}>
          <span>
            {toast.kind === "live"
              ? `${toast.name} começou a transmitir`
              : toast.kind === "ended"
                ? `${toast.name} encerrou`
                : toast.name}
          </span>
          {toast.kind === "live" && toast.shareId && (
            <Button size="sm" variant="primary" onClick={() => onWatch(toast.shareId!)}>
              Assistir
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

export function WatchAudio({
  stream,
  volume,
}: {
  stream: MediaStream;
  volume: number;
}) {
  const elementRef = useRef<HTMLAudioElement | null>(null);
  const boostRef = useRef<PlaybackBoost | null>(null);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;

  useEffect(() => {
    // O ontrack do vídeo chega antes do áudio, com o MESMO objeto MediaStream, então não
    // basta reagir à identidade da stream: é preciso escutar a faixa que chega depois.
    let element: HTMLAudioElement | null = null;
    let boost: PlaybackBoost | null = null;

    function detach() {
      if (!element) return;
      boost?.dispose();
      if (boostRef.current === boost) boostRef.current = null;
      boost = null;
      element.srcObject = null;
      element.remove();
      if (elementRef.current === element) elementRef.current = null;
      element = null;
    }

    function sync() {
      const tracks = stream.getAudioTracks();
      if (tracks.length === 0) {
        detach();
        return;
      }
      if (!element) {
        element = document.createElement("audio");
        element.autoplay = true;
        element.setAttribute("playsinline", "true");
        document.body.appendChild(element);
        elementRef.current = element;
        // No celular o som passa pelo Web Audio com reforço; no desktop fica como sempre foi.
        boost = createPlaybackBoost(element);
        boostRef.current = boost;
      }
      const audioOnly = new MediaStream(tracks);
      element.srcObject = audioOnly;
      element.volume = volumeRef.current / 100;
      boost?.setVolume(volumeRef.current);
      boost?.attach(audioOnly);
      try {
        // O autoplay já cobre o caso; play() é só o empurrão para quem o ignora.
        const playing = element.play();
        if (playing && typeof playing.catch === "function") playing.catch(() => undefined);
      } catch {
        // Nem todo ambiente implementa play().
      }
    }

    sync();
    stream.addEventListener("addtrack", sync);
    stream.addEventListener("removetrack", sync);
    return () => {
      stream.removeEventListener("addtrack", sync);
      stream.removeEventListener("removetrack", sync);
      detach();
    };
  }, [stream]);

  useEffect(() => {
    if (elementRef.current) elementRef.current.volume = volume / 100;
    boostRef.current?.setVolume(volume);
  }, [volume]);

  return null;
}
