package com.telinha.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.hardware.display.DisplayManager
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.DisplayMetrics
import android.view.Display
import android.view.View
import android.view.ViewGroup
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.PeerConnectionFactory

/** Abre a versão web do Telinha e oferece a ela a captura da tela, que o navegador não tem. */
class MainActivity : ComponentActivity() {
    private lateinit var web: RoomWebView
    private lateinit var root: FrameLayout
    private val main = Handler(Looper.getMainLooper())
    private var page: JavaScriptReplyProxy? = null
    private var engine: ShareEngine? = null
    private var starting: Pair<ShareOptions, Reply>? = null
    private var permissionResult: (() -> Unit)? = null
    private var fullscreen: Pair<View, WebChromeClient.CustomViewCallback>? = null

    private val askPermissions =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            permissionResult?.also { permissionResult = null }?.invoke()
        }
    private val askProjection =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val (options, reply) = starting ?: return@registerForActivityResult
            starting = null
            val data = result.data
            if (result.resultCode != Activity.RESULT_OK || data == null) {
                reply(Result.failure(IllegalStateException(CANCELLED)))
            } else {
                begin(options, result.resultCode, data, reply)
            }
        }

    private val projections get() = getSystemService(MediaProjectionManager::class.java)
    // Do aplicativo, e não da tela: em segundo plano, a tela continua vendo as medidas de antes do giro.
    private val displays get() = applicationContext.getSystemService(DisplayManager::class.java)
    private val rotation = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(id: Int) = Unit
        override fun onDisplayRemoved(id: Int) = Unit
        override fun onDisplayChanged(id: Int) {
            if (id == Display.DEFAULT_DISPLAY) followScreen()
        }
    }

    /** Quem compartilha um aplicativo só segue as medidas dele, e não as do celular. */
    private var singleApp = false

    private fun followScreen() {
        if (!singleApp) screenSize().let { engine?.resize(it.width, it.height) }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(applicationContext).createInitializationOptions(),
        )
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        web = RoomWebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            webViewClient = Pages()
            webChromeClient = Chrome()
        }
        root = FrameLayout(this).apply { addView(web, MATCH, MATCH) }
        setContentView(root)
        // A página não conhece as barras do sistema: o espaço delas fica do lado de fora.
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime(),
            )
            if (fullscreen == null) view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            else view.setPadding(0, 0, 0, 0)
            WindowInsetsCompat.CONSUMED
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            // Só a página do Telinha enxerga a ponte; nenhum outro endereço pode pedir a tela.
            WebViewCompat.addWebMessageListener(web, "TelinhaAndroid", setOf(BuildConfig.WEB_URL)) {
                    _, message, _, isMainFrame, proxy ->
                if (!isMainFrame) return@addWebMessageListener
                page = proxy
                message.data?.let { receive(JSONObject(it), proxy) }
            }
        }

        onBackPressedDispatcher.addCallback(this) {
            // Voltar não derruba a sala: a tela cheia fecha, e o resto vai para segundo plano.
            if (fullscreen != null) leaveFullscreen() else moveTaskToBack(true)
        }
        displays.registerDisplayListener(rotation, main)
        ShareService.onStopRequested = { end("Você parou a live pelo aviso do Android.") }
        web.loadUrl(inviteCode(intent)?.let { "${BuildConfig.WEB_URL}/j/$it" } ?: BuildConfig.WEB_URL)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val link = intent.data?.takeIf { it.scheme == "telinha" } ?: return
        // A sala atual segue de pé: é a página que pergunta se a pessoa quer trocar.
        if (page != null) send("telinha-open-url", JSONArray().put(link.toString()))
        else inviteCode(intent)?.let { web.loadUrl("${BuildConfig.WEB_URL}/j/$it") }
    }

    override fun onDestroy() {
        displays.unregisterDisplayListener(rotation)
        ShareService.onStopRequested = null
        stopShare()
        web.destroy()
        super.onDestroy()
    }

    private fun inviteCode(intent: Intent?): String? = intent?.data
        ?.takeIf { it.scheme == "telinha" && it.host == "join" }
        ?.lastPathSegment
        ?.takeIf { it.matches(Regex("[A-Za-z0-9]{6}")) }

    // ---------- Ponte com a página ----------

    private fun receive(message: JSONObject, proxy: JavaScriptReplyProxy) {
        val id = message.getInt("id")
        val args = message.optJSONObject("args") ?: JSONObject()
        val reply: Reply = { result ->
            val answer = JSONObject().put("id", id)
            result.fold(
                { answer.put("value", it ?: JSONObject.NULL) },
                { answer.put("error", it.message ?: "Falha no compartilhamento") },
            )
            main.post { runCatching { proxy.postMessage(answer.toString()) } }
        }
        runCatching { run(message.getString("command"), args, reply) }
            .onFailure { reply(Result.failure(it)) }
    }

    private fun run(command: String, args: JSONObject, reply: Reply) {
        if (command == "native_share_start") {
            return startShare(
                ShareOptions(
                    maxHeight = args.getInt("maxHeight"),
                    fps = args.getInt("fps"),
                    maxMbps = args.getInt("maxMbps"),
                    includeAudio = args.getBoolean("includeAudio"),
                    relayCapKbps = args.optInt("relayCapKbps").takeIf { it > 0 },
                ),
                reply,
            )
        }
        if (command == "native_share_stop") {
            stopShare()
            return reply(Result.success(null))
        }
        val live = engine ?: return reply(Result.failure(IllegalStateException("Nenhuma live no ar")))
        when (command) {
            "native_share_offer" ->
                live.offer(args.getString("peerId"), args.getJSONArray("iceServers"), args.getBoolean("relayOnly"), reply)
            "native_share_answer" -> live.answer(args.getString("peerId"), args.getString("sdp"), reply)
            "native_share_ice" -> live.addIce(
                args.getString("peerId"),
                args.getString("candidate"),
                if (args.isNull("sdpMid")) null else args.getString("sdpMid"),
                args.optInt("sdpMlineIndex"),
                reply,
            )
            "native_share_viewer_stop" -> {
                live.stopViewer(args.getString("peerId"))
                reply(Result.success(null))
            }
            "native_share_stats" -> live.stats(reply)
            else -> reply(Result.failure(IllegalArgumentException("Comando desconhecido: $command")))
        }
    }

    private fun send(event: String, payload: Any) {
        val message = JSONObject().put("event", event).put("payload", payload).toString()
        main.post { runCatching { page?.postMessage(message) } }
    }

    // ---------- Live ----------

    private fun startShare(options: ShareOptions, reply: Reply) {
        if (starting != null) return reply(Result.failure(IllegalStateException("A permissão já está sendo pedida")))
        stopShare()
        starting = options to reply
        val wanted = buildList {
            if (options.includeAudio && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) add(Manifest.permission.POST_NOTIFICATIONS)
        }
        withPermissions(wanted) { askProjection.launch(projections.createScreenCaptureIntent()) }
    }

    private fun begin(options: ShareOptions, resultCode: Int, data: Intent, reply: Reply) {
        // Sem a permissão de microfone a live sai muda, e a página avisa.
        val audio = options.includeAudio && granted(Manifest.permission.RECORD_AUDIO)
        ShareService.start(this, audio) { failure ->
            if (failure != null) return@start reply(Result.failure(failure))
            runCatching {
                val projection = projections.getMediaProjection(resultCode, data)
                    ?: error("O Android não liberou a captura")
                projection.registerCallback(object : MediaProjection.Callback() {
                    override fun onStop() {
                        if (engine != null) end("O Android encerrou o compartilhamento da tela.")
                    }

                    override fun onCapturedContentResize(width: Int, height: Int) {
                        val screen = screenSize()
                        // No giro, o Android também avisa por aqui, às vezes com as medidas antigas.
                        singleApp = setOf(width, height) != setOf(screen.width, screen.height)
                        if (singleApp) engine?.resize(width, height) else followScreen()
                    }
                }, main)
                val live = ShareEngine(applicationContext, projection, options.copy(includeAudio = audio), ::send)
                engine = live
                singleApp = false
                web.keepVisible = true
                val size = screenSize()
                val info = live.start(size.width, size.height)
                if (options.includeAudio && !audio) {
                    send("native-share-audio-error", JSONObject().put("message", "Permissão de microfone negada"))
                }
                info
            }.onFailure { stopShare() }.let(reply)
        }
    }

    private fun end(message: String) {
        if (engine == null) return
        stopShare()
        send("native-share-ended", JSONObject().put("reason", "error").put("message", message))
    }

    private fun stopShare() {
        val live = engine
        engine = null
        web.keepVisible = false
        live?.stop()
        ShareService.stop(this)
    }

    @Suppress("DEPRECATION")
    private fun screenSize(): CaptureSize {
        val metrics = DisplayMetrics()
        displays.getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(metrics)
        return CaptureSize(metrics.widthPixels, metrics.heightPixels)
    }

    private fun granted(permission: String) =
        checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    private fun withPermissions(wanted: List<String>, next: () -> Unit) {
        val missing = wanted.filterNot(::granted)
        if (missing.isEmpty()) return next()
        permissionResult = next
        askPermissions.launch(missing.toTypedArray())
    }

    // ---------- Página ----------

    private inner class Pages : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (request.url.toString().startsWith("${BuildConfig.WEB_URL}/")) return false
            try {
                startActivity(Intent(Intent.ACTION_VIEW, request.url).addCategory(Intent.CATEGORY_BROWSABLE))
            } catch (_: ActivityNotFoundException) {
                // Sem aplicativo para abrir o endereço: nada a fazer.
            }
            return true
        }

        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
            page = null
            // A página recarregou: a live que ela controlava não tem mais dono.
            stopShare()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) view.loadDataWithBaseURL(null, OFFLINE_PAGE, "text/html", "utf-8", null)
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            val wanted = request.resources.mapNotNull {
                when (it) {
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO
                    else -> null
                }
            }
            if (wanted.isEmpty() || !request.origin.toString().startsWith(BuildConfig.WEB_URL)) return request.deny()
            withPermissions(wanted) { if (wanted.all(::granted)) request.grant(request.resources) else request.deny() }
        }

        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            fullscreen = view to callback
            root.addView(view, MATCH, MATCH)
            web.visibility = View.INVISIBLE
            bars().hide(WindowInsetsCompat.Type.systemBars())
            ViewCompat.requestApplyInsets(root)
        }

        override fun onHideCustomView() = leaveFullscreen()
    }

    private fun leaveFullscreen() {
        val (view, callback) = fullscreen ?: return
        fullscreen = null
        root.removeView(view)
        web.visibility = View.VISIBLE
        bars().show(WindowInsetsCompat.Type.systemBars())
        ViewCompat.requestApplyInsets(root)
        callback.onCustomViewHidden()
    }

    private fun bars() = WindowCompat.getInsetsController(window, root).apply {
        systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    }

    private companion object {
        const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
        const val CANCELLED = "captura-cancelada"
        val OFFLINE_PAGE = """
            <meta name="viewport" content="width=device-width">
            <body style="margin:0;min-height:100vh;display:grid;place-content:center;gap:20px;padding:24px;background:#18181B;color:#FAFAFA;font:18px sans-serif;text-align:center">
            <b style="font-size:24px">Sem conexão com o Telinha</b>
            <span>Confira a internet do celular e tente de novo.</span>
            <a href="${BuildConfig.WEB_URL}/" style="padding:16px;border-radius:99px;background:#F4D31F;color:#18181B;font-weight:bold;text-decoration:none">Tentar de novo</a>
        """.trimIndent()
    }
}

/**
 * Com a live no ar, a pessoa sai do Telinha para mostrar outro aplicativo. A página não pode achar
 * que foi escondida: é ela que cuida da conexão com a sala.
 */
class RoomWebView(context: Context) : WebView(context) {
    var keepVisible = false

    override fun onWindowVisibilityChanged(visibility: Int) {
        super.onWindowVisibilityChanged(if (keepVisible) View.VISIBLE else visibility)
    }
}
