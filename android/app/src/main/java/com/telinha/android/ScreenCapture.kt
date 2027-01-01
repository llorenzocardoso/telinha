package com.telinha.android

import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.projection.MediaProjection
import android.view.Surface
import org.webrtc.CapturerObserver
import org.webrtc.EglBase
import org.webrtc.SurfaceTextureHelper
import org.webrtc.VideoFrame

/**
 * Leva a tela do celular para o WebRTC. O Android só entrega quadros quando algo muda na tela;
 * parada, quem acabou de chegar não veria nada e a imagem não ganharia nitidez. Por isso o último
 * quadro é repetido enquanto nada se mexe.
 */
class ScreenCapture(
    private val projection: MediaProjection,
    egl: EglBase,
    private val observer: CapturerObserver,
    private val density: Int,
) {
    private val helper = SurfaceTextureHelper.create("telinha-captura", egl.eglBaseContext)
    private val surface = Surface(helper.surfaceTexture)
    private var display: VirtualDisplay? = null
    private var size = CaptureSize(0, 0)
    private var lastFrameNs = 0L

    private val repeatWhenIdle = object : Runnable {
        override fun run() {
            if (System.nanoTime() - lastFrameNs > IDLE_MS * 1_000_000) helper.forceFrame()
            helper.handler.postDelayed(this, IDLE_MS)
        }
    }

    fun start(target: CaptureSize) {
        size = target
        helper.setTextureSize(target.width, target.height)
        helper.startListening { frame ->
            // Um quadro repetido traz o horário antigo, e o WebRTC o descartaria.
            lastFrameNs = System.nanoTime()
            observer.onFrameCaptured(VideoFrame(frame.buffer, frame.rotation, lastFrameNs))
        }
        display = projection.createVirtualDisplay(
            "Telinha", target.width, target.height, density,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, surface, null, null,
        )
        observer.onCapturerStarted(display != null)
        helper.handler.postDelayed(repeatWhenIdle, IDLE_MS)
    }

    /** O celular girou: a mesma captura passa a usar as medidas novas. */
    fun resize(target: CaptureSize) {
        if (target == size) return
        size = target
        helper.setTextureSize(target.width, target.height)
        display?.resize(target.width, target.height, density)
    }

    fun stop() {
        helper.handler.removeCallbacks(repeatWhenIdle)
        helper.stopListening()
        display?.release()
        display = null
        observer.onCapturerStopped()
        helper.dispose()
        surface.release()
    }

    private companion object {
        const val IDLE_MS = 200L
    }
}
