import type { ClientSignal } from "../lib/protocol";
import type { PeerHealthSample } from "./connectionQuality";
import { InboundProgress } from "./inboundProgress";
import type { MediaDeliveryStatus } from "./peerManager";

export interface ShareReceiverOptions {
  send: (payload: ClientSignal) => void;
  /** Configuração de ICE da sala, lida a cada nova conexão. */
  configuration: () => RTCConfiguration;
  /** Chega a stream da live nativa de `peerId`. */
  onStream: (peerId: string, stream: MediaStream) => void;
  onConnectionState?: (peerId: string, state: RTCPeerConnectionState) => void;
  /** A live travou: pede ao transmissor uma conexão nova (só ele oferece). */
  requestAgain?: (peerId: string) => void;
  onMediaStatus?: (peerId: string, status: MediaDeliveryStatus) => void;
}

/** Depois de pedir de novo, quanto esperar antes de dizer que não voltou. */
const RECOVERY_TIMEOUT_MS = 8_000;
/** Pedidos automáticos não se repetem antes disso: cada um refaz a conexão dos dois lados. */
const RECOVERY_COOLDOWN_MS = 30_000;

interface Recovery {
  since: number;
  reported: boolean;
}

interface Link {
  pc: RTCPeerConnection;
  /** Stream montada aqui quando o transmissor não associa as faixas a uma. */
  stream?: MediaStream;
  /** Candidatos que chegaram antes da oferta ser aplicada. */
  pending: RTCIceCandidateInit[];
  remoteReady: boolean;
  /** Bytes e instante da leitura anterior, para medir o bitrate recebido. */
  previous?: { bytes: number; at: number };
  inbound: InboundProgress;
  /** Quadros decodificados na leitura anterior. */
  frames: number;
}

/**
 * Lado espectador do compartilhamento nativo: uma conexão só de recepção por transmissor, separada
 * do `PeerManager` (câmera e lives legadas). Quem transmite sempre oferece; aqui só se responde.
 */
export class ShareReceiver {
  private readonly links = new Map<string, Link>();
  /** Candidatos que antecedem a oferta, por transmissor. */
  private readonly early = new Map<string, RTCIceCandidateInit[]>();
  /** Lives travadas esperando voltar. Ficam fora do link, que é trocado na recuperação. */
  private readonly recoveries = new Map<string, Recovery>();
  private readonly requestedAt = new Map<string, number>();

  constructor(private readonly options: ShareReceiverOptions) {}

  has(peerId: string): boolean {
    return this.links.has(peerId);
  }

  async handleOffer(peerId: string, sdp: string): Promise<void> {
    // Candidatos que chegaram antes da oferta entram na fila do novo link.
    const early = this.early.get(peerId) ?? [];
    // Uma oferta nova do mesmo transmissor (reconexão) começa do zero.
    this.closeLink(peerId);
    const pc = new RTCPeerConnection(this.options.configuration());
    const link: Link = {
      pc,
      pending: [...early],
      remoteReady: false,
      inbound: new InboundProgress(),
      frames: 0,
    };
    this.links.set(peerId, link);

    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      this.options.send({
        type: "ice",
        to: peerId,
        candidate: event.candidate.toJSON(),
        channel: "share-in",
      });
    };
    pc.ontrack = (event) => {
      // Vídeo e áudio vêm na mesma stream; sem ela, as faixas são juntadas numa só.
      let stream = event.streams[0];
      if (!stream) {
        link.stream ??= new MediaStream();
        if (!link.stream.getTracks().includes(event.track)) link.stream.addTrack(event.track);
        stream = link.stream;
      }
      // A live aparece quando o vídeo chega; o áudio que vier depois entra na mesma stream.
      if (event.track.kind === "video") this.options.onStream(peerId, stream);
    };
    pc.onconnectionstatechange = () => {
      if (this.links.get(peerId) !== link) return;
      this.options.onConnectionState?.(peerId, pc.connectionState);
    };

    await pc.setRemoteDescription({ type: "offer", sdp });
    link.remoteReady = true;
    for (const candidate of link.pending.splice(0)) {
      await pc.addIceCandidate(candidate).catch(() => undefined);
    }
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    // Uma oferta mais nova pode ter substituído esta enquanto aguardávamos.
    if (this.links.get(peerId) !== link) return;
    this.options.send({
      type: "answer",
      to: peerId,
      sdp: answer.sdp ?? pc.localDescription?.sdp ?? "",
      channel: "share-in",
    });
  }

  async handleIce(peerId: string, candidate: RTCIceCandidateInit): Promise<void> {
    const link = this.links.get(peerId);
    // Pode chegar antes da oferta: guarda numa conexão provisória só com a fila.
    if (!link) {
      this.holdBeforeOffer(peerId, candidate);
      return;
    }
    if (!link.remoteReady) {
      link.pending.push(candidate);
      return;
    }
    await link.pc.addIceCandidate(candidate).catch(() => undefined);
  }

  /** Uma amostra por live recebida, no formato do indicador de qualidade da sala. */
  async collectHealth(): Promise<PeerHealthSample[]> {
    const samples: PeerHealthSample[] = [];
    for (const [peerId, link] of this.links) {
      const sample: PeerHealthSample = {
        peerId,
        channel: "native-share",
        connectionState: link.pc.connectionState,
      };
      try {
        const report = await link.pc.getStats();
        const local = new Map<string, string>();
        const codecs = new Map<string, string>();
        let inbound: Record<string, unknown> | undefined;
        let pair: Record<string, unknown> | undefined;
        report.forEach((stat: Record<string, unknown>) => {
          if (stat.type === "inbound-rtp" && stat.kind === "video") inbound = stat;
          else if (stat.type === "local-candidate") local.set(String(stat.id), String(stat.candidateType));
          else if (stat.type === "codec") codecs.set(String(stat.id), String(stat.mimeType));
          else if (stat.type === "candidate-pair" && (stat.nominated || stat.selected)) pair = stat;
        });
        if (inbound) {
          const bytes = Number(inbound.bytesReceived ?? 0);
          sample.bytesReceived = bytes;
          sample.framesDecoded = Number(inbound.framesDecoded ?? 0);
          const progress = link.inbound.update(
            new Map([
              [
                String(inbound.id ?? inbound.ssrc),
                {
                  packetsReceived: Number(inbound.packetsReceived ?? 0),
                  packetsLost: Number(inbound.packetsLost ?? 0),
                  bytesReceived: bytes,
                  framesDecoded: sample.framesDecoded,
                },
              ],
            ]),
          );
          sample.packetLossPercent = progress.packetLossPercent ?? 0;
          // Uma oferta nova pode ter trocado o link enquanto as estatísticas vinham.
          if (this.links.get(peerId) === link) {
            this.evaluate(peerId, progress.frozen, sample.framesDecoded > link.frames);
          }
          link.frames = sample.framesDecoded;
          sample.codec = codecs.get(String(inbound.codecId));
          const now = Date.now();
          if (link.previous && now > link.previous.at) {
            sample.bitrateKbps = ((bytes - link.previous.bytes) * 8) / (now - link.previous.at);
          }
          link.previous = { bytes, at: now };
        }
        if (pair) {
          const rtt = Number(pair.currentRoundTripTime);
          if (Number.isFinite(rtt) && rtt > 0) sample.roundTripTimeMs = rtt * 1000;
          sample.candidateType = local.get(String(pair.localCandidateId));
        }
      } catch {
        // Conexão encerrando: fica só o estado.
      }
      samples.push(sample);
    }
    this.reportStalled();
    return samples;
  }

  /** "Tentar novamente": pede de novo, na hora, as lives que estão travadas. */
  retryStalled(): void {
    for (const peerId of [...this.recoveries.keys()]) this.startRecovery(peerId);
  }

  private evaluate(peerId: string, frozen: boolean, advanced: boolean): void {
    if (advanced) {
      if (this.recoveries.delete(peerId)) this.options.onMediaStatus?.(peerId, "receiving");
      return;
    }
    if (!frozen || this.recoveries.has(peerId)) return;
    const last = this.requestedAt.get(peerId);
    if (last !== undefined && Date.now() - last < RECOVERY_COOLDOWN_MS) return;
    this.startRecovery(peerId);
  }

  private startRecovery(peerId: string): void {
    const now = Date.now();
    this.recoveries.set(peerId, { since: now, reported: false });
    this.requestedAt.set(peerId, now);
    this.options.onMediaStatus?.(peerId, "recovering-freeze");
    this.options.requestAgain?.(peerId);
  }

  /** Vale mesmo sem estatísticas: a conexão nova pode nem ter chegado. */
  private reportStalled(): void {
    for (const [peerId, recovery] of this.recoveries) {
      if (recovery.reported || Date.now() - recovery.since < RECOVERY_TIMEOUT_MS) continue;
      recovery.reported = true;
      this.options.onMediaStatus?.(peerId, "stalled-codec");
    }
  }

  close(peerId: string): void {
    this.requestedAt.delete(peerId);
    // Parou de assistir (ou a live acabou): o aviso de travada sai junto.
    if (this.recoveries.delete(peerId)) this.options.onMediaStatus?.(peerId, "receiving");
    this.closeLink(peerId);
  }

  private closeLink(peerId: string): void {
    const link = this.links.get(peerId);
    this.early.delete(peerId);
    if (!link) return;
    this.links.delete(peerId);
    link.pc.onicecandidate = null;
    link.pc.ontrack = null;
    link.pc.onconnectionstatechange = null;
    link.pc.close();
  }

  closeAll(): void {
    this.recoveries.clear();
    this.requestedAt.clear();
    for (const peerId of [...this.links.keys()]) this.close(peerId);
    this.early.clear();
  }

  private holdBeforeOffer(peerId: string, candidate: RTCIceCandidateInit): void {
    const queue = this.early.get(peerId) ?? [];
    queue.push(candidate);
    this.early.set(peerId, queue.slice(-64));
  }
}
