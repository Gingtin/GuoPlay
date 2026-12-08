package io.guoplay.app

import android.app.Activity
import android.app.PictureInPictureParams
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Rational
import android.view.Gravity
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.AspectRatioFrameLayout
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt
import kotlin.math.roundToLong

@OptIn(UnstableApi::class)
class Media3PlayerController(
  private val activity: Activity,
  private val isTrustedOrigin: (String?) -> Boolean,
  private val mediaProxyPortProvider: () -> Int,
) {
  private val mainHandler = Handler(Looper.getMainLooper())

  private val container: FrameLayout = FrameLayout(activity).apply {
    setBackgroundColor(Color.BLACK)
    visibility = View.GONE
    isClickable = false
    isFocusable = false
  }

  private val aspectFrame: AspectRatioFrameLayout = AspectRatioFrameLayout(activity).apply {
    resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
  }

  private val textureView: TextureView = TextureView(activity)

  private var webView: WebView? = null
  private var player: ExoPlayer? = null
  private var isBoundToParent = false
  private var inPipMode = false
  private var destroyed = false
  private var attachStateListener: View.OnAttachStateChangeListener? = null
  private var webViewLayoutListener: View.OnLayoutChangeListener? = null
  private var audioFocusActive: Boolean? = null
  private val playerAudioAttrs: AudioAttributes = AudioAttributes.Builder()
    .setUsage(C.USAGE_MEDIA)
    .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
    .build()

  private var lastBoundsLeftDp = 0f
  private var lastBoundsTopDp = 0f
  private var lastBoundsWidthDp = 0f
  private var lastBoundsHeightDp = 0f
  private var lastBoundsVisible = false

  private var pendingMuted = true
  private var pendingVolume = 1f
  private var pendingRate = 1f
  private var pendingAutoPlay = false
  private var currentFit = "contain"
  private var readyDispatchedForCurrentItem = false

  private var videoWidth = 0
  private var videoHeight = 0

  val jsBridge: Media3JsBridge = Media3JsBridge()

  init {
    aspectFrame.addView(
      textureView,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
        Gravity.CENTER,
      ),
    )
    container.addView(
      aspectFrame,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
        Gravity.CENTER,
      ),
    )
  }

  private val timeTicker = object : Runnable {
    override fun run() {
      val p = player ?: return
      emitTimeSnapshot(p)
      if (p.playbackState != Player.STATE_IDLE && p.playbackState != Player.STATE_ENDED) {
        mainHandler.postDelayed(this, TIME_POLL_INTERVAL_MS)
      }
    }
  }

  private val playerListener = object : Player.Listener {
    override fun onPlaybackStateChanged(playbackState: Int) {
      val p = player ?: return
      when (playbackState) {
        Player.STATE_BUFFERING -> {
          emitEvent("waiting")
          scheduleTicker()
        }
        Player.STATE_READY -> {
          if (!readyDispatchedForCurrentItem) {
            readyDispatchedForCurrentItem = true
            emitEvent("ready")
          }
          emitTimeSnapshot(p)
          if (p.isPlaying) {
            emitEvent("playing")
            scheduleTicker()
          } else if (!p.playWhenReady) {
            emitEvent("paused")
            stopTicker()
          }
        }
        Player.STATE_ENDED -> {
          stopTicker()
          emitTimeSnapshot(p)
          emitEvent("ended")
        }
        Player.STATE_IDLE -> {
          stopTicker()
        }
      }
    }

    override fun onIsPlayingChanged(isPlaying: Boolean) {
      val p = player ?: return
      if (isPlaying) {
        emitEvent("playing")
        scheduleTicker()
      } else if (p.playbackState == Player.STATE_READY) {
        emitTimeSnapshot(p)
        emitEvent("paused")
        stopTicker()
      }
    }

    override fun onVideoSizeChanged(videoSize: VideoSize) {
      if (videoSize.width <= 0 || videoSize.height <= 0) return
      videoWidth = videoSize.width
      videoHeight = videoSize.height
      val ratio = (videoSize.width * videoSize.pixelWidthHeightRatio) / videoSize.height.toFloat()
      if (ratio.isFinite() && ratio > 0f) {
        aspectFrame.setAspectRatio(ratio)
      }
      emitEvent(
        "size",
        JSONObject()
          .put("width", videoSize.width)
          .put("height", videoSize.height),
      )
    }

    override fun onPlayerError(error: PlaybackException) {
      stopTicker()
      val msg = error.localizedMessage?.takeIf { it.isNotBlank() }
        ?: "Media3 播放失败 (${error.errorCodeName})"
      emitEvent("error", JSONObject().put("message", msg))
    }
  }

  fun attachWebView(target: WebView) {
    attachStateListener?.let { prevListener ->
      webView?.removeOnAttachStateChangeListener(prevListener)
    }
    attachStateListener = null
    webViewLayoutListener?.let { prevLayoutListener ->
      webView?.removeOnLayoutChangeListener(prevLayoutListener)
    }
    webViewLayoutListener = null
    destroyed = false
    webView = target
    val layoutListener = View.OnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
      if (lastBoundsVisible && (left != oldLeft || top != oldTop || right != oldRight || bottom != oldBottom)) {
        applyContainerBounds()
      }
    }
    webViewLayoutListener = layoutListener
    target.addOnLayoutChangeListener(layoutListener)
    tryAttachContainerToWebViewParent(target)
    if (!isBoundToParent) {
      val listener = object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {
          tryAttachContainerToWebViewParent(target)
          target.removeOnAttachStateChangeListener(this)
          if (attachStateListener === this) {
            attachStateListener = null
          }
        }

        override fun onViewDetachedFromWindow(v: View) = Unit
      }
      attachStateListener = listener
      target.addOnAttachStateChangeListener(listener)
    }
  }

  private fun tryAttachContainerToWebViewParent(target: WebView) {
    if (isBoundToParent) return
    val parent = target.parent as? ViewGroup ?: return
    if (container.parent !== parent) {
      (container.parent as? ViewGroup)?.removeView(container)
      parent.addView(container, 0)
    }
    isBoundToParent = true
    applyContainerBounds()
  }

  fun onHostPause() {
    if (inPipMode || isInPipSystemMode()) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && activity.isInMultiWindowMode) return
    pauseForBackground()
  }

  fun onHostConfigurationChanged() {
    if (player != null) {
      applyContainerBounds()
    }
  }

  fun onHostStop() {
    if (inPipMode || isInPipSystemMode()) return
    pauseForBackground()
  }

  fun onHostResume() {
    if (inPipMode && !isInPipSystemMode()) {
      onPipModeChanged(false)
    } else if (player != null) {
      applyContainerBounds()
    }
  }

  fun onPipModeChanged(active: Boolean) {
    inPipMode = active
    webView?.visibility = if (active) View.INVISIBLE else View.VISIBLE
    applyContainerBounds()
    emitEvent("pip", JSONObject().put("active", active))
  }

  fun release() {
    mainHandler.removeCallbacks(timeTicker)
    readyDispatchedForCurrentItem = false
    videoWidth = 0
    videoHeight = 0
    lastBoundsVisible = false
    if (inPipMode && !isInPipSystemMode()) {
      inPipMode = false
    }
    webView?.visibility = View.VISIBLE
    container.visibility = View.GONE
    player?.let { p ->
      p.removeListener(playerListener)
      p.clearVideoTextureView(textureView)
      p.stop()
      p.clearMediaItems()
      p.release()
    }
    player = null
    audioFocusActive = null
  }

  fun destroy() {
    destroyed = true
    mainHandler.removeCallbacksAndMessages(null)
    attachStateListener?.let { listener ->
      webView?.removeOnAttachStateChangeListener(listener)
    }
    attachStateListener = null
    webViewLayoutListener?.let { listener ->
      webView?.removeOnLayoutChangeListener(listener)
    }
    webViewLayoutListener = null
    inPipMode = false
    release()
    (container.parent as? ViewGroup)?.removeView(container)
    isBoundToParent = false
    webView = null
  }

  private fun pauseForBackground() {
    val p = player ?: return
    if (p.isPlaying || p.playWhenReady) {
      p.pause()
      stopTicker()
      emitTimeSnapshot(p)
      emitEvent("paused")
    }
  }

  private fun isInPipSystemMode(): Boolean {
    return Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && activity.isInPictureInPictureMode
  }

  private fun ensurePlayer(): ExoPlayer {
    player?.let { return it }
    val renderersFactory = DefaultRenderersFactory(activity)
      .setEnableDecoderFallback(true)
    val trackSelector = DefaultTrackSelector(activity).apply {
      setParameters(
        buildUponParameters()
          .setAllowVideoMixedMimeTypeAdaptiveness(true)
          .setAllowVideoNonSeamlessAdaptiveness(true),
      )
    }
    val loadControl = DefaultLoadControl.Builder()
      .setBufferDurationsMs(
        8_000,
        20_000,
        800,
        1_500,
      )
      .build()
    val httpDataSourceFactory = DefaultHttpDataSource.Factory()
      .setConnectTimeoutMs(10_000)
      .setReadTimeoutMs(15_000)
      .setAllowCrossProtocolRedirects(false)
    val mediaSourceFactory = DefaultMediaSourceFactory(httpDataSourceFactory)
    val shouldHandleFocus = !pendingMuted
    audioFocusActive = shouldHandleFocus
    val created = ExoPlayer.Builder(activity, renderersFactory)
      .setTrackSelector(trackSelector)
      .setAudioAttributes(playerAudioAttrs, shouldHandleFocus)
      .setHandleAudioBecomingNoisy(true)
      .setWakeMode(C.WAKE_MODE_NETWORK)
      .setVideoChangeFrameRateStrategy(C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_ONLY_IF_SEAMLESS)
      .setLoadControl(loadControl)
      .setMediaSourceFactory(mediaSourceFactory)
      .build()
    created.addListener(playerListener)
    created.setVideoTextureView(textureView)
    applyAudioParams(created)
    created.setPlaybackSpeed(pendingRate)
    player = created
    return created
  }

  private fun applyAudioParams(p: ExoPlayer) {
    p.volume = if (pendingMuted) 0f else pendingVolume.coerceIn(0f, 1f)
    val shouldHandleFocus = !pendingMuted
    if (audioFocusActive != shouldHandleFocus) {
      audioFocusActive = shouldHandleFocus
      p.setAudioAttributes(playerAudioAttrs, shouldHandleFocus)
    }
  }

  private fun isAllowedMediaUrl(rawSrc: String): Uri? {
    val trimmed = rawSrc.trim()
    if (trimmed.isEmpty()) return null
    val uri = try {
      Uri.parse(trimmed)
    } catch (_: RuntimeException) {
      return null
    }
    val scheme = uri.scheme?.lowercase() ?: return null
    val host = uri.host?.lowercase() ?: return null
    val proxyPort = mediaProxyPortProvider()
    if (proxyPort in 1..65535 && scheme == "http" && host == "127.0.0.1" && uri.port == proxyPort) {
      val path = uri.path.orEmpty()
      if (path.endsWith("/hls") || path.endsWith("/seg")) {
        return uri
      }
    }
    return null
  }

  private fun buildMediaItem(uri: Uri): MediaItem {
    val builder = MediaItem.Builder().setUri(uri)
    val path = uri.path.orEmpty()
    if (path.endsWith("/hls") || path.endsWith(".m3u8", ignoreCase = true)) {
      builder.setMimeType(MimeTypes.APPLICATION_M3U8)
    }
    return builder.build()
  }

  private fun applyContainerBounds() {
    val target = webView
    if (target != null && !isBoundToParent) {
      tryAttachContainerToWebViewParent(target)
    }
    if (inPipMode || isInPipSystemMode()) {
      container.visibility = if (player != null) View.VISIBLE else View.GONE
      val lp = (container.layoutParams as? FrameLayout.LayoutParams)
        ?: FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        )
      lp.width = ViewGroup.LayoutParams.MATCH_PARENT
      lp.height = ViewGroup.LayoutParams.MATCH_PARENT
      lp.leftMargin = 0
      lp.topMargin = 0
      lp.gravity = Gravity.TOP or Gravity.START
      container.layoutParams = lp
      return
    }

    if (!lastBoundsVisible || lastBoundsWidthDp <= 0f || lastBoundsHeightDp <= 0f) {
      container.visibility = View.GONE
      return
    }

    val density = (target?.resources ?: activity.resources).displayMetrics.density.coerceAtLeast(1f)
    val originLeft = target?.left ?: 0
    val originTop = target?.top ?: 0
    val leftPx = originLeft + (lastBoundsLeftDp * density).roundToInt()
    val topPx = originTop + (lastBoundsTopDp * density).roundToInt()
    val widthPx = (lastBoundsWidthDp * density).roundToInt().coerceAtLeast(1)
    val heightPx = (lastBoundsHeightDp * density).roundToInt().coerceAtLeast(1)

    val lp = (container.layoutParams as? FrameLayout.LayoutParams)
      ?: FrameLayout.LayoutParams(widthPx, heightPx)
    lp.width = widthPx
    lp.height = heightPx
    lp.leftMargin = leftPx
    lp.topMargin = topPx
    lp.gravity = Gravity.TOP or Gravity.START
    container.layoutParams = lp
    container.visibility = View.VISIBLE
  }

  private fun scheduleTicker() {
    mainHandler.removeCallbacks(timeTicker)
    mainHandler.postDelayed(timeTicker, TIME_POLL_INTERVAL_MS)
  }

  private fun stopTicker() {
    mainHandler.removeCallbacks(timeTicker)
  }

  private fun emitTimeSnapshot(p: ExoPlayer) {
    val rawPos = p.currentPosition
    val rawDur = p.duration
    val rawBuf = p.bufferedPosition
    val currentTime = if (rawPos > 0L) rawPos / 1000.0 else 0.0
    val duration = if (rawDur != C.TIME_UNSET && rawDur > 0L) rawDur / 1000.0 else 0.0
    val buffered = if (rawBuf > 0L) rawBuf / 1000.0 else 0.0
    emitEvent(
      "time",
      JSONObject()
        .put("currentTime", currentTime)
        .put("duration", duration)
        .put("buffered", buffered),
    )
  }

  private fun emitEvent(type: String, payload: JSONObject = JSONObject()) {
    if (destroyed) return
    val target = webView ?: return
    val jsonStr = payload.toString()
    val js = "window.__guoplayMedia3Event?.(${JSONObject.quote(type)}, ${JSONObject.quote(jsonStr)});"
    runOnUi {
      val current = webView ?: return@runOnUi
      if (destroyed || current !== target) return@runOnUi
      if (isTrustedOrigin(current.url)) {
        current.evaluateJavascript(js, null)
      }
    }
  }

  private fun runOnUi(block: () -> Unit) {
    if (Looper.myLooper() == Looper.getMainLooper()) {
      block()
    } else {
      mainHandler.post(block)
    }
  }

  private fun runTrustedUi(block: () -> Unit) {
    if (destroyed) return
    mainHandler.post {
      if (destroyed || activity.isFinishing || activity.isDestroyed) return@post
      val target = webView ?: return@post
      if (!isTrustedOrigin(target.url)) return@post
      block()
    }
  }

  private fun enterPipOnUi(): Boolean {
    if (destroyed || activity.isFinishing || activity.isDestroyed) return false
    val target = webView ?: return false
    if (!isTrustedOrigin(target.url)) return false
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
    if (!activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) {
      return false
    }
    if (player == null) return false

    val builder = PictureInPictureParams.Builder()
    if (videoWidth > 0 && videoHeight > 0) {
      val rawRatio = videoWidth.toFloat() / videoHeight.toFloat()
      val clamped = rawRatio.coerceIn(MIN_PIP_RATIO, MAX_PIP_RATIO)
      builder.setAspectRatio(Rational((clamped * 1000f).roundToInt(), 1000))
    }
    if (container.visibility == View.VISIBLE && container.width > 0 && container.height > 0) {
      val rect = Rect()
      container.getGlobalVisibleRect(rect)
      if (!rect.isEmpty) {
        builder.setSourceRectHint(rect)
      }
    }
    return try {
      val entered = activity.enterPictureInPictureMode(builder.build())
      if (entered) {
        inPipMode = true
        target.visibility = View.INVISIBLE
        applyContainerBounds()
      }
      entered
    } catch (_: RuntimeException) {
      false
    } catch (_: IllegalStateException) {
      false
    }
  }

  inner class Media3JsBridge {
    @JavascriptInterface
    fun isAvailable(): Boolean = true

    @JavascriptInterface
    fun load(src: String, autoPlay: Boolean, muted: Boolean, volume: Float, rate: Float) {
      runTrustedUi {
        val uri = isAllowedMediaUrl(src)
        if (uri == null) {
          emitEvent("error", JSONObject().put("message", "不支持的媒体地址"))
          return@runTrustedUi
        }
        pendingAutoPlay = autoPlay
        pendingMuted = muted
        pendingVolume = if (volume.isFinite()) volume.coerceIn(0f, 1f) else 1f
        pendingRate = if (rate.isFinite()) rate.coerceIn(0.25f, 4f) else 1f
        readyDispatchedForCurrentItem = false
        videoWidth = 0
        videoHeight = 0

        val p = ensurePlayer()
        applyAudioParams(p)
        p.setPlaybackSpeed(pendingRate)
        p.setMediaItem(buildMediaItem(uri))
        p.playWhenReady = pendingAutoPlay
        p.prepare()
        if (lastBoundsVisible) {
          applyContainerBounds()
        }
        scheduleTicker()
      }
    }

    @JavascriptInterface
    fun play() {
      runTrustedUi {
        val p = player ?: return@runTrustedUi
        pendingAutoPlay = true
        if (p.playbackState == Player.STATE_ENDED) {
          p.seekToDefaultPosition()
        }
        p.play()
        scheduleTicker()
      }
    }

    @JavascriptInterface
    fun pause() {
      runTrustedUi {
        val p = player ?: return@runTrustedUi
        pendingAutoPlay = false
        p.pause()
        stopTicker()
        emitTimeSnapshot(p)
        emitEvent("paused")
      }
    }

    @JavascriptInterface
    fun seek(seconds: Double) {
      runTrustedUi {
        val p = player ?: return@runTrustedUi
        val safeSec = if (seconds.isFinite()) seconds.coerceAtLeast(0.0) else 0.0
        val ms = (safeSec * 1000.0).roundToLong().coerceAtLeast(0L)
        p.seekTo(ms)
        emitTimeSnapshot(p)
      }
    }

    @JavascriptInterface
    fun setRate(rate: Float) {
      runTrustedUi {
        val safeRate = if (rate.isFinite()) rate.coerceIn(0.25f, 4f) else 1f
        pendingRate = safeRate
        player?.setPlaybackSpeed(safeRate)
      }
    }

    @JavascriptInterface
    fun setMuted(muted: Boolean) {
      runTrustedUi {
        pendingMuted = muted
        player?.let { applyAudioParams(it) }
      }
    }

    @JavascriptInterface
    fun setVolume(volume: Float) {
      runTrustedUi {
        val safeVolume = if (volume.isFinite()) volume.coerceIn(0f, 1f) else 1f
        pendingVolume = safeVolume
        player?.let { applyAudioParams(it) }
      }
    }

    @JavascriptInterface
    fun setFit(fit: String) {
      runTrustedUi {
        currentFit = if (fit == "cover") "cover" else "contain"
        aspectFrame.resizeMode = if (currentFit == "cover") {
          AspectRatioFrameLayout.RESIZE_MODE_ZOOM
        } else {
          AspectRatioFrameLayout.RESIZE_MODE_FIT
        }
      }
    }

    @JavascriptInterface
    fun setBounds(leftDp: Float, topDp: Float, widthDp: Float, heightDp: Float, visible: Boolean) {
      runTrustedUi {
        lastBoundsLeftDp = if (leftDp.isFinite()) leftDp else 0f
        lastBoundsTopDp = if (topDp.isFinite()) topDp else 0f
        lastBoundsWidthDp = if (widthDp.isFinite()) widthDp else 0f
        lastBoundsHeightDp = if (heightDp.isFinite()) heightDp else 0f
        lastBoundsVisible = visible
        applyContainerBounds()
      }
    }

    @JavascriptInterface
    fun enterPip(): Boolean {
      if (Looper.myLooper() == Looper.getMainLooper()) {
        return enterPipOnUi()
      }
      val result = AtomicBoolean(false)
      val cancelled = AtomicBoolean(false)
      val latch = CountDownLatch(1)
      val posted = mainHandler.post {
        try {
          if (!cancelled.get()) {
            result.set(enterPipOnUi())
          }
        } finally {
          latch.countDown()
        }
      }
      if (!posted) return false
      return try {
        val completed = latch.await(PIP_ENTER_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        if (!completed) {
          cancelled.set(true)
          return false
        }
        result.get()
      } catch (_: InterruptedException) {
        cancelled.set(true)
        Thread.currentThread().interrupt()
        false
      }
    }

    @JavascriptInterface
    fun release() {
      runTrustedUi {
        this@Media3PlayerController.release()
      }
    }
  }

  private companion object {
    const val TIME_POLL_INTERVAL_MS = 250L
    const val PIP_ENTER_TIMEOUT_MS = 400L
    const val MIN_PIP_RATIO = 0.42f
    const val MAX_PIP_RATIO = 2.38f
  }
}
