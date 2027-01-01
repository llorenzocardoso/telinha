package com.telinha.android

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.projection.MediaProjection
import android.os.Build
import android.os.Process
import androidx.annotation.RequiresApi
import java.nio.ByteBuffer

/**
 * O som dos aplicativos do celular, no lugar do microfone. O WebRTC só sabe ler o microfone: ele
 * marca o ritmo e cada bloco é trocado pelo som dos aplicativos, então a voz nunca vai para a live.
 */
@RequiresApi(Build.VERSION_CODES.Q)
@SuppressLint("MissingPermission") // Só é criado depois de a permissão ser concedida.
class PlaybackAudio(projection: MediaProjection) {
    private val record = AudioRecord.Builder()
        .setAudioFormat(
            AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(SAMPLE_RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
                .build(),
        )
        .setBufferSizeInBytes(SAMPLE_RATE * 4 / 5)
        .setAudioPlaybackCaptureConfig(
            AudioPlaybackCaptureConfiguration.Builder(projection)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                // As lives que esta pessoa assiste tocam aqui dentro e voltariam como eco.
                .excludeUid(Process.myUid())
                .build(),
        )
        .build()

    fun start() = record.startRecording()

    /** Preenche o bloco com o som dos aplicativos; o que faltar vira silêncio, nunca microfone. */
    fun fill(buffer: ByteBuffer, size: Int) {
        buffer.position(0)
        val read = record.read(buffer, size, AudioRecord.READ_NON_BLOCKING).coerceAtLeast(0)
        for (index in read until size) buffer.put(index, 0)
        buffer.position(0)
    }

    fun stop() {
        runCatching { record.stop() }
        record.release()
    }

    companion object {
        const val SAMPLE_RATE = 48_000
    }
}
