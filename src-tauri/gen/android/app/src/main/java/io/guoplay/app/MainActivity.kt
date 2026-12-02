package io.guoplay.app

import android.content.ComponentCallbacks2
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var currentWebView: WebView? = null
  private var lastTrustedUrl: String? = null
  private var hasInsets = false
  private var lastTopDp = 0
  private var lastBottomDp = 0
  private var lastLeftDp = 0
  private var lastRightDp = 0
  private var connectivityManager: ConnectivityManager? = null
  private var networkCallback: ConnectivityManager.NetworkCallback? = null
  private var lastNetworkHandle: Long? = null
  private var lostSinceLastAvailable: Boolean = false
  private var audioManager: AudioManager? = null
  private var audioFocusRequest: Any? = null
  private var hasAudioFocus: Boolean = false

  private external fun nativeRefreshNetwork()
  private external fun nativeTrimMediaCache()

  private fun safeRefreshNetwork() {
    try {
      nativeRefreshNetwork()
    } catch (_: UnsatisfiedLinkError) {
    }
  }

  private fun safeTrimMediaCache() {
    try {
      nativeTrimMediaCache()
    } catch (_: UnsatisfiedLinkError) {
    }
  }

  private fun isTrustedAppOrigin(rawUrl: String?): Boolean {
    val raw = rawUrl?.trim() ?: return false
    if (raw.isEmpty()) return false
    val uri = try {
      Uri.parse(raw)
    } catch (_: RuntimeException) {
      return false
    }
    val scheme = uri.scheme?.lowercase() ?: return false
    val host = uri.host?.lowercase() ?: return false
    if (scheme == "tauri" && host == "localhost") return true
    if ((scheme == "http" || scheme == "https") && host == "tauri.localhost") return true
    val isDebug = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
    return isDebug && scheme == "http" && uri.port == 1420
  }

  private val audioFocusListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
    when (focusChange) {
      AudioManager.AUDIOFOCUS_LOSS -> {
        abandonAudioFocusIfHeld()
        dispatchAudioFocusLost()
      }
      AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
        hasAudioFocus = false
        dispatchAudioFocusLost()
      }
    }
  }

  private fun dispatchAudioFocusLost() {
    currentWebView?.post {
      val wv = currentWebView ?: return@post
      if (isTrustedAppOrigin(wv.url)) {
        wv.evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('guoplay:audio-focus-lost'));",
          null
        )
      }
    }
  }

  private fun requestAudioFocusIfNeeded() {
    val am = audioManager
      ?: (getSystemService(Context.AUDIO_SERVICE) as? AudioManager)?.also { audioManager = it }
      ?: return
    if (hasAudioFocus) return
    val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val attrs = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
        .build()
      val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
        .setAudioAttributes(attrs)
        .setOnAudioFocusChangeListener(audioFocusListener)
        .build()
      audioFocusRequest = req
      am.requestAudioFocus(req) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    } else {
      @Suppress("DEPRECATION")
      am.requestAudioFocus(
        audioFocusListener,
        AudioManager.STREAM_MUSIC,
        AudioManager.AUDIOFOCUS_GAIN
      ) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    }
    hasAudioFocus = granted
  }

  private fun abandonAudioFocusIfHeld() {
    val am = audioManager ?: return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      (audioFocusRequest as? AudioFocusRequest)?.let {
        try {
          am.abandonAudioFocusRequest(it)
        } catch (_: RuntimeException) {
        }
      }
      audioFocusRequest = null
    } else {
      @Suppress("DEPRECATION")
      try {
        am.abandonAudioFocus(audioFocusListener)
      } catch (_: RuntimeException) {
      }
    }
    hasAudioFocus = false
  }

  private inner class AndroidPlaybackBridge(private val webView: WebView) {
    @JavascriptInterface
    fun setKeepScreenOn(keep: Boolean) {
      webView.post {
        if (!isTrustedAppOrigin(webView.url)) return@post
        if (keep) {
          window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
          window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
      }
    }

    @JavascriptInterface
    fun setPlaybackActive(playing: Boolean) {
      webView.post {
        if (!isTrustedAppOrigin(webView.url)) return@post
        if (playing) {
          requestAudioFocusIfNeeded()
        } else {
          abandonAudioFocusIfHeld()
        }
      }
    }
  }

  private fun registerNetworkChangeCallback() {
    val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
    connectivityManager = cm
    val cb = object : ConnectivityManager.NetworkCallback() {
      override fun onAvailable(network: Network) {
        val handle = network.networkHandle
        val prev = lastNetworkHandle
        val shouldRefresh = prev != null && (prev != handle || lostSinceLastAvailable)
        lastNetworkHandle = handle
        lostSinceLastAvailable = false
        if (shouldRefresh) {
          safeRefreshNetwork()
        }
      }

      override fun onLost(network: Network) {
        if (lastNetworkHandle == network.networkHandle) {
          lostSinceLastAvailable = true
        }
      }
    }
    networkCallback = cb
    try {
      cm.registerDefaultNetworkCallback(cb)
    } catch (_: SecurityException) {
    } catch (_: RuntimeException) {
    }
  }

  private fun fallbackStatusBarTopDp(): Int {
    val resId = resources.getIdentifier("status_bar_height", "dimen", "android")
    if (resId <= 0) return 0
    val px = resources.getDimensionPixelSize(resId)
    val density = resources.displayMetrics.density.coerceAtLeast(1f)
    return (px / density).toInt().coerceAtLeast(0)
  }

  private fun effectiveTopDp(): Int {
    if (lastTopDp > 0) return lastTopDp
    return if (resources.configuration.orientation == Configuration.ORIENTATION_PORTRAIT) {
      fallbackStatusBarTopDp()
    } else {
      0
    }
  }

  private fun attachInsetsListener(target: View?) {
    target ?: return
    ViewCompat.setOnApplyWindowInsetsListener(target) { _, insets ->
      val statusBarInsets = insets.getInsets(WindowInsetsCompat.Type.statusBars())
      val cutout = insets.displayCutout
      val topBarInsets = insets.getInsets(
        WindowInsetsCompat.Type.statusBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val navBarInsets = insets.getInsets(WindowInsetsCompat.Type.navigationBars())
      val density = resources.displayMetrics.density.coerceAtLeast(1f)
      val rawTopPx = maxOf(statusBarInsets.top, topBarInsets.top, cutout?.safeInsetTop ?: 0)
      val isPortrait = resources.configuration.orientation == Configuration.ORIENTATION_PORTRAIT
      val statusVisible = insets.isVisible(WindowInsetsCompat.Type.statusBars())

      if (rawTopPx > 0) {
        lastTopDp = (rawTopPx / density).toInt()
      } else if (!statusVisible && !isPortrait) {
        lastTopDp = 0
      } else if (lastTopDp == 0) {
        lastTopDp = fallbackStatusBarTopDp()
      }

      val bottomPx = maxOf(navBarInsets.bottom, cutout?.safeInsetBottom ?: 0)
      val leftPx = maxOf(topBarInsets.left, navBarInsets.left, cutout?.safeInsetLeft ?: 0)
      val rightPx = maxOf(topBarInsets.right, navBarInsets.right, cutout?.safeInsetRight ?: 0)
      lastBottomDp = (bottomPx / density).toInt()
      lastLeftDp = (leftPx / density).toInt()
      lastRightDp = (rightPx / density).toInt()
      hasInsets = true
      syncInsetsToWeb()
      insets
    }
  }

  private fun requestAllInsets() {
    window.decorView.post {
      ViewCompat.requestApplyInsets(window.decorView)
      findViewById<View>(android.R.id.content)?.let { ViewCompat.requestApplyInsets(it) }
      currentWebView?.let { ViewCompat.requestApplyInsets(it) }
    }
  }

  private fun syncInsetsToWeb() {
    val top = effectiveTopDp()
    val bottom = lastBottomDp
    val left = lastLeftDp
    val right = lastRightDp
    if (!hasInsets && top == 0 && bottom == 0 && left == 0 && right == 0) return
    currentWebView?.post {
      val wv = currentWebView ?: return@post
      val curUrl = wv.url
      if (!curUrl.isNullOrBlank() && !isTrustedAppOrigin(curUrl)) return@post
      wv.evaluateJavascript(
        "document.documentElement.style.setProperty('--sat', '${top}px');" +
        "document.documentElement.style.setProperty('--sab', '${bottom}px');" +
        "document.documentElement.style.setProperty('--sal', '${left}px');" +
        "document.documentElement.style.setProperty('--sar', '${right}px');",
        null
      )
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    registerNetworkChangeCallback()

    // 请求设备最高支持的刷新率（支持 120Hz 高刷屏）
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val disp = display
      val modes = disp?.supportedModes
      val maxMode = modes?.maxByOrNull { it.refreshRate }
      maxMode?.let {
        val lp = window.attributes
        lp.preferredDisplayModeId = it.modeId
        window.attributes = lp
      }
    }

    // 监听屏幕挖孔与导航栏 Insets 并注入 CSS 变量 --sat / --sab / --sal / --sar
    attachInsetsListener(window.decorView)
    attachInsetsListener(findViewById(android.R.id.content))
    requestAllInsets()
  }

  override fun onResume() {
    super.onResume()
    syncInsetsToWeb()
    requestAllInsets()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    currentWebView = webView
    attachInsetsListener(webView)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val delegate = webView.webViewClient
      webView.webViewClient = object : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
          delegate.shouldInterceptRequest(view, request)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
          delegate.shouldOverrideUrlLoading(view, request)

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
          delegate.onPageStarted(view, url, favicon)
          if (isTrustedAppOrigin(url)) {
            lastTrustedUrl = url
          }
        }

        override fun onPageFinished(view: WebView, url: String) {
          delegate.onPageFinished(view, url)
          if (isTrustedAppOrigin(url)) {
            lastTrustedUrl = url
          }
          syncInsetsToWeb()
          requestAllInsets()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
          delegate.onReceivedError(view, request, error)
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse) {
          delegate.onReceivedHttpError(view, request, errorResponse)
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
          delegate.onReceivedSslError(view, handler, error)
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
          delegate.doUpdateVisitedHistory(view, url, isReload)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
          if (delegate.onRenderProcessGone(view, detail)) {
            return true
          }
          Log.e("GuoPlay", "WebView render process gone (didCrash=${detail.didCrash()}), recovering")
          safeTrimMediaCache()
          val targetUrl = view.url?.takeIf { isTrustedAppOrigin(it) }
            ?: lastTrustedUrl
            ?: "https://tauri.localhost/"
          view.post {
            try {
              view.stopLoading()
              view.loadUrl(targetUrl)
            } catch (_: RuntimeException) {
              recreate()
            }
          }
          return true
        }
      }
    }
    syncInsetsToWeb()
    requestAllInsets()
    webView.postDelayed({ syncInsetsToWeb() }, 250)
    webView.postDelayed({ syncInsetsToWeb() }, 800)

    webView.addJavascriptInterface(AndroidPlaybackBridge(webView), "__GUOPLAY_ANDROID__")
    // 媒体渲染配置（应用级已开启 hardwareAccelerated，避免多余离屏 LAYER_TYPE_HARDWARE 纹理拷贝）
    webView.settings.apply {
      mediaPlaybackRequiresUserGesture = false
      domStorageEnabled = true
      useWideViewPort = true
      loadWithOverviewMode = true
    }
    webView.overScrollMode = View.OVER_SCROLL_IF_CONTENT_SCROLLS
  }

  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    // TRIM_MEMORY_UI_HIDDEN (20) 普通切后台/亮灭屏保留 WebView HTTP 缓存与 Rust 媒体缓存，避免回退时海报重抓闪黑；
    // 仅在系统内存真正吃紧或深度后台回收时同步清理。
    @Suppress("DEPRECATION")
    val severeMemoryPressure =
      level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW ||
        level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL ||
        level >= ComponentCallbacks2.TRIM_MEMORY_COMPLETE
    if (severeMemoryPressure) {
      currentWebView?.clearCache(false)
      safeTrimMediaCache()
    }
  }

  override fun onLowMemory() {
    super.onLowMemory()
    currentWebView?.clearCache(false)
    safeTrimMediaCache()
  }

  override fun onDestroy() {
    abandonAudioFocusIfHeld()
    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    val cm = connectivityManager
    val cb = networkCallback
    if (cm != null && cb != null) {
      try {
        cm.unregisterNetworkCallback(cb)
      } catch (_: IllegalArgumentException) {
      }
    }
    networkCallback = null
    connectivityManager = null
    super.onDestroy()
  }
}
