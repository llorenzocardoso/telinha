package com.telinha.android

import android.content.Context
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStatsReport
import org.webrtc.RtpParameters
import org.webrtc.RtpSender
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule

data class ShareOptions(
    val maxHeight: Int,
    val fps: Int,
    val maxMbps: Int,
    val includeAudio: Boolean,
    val relayCapKbps: Int?,
)

typealias Reply = (Result<Any?>) -> Unit

/**
 * Captura a tela e envia para cada espectador, com os mesmos comandos e eventos do envio nativo do
 * Windows (`native_share_*`). A sinalização continua na página; aqui fica só a mídia.
 * Tudo roda numa thread própria.
 */
class ShareEngine(
    private val context: Context,
    private val projection: MediaProjection,
    private val options: ShareOptions,
    private val emit: (String, JSONObject) -> Unit,
) {
    private class Viewer(val connection: PeerConnection) {
        var video: RtpSender? = null
        var relay = false
        var framesPerSecond = 0.0
        var bytesSent = 0L
        var bytesAt = 0.0
        var sentKbps = 0.0
        var targetKbps = 0L
    }

    private val thread = HandlerThread("telinha-live").apply { start() }
    private val handler = Handler(thread.looper)
    private val egl = EglBase.create()
    private val viewers = HashMap<String, Viewer>()
    private val playback = if (options.includeAudio && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        runCatching { PlaybackAudio(projection).apply { start() } }
            .onFailure { Log.w(TAG, "sem som dos aplicativos", it) }
            .getOrNull()
    } else {
        null
    }
    private val audioDevice = JavaAudioDeviceModule.builder(context)
        .setAudioSource(MediaRecorder.AudioSource.MIC)
        .setInputSampleRate(PlaybackAudio.SAMPLE_RATE)
        .setUseStereoInput(true)
        .setUseHardwareAcousticEchoCanceler(false)
        .setUseHardwareNoiseSuppressor(false)
        .setAudioBufferCallback { buffer, _, _, _, bytes, captureTime ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) playback?.fill(buffer, bytes)
            captureTime
        }
        .createAudioDeviceModule()
    private val factory = PeerConnectionFactory.builder()
        .setAudioDeviceModule(audioDevice)
        .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
        .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
        .createPeerConnectionFactory()
    private val source = factory.createVideoSource(false, false)
    private val video: VideoTrack = factory.createVideoTrack("tela", source)
    private val audio: AudioTrack? = playback?.let {
        // Os filtros de voz estragariam música e jogo.
        val plain = MediaConstraints().apply {
            for (name in listOf("googEchoCancellation", "googAutoGainControl", "googNoiseSuppression", "googHighpassFilter")) {
                mandatory.add(MediaConstraints.KeyValuePair(name, "false"))
            }
        }
        factory.createAudioTrack("som", factory.createAudioSource(plain))
    }
    private val capture = ScreenCapture(
        projection, egl, source.capturerObserver, context.resources.configuration.densityDpi,
    )
    private var closed = false

    private val sampling = object : Runnable {
        override fun run() {
            for ((peerId, viewer) in viewers) {
                viewer.connection.getStats { report -> handler.post { read(peerId, viewer, report) } }
            }
            handler.postDelayed(this, 2_000)
        }
    }

    fun start(width: Int, height: Int): JSONObject {
        val size = captureSize(width, height, options.maxHeight)
        source.adaptOutputFormat(size.width, size.height, options.fps)
        capture.start(size)
        if (options.includeAudio && audio == null) {
            emit("native-share-audio-error", JSONObject().put("message", "Captura de som indisponível neste Android"))
        }
        handler.postDelayed(sampling, 2_000)
        return JSONObject().put("width", size.width).put("height", size.height).put("encoder", "android")
    }

    fun resize(width: Int, height: Int) = handler.post {
        if (closed) return@post
        val size = captureSize(width, height, options.maxHeight)
        source.adaptOutputFormat(size.width, size.height, options.fps)
        capture.resize(size)
    }

    fun offer(peerId: String, iceServers: JSONArray, relayOnly: Boolean, reply: Reply) = handler.post {
        if (closed) return@post reply(Result.failure(IllegalStateException("A live já terminou")))
        viewers.remove(peerId)?.connection?.dispose()
        val configuration = PeerConnection.RTCConfiguration(parseIceServers(iceServers)).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            if (relayOnly) iceTransportsType = PeerConnection.IceTransportsType.RELAY
        }
        lateinit var viewer: Viewer
        val connection = factory.createPeerConnection(configuration, object : Observer() {
            override fun onIceCandidate(candidate: IceCandidate) = emit(
                "native-share-ice",
                JSONObject().put("peerId", peerId).put("candidate", candidate.sdp)
                    .put("sdpMid", candidate.sdpMid).put("sdpMlineIndex", candidate.sdpMLineIndex),
            )

            override fun onConnectionChange(state: PeerConnection.PeerConnectionState) {
                handler.post {
                    // Um aviso atrasado da conexão que esta substituiu não vale mais.
                    if (viewers[peerId] !== viewer) return@post
                    emit("native-share-state", JSONObject().put("peerId", peerId).put("state", state.name.lowercase()))
                }
            }
        }) ?: return@post reply(Result.failure(IllegalStateException("Não foi possível abrir a conexão")))
        viewer = Viewer(connection)
        viewers[peerId] = viewer

        viewer.video = connection.addTrack(video, listOf("tela"))
        if (audio != null) connection.addTrack(audio, listOf("tela"))
        preferHardwareH264(connection)
        for (transceiver in connection.transceivers) {
            transceiver.direction = RtpTransceiver.RtpTransceiverDirection.SEND_ONLY
        }
        connection.setBitrate(null, minOf(START_BPS, options.maxMbps * 600_000), null)

        connection.createOffer(object : SdpResult(reply) {
            override fun onCreateSuccess(created: SessionDescription) {
                val offer = SessionDescription(created.type, withStereoAudio(created.description))
                handler.post {
                    if (viewers[peerId] !== viewer) {
                        return@post reply(Result.failure(IllegalStateException("A conexão foi substituída")))
                    }
                    connection.setLocalDescription(object : SdpResult(reply) {
                        override fun onSetSuccess() = reply(Result.success(offer.description))
                    }, offer)
                }
            }
        }, MediaConstraints())
    }

    fun answer(peerId: String, sdp: String, reply: Reply) = handler.post {
        val viewer = viewers[peerId]
            ?: return@post reply(Result.failure(IllegalStateException("Espectador desconhecido")))
        viewer.connection.setRemoteDescription(object : SdpResult(reply) {
            override fun onSetSuccess() {
                handler.post {
                    if (viewers[peerId] === viewer) applyLimits(viewer)
                    reply(Result.success(null))
                }
            }
        }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
    }

    fun addIce(peerId: String, candidate: String, mid: String?, line: Int, reply: Reply) = handler.post {
        viewers[peerId]?.connection?.addIceCandidate(IceCandidate(mid ?: "0", line, candidate))
        reply(Result.success(null))
    }

    fun stopViewer(peerId: String) = handler.post { viewers.remove(peerId)?.connection?.dispose() }

    fun stats(reply: Reply) = handler.post {
        val all = viewers.values
        reply(
            Result.success(
                JSONObject().put("viewers", all.size)
                    .put("targetKbps", all.sumOf { it.targetKbps })
                    .put("framesPerSecond", all.maxOfOrNull { it.framesPerSecond } ?: 0.0)
                    .put("sentKbps", all.sumOf { it.sentKbps }),
            ),
        )
    }

    fun stop() = handler.post {
        if (closed) return@post
        closed = true
        handler.removeCallbacks(sampling)
        capture.stop()
        for (viewer in viewers.values) viewer.connection.dispose()
        viewers.clear()
        video.dispose()
        audio?.dispose()
        source.dispose()
        factory.dispose()
        audioDevice.release()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) playback?.stop()
        egl.release()
        projection.stop()
        thread.quitSafely()
    }

    private fun applyLimits(viewer: Viewer) {
        val sender = viewer.video ?: return
        val parameters = sender.parameters
        val limit = options.maxMbps * 1_000_000
        val cap = options.relayCapKbps?.takeIf { viewer.relay && it > 0 }?.times(1_000)
        for (encoding in parameters.encodings) {
            encoding.maxBitrateBps = minOf(limit, cap ?: limit)
            encoding.maxFramerate = options.fps
        }
        parameters.degradationPreference = RtpParameters.DegradationPreference.MAINTAIN_FRAMERATE
        sender.parameters = parameters
    }

    /** H.264 quando o celular codifica por hardware (a lista só o traz nesse caso); senão, VP8. */
    private fun preferHardwareH264(connection: PeerConnection) {
        val codecs = factory.getRtpSenderCapabilities(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO).codecs
        fun rank(name: String) = when (name.uppercase()) {
            "H264" -> 0
            "VP8" -> 1
            "RTX", "RED", "ULPFEC", "FLEXFEC-03" -> 3
            else -> 2
        }
        connection.transceivers
            .firstOrNull { it.mediaType == MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO }
            ?.setCodecPreferences(codecs.sortedBy { rank(it.name) })
    }

    private fun read(peerId: String, viewer: Viewer, report: RTCStatsReport) {
        if (viewers[peerId] !== viewer) return
        for (stats in report.statsMap.values) {
            val values = stats.members
            if (stats.type == "outbound-rtp" && values["kind"] == "video") {
                val bytes = (values["bytesSent"] as? Number)?.toLong() ?: 0L
                val seconds = (stats.timestampUs - viewer.bytesAt) / 1_000_000
                if (viewer.bytesAt > 0 && seconds > 0) {
                    viewer.sentKbps = (bytes - viewer.bytesSent) * 8 / 1_000.0 / seconds
                }
                viewer.bytesSent = bytes
                viewer.bytesAt = stats.timestampUs
                viewer.framesPerSecond = (values["framesPerSecond"] as? Number)?.toDouble() ?: 0.0
                viewer.targetKbps = ((values["targetBitrate"] as? Number)?.toLong() ?: 0L) / 1_000
            }
            if (stats.type != "candidate-pair" || values["nominated"] != true || values["state"] != "succeeded") continue
            val relay = listOf("localCandidateId", "remoteCandidateId").any {
                report.statsMap[values[it]]?.members?.get("candidateType") == "relay"
            }
            if (relay != viewer.relay) {
                viewer.relay = relay
                applyLimits(viewer)
            }
            emit(
                "native-share-viewer",
                JSONObject().put("peerId", peerId).put("relay", relay)
                    .put("rttMs", (values["currentRoundTripTime"] as? Number)?.toDouble()?.times(1_000))
                    .put("availableKbps", (values["availableOutgoingBitrate"] as? Number)?.toDouble()?.div(1_000)),
            )
        }
    }

    private fun parseIceServers(list: JSONArray): List<PeerConnection.IceServer> =
        (0 until list.length()).map { index ->
            val item = list.getJSONObject(index)
            val urls = when (val value = item.get("urls")) {
                is JSONArray -> (0 until value.length()).map(value::getString)
                else -> listOf(value.toString())
            }
            PeerConnection.IceServer.builder(urls)
                .setUsername(item.optString("username"))
                .setPassword(item.optString("credential"))
                .createIceServer()
        }

    private abstract class SdpResult(private val reply: Reply) : SdpObserver {
        override fun onCreateSuccess(created: SessionDescription) = Unit
        override fun onSetSuccess() = Unit
        override fun onCreateFailure(message: String?) = reply(Result.failure(IllegalStateException(message)))
        override fun onSetFailure(message: String?) = reply(Result.failure(IllegalStateException(message)))
    }

    private abstract class Observer : PeerConnection.Observer {
        override fun onSignalingChange(state: PeerConnection.SignalingState?) = Unit
        override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) = Unit
        override fun onIceConnectionReceivingChange(receiving: Boolean) = Unit
        override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) = Unit
        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) = Unit
        override fun onAddStream(stream: MediaStream?) = Unit
        override fun onRemoveStream(stream: MediaStream?) = Unit
        override fun onDataChannel(channel: DataChannel?) = Unit
        override fun onRenegotiationNeeded() = Unit
    }

    companion object {
        private const val TAG = "Telinha"
        private const val START_BPS = 4_000_000
    }
}
