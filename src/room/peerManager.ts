import type { ClientSignal } from "../lib/protocol";
import type { PeerHealthSample } from "./connectionQuality";
import { InboundProgress, type InboundCounters } from "./inboundProgress";
import { isRelayRoute, videoBitrateFor } from "./relay";

const AUDIO_MAX_BITRATE = 320_000;

interface PeerEntry {
  connection: RTCPeerConnection;
  pendingIce: RTCIceCandidateInit[];
  makingOffer: boolean;
  ignoreOffer: boolean;
  settingRemoteAnswer: boolean;
  queue: Promise<void>;
  renegotiateOnStable: boolean;
  iceRestarted: boolean;
  remoteVideoAt?: number;
  mediaRecoveryAt?: number;
  mediaFailureReported: boolean;
  forceVp8: boolean;
  /** Última rota conhecida; mudar de direta para relay reaplica o teto de bitrate. */
  relayRoute: boolean;
  /** O que a tela mostrava na última configuração (`contentHint`), que muda sozinho na live. */
  shareHint?: string;
  lastMediaStatus?: MediaDeliveryStatus;
  /** Leituras anteriores das faixas recebidas, para medir o agora e notar imagem travada. */
  inbound: InboundProgress;
  localIceCandidates: number;
  remoteIceCandidates: number;
  localCandidateTypes: Record<string, number>;
  remoteCandidateTypes: Record<string, number>;
}

export type MediaDeliveryStatus =
  | "receiving"
  | "recovering-network"
  | "recovering-codec"
  | "recovering-freeze"
  | "stalled-network"
  | "stalled-codec";

interface PeerManagerOptions {
  localId: string;
  configuration: RTCConfiguration;
  /** A tela compartilhada, quando há uma. Só vai para quem pediu para assistir. */
  getShareStream: () => MediaStream | null;
  /** A câmera, quando ligada. Vai para todo mundo na sala, independente de audiência. */
  getCameraStream: () => MediaStream | null;
  shouldSendTo: (peerId: string) => boolean;
  getVideoBitrate: (track: MediaStreamTrack) => number;
  /** Teto de vídeo em kbps quando a rota é relay; null significa sem limite. */
  getRelayCapKbps?: () => number | null | undefined;
  preferH264: () => boolean;
  send: (message: ClientSignal) => void;
  onRemoteStream: (peerId: string, stream: MediaStream) => void;
  onConnectionState: (peerId: string, state: RTCPeerConnectionState) => void;
  onMediaStatus: (peerId: string, status: MediaDeliveryStatus) => void;
  onIceError?: (details: { errorCode: number; errorText: string; iceUrl: string }) => void;
  refreshIceServers?: () => Promise<RTCIceServer[] | null | undefined>;
  onError: (message: string) => void;
}

interface PreviousBytes {
  bytes: number;
  timestamp: number;
}

export class PeerManager {
  private readonly peers = new Map<string, PeerEntry>();
  private readonly previousBytes = new Map<string, PreviousBytes>();
  private configuration: RTCConfiguration;

  constructor(private readonly options: PeerManagerOptions) {
    this.configuration = options.configuration;
  }

  offer(peerId: string, iceRestart = false): Promise<void> {
    const entry = this.ensure(peerId);
    return this.enqueue(entry, async () => {
      this.syncLocalTracks(peerId, entry.connection, entry.forceVp8);
      await this.negotiate(peerId, entry, iceRestart);
    });
  }

  async stopSending(peerId: string): Promise<void> {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    await this.enqueue(entry, async () => {
      const { connection } = entry;
      // Quem para de assistir deixa de receber a tela, mas a câmera continua indo para a sala.
      const shareTracks = new Set(this.options.getShareStream()?.getTracks() ?? []);
      let removed = false;
      for (const sender of connection.getSenders()) {
        if (!sender.track || !shareTracks.has(sender.track)) continue;
        try {
          connection.removeTrack(sender);
          removed = true;
        } catch {
          // A conexão pode fechar entre getSenders e removeTrack.
        }
      }
      if (!removed) return;
      if (connection.signalingState === "stable") {
        await this.negotiate(peerId, entry, false);
      } else {
        entry.renegotiateOnStable = true;
      }
    });
  }

  private enqueue(entry: PeerEntry, task: () => Promise<void>): Promise<void> {
    const run = entry.queue.then(task);
    entry.queue = run.catch(() => undefined);
    return run;
  }

  private async negotiate(peerId: string, entry: PeerEntry, iceRestart: boolean): Promise<void> {
    entry.makingOffer = true;
    try {
      const offer = await entry.connection.createOffer({ iceRestart });
      await entry.connection.setLocalDescription(offer);
      if (offer.sdp) this.options.send({ type: "offer", to: peerId, sdp: offer.sdp });
      await this.applyBitrate(entry);
    } finally {
      entry.makingOffer = false;
    }
  }

  async handleDescription(peerId: string, type: "offer" | "answer", sdp: string): Promise<void> {
    const entry = this.ensure(peerId);
    const peer = entry.connection;
    const readyForOffer =
      !entry.makingOffer && (peer.signalingState === "stable" || entry.settingRemoteAnswer);
    const offerCollision = type === "offer" && !readyForOffer;
    const polite = this.options.localId.localeCompare(peerId) > 0;
    entry.ignoreOffer = !polite && offerCollision;
    if (entry.ignoreOffer) return;

    entry.settingRemoteAnswer = type === "answer";
    try {
      if (offerCollision) await peer.setLocalDescription({ type: "rollback" });
      await peer.setRemoteDescription({ type, sdp });
    } finally {
      entry.settingRemoteAnswer = false;
    }
    await this.flushIce(entry);
    for (const receiver of peer.getReceivers()) markVideoMotion(receiver.track);

    if (type === "offer") {
      this.syncLocalTracks(peerId, peer, entry.forceVp8);
      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);
      if (answer.sdp) this.options.send({ type: "answer", to: peerId, sdp: answer.sdp });
    } else {
      await this.applyBitrate(entry);
      if (entry.renegotiateOnStable && peer.signalingState === "stable") {
        entry.renegotiateOnStable = false;
        await this.enqueue(entry, () => this.negotiate(peerId, entry, false));
      }
    }
  }

  async handleIce(peerId: string, candidate: RTCIceCandidateInit): Promise<void> {
    const entry = this.peers.get(peerId);
    if (!entry || !entry.connection.remoteDescription) {
      const pending = entry ?? this.ensure(peerId);
      pending.pendingIce.push(candidate);
      pending.remoteIceCandidates += 1;
      rememberCandidate(pending.remoteCandidateTypes, candidate);
      return;
    }
    if (entry.ignoreOffer) return;
    try {
      await entry.connection.addIceCandidate(candidate);
      entry.remoteIceCandidates += 1;
      rememberCandidate(entry.remoteCandidateTypes, candidate);
    } catch {
      if (!entry.ignoreOffer) this.options.onError("Falha ao aplicar candidato de rede.");
    }
  }

  /**
   * Troca a imagem de uma faixa que já está sendo enviada, sem renegociar: quem assiste não perde
   * a conexão. Devolve em quantas conexões a troca valeu.
   */
  async replaceTrack(
    previous: MediaStreamTrack,
    next: MediaStreamTrack | null,
  ): Promise<number> {
    let replaced = 0;
    for (const { connection } of this.peers.values()) {
      for (const sender of connection.getSenders()) {
        if (sender.track !== previous) continue;
        try {
          await sender.replaceTrack(next);
          replaced += 1;
        } catch {
          // A conexão pode fechar enquanto a faixa é trocada.
        }
      }
    }
    return replaced;
  }

  /** Sem argumento remove tudo; com uma lista remove só aquelas faixas (tela ou câmera). */
  removeLocalTracks(tracks?: readonly MediaStreamTrack[]): void {
    const wanted = tracks ? new Set(tracks) : null;
    for (const { connection } of this.peers.values()) {
      for (const sender of connection.getSenders()) {
        if (!sender.track) continue;
        if (wanted && !wanted.has(sender.track)) continue;
        try {
          connection.removeTrack(sender);
        } catch {
          // A conexão pode fechar entre getSenders e removeTrack.
        }
      }
    }
  }

  peerIds(): string[] {
    return [...this.peers.keys()];
  }

  close(peerId: string): void {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    entry.connection.onicecandidate = null;
    entry.connection.onicecandidateerror = null;
    entry.connection.ontrack = null;
    entry.connection.onconnectionstatechange = null;
    entry.connection.close();
    this.peers.delete(peerId);
    this.previousBytes.delete(peerId);
  }

  closeAll(): void {
    for (const peerId of [...this.peers.keys()]) this.close(peerId);
  }

  async retryAll(): Promise<void> {
    await Promise.all(
      [...this.peers].map(async ([peerId, entry]) => {
        entry.mediaRecoveryAt = undefined;
        entry.mediaFailureReported = false;
        entry.remoteVideoAt = Date.now();
        await this.offer(peerId, true);
      }),
    );
  }

  async collectHealth(): Promise<PeerHealthSample[]> {
    const samples = await Promise.all(
      [...this.peers].map(async ([peerId, entry]) => {
        if (entry.connection.connectionState === "closed") return null;
        const reports = await entry.connection.getStats();
        const sample = this.readHealth(peerId, reports);
        const inbound = entry.inbound.update(readInboundVideo(reports));
        sample.packetLossPercent = inbound.packetLossPercent;
        sample.connectionState = entry.connection.connectionState;
        sample.localIceCandidates = entry.localIceCandidates;
        sample.remoteIceCandidates = entry.remoteIceCandidates;
        sample.localHostCandidates = entry.localCandidateTypes.host ?? 0;
        sample.localSrflxCandidates = entry.localCandidateTypes.srflx ?? 0;
        sample.localRelayCandidates = entry.localCandidateTypes.relay ?? 0;
        sample.remoteHostCandidates = entry.remoteCandidateTypes.host ?? 0;
        sample.remoteSrflxCandidates = entry.remoteCandidateTypes.srflx ?? 0;
        sample.remoteRelayCandidates = entry.remoteCandidateTypes.relay ?? 0;
        sample.iceTransportPolicy = entry.connection.getConfiguration?.().iceTransportPolicy ?? "all";
        await this.trackRelayRoute(entry, sample);
        await this.trackShareHint(entry);
        this.evaluateMedia(peerId, entry, sample, inbound.frozen);
        return sample;
      }),
    );
    return samples.filter((sample): sample is PeerHealthSample => sample !== null);
  }

  /** Só reaplica o bitrate quando a rota realmente troca de direta para relay, ou o contrário. */
  private async trackRelayRoute(entry: PeerEntry, sample: PeerHealthSample): Promise<void> {
    const relay = isRelayRoute(sample);
    if (relay === entry.relayRoute) return;
    entry.relayRoute = relay;
    await this.applyBitrate(entry);
  }

  /** A tela passou de parada a movimento, ou o contrário: muda o que se protege na rede fraca. */
  private async trackShareHint(entry: PeerEntry): Promise<void> {
    const sending = new Set(entry.connection.getSenders().map((sender) => sender.track));
    const share = this.options.getShareStream()?.getTracks().find((track) => track.kind === "video");
    if (!share || !sending.has(share) || share.contentHint === entry.shareHint) return;
    entry.shareHint = share.contentHint;
    await this.applyBitrate(entry);
  }

  private ensure(peerId: string): PeerEntry {
    const current = this.peers.get(peerId);
    if (
      current &&
      current.connection.connectionState !== "closed" &&
      (current.connection.connectionState !== "failed" || current.iceRestarted)
    ) {
      return current;
    }
    if (current) this.close(peerId);

    const connection = new RTCPeerConnection(this.configuration);
    const entry: PeerEntry = {
      connection,
      pendingIce: [],
      makingOffer: false,
      ignoreOffer: false,
      settingRemoteAnswer: false,
      queue: Promise.resolve(),
      renegotiateOnStable: false,
      iceRestarted: false,
      mediaFailureReported: false,
      forceVp8: false,
      inbound: new InboundProgress(),
      relayRoute: false,
      localIceCandidates: 0,
      remoteIceCandidates: 0,
      localCandidateTypes: {},
      remoteCandidateTypes: {},
    };
    this.peers.set(peerId, entry);

    connection.onicecandidate = (event) => {
      if (event.candidate) {
        entry.localIceCandidates += 1;
        rememberCandidate(entry.localCandidateTypes, event.candidate);
        this.options.send({ type: "ice", to: peerId, candidate: event.candidate.toJSON() });
      }
    };
    connection.onicecandidateerror = (event) => {
      this.options.onIceError?.({
        errorCode: event.errorCode,
        errorText: event.errorText,
        iceUrl: event.url,
      });
    };
    connection.onconnectionstatechange = () => {
      this.options.onConnectionState(peerId, connection.connectionState);
      if (connection.connectionState === "connected") {
        entry.iceRestarted = false;
      } else if (
        connection.connectionState === "failed" &&
        !entry.iceRestarted &&
        connection.signalingState !== "closed"
      ) {
        entry.iceRestarted = true;
        void this.recover(peerId, entry);
      }
    };
    connection.ontrack = (event) => {
      markVideoMotion(event.track);
      if (event.track.kind === "video") {
        entry.remoteVideoAt = Date.now();
        entry.mediaRecoveryAt = undefined;
        entry.mediaFailureReported = false;
      }
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      this.options.onRemoteStream(peerId, stream);
    };
    this.syncLocalTracks(peerId, connection, entry.forceVp8);
    return entry;
  }

  private syncLocalTracks(peerId: string, peer: RTCPeerConnection, forceVp8: boolean): void {
    // A tela só vai para quem pediu para assistir; a câmera vai para a sala toda.
    const share = this.options.shouldSendTo(peerId) ? this.options.getShareStream() : null;
    const camera = this.options.getCameraStream();
    if (!share && !camera) return;
    for (const stream of [share, camera]) {
      if (!stream) continue;
      for (const track of stream.getTracks()) {
        if (!peer.getSenders().some((sender) => sender.track === track)) {
          peer.addTrack(track, stream);
        }
      }
    }
    preferVideoCodecs(peer, forceVp8 ? false : this.options.preferH264());
  }

  private async recover(peerId: string, entry: PeerEntry): Promise<void> {
    try {
      const servers = await this.options.refreshIceServers?.();
      if (servers?.length) {
        this.configuration = { ...this.configuration, iceServers: servers };
      }
      if (hasRelayServer(this.configuration)) {
        entry.connection.setConfiguration({ ...this.configuration, iceTransportPolicy: "relay" });
      }
      await this.offer(peerId, true);
    } catch {
      this.options.onError("Não foi possível recuperar a conexão P2P.");
    }
  }

  private async flushIce(entry: PeerEntry): Promise<void> {
    const queued = entry.pendingIce.splice(0);
    for (const candidate of queued) {
      try {
        await entry.connection.addIceCandidate(candidate);
      } catch {
        if (!entry.ignoreOffer) this.options.onError("Falha ao aplicar candidato de rede.");
      }
    }
  }

  private async applyBitrate(entry: PeerEntry): Promise<void> {
    const peer = entry.connection;
    preferVideoCodecs(peer, entry.forceVp8 ? false : this.options.preferH264());
    for (const sender of peer.getSenders()) {
      const track = sender.track;
      const kind = track?.kind;
      if (!track || (kind !== "video" && kind !== "audio")) continue;
      const maxBitrate =
        kind === "video"
          ? videoBitrateFor(
              this.options.getVideoBitrate(track),
              this.options.getRelayCapKbps?.(),
              entry.relayRoute,
            )
          : AUDIO_MAX_BITRATE;
      const params = sender.getParameters();
      // Tela parada: com a rede apertada, perde quadros e continua legível. Movimento e câmera
      // fazem o contrário.
      params.degradationPreference =
        track.contentHint === "detail" ? "maintain-resolution" : "maintain-framerate";
      const encoding = { maxBitrate, ...(kind === "video" ? { priority: "high" as const } : {}) };
      params.encodings = params.encodings?.length
        ? params.encodings.map((current) => ({ ...current, ...encoding }))
        : [encoding];
      try {
        await sender.setParameters(params);
      } catch {
        this.options.onError("O navegador não aplicou o limite de bitrate.");
      }
    }
  }

  private readHealth(peerId: string, reports: RTCStatsReport): PeerHealthSample {
    const sample: PeerHealthSample = { peerId };
    let sentAt = 0;
    reports.forEach((report) => {
      if (report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) {
        if (typeof report.currentRoundTripTime === "number") {
          sample.roundTripTimeMs = Math.round(report.currentRoundTripTime * 1000);
        }
        const localCandidate =
          typeof report.localCandidateId === "string" ? reports.get(report.localCandidateId) : null;
        const remoteCandidate =
          typeof report.remoteCandidateId === "string" ? reports.get(report.remoteCandidateId) : null;
        const candidate = localCandidate ?? remoteCandidate;
        if (localCandidate?.candidateType) sample.selectedLocalType = String(localCandidate.candidateType);
        if (remoteCandidate?.candidateType) sample.selectedRemoteType = String(remoteCandidate.candidateType);
        if (candidate?.candidateType) sample.candidateType = String(candidate.candidateType);
        if (candidate?.protocol) sample.transport = String(candidate.protocol);
      }
      if (report.type === "inbound-rtp" && report.kind === "video") {
        // Tela e câmera da mesma pessoa chegam na mesma conexão: soma, em vez de ficar com a última.
        sample.bytesReceived = (sample.bytesReceived ?? 0) + Number(report.bytesReceived ?? 0);
        sample.framesDecoded = (sample.framesDecoded ?? 0) + Number(report.framesDecoded ?? 0);
        if (typeof report.codecId === "string") {
          const codec = reports.get(report.codecId);
          if (codec?.mimeType) sample.codec = String(codec.mimeType);
        }
      }
      if (report.type === "outbound-rtp" && report.kind === "video") {
        sample.bytesSent = (sample.bytesSent ?? 0) + Number(report.bytesSent ?? 0);
        sentAt = Math.max(sentAt, Number(report.timestamp ?? 0));
      }
    });
    if (sample.bytesSent !== undefined) {
      const bytes = sample.bytesSent;
      const previous = this.previousBytes.get(peerId);
      // Uma faixa que saiu (câmera desligada) faz a soma cair: essa leitura não vale como taxa.
      if (previous && sentAt > previous.timestamp && bytes >= previous.bytes) {
        sample.bitrateKbps = Math.round(
          ((bytes - previous.bytes) * 8) / (sentAt - previous.timestamp),
        );
      }
      this.previousBytes.set(peerId, { bytes, timestamp: sentAt });
    }
    return sample;
  }

  private evaluateMedia(
    peerId: string,
    entry: PeerEntry,
    sample: PeerHealthSample,
    frozen: boolean,
  ): void {
    if (!entry.remoteVideoAt) return;
    const frames = sample.framesDecoded ?? 0;
    const bytes = sample.bytesReceived ?? 0;
    if (frames > 0 && !frozen) {
      entry.mediaRecoveryAt = undefined;
      entry.mediaFailureReported = false;
      this.publishMediaStatus(peerId, entry, "receiving");
      return;
    }

    const now = Date.now();
    if (!frozen && now - entry.remoteVideoAt < 8_000) return;
    const failure: "network" | "codec" = bytes > 0 ? "codec" : "network";
    if (!entry.mediaRecoveryAt) {
      entry.mediaRecoveryAt = now;
      if (failure === "codec") entry.forceVp8 = true;
      this.publishMediaStatus(peerId, entry, frozen ? "recovering-freeze" : `recovering-${failure}`);
      void this.offer(peerId, failure === "network").catch(() => {
        this.options.onError("Não foi possível renegociar a live.");
      });
      return;
    }
    if (!entry.mediaFailureReported && now - entry.mediaRecoveryAt >= 8_000) {
      entry.mediaFailureReported = true;
      this.publishMediaStatus(peerId, entry, `stalled-${failure}`);
    }
  }

  private publishMediaStatus(
    peerId: string,
    entry: PeerEntry,
    status: MediaDeliveryStatus,
  ): void {
    if (entry.lastMediaStatus === status) return;
    entry.lastMediaStatus = status;
    this.options.onMediaStatus(peerId, status);
  }
}

function readInboundVideo(reports: RTCStatsReport): Map<string, InboundCounters> {
  const tracks = new Map<string, InboundCounters>();
  reports.forEach((report) => {
    if (report.type !== "inbound-rtp" || report.kind !== "video") return;
    tracks.set(String(report.id ?? report.ssrc), {
      packetsReceived: Number(report.packetsReceived ?? 0),
      packetsLost: Number(report.packetsLost ?? 0),
      bytesReceived: Number(report.bytesReceived ?? 0),
      framesDecoded: Number(report.framesDecoded ?? 0),
    });
  });
  return tracks;
}

function hasRelayServer(configuration: RTCConfiguration): boolean {
  return (configuration.iceServers ?? []).some((server) => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some((url) => url.startsWith("turn:") || url.startsWith("turns:"));
  });
}

function rememberCandidate(
  counts: Record<string, number>,
  candidate: RTCIceCandidate | RTCIceCandidateInit,
): void {
  const type = iceCandidateType(candidate);
  counts[type] = (counts[type] ?? 0) + 1;
}

function iceCandidateType(candidate: RTCIceCandidate | RTCIceCandidateInit): string {
  if ("type" in candidate && typeof candidate.type === "string" && candidate.type) {
    return candidate.type;
  }
  const raw = candidate.candidate;
  const match = typeof raw === "string" ? raw.match(/\styp\s([a-z0-9]+)/i) : null;
  return match?.[1]?.toLowerCase() ?? "unknown";
}

function markVideoMotion(track: MediaStreamTrack | null): void {
  if (track?.kind === "video") track.contentHint = "motion";
}

function codecRank(codec: { mimeType: string; sdpFmtpLine?: string }, wanted: RegExp): number {
  if (wanted.test(codec.mimeType)) {
    const line = codec.sdpFmtpLine ?? "";
    if (/profile-level-id=64/i.test(line)) return 0;
    if (/profile-level-id=4d/i.test(line)) return 1;
    return 2;
  }
  if (/rtx|red|ulpfec/i.test(codec.mimeType)) return 20;
  return 10;
}

function preferVideoCodecs(peer: RTCPeerConnection, preferH264: boolean): void {
  const capabilities = RTCRtpSender.getCapabilities("video");
  if (!capabilities) return;
  const wanted = preferH264 ? /h264/i : /vp8/i;
  const preferred = [...capabilities.codecs].sort(
    (left, right) => codecRank(left, wanted) - codecRank(right, wanted),
  );
  for (const transceiver of peer.getTransceivers()) {
    if (transceiver.sender.track?.kind === "video" || transceiver.receiver.track?.kind === "video") {
      try {
        transceiver.setCodecPreferences(preferred);
      } catch {
        // Alguns WebViews não expõem setCodecPreferences apesar dos tipos.
      }
    }
  }
}
