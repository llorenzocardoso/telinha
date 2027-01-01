import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  enterRoom,
  fetchIceServers,
  pingHealth,
  sessionSupports,
  signalingAuthentication,
  signalingUrl,
  type RoomSession,
} from "../lib/api";
import { buildDiagnostics, recordDiagnostic } from "../lib/diagnostics";
import { buildIceServers } from "../lib/ice";
import { parseServerSignal, type ClientSignal } from "../lib/protocol";
import { playStreamStarted, playViewerJoined } from "../lib/sounds";
import { CAMERA_MAX_BITRATE, loadCameraDeviceId, startCameraStream } from "../media/camera";
import {
  ShareCancelledError,
  needsNativeAudioLoopback,
  startDisplayMediaShare,
} from "../media/displayShare";
import { isTauriRuntime } from "../lib/runtime";
import { createShareAudioPump, createShareAudioTrack } from "../media/shareAudio";
import {
  WINDOWS_PICKER_ID,
  isNativeSourceId,
  nativePreviewFrame,
  shouldFallBackToWindowsPicker,
} from "../media/nativeShare";
import { NativePreview } from "../room/nativePreview";
import { NativeSender } from "../room/nativeSender";
import { ShareReceiver } from "../room/shareReceiver";
import { ConnectionState } from "./connectionState";
import {
  classifyConnectionQuality,
  type ConnectionQuality,
  type PeerHealthSample,
} from "../room/connectionQuality";
import { nextWatchAction } from "../lib/watch";
import { PeerManager, type MediaDeliveryStatus } from "../room/peerManager";
import { buildScreenShares } from "../room/screenShares";
import type { CameraFeedInfo, RoomPerson, ScreenShareInfo } from "../room/types";
import { ShareAudience } from "../room/shareAudience";

export { ConnectionState } from "./connectionState";

export type { CameraFeedInfo, RoomPerson, ScreenShareInfo } from "../room/types";

export interface ShareQuality {
  fps: number;
  maxWidth: number;
  maxHeight?: number;
  maxBitrate?: number;
  includeAudio: boolean;
  preferH264: boolean;
}

const E2E_MEDIA = import.meta.env.DEV && import.meta.env.VITE_E2E_MEDIA === "1";

function roomIceConfig(session: RoomSession): RTCConfiguration {
  if (E2E_MEDIA) return { iceServers: [], iceCandidatePoolSize: 0 };
  return {
    iceServers: buildIceServers(import.meta.env, session.iceServers ?? []),
    iceCandidatePoolSize: 4,
  };
}

const VIDEO_MAX_BITRATE = 10_000_000;
/** Largura dos quadros da prévia da própria live nativa. */

const P2P_BLOCKED_MESSAGE =
  "Não foi possível conectar direto. A rede pode estar bloqueando o P2P.";
const MEDIA_RECOVERING_NETWORK = "A live não recebeu dados. Tentando reconectar...";
const MEDIA_RECOVERING_FREEZE = "A imagem travou. Tentando recuperar...";
const MEDIA_RECOVERING_CODEC = "A live chegou sem imagem. Tentando outro codec...";
const MEDIA_STALLED_NETWORK =
  "A rede não entregou o vídeo. Tente novamente; algumas redes exigem um servidor TURN.";
const MEDIA_STALLED_CODEC =
  "O vídeo chegou, mas não pôde ser decodificado. Tente novamente ou use uma qualidade menor.";
/** O app já está se recuperando: a tela avisa, mas não pede nada à pessoa. */
export function isRecoveringMessage(message: string): boolean {
  return [MEDIA_RECOVERING_NETWORK, MEDIA_RECOVERING_FREEZE, MEDIA_RECOVERING_CODEC].includes(message);
}
const WATCH_FAILED_MESSAGE = "A live não chegou. Tente assistir de novo.";
const WATCH_CHECK_MS = 1_000;
const SIGNAL_PING_MS = 20_000;
const HEALTH_PING_MS = 120_000;
const MAX_RESEATS = 6;

export function useTelinhaRoom(
  session: RoomSession | null,
  options?: {
    onSessionRefresh?: (next: RoomSession) => void;
    onUpdateRequired?: () => void;
  },
) {
  const wsRef = useRef<WebSocket | null>(null);
  const peerManagerRef = useRef<PeerManager | null>(null);
  // Compartilhamento nativo (captura e WebRTC em Rust); a conexão comum segue só com câmera e lives legadas.
  const nativeSenderRef = useRef<NativeSender | null>(null);
  const shareReceiverRef = useRef<ShareReceiver | null>(null);
  // Prévia da própria live nativa: só para a interface local, nunca vai a outras pessoas.
  const nativePreviewRef = useRef<NativePreview | null>(null);
  const previewStreamRef = useRef<MediaStream | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const cameraDeviceRef = useRef<string | null>(null);
  const cameraStartingRef = useRef(false);
  // Cada par pode mandar duas streams (tela e câmera); a chave interna é o id da stream.
  const remoteStreamsRef = useRef<Map<string, Map<string, MediaStream>>>(new Map());
  const peopleRef = useRef<Map<string, RoomPerson>>(new Map());
  const unlistensRef = useRef<UnlistenFn[]>([]);
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioNodeRef = useRef<AudioNode | null>(null);
  const audioPortRef = useRef<MessagePort | null>(null);
  const sharingRef = useRef(false);
  const preferH264Ref = useRef(true);
  const shareBitrateRef = useRef(VIDEO_MAX_BITRATE);
  const shareQualityRef = useRef<ShareQuality | null>(null);
  /** A live em andamento sai pelo envio nativo (seletor próprio), não pelo WebView. */
  const [nativeShare, setNativeShare] = useState(false);
  const stopShareRef = useRef<() => Promise<void>>(async () => undefined);
  const stopCameraRef = useRef<() => void>(() => undefined);
  const reseatCountRef = useRef(0);
  const onSessionRefresh = options?.onSessionRefresh;
  const onUpdateRequiredRef = useRef(options?.onUpdateRequired);
  onUpdateRequiredRef.current = options?.onUpdateRequired;

  const [connectionState, setConnectionState] = useState<ConnectionState>(
    ConnectionState.Disconnected,
  );
  const [isSharing, setIsSharing] = useState(false);
  const [isCameraOn, setIsCameraOn] = useState(false);
  const [screenShares, setScreenShares] = useState<ScreenShareInfo[]>([]);
  const [cameras, setCameras] = useState<CameraFeedInfo[]>([]);
  const [participants, setParticipants] = useState<RoomPerson[]>([]);
  const [watcherCounts, setWatcherCounts] = useState<Record<string, number>>({});
  const [watcherNames, setWatcherNames] = useState<Record<string, string[]>>({});
  const [watcherIds, setWatcherIds] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [connectionQuality, setConnectionQuality] = useState<ConnectionQuality>("offline");
  const peerHealthRef = useRef<PeerHealthSample[]>([]);
  const connectionStateRef = useRef(connectionState);
  connectionStateRef.current = connectionState;
  // As leituras chegam a cada 2 s; só uma mudança de qualidade redesenha a sala.
  const refreshQuality = useCallback(() => {
    setConnectionQuality(
      classifyConnectionQuality(connectionStateRef.current, peerHealthRef.current),
    );
  }, []);
  const audienceRef = useRef(new ShareAudience());
  const audienceCountRef = useRef(0);
  const watchingRef = useRef<Set<string>>(new Set());
  const watchWaitRef = useRef<Map<string, { since: number; resent: boolean; failed: boolean }>>(
    new Map(),
  );

  const publishPeople = useCallback(() => {
    setParticipants([...peopleRef.current.values()]);
  }, []);

  const publishWatchers = useCallback((localId: string) => {
    const audience = audienceRef.current;
    setWatcherCounts({ [localId]: audience.size });
    setWatcherNames({ [localId]: audience.names() });
    setWatcherIds({ [localId]: audience.ids() });
    if (audience.size !== audienceCountRef.current) {
      audienceCountRef.current = audience.size;
      recordDiagnostic("audience-change", { count: audience.size });
    }
  }, []);

  const publishShares = useCallback((localId: string) => {
    const media = buildScreenShares({
      localId,
      people: peopleRef.current.values(),
      remoteStreams: remoteStreamsRef.current,
      localStream: localStreamRef.current ?? previewStreamRef.current,
      localSharing: sharingRef.current,
      localCamera: cameraStreamRef.current,
    });
    setScreenShares(media.shares);
    setCameras(media.cameras);
  }, []);

  /** Descarta as streams de um par: só a câmera, só a tela, ou todas. */
  const dropRemoteStreams = useCallback(
    (peerId: string, kind: "screen" | "camera" | "all") => {
      const streams = remoteStreamsRef.current.get(peerId);
      if (!streams) return;
      if (kind === "all") {
        remoteStreamsRef.current.delete(peerId);
        return;
      }
      const cameraId = peopleRef.current.get(peerId)?.cameraStreamId;
      for (const id of [...streams.keys()]) {
        if ((id === cameraId) === (kind === "camera")) streams.delete(id);
      }
      if (streams.size === 0) remoteStreamsRef.current.delete(peerId);
    },
    [],
  );

  const sendSignal = useCallback((payload: ClientSignal) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }, []);

  const closePeer = useCallback((peerId: string) => {
    peerManagerRef.current?.close(peerId);
    nativeSenderRef.current?.stopViewer(peerId);
    shareReceiverRef.current?.close(peerId);
    remoteStreamsRef.current.delete(peerId);
  }, []);

  const closeAllPeers = useCallback(() => {
    peerManagerRef.current?.closeAll();
  }, []);

  // SPEC_DEVIATION: o plano previa PeerManager.closeIfIdle; a conexão é fechada com closePeer.
  // Reason: a faixa recebida do par segue "live" até a renegociação terminar, então um teste
  // de ociosidade pela conexão não a fecharia a tempo. A audiência (quem recebe de mim) e o
  // conjunto "assistindo" (de quem eu recebo) já dizem se ainda há mídia útil no par.
  const reconcilePeer = useCallback(
    async (peerId: string) => {
      const sendingShare = audienceRef.current.has(peerId);
      if (!sendingShare) nativeSenderRef.current?.stopViewer(peerId);
      if (!watchingRef.current.has(peerId)) shareReceiverRef.current?.close(peerId);
      // A câmera vai para a sala toda, então ela sozinha já justifica manter o par aberto.
      const sendingCamera = cameraStreamRef.current !== null;
      const receiving =
        watchingRef.current.has(peerId) || Boolean(peopleRef.current.get(peerId)?.hasCamera);
      if (!sendingShare && !sendingCamera && !receiving) {
        closePeer(peerId);
        if (session) publishShares(session.participantId);
      } else if (!sendingShare) {
        await peerManagerRef.current?.stopSending(peerId);
      }
    },
    [closePeer, publishShares, session],
  );

  const offerToViewer = useCallback(async (peerId: string) => {
    try {
      await peerManagerRef.current?.offer(peerId);
    } catch {
      recordDiagnostic("audience-offer-failed");
    }
  }, []);

  /** Oferece a live nativa a quem pediu para assistir (conexão própria, só de vídeo). */
  const offerNativeShare = useCallback(async (peerId: string) => {
    try {
      await nativeSenderRef.current?.offerTo(peerId);
    } catch (error) {
      recordDiagnostic("native-share-offer-failed", { message: errorMessage(error) });
    }
  }, []);

  /**
   * Mídia devida a um par que acabou de entrar ou voltou: a câmera (e a live legada) pela conexão
   * comum, a live nativa pela dela.
   */
  const offerMediaTo = useCallback(
    async (peerId: string) => {
      const native = nativeSenderRef.current?.isActive === true;
      const inAudience = audienceRef.current.has(peerId);
      if (cameraStreamRef.current !== null || (inAudience && !native)) await offerToViewer(peerId);
      if (inAudience && native) await offerNativeShare(peerId);
    },
    [offerNativeShare, offerToViewer],
  );

  const offerToAudience = useCallback(
    async () => {
      // A live nativa não depende do WebSocket: as conexões dos espectadores seguem de pé.
      if (nativeSenderRef.current?.isActive) return;
      const viewers = audienceRef.current
        .ids()
        .filter((id) => peopleRef.current.get(id)?.connected);
      await Promise.all(viewers.map((id) => offerToViewer(id)));
    },
    [offerToViewer],
  );

  // A câmera não tem audiência: renegocia com todo mundo que está conectado na sala.
  const offerToEveryone = useCallback(async () => {
    const peers = [...peopleRef.current.values()]
      .filter((person) => !person.isLocal && person.connected)
      .map((person) => person.identity);
    await Promise.all(peers.map((id) => offerToViewer(id)));
  }, [offerToViewer]);

  const cleanupNativeShare = useCallback(async () => {
    await nativeSenderRef.current?.stop();
    nativePreviewRef.current?.stop();
    nativePreviewRef.current = null;
    previewStreamRef.current = null;
    for (const unlisten of unlistensRef.current) {
      unlisten();
    }
    unlistensRef.current = [];
    audioPortRef.current = null;
    if (isTauriRuntime()) {
      try {
        await invoke("stop_share_capture");
      } catch (error) {
        recordDiagnostic("native-capture-stop-failed", { message: errorMessage(error) });
      }
    }

    const shareTracks = localStreamRef.current?.getTracks() ?? [];
    for (const track of shareTracks) {
      track.stop();
    }
    localStreamRef.current = null;

    audioNodeRef.current?.disconnect();
    audioNodeRef.current = null;
    if (audioContextRef.current) {
      await audioContextRef.current.close().catch(() => undefined);
      audioContextRef.current = null;
    }

    // Só as faixas da tela: a câmera, se estiver ligada, continua no ar.
    peerManagerRef.current?.removeLocalTracks(shareTracks);

    sharingRef.current = false;
    setIsSharing(false);
    setNativeShare(false);
  }, []);

  const releaseCamera = useCallback(() => {
    const tracks = cameraStreamRef.current?.getTracks() ?? [];
    cameraStreamRef.current = null;
    for (const track of tracks) {
      track.stop();
    }
    peerManagerRef.current?.removeLocalTracks(tracks);
    setIsCameraOn(false);
  }, []);

  useEffect(() => {
    if (!session) {
      return;
    }

    let closed = false;
    const localId = session.participantId;
    const remoteStreams = remoteStreamsRef.current;
    const audience = audienceRef.current;
    const watching = watchingRef.current;
    // Uma tela nova substitui a anterior; a câmera convive com ela. Vale para a conexão comum e
    // para a do compartilhamento nativo.
    const acceptRemoteStream = (peerId: string, stream: MediaStream) => {
      if (stream.id !== peopleRef.current.get(peerId)?.cameraStreamId) {
        dropRemoteStreams(peerId, "screen");
      }
      const streams = remoteStreamsRef.current.get(peerId) ?? new Map<string, MediaStream>();
      streams.set(stream.id, stream);
      remoteStreamsRef.current.set(peerId, streams);
      publishShares(localId);
    };
    const showMediaStatus = (peerId: string, status: MediaDeliveryStatus) => {
      recordDiagnostic("media-status", { peerId, status });
      if (status === "receiving") {
        setError((current) =>
          [
            MEDIA_RECOVERING_NETWORK,
            MEDIA_RECOVERING_CODEC,
            MEDIA_RECOVERING_FREEZE,
            MEDIA_STALLED_NETWORK,
            MEDIA_STALLED_CODEC,
          ].includes(current ?? "")
            ? null
            : current,
        );
      } else if (status === "recovering-network") {
        setError(MEDIA_RECOVERING_NETWORK);
      } else if (status === "recovering-codec") {
        setError(MEDIA_RECOVERING_CODEC);
      } else if (status === "recovering-freeze") {
        setError(MEDIA_RECOVERING_FREEZE);
      } else if (status === "stalled-network") {
        setError(MEDIA_STALLED_NETWORK);
      } else {
        setError(MEDIA_STALLED_CODEC);
      }
    };
    const peerManager = new PeerManager({
      localId,
      configuration: roomIceConfig(session),
      getShareStream: () => localStreamRef.current,
      getCameraStream: () => cameraStreamRef.current,
      shouldSendTo: (peerId) => audience.has(peerId),
      getVideoBitrate: (track) =>
        cameraStreamRef.current?.getTracks().includes(track)
          ? CAMERA_MAX_BITRATE
          : shareBitrateRef.current,
      getRelayCapKbps: () => session.turnMaxBitrateKbps,
      preferH264: () => preferH264Ref.current,
      send: sendSignal,
      onRemoteStream: acceptRemoteStream,
      onConnectionState: (peerId, state) => {
        recordDiagnostic("peer-state", { peerId, state });
        if (state === "connected") {
          setError((current) => (current === P2P_BLOCKED_MESSAGE ? null : current));
        } else if (state === "failed") {
          setError(P2P_BLOCKED_MESSAGE);
        }
      },
      refreshIceServers: async () => {
        if (E2E_MEDIA) return [];
        try {
          const servers = await fetchIceServers(session);
          return buildIceServers(import.meta.env, servers);
        } catch (err) {
          recordDiagnostic("ice-refresh-failed", { message: errorMessage(err) });
          return null;
        }
      },
      onIceError: (details) => recordDiagnostic("ice-error", details),
      onMediaStatus: showMediaStatus,
      onError: (message) => recordDiagnostic("peer-warning", { message }),
    });
    peerManagerRef.current = peerManager;
    const nativeSender = new NativeSender({
      send: sendSignal,
      iceServers: () => roomIceConfig(session).iceServers ?? [],
      refreshIceServers: async () => {
        if (E2E_MEDIA) return null;
        try {
          return buildIceServers(import.meta.env, await fetchIceServers(session));
        } catch (err) {
          recordDiagnostic("ice-refresh-failed", { message: errorMessage(err) });
          return null;
        }
      },
      relayCapKbps: () => session.turnMaxBitrateKbps ?? undefined,
      onConnectionState: (_peerId, state) => {
        if (state === "connected") {
          setError((current) => (current === P2P_BLOCKED_MESSAGE ? null : current));
        }
      },
      onViewerGaveUp: () => setError(P2P_BLOCKED_MESSAGE),
      onEnded: (reason, message) => {
        setError(
          reason === "source-closed"
            ? "A janela ou tela compartilhada foi fechada."
            : (message ?? "O compartilhamento foi interrompido."),
        );
        void stopShareRef.current();
      },
      onAudioError: () =>
        setError("O vídeo está no ar, mas o áudio do sistema não pôde ser capturado."),
      onDiagnostic: (event, details) => recordDiagnostic(event, details),
    });
    nativeSenderRef.current = nativeSender;
    const shareReceiver = new ShareReceiver({
      send: sendSignal,
      configuration: () => roomIceConfig(session),
      onStream: acceptRemoteStream,
      onMediaStatus: showMediaStatus,
      // Sair e voltar faz o transmissor oferecer de novo mesmo achando que a conexão está de pé,
      // e funciona com versões antigas do app do outro lado.
      requestAgain: (peerId) => {
        sendSignal({ type: "watch-stopped", to: peerId });
        sendSignal({ type: "watch-started", to: peerId });
      },
      onConnectionState: (peerId, state) => {
        recordDiagnostic("native-share-receive-state", { peerId, state });
        if (state === "connected") {
          setError((current) => (current === P2P_BLOCKED_MESSAGE ? null : current));
        }
      },
    });
    shareReceiverRef.current = shareReceiver;
    if (E2E_MEDIA) {
      (window as unknown as { __telinhaDebug?: unknown }).__telinhaDebug = {
        peerIds: () => peerManager.peerIds(),
      };
    }
    setConnectionState(ConnectionState.Connecting);
    setError(null);
    peopleRef.current = new Map([
      [
        localId,
        {
          identity: localId,
          name: session.displayName,
          isSharing: false,
          hasCamera: false,
          isLocal: true,
          connected: true,
        },
      ],
    ]);
    publishPeople();

    let attempts = 0;
    let fatal = false;
    let reseating = false;
    let reconnectTimer: number | undefined;

    const refreshSeat = async () => {
      if (reseating || closed || !onSessionRefresh) {
        return false;
      }
      if (reseatCountRef.current >= MAX_RESEATS) {
        fatal = true;
        setConnectionState(ConnectionState.Disconnected);
        setError("A sala caiu. Saia e peça ao host para abrir de novo, depois entre outra vez.");
        return false;
      }
      reseating = true;
      reseatCountRef.current += 1;
      setConnectionState(ConnectionState.Reconnecting);
      try {
        const next = await enterRoom(session.code, session.displayName);
        if (closed) return false;
        onSessionRefresh(next);
        return true;
      } catch (err) {
        reseating = false;
        recordDiagnostic("seat-refresh-failed", { message: errorMessage(err) });
        setError(err instanceof Error ? err.message : "Não foi possível voltar para a sala.");
        return false;
      }
    };

    const handleMessage = async (event: MessageEvent) => {
      const message = parseServerSignal(String(event.data));
      if (!message) {
        recordDiagnostic("invalid-server-signal");
        return;
      }

      if (message.type === "pong" || message.type === "ping") {
        return;
      }

      if (message.type === "error") {
        const text = message.message ?? "Erro na sala";
        recordDiagnostic("server-error", { errorCode: message.code, message: text });
        setError(text);
        if (message.code === "update-required") {
          fatal = true;
          setConnectionState(ConnectionState.Disconnected);
          onUpdateRequiredRef.current?.();
        } else if (text.includes("Sala inválida")) {
          const refreshed = await refreshSeat();
          if (refreshed) {
            return;
          }
        } else {
          fatal = true;
          setConnectionState(ConnectionState.Disconnected);
        }
        wsRef.current?.close();
        return;
      }

      if (message.type === "hello" && message.participants) {
        peopleRef.current = new Map(
          message.participants.map((person) => [
            person.id,
            {
              identity: person.id,
              name: person.name,
              isSharing: person.sharing,
              hasCamera: person.camera ?? false,
              cameraStreamId: person.cameraStreamId,
              isLocal: person.id === localId,
              connected: person.connected ?? true,
            },
          ]),
        );
        const local = peopleRef.current.get(localId);
        const camera = cameraStreamRef.current;
        if (local) {
          local.isSharing = sharingRef.current;
          local.hasCamera = camera !== null;
          local.cameraStreamId = camera?.id;
        }
        publishPeople();
        setConnectionState(ConnectionState.Connected);
        setError(null);
        reseatCountRef.current = 0;
        publishShares(localId);
        for (const sharerId of [...watching]) {
          if (peopleRef.current.get(sharerId)?.isSharing) {
            sendSignal({ type: "watch-started", to: sharerId });
          } else {
            watching.delete(sharerId);
          }
        }
        if (sharingRef.current) {
          sendSignal({ type: "share-started" });
          await offerToAudience();
        }
        if (camera) {
          sendSignal({ type: "camera-started", streamId: camera.id });
          await offerToEveryone();
        }
        return;
      }

      if (message.type === "participant-joined" && message.participant) {
        peopleRef.current.set(message.participant.id, {
          identity: message.participant.id,
          name: message.participant.name,
          isSharing: message.participant.sharing,
          hasCamera: message.participant.camera ?? false,
          cameraStreamId: message.participant.cameraStreamId,
          isLocal: false,
          connected: message.participant.connected ?? true,
        });
        publishPeople();
        publishShares(localId);
        const joinedConnected = message.participant.connected ?? true;
        if (joinedConnected) {
          // A câmera vai para quem acabou de entrar; a tela, só se essa pessoa pediu para assistir.
          await offerMediaTo(message.participant.id);
        }
        return;
      }

      if (message.type === "participant-presence") {
        const person = peopleRef.current.get(message.participantId);
        if (!person) return;
        person.connected = message.connected;
        if (!message.connected) {
          closePeer(message.participantId);
          audience.remove(message.participantId);
          publishWatchers(localId);
          publishShares(localId);
        } else {
          if (watching.has(message.participantId)) {
            sendSignal({ type: "watch-started", to: message.participantId });
          }
          await offerMediaTo(message.participantId);
        }
        publishPeople();
        return;
      }

      if (message.type === "participant-left" && message.participantId) {
        peopleRef.current.delete(message.participantId);
        closePeer(message.participantId);
        audience.remove(message.participantId);
        watchingRef.current.delete(message.participantId);
        publishWatchers(localId);
        publishPeople();
        publishShares(localId);
        return;
      }

      if (message.type === "share-started" && message.participantId) {
        const person = peopleRef.current.get(message.participantId);
        if (person) {
          person.isSharing = true;
          publishPeople();
          publishShares(localId);
        }
        playStreamStarted();
        return;
      }

      if (message.type === "share-stopped" && message.participantId) {
        const person = peopleRef.current.get(message.participantId);
        if (person) {
          person.isSharing = false;
        }
        // Só a tela sai do ar; a câmera dessa pessoa, se ligada, continua.
        dropRemoteStreams(message.participantId, "screen");
        shareReceiver.close(message.participantId);
        watching.delete(message.participantId);
        publishPeople();
        publishShares(localId);
        await reconcilePeer(message.participantId);
        return;
      }

      if (message.type === "camera-started" && message.participantId) {
        const person = peopleRef.current.get(message.participantId);
        if (!person) return;
        person.hasCamera = true;
        person.cameraStreamId = message.streamId;
        publishPeople();
        publishShares(localId);
        return;
      }

      if (message.type === "camera-stopped" && message.participantId) {
        const person = peopleRef.current.get(message.participantId);
        if (!person) return;
        dropRemoteStreams(message.participantId, "camera");
        person.hasCamera = false;
        person.cameraStreamId = undefined;
        publishPeople();
        publishShares(localId);
        await reconcilePeer(message.participantId);
        return;
      }

      if (message.type === "watch-started" && message.from && message.to) {
        const viewer = peopleRef.current.get(message.from);
        if (
          message.to !== localId ||
          message.from === localId ||
          !sharingRef.current ||
          !viewer?.connected
        ) {
          return;
        }
        const added =
          audience.add(message.from, message.name ?? viewer.name ?? "Alguém") === "added";
        publishWatchers(localId);
        if (added) playViewerJoined();
        if (nativeSenderRef.current?.isActive) {
          // Pedido repetido (a oferta se perdeu): recomeça a conexão que não chegou a conectar.
          if (added || !nativeSender.isConnected(message.from)) {
            await offerNativeShare(message.from);
          }
        } else if (added || !peerManager.peerIds().includes(message.from)) {
          await offerToViewer(message.from);
        }
        return;
      }

      if (message.type === "watch-stopped" && message.from && message.to) {
        if (message.to === localId && audience.remove(message.from)) {
          publishWatchers(localId);
          await reconcilePeer(message.from);
        }
        return;
      }

      if (message.type === "offer" && message.from && message.sdp) {
        if (message.channel === "share-out") {
          await shareReceiver.handleOffer(message.from, message.sdp);
        } else if (!message.channel) {
          await peerManager.handleDescription(message.from, "offer", message.sdp);
        }
        return;
      }

      if (message.type === "answer" && message.from && message.sdp) {
        if (message.channel === "share-in") {
          await nativeSender.handleAnswer(message.from, message.sdp);
        } else if (!message.channel) {
          await peerManager.handleDescription(message.from, "answer", message.sdp);
        }
        return;
      }

      if (message.type === "ice" && message.from && message.candidate) {
        if (message.channel === "share-out") {
          await shareReceiver.handleIce(message.from, message.candidate);
        } else if (message.channel === "share-in") {
          await nativeSender.handleIce(message.from, message.candidate);
        } else {
          await peerManager.handleIce(message.from, message.candidate);
        }
      }
    };

    const attachSocket = (socket: WebSocket) => {
      let pingTimer: number | undefined;
      socket.addEventListener("open", () => {
        if (session.wsAuthMode === "message") {
          socket.send(JSON.stringify(signalingAuthentication(session)));
        }
        if (!closed) {
          attempts = 0;
          setConnectionState(ConnectionState.Connecting);
          recordDiagnostic("signal-open");
        }
        pingTimer = window.setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "ping" }));
          }
        }, SIGNAL_PING_MS);
      });
      socket.addEventListener("message", (event) => {
        void handleMessage(event).catch((cause) => {
          const message = errorMessage(cause);
          recordDiagnostic("signal-handler-failed", { message });
          setError("Falha ao processar a conexão da sala.");
        });
      });
      socket.addEventListener("error", () => recordDiagnostic("signal-transport-error"));
      socket.addEventListener("close", () => {
        recordDiagnostic("signal-close", { attempts, fatal });
        if (pingTimer != null) {
          window.clearInterval(pingTimer);
        }
        if (closed || fatal || reseating) return;
        if (attempts >= 8) {
          setConnectionState(ConnectionState.Disconnected);
          setError("A conexão caiu e não foi possível reconectar.");
          return;
        }
        setConnectionState(ConnectionState.Reconnecting);
        const delay = Math.min(1000 * 2 ** attempts, 8_000);
        attempts += 1;
        reconnectTimer = window.setTimeout(() => {
          if (closed || reseating) return;
          const next = new WebSocket(signalingUrl(session));
          wsRef.current = next;
          attachSocket(next);
        }, delay);
      });
    };

    const ws = new WebSocket(signalingUrl(session));
    wsRef.current = ws;
    attachSocket(ws);

    const healthTimer = window.setInterval(() => {
      void pingHealth().catch(() => undefined);
    }, HEALTH_PING_MS);
    void pingHealth().catch(() => undefined);
    const watchWaiting = watchWaitRef.current;
    const watchTimer = window.setInterval(() => {
      if (watching.size === 0 && watchWaiting.size === 0) return;
      for (const sharerId of watchWaiting.keys()) {
        if (!watching.has(sharerId)) watchWaiting.delete(sharerId);
      }
      for (const sharerId of watching) {
        const hasStream = remoteStreamsRef.current.has(sharerId);
        const state = watchWaiting.get(sharerId) ?? {
          since: Date.now(),
          resent: false,
          failed: false,
        };
        const action = nextWatchAction(Date.now() - state.since, state.resent, hasStream);
        if (action === "idle") {
          if (watchWaiting.delete(sharerId)) {
            setError((current) => (current === WATCH_FAILED_MESSAGE ? null : current));
          }
          continue;
        }
        watchWaiting.set(sharerId, state);
        if (action === "resend") {
          state.resent = true;
          sendSignal({ type: "watch-started", to: sharerId });
        } else if (action === "fail" && !state.failed) {
          state.failed = true;
          setError(WATCH_FAILED_MESSAGE);
        }
      }
    }, WATCH_CHECK_MS);
    const qualityTimer = window.setInterval(() => {
      void Promise.all([peerManager.collectHealth(), shareReceiver.collectHealth()]).then(([common, received]) => {
        if (closed) return;
        const samples = [...common, ...received, ...nativeSender.healthSamples()];
        peerHealthRef.current = samples;
        refreshQuality();
        if (nativeSender.isActive) {
          void nativeSender
            .stats()
            .then((stats) => recordDiagnostic("native-share-stats", { ...stats }))
            .catch(() => undefined);
        }
        for (const sample of samples) {
          recordDiagnostic("peer-health", {
            peerId: sample.peerId,
            channel: sample.channel,
            connectionState: sample.connectionState,
            roundTripTimeMs: sample.roundTripTimeMs,
            packetLossPercent: sample.packetLossPercent,
            bitrateKbps: sample.bitrateKbps,
            codec: sample.codec,
            bytesReceived: sample.bytesReceived,
            bytesSent: sample.bytesSent,
            framesDecoded: sample.framesDecoded,
            candidateType: sample.candidateType,
            transport: sample.transport,
            localIceCandidates: sample.localIceCandidates,
            remoteIceCandidates: sample.remoteIceCandidates,
            localHostCandidates: sample.localHostCandidates,
            localSrflxCandidates: sample.localSrflxCandidates,
            localRelayCandidates: sample.localRelayCandidates,
            remoteHostCandidates: sample.remoteHostCandidates,
            remoteSrflxCandidates: sample.remoteSrflxCandidates,
            remoteRelayCandidates: sample.remoteRelayCandidates,
            selectedLocalType: sample.selectedLocalType,
            selectedRemoteType: sample.selectedRemoteType,
            iceTransportPolicy: sample.iceTransportPolicy,
          });
        }
      });
    }, 2_000);

    return () => {
      closed = true;
      window.clearInterval(healthTimer);
      window.clearInterval(qualityTimer);
      window.clearInterval(watchTimer);
      watchWaiting.clear();
      if (E2E_MEDIA) delete (window as unknown as { __telinhaDebug?: unknown }).__telinhaDebug;
      if (reconnectTimer != null) {
        window.clearTimeout(reconnectTimer);
      }
      const socket = wsRef.current;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "leave" }));
      }
      closeAllPeers();
      shareReceiver.closeAll();
      void nativeSender.stop();
      if (peerManagerRef.current === peerManager) peerManagerRef.current = null;
      if (nativeSenderRef.current === nativeSender) nativeSenderRef.current = null;
      if (shareReceiverRef.current === shareReceiver) shareReceiverRef.current = null;
      socket?.close();
      wsRef.current = null;
      remoteStreams.clear();
      peopleRef.current.clear();
      audience.clear();
      audienceCountRef.current = 0;
      watching.clear();
      setWatcherCounts({});
      setWatcherNames({});
      setWatcherIds({});
      setScreenShares([]);
      setCameras([]);
      setParticipants([]);
      setConnectionState(ConnectionState.Disconnected);
      setConnectionQuality("offline");
      peerHealthRef.current = [];
    };
  }, [
    session,
    closeAllPeers,
    closePeer,
    dropRemoteStreams,
    onSessionRefresh,
    publishWatchers,
    offerToAudience,
    offerToEveryone,
    offerToViewer,
    offerMediaTo,
    offerNativeShare,
    reconcilePeer,
    publishPeople,
    publishShares,
    refreshQuality,
    sendSignal,
  ]);

  useEffect(() => {
    refreshQuality();
  }, [connectionState, refreshQuality]);

  useEffect(() => {
    recordDiagnostic("quality-change", { quality: connectionQuality });
  }, [connectionQuality]);

  useEffect(() => {
    return () => {
      void cleanupNativeShare();
    };
  }, [cleanupNativeShare]);

  useEffect(() => releaseCamera, [releaseCamera]);

  const startShare = useCallback(
    async (sourceId: string, quality: ShareQuality) => {
      if (!session) return;

      await cleanupNativeShare();
      setError(null);
      preferH264Ref.current = quality.preferH264;
      shareBitrateRef.current = quality.maxBitrate ?? VIDEO_MAX_BITRATE;
      shareQualityRef.current = quality;

      // A fonte que a captura legada (getDisplayMedia) vai usar; muda se o envio nativo falhar.
      let source = sourceId;

      // Fonte escolhida no seletor próprio: a captura e o envio rodam em Rust.
      if (isNativeSourceId(sourceId)) {
        try {
          const sender = nativeSenderRef.current;
          if (!sender) throw new Error("A sala ainda não está conectada.");
          const info = await sender.start(sourceId, quality);
          recordDiagnostic("native-share-started", {
            width: info.width,
            height: info.height,
            encoder: info.encoder,
          });
          // Sem MediaStream do app aqui: a prévia é montada à parte, só para a tela local.
          try {
            const preview = new NativePreview({
              fetchFrame: async () => {
                const frame = await nativePreviewFrame();
                if (!frame) throw new Error("A prévia ainda não tem imagem");
                return frame;
              },
            });
            nativePreviewRef.current = preview;
            previewStreamRef.current = preview.start(sourceId);
          } catch (error) {
            recordDiagnostic("native-preview-failed", { message: errorMessage(error) });
          }
          sharingRef.current = true;
          setNativeShare(true);
          const local = peopleRef.current.get(session.participantId);
          if (local) local.isSharing = true;
          setIsSharing(true);
          publishPeople();
          publishShares(session.participantId);
          sendSignal({ type: "share-started" });
          return;
        } catch (error) {
          await cleanupNativeShare();
          const message = errorMessage(error);
          // A fonte que sumiu é um problema da pessoa, não do envio nativo: avisa e para.
          if (!shouldFallBackToWindowsPicker(message)) {
            recordDiagnostic("share-start-failed", { message });
            setError(message);
            throw error;
          }
          // Sem encoder por GPU, falha de captura etc.: cai no seletor do Windows, como antes.
          recordDiagnostic("native-share-fallback", { message });
          source = WINDOWS_PICKER_ID;
        }
      }

      try {
        const stream = await startDisplayMediaShare(quality, source);

        if (
          needsNativeAudioLoopback(quality.includeAudio, stream.getAudioTracks().length)
        ) {
          await attachLoopbackAudio(
            source,
            {
              unlistensRef,
              audioContextRef,
              audioNodeRef,
              audioPortRef,
            },
            stream,
            (message) => {
              recordDiagnostic("share-audio-failed", { message });
              setError("O vídeo está no ar, mas o áudio do sistema não pôde ser capturado.");
            },
          );
        }

        stream.getVideoTracks()[0]?.addEventListener("ended", () => {
          if (sharingRef.current) {
            void stopShareRef.current();
          }
        });

        localStreamRef.current = stream;
        sharingRef.current = true;
        const local = peopleRef.current.get(session.participantId);
        if (local) {
          local.isSharing = true;
        }
        setIsSharing(true);
        publishPeople();
        publishShares(session.participantId);
        sendSignal({ type: "share-started" });
      } catch (error) {
        await cleanupNativeShare();
        // Fechar o seletor é uma escolha da pessoa, não um erro: nada de aviso na tela.
        if (!(error instanceof ShareCancelledError)) {
          recordDiagnostic("share-start-failed", { message: errorMessage(error) });
          setError(error instanceof Error ? error.message : "Não foi possível compartilhar");
        }
        throw error;
      }
    },
    [
      cleanupNativeShare,
      publishPeople,
      publishShares,
      sendSignal,
      session,
    ],
  );

  /**
   * Troca o que a live mostra sem encerrá-la nem pedir que ninguém reconecte. Na live nativa o Rust
   * reinicia a captura; na do WebView a faixa de vídeo nova entra no lugar da antiga (replaceTrack).
   * A qualidade e o som escolhidos ao começar continuam valendo.
   */
  const changeShare = useCallback(
    async (sourceId: string) => {
      if (!session || !sharingRef.current) return;
      const sender = nativeSenderRef.current;

      if (sender?.isActive) {
        if (!isNativeSourceId(sourceId)) {
          throw new Error("Esta live usa o envio nativo: escolha uma fonte da lista do app.");
        }
        const info = await sender.switchSource(sourceId);
        recordDiagnostic("native-share-switched", {
          width: info.width,
          height: info.height,
          encoder: info.encoder,
        });
        nativePreviewRef.current?.stop();
        try {
          const preview = new NativePreview({
            fetchFrame: async () => {
              const frame = await nativePreviewFrame();
              if (!frame) throw new Error("A prévia ainda não tem imagem");
              return frame;
            },
          });
          nativePreviewRef.current = preview;
          previewStreamRef.current = preview.start(sourceId);
        } catch (error) {
          recordDiagnostic("native-preview-failed", { message: errorMessage(error) });
        }
        publishShares(session.participantId);
        return;
      }

      const current = localStreamRef.current;
      const quality = shareQualityRef.current;
      const oldVideo = current?.getVideoTracks()[0];
      if (!current || !quality || !oldVideo) return;
      if (isNativeSourceId(sourceId)) {
        throw new Error("Esta live usa o seletor do Windows: escolha a nova tela por ele.");
      }

      const next = await startDisplayMediaShare(quality, sourceId);
      const newVideo = next.getVideoTracks()[0];
      if (!newVideo) {
        for (const track of next.getTracks()) track.stop();
        throw new Error("A captura não retornou uma faixa de vídeo.");
      }
      // O som do computador (captura em Rust) segue como está; só no navegador a fonte traz o seu.
      const oldAudio = current.getAudioTracks()[0];
      const newAudio = next.getAudioTracks()[0];

      await peerManagerRef.current?.replaceTrack(oldVideo, newVideo);
      current.removeTrack(oldVideo);
      current.addTrack(newVideo);
      oldVideo.stop();
      if (oldAudio && newAudio) {
        await peerManagerRef.current?.replaceTrack(oldAudio, newAudio);
        current.removeTrack(oldAudio);
        current.addTrack(newAudio);
        oldAudio.stop();
      } else {
        for (const track of next.getAudioTracks()) track.stop();
      }
      newVideo.addEventListener("ended", () => {
        if (sharingRef.current) void stopShareRef.current();
      });
      recordDiagnostic("share-switched", { engine: "webview" });
      publishShares(session.participantId);
    },
    [publishShares, session],
  );

  const setWatchingShare = useCallback(
    (sharerId: string, watching: boolean) => {
      if (!session || sharerId === session.participantId) return;
      watchWaitRef.current.delete(sharerId);
      if (watching) {
        watchingRef.current.add(sharerId);
      } else {
        watchingRef.current.delete(sharerId);
      }
      sendSignal({ type: watching ? "watch-started" : "watch-stopped", to: sharerId });
      if (!watching) void reconcilePeer(sharerId);
    },
    [reconcilePeer, sendSignal, session],
  );

  const stopShare = useCallback(async () => {
    if (!session) {
      await cleanupNativeShare();
      return;
    }
    sendSignal({ type: "share-stopped" });
    audienceRef.current.clear();
    publishWatchers(session.participantId);
    await Promise.all(
      (peerManagerRef.current?.peerIds() ?? []).map((peerId) =>
        reconcilePeer(peerId).catch(() => undefined),
      ),
    );
    await cleanupNativeShare();
    const local = peopleRef.current.get(session.participantId);
    if (local) {
      local.isSharing = false;
    }
    publishPeople();
    publishShares(session.participantId);
  }, [cleanupNativeShare, publishPeople, publishShares, publishWatchers, reconcilePeer, sendSignal, session]);

  stopShareRef.current = stopShare;

  const cameraSupported = session ? sessionSupports(session, "camera") : false;

  const startCamera = useCallback(async () => {
    if (!session || !cameraSupported || cameraStreamRef.current || cameraStartingRef.current) {
      return;
    }
    cameraStartingRef.current = true;
    setError(null);
    try {
      const deviceId = loadCameraDeviceId();
      const stream = await startCameraStream(deviceId);
      stream.getVideoTracks()[0]?.addEventListener("ended", () => {
        if (cameraStreamRef.current === stream) {
          stopCameraRef.current();
        }
      });
      cameraStreamRef.current = stream;
      cameraDeviceRef.current = deviceId;
      const local = peopleRef.current.get(session.participantId);
      if (local) {
        local.hasCamera = true;
        local.cameraStreamId = stream.id;
      }
      setIsCameraOn(true);
      publishPeople();
      publishShares(session.participantId);
      sendSignal({ type: "camera-started", streamId: stream.id });
      await offerToEveryone();
    } catch (cause) {
      recordDiagnostic("camera-start-failed", { message: errorMessage(cause) });
      setError(cause instanceof Error ? cause.message : "Não foi possível ligar a câmera.");
    } finally {
      cameraStartingRef.current = false;
    }
  }, [cameraSupported, offerToEveryone, publishPeople, publishShares, sendSignal, session]);

  const stopCamera = useCallback(() => {
    if (!cameraStreamRef.current) return;
    sendSignal({ type: "camera-stopped" });
    releaseCamera();
    if (!session) return;
    const local = peopleRef.current.get(session.participantId);
    if (local) {
      local.hasCamera = false;
      local.cameraStreamId = undefined;
    }
    publishPeople();
    publishShares(session.participantId);
    // Sem tela nem câmera, os pares que não transmitem nada deixam de ter razão para existir.
    for (const peerId of peerManagerRef.current?.peerIds() ?? []) {
      void reconcilePeer(peerId).catch(() => undefined);
    }
  }, [publishPeople, publishShares, reconcilePeer, releaseCamera, sendSignal, session]);

  stopCameraRef.current = stopCamera;

  /** Reabre a câmera quando a pessoa troca o dispositivo padrão com a câmera ligada. */
  const applyCameraDevice = useCallback(async () => {
    if (!cameraStreamRef.current || cameraDeviceRef.current === loadCameraDeviceId()) return;
    stopCamera();
    await startCamera();
  }, [startCamera, stopCamera]);

  const retryConnections = useCallback(async () => {
    setError(null);
    recordDiagnostic("manual-media-retry");
    shareReceiverRef.current?.retryStalled();
    try {
      await peerManagerRef.current?.retryAll();
    } catch (cause) {
      recordDiagnostic("manual-media-retry-failed", { message: errorMessage(cause) });
      setError("Não foi possível tentar novamente.");
    }
  }, []);

  return {
    connectionState,
    isSharing,
    isCameraOn,
    cameraSupported,
    screenShares,
    cameras,
    participants,
    watcherCounts,
    watcherNames,
    watcherIds,
    connectionQuality,
    copyDiagnostics: buildDiagnostics,
    startShare,
    stopShare,
    changeShare,
    nativeShare,
    startCamera,
    stopCamera,
    applyCameraDevice,
    setWatchingShare,
    retryConnections,
    error,
  };
}

interface AudioShareRefs {
  unlistensRef: MutableRefObject<UnlistenFn[]>;
  audioContextRef: MutableRefObject<AudioContext | null>;
  audioNodeRef: MutableRefObject<AudioNode | null>;
  audioPortRef: MutableRefObject<MessagePort | null>;
}

async function attachLoopbackAudio(
  sourceId: string,
  refs: AudioShareRefs,
  stream: MediaStream,
  onError: (message: string) => void,
) {
  const audio = await createShareAudioTrack();
  if (!audio) return;
  refs.audioContextRef.current = audio.context;
  refs.audioNodeRef.current = audio.node;
  refs.audioPortRef.current = audio.port ?? null;
  const pumpAudio = createShareAudioPump(() => refs.audioPortRef.current);
  refs.unlistensRef.current.push(await listen("share-audio", () => {
    void pumpAudio();
  }));
  refs.unlistensRef.current.push(
    await listen<string>("share-audio-error", (event) => onError(event.payload)),
  );
  await invoke("start_share_capture", {
    id: sourceId,
    fps: 15,
    maxWidth: 0,
    includeAudio: true,
    includeVideo: false,
  });
  if (audio.track) {
    stream.addTrack(audio.track);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
