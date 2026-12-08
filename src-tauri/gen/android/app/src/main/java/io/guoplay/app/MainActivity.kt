package io.guoplay.app

import android.content.ComponentCallbacks2
import android.content.Context
import android.content.pm.ActivityInfo
import android.content.pm.ApplicationInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import kotlin.math.ceil
import kotlin.math.roundToInt
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

class MainActivity : TauriActivity() {
  companion object {
    @Volatile private var lastRenderCrashMs: Long = 0L
    @Volatile private var renderCrashCount: Int = 0
  }
  private var currentWebView: WebView? = null
  private var hasInsets = false
  private var lastTopDp = 0
  private var lastBottomDp = 0
  private var lastLeftDp = 0
  private var lastRightDp = 0
  private var connectivityManager: ConnectivityManager? = null
  private var networkCallback: ConnectivityManager.NetworkCallback? = null
  private var lastNetworkHandle: Long? = null
  private var lostSinceLastAvailable: Boolean = false
  private var media3Controller: Media3PlayerController? = null
  private val insetTargets = mutableListOf<View>()
  private var displayManager: DisplayManager? = null
  private var displayListener: DisplayManager.DisplayListener? = null
  private var gestureExclusionEnabled = false
  private var gestureExclusionLayoutListener: View.OnLayoutChangeListener? = null
  private val delayedSyncRunnable = Runnable { syncInsetsToWeb() }
  private val requestInsetsRunnable = Runnable {
    if (isFinishing || isDestroyed) return@Runnable
    ViewCompat.requestApplyInsets(window.decorView)
    findViewById<View>(android.R.id.content)?.let { ViewCompat.requestApplyInsets(it) }
    currentWebView?.let { ViewCompat.requestApplyInsets(it) }
  }

  private external fun nativeRefreshNetwork()
  private external fun nativeTrimMediaCache()
  private external fun nativeMediaProxyPort(): Int

  private fun safeMediaProxyPort(): Int {
    return try {
      nativeMediaProxyPort()
    } catch (_: UnsatisfiedLinkError) {
      0
    }
  }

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
    val isDevHost = host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "[::1]"
    return isDebug && scheme == "http" && uri.port == 1420 && isDevHost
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

    // 系统音频焦点交由 Chromium WebView 原生管理，此处保留兼容性空存根以避免与内部 AudioFocusDelegate 竞态停播
    @JavascriptInterface
    fun setPlaybackActive(@Suppress("UNUSED_PARAMETER") playing: Boolean) {
    }

    @JavascriptInterface
    fun setGestureExclusion(enabled: Boolean) {
      webView.post {
        if (!isTrustedAppOrigin(webView.url)) return@post
        gestureExclusionEnabled = enabled
        updateGestureExclusionRects(webView)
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
    try {
      cm.registerDefaultNetworkCallback(cb)
      networkCallback = cb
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

  private fun isMultiWindowCompat(): Boolean {
    return Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInMultiWindowMode
  }

  private fun attachInsetsListener(target: View?) {
    target ?: return
    if (!insetTargets.contains(target)) {
      insetTargets.add(target)
    }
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
      val inMultiWindow = isMultiWindowCompat()

      if (rawTopPx > 0) {
        lastTopDp = ceil(rawTopPx / density).toInt()
      } else if (inMultiWindow || (!statusVisible && !isPortrait)) {
        lastTopDp = 0
      } else if (lastTopDp == 0) {
        lastTopDp = fallbackStatusBarTopDp()
      }

      val bottomPx = maxOf(navBarInsets.bottom, cutout?.safeInsetBottom ?: 0)
      val leftPx = maxOf(topBarInsets.left, navBarInsets.left, cutout?.safeInsetLeft ?: 0)
      val rightPx = maxOf(topBarInsets.right, navBarInsets.right, cutout?.safeInsetRight ?: 0)
      lastBottomDp = ceil(bottomPx / density).toInt()
      lastLeftDp = ceil(leftPx / density).toInt()
      lastRightDp = ceil(rightPx / density).toInt()
      hasInsets = true
      syncInsetsToWeb()
      insets
    }
  }

  private fun applyWindowCutoutAndColorMode() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
      window.isStatusBarContrastEnforced = false
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      window.colorMode = ActivityInfo.COLOR_MODE_HDR
    }
    val lp = window.attributes
    val desiredCutoutMode = when {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.R ->
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ->
        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      else -> lp.layoutInDisplayCutoutMode
    }
    if (lp.layoutInDisplayCutoutMode != desiredCutoutMode) {
      lp.layoutInDisplayCutoutMode = desiredCutoutMode
      window.attributes = lp
    }
  }

  private fun applyPreferredMaxRefreshRate() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
    val disp = display ?: return
    val currentMode = disp.mode ?: return
    val maxMode = disp.supportedModes
      .filter {
        it.physicalWidth == currentMode.physicalWidth &&
          it.physicalHeight == currentMode.physicalHeight
      }
      .maxByOrNull { it.refreshRate }
      ?: return
    val lp = window.attributes
    if (lp.preferredDisplayModeId != maxMode.modeId) {
      lp.preferredDisplayModeId = maxMode.modeId
      window.attributes = lp
    }
  }

  private fun registerDisplayListener() {
    val dm = getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager ?: return
    displayManager = dm
    val listener = object : DisplayManager.DisplayListener {
      override fun onDisplayAdded(displayId: Int) = Unit
      override fun onDisplayRemoved(displayId: Int) = Unit
      override fun onDisplayChanged(displayId: Int) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && display?.displayId == displayId) {
          applyPreferredMaxRefreshRate()
          requestAllInsets()
        }
      }
    }
    dm.registerDisplayListener(listener, null)
    displayListener = listener
  }

  private fun updateGestureExclusionRects(view: View) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
    if (!gestureExclusionEnabled || view.width <= 0 || view.height <= 0) {
      ViewCompat.setSystemGestureExclusionRects(view, emptyList())
      return
    }
    val density = view.resources.displayMetrics.density.coerceAtLeast(1f)
    val bandHeightPx = (120f * density).roundToInt().coerceAtMost(view.height)
    val rect = Rect(0, view.height - bandHeightPx, view.width, view.height)
    ViewCompat.setSystemGestureExclusionRects(view, listOf(rect))
  }

  private fun requestAllInsets() {
    window.decorView.removeCallbacks(requestInsetsRunnable)
    window.decorView.post(requestInsetsRunnable)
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
      if (!isTrustedAppOrigin(curUrl)) return@post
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
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
    )
    super.onCreate(savedInstanceState)
    applyWindowCutoutAndColorMode()
    registerNetworkChangeCallback()
    registerDisplayListener()
    applyPreferredMaxRefreshRate()

    // 监听屏幕挖孔与导航栏 Insets 并注入 CSS 变量 --sat / --sab / --sal / --sar
    attachInsetsListener(window.decorView)
    requestAllInsets()
  }

  override fun onPause() {
    super.onPause()
    media3Controller?.onHostPause()
  }

  override fun onStop() {
    super.onStop()
    media3Controller?.onHostStop()
  }

  override fun onPictureInPictureModeChanged(
    isInPictureInPictureMode: Boolean,
    newConfig: Configuration,
  ) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
    }
    media3Controller?.onPipModeChanged(isInPictureInPictureMode)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    applyWindowCutoutAndColorMode()
    applyPreferredMaxRefreshRate()
    media3Controller?.onHostConfigurationChanged()
    requestAllInsets()
    currentWebView?.let { updateGestureExclusionRects(it) }
  }

  override fun onResume() {
    super.onResume()
    media3Controller?.onHostResume()
    syncInsetsToWeb()
    requestAllInsets()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    currentWebView = webView
    webView.setBackgroundColor(Color.TRANSPARENT)
    val media3 = media3Controller ?: Media3PlayerController(this, ::isTrustedAppOrigin, ::safeMediaProxyPort).also {
      media3Controller = it
    }
    media3.attachWebView(webView)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, true)
    }
    val exclusionListener = View.OnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
      updateGestureExclusionRects(v)
    }
    gestureExclusionLayoutListener = exclusionListener
    webView.addOnLayoutChangeListener(exclusionListener)
    val delegate: WebViewClient? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      webView.webViewClient
    } else if (WebViewFeature.isFeatureSupported(WebViewFeature.GET_WEB_VIEW_CLIENT)) {
      WebViewCompat.getWebViewClient(webView)
    } else {
      null
    }
    if (delegate != null) {
      webView.webViewClient = object : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
          delegate.shouldInterceptRequest(view, request)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
          delegate.shouldOverrideUrlLoading(view, request)

        override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
          delegate.onPageStarted(view, url, favicon)
        }

        override fun onPageFinished(view: WebView, url: String) {
          delegate.onPageFinished(view, url)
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
          if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return false
          }
          if (delegate.onRenderProcessGone(view, detail)) {
            return true
          }
          Log.e(
            "GuoPlay",
            "WebView render process gone (didCrash=${detail.didCrash()}, priority=${detail.rendererPriorityAtExit()}), recreating activity",
          )
          safeTrimMediaCache()
          runOnUiThread {
            if (currentWebView === view) {
              currentWebView = null
            }
            try {
              (view.parent as? ViewGroup)?.removeView(view)
              view.destroy()
            } catch (_: Throwable) {
            }
            val now = SystemClock.elapsedRealtime()
            if (now - lastRenderCrashMs > 15_000L) {
              renderCrashCount = 0
            }
            lastRenderCrashMs = now
            renderCrashCount += 1
            if (renderCrashCount > 2) {
              Log.e("GuoPlay", "WebView render process crashed repeatedly; stopping auto-recreate")
              return@runOnUiThread
            }
            if (!isFinishing && !isDestroyed) {
              recreate()
            }
          }
          return true
        }
      }
    }
    syncInsetsToWeb()
    requestAllInsets()
    webView.postDelayed(delayedSyncRunnable, 250)
    webView.postDelayed(delayedSyncRunnable, 800)

    webView.addJavascriptInterface(AndroidPlaybackBridge(webView), "__GUOPLAY_ANDROID__")
    media3Controller?.let {
      webView.addJavascriptInterface(it.jsBridge, "__GUOPLAY_MEDIA3__")
    }
    // 媒体渲染配置（应用级已开启 hardwareAccelerated，避免多余离屏 LAYER_TYPE_HARDWARE 纹理拷贝）
    webView.settings.apply {
      mediaPlaybackRequiresUserGesture = false
      domStorageEnabled = true
      useWideViewPort = true
      loadWithOverviewMode = true
      allowFileAccess = false
      allowContentAccess = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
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
    window.decorView.removeCallbacks(requestInsetsRunnable)
    currentWebView?.removeCallbacks(delayedSyncRunnable)
    gestureExclusionLayoutListener?.let { listener ->
      currentWebView?.removeOnLayoutChangeListener(listener)
    }
    gestureExclusionLayoutListener = null
    displayListener?.let { listener ->
      displayManager?.unregisterDisplayListener(listener)
    }
    displayListener = null
    displayManager = null
    for (target in insetTargets) {
      ViewCompat.setOnApplyWindowInsetsListener(target, null)
    }
    insetTargets.clear()
    media3Controller?.destroy()
    media3Controller = null
    currentWebView = null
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
