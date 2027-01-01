package com.telinha.android

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/**
 * O Android só deixa capturar a tela com um serviço em primeiro plano e um aviso visível. Ele
 * também mantém a live de pé quando a pessoa sai do Telinha para abrir o jogo.
 */
class ShareService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            onStopRequested?.invoke()
            return START_NOT_STICKY
        }
        val started = runCatching {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), serviceType(intent))
        }
        onReady?.invoke(started.exceptionOrNull())
        onReady = null
        if (started.isFailure) stopSelf()
        return START_NOT_STICKY
    }

    /** Fechar o Telinha pela lista de aplicativos encerra a live. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        onStopRequested?.invoke()
        stopSelf()
    }

    private fun serviceType(intent: Intent?): Int {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return 0
        val audio = intent?.getBooleanExtra(EXTRA_AUDIO, false) == true &&
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        val projection = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
        return if (audio && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            projection or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        } else {
            projection
        }
    }

    private fun notification() = NotificationCompat.Builder(this, CHANNEL)
        .also {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, "Live no ar", NotificationManager.IMPORTANCE_LOW),
            )
        }
        .setSmallIcon(R.drawable.ic_live)
        .setColor(0xFFF4D31F.toInt())
        .setContentTitle("Sua tela está ao vivo")
        .setContentText("Quem está na sala vê tudo o que aparece aqui.")
        .setOngoing(true)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        .setContentIntent(
            PendingIntent.getActivity(
                this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
            ),
        )
        .addAction(
            0, "Parar",
            PendingIntent.getService(
                this, 1, Intent(this, ShareService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE,
            ),
        )
        .build()

    companion object {
        private const val CHANNEL = "live"
        private const val NOTIFICATION_ID = 1
        private const val ACTION_STOP = "parar"
        private const val EXTRA_AUDIO = "som"

        private var onReady: ((Throwable?) -> Unit)? = null
        var onStopRequested: (() -> Unit)? = null

        fun start(context: Context, audio: Boolean, ready: (Throwable?) -> Unit) {
            onReady = ready
            context.startForegroundService(
                Intent(context, ShareService::class.java).putExtra(EXTRA_AUDIO, audio),
            )
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, ShareService::class.java))
        }
    }
}
