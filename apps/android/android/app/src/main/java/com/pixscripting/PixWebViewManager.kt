package com.pixscripting

import android.annotation.SuppressLint
import android.graphics.Color
import android.os.Build
import android.util.Base64
import android.view.MotionEvent
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.common.MapBuilder
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.annotations.ReactProp
import com.facebook.react.uimanager.events.RCTEventEmitter
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream

internal const val PIX_WEBVIEW_BASE_URL = "https://appassets.androidplatform.net/"
internal const val PIX_WEBVIEW_LOCAL_IMAGE_HOST = "appassets.androidplatform.net"
internal const val PIX_WEBVIEW_LOCAL_IMAGE_PATH = "/__pix_local_img__"
private const val COMMAND_EVALUATE_JS = 1
private const val MAX_PENDING_EVALS = 200
private const val MAX_INLINE_IMAGE_FALLBACK_BYTES = 16L * 1024L * 1024L

internal const val WEBKIT_SHIM_JS = """
(function() {
  if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.__pixProxy) return;
  var bridge = window.__PixAndroidWebBridge;
  if (!bridge) return;
  var handlers = new Proxy({}, {
    get: function(_target, prop) {
      if (prop === '__pixProxy') return true;
      var name = String(prop);
      return {
        postMessage: function(payload) {
          try {
            bridge.postMessage(name, JSON.stringify(payload === undefined ? null : payload));
          } catch (e) {}
        }
      };
    }
  });
  window.webkit = window.webkit || {};
  window.webkit.messageHandlers = handlers;
})();
"""

class PixManagedWebView(private val themedContext: ThemedReactContext) : WebView(themedContext) {
  var currentGeneration: Int = 0
  private var pageLoadedGeneration: Int = -1
  private var lastAppliedHtmlKey: String = ""
  private var lastPropEvalId: Int = 0
  private val pendingEvals = ArrayDeque<Pair<Int, String>>()
  private var destroyed = false
  private val allowedImageRoots: List<String> = listOfNotNull(
    runCatching { themedContext.filesDir.canonicalPath + File.separator }.getOrNull(),
    runCatching { themedContext.cacheDir.canonicalPath + File.separator }.getOrNull(),
    runCatching { themedContext.applicationContext?.filesDir?.canonicalPath?.let { it + File.separator } }.getOrNull(),
    runCatching { themedContext.applicationContext?.cacheDir?.canonicalPath?.let { it + File.separator } }.getOrNull(),
  ).distinct()

  init {
    configureWebView(this)
    addJavascriptInterface(object {
      @JavascriptInterface
      fun postMessage(name: String, jsonPayload: String) {
        val event = Arguments.createMap().apply {
          putString("name", name)
          putString("payload", jsonPayload)
          putInt("generation", currentGeneration)
        }
        post {
          if (!destroyed && themedContext.hasActiveReactInstance()) {
            themedContext
              .getJSModule(RCTEventEmitter::class.java)
              .receiveEvent(id, "topScriptMessage", event)
          }
        }
      }

      @JavascriptInterface
      fun readLocalImageDataUrl(rawPath: String?): String = readLocalSandboxImageDataUrl(rawPath)
    }, "__PixAndroidWebBridge")

    webViewClient = object : WebViewClient() {
      override fun shouldInterceptRequest(
        view: WebView?,
        request: WebResourceRequest?,
      ): WebResourceResponse? {
        val uri = request?.url ?: return null
        if (
          uri.scheme != "https" ||
          uri.host != PIX_WEBVIEW_LOCAL_IMAGE_HOST ||
          uri.path != PIX_WEBVIEW_LOCAL_IMAGE_PATH
        ) {
          return null
        }
        return serveLocalSandboxImage(uri.getQueryParameter("p"))
      }

      override fun onPageFinished(view: WebView?, url: String?) {
        super.onPageFinished(view, url)
        if (destroyed) return
        val docPrefix = "${PIX_WEBVIEW_BASE_URL}doc/"
        if (url != null && url.startsWith(docPrefix)) {
          val docGen = url.removePrefix(docPrefix).substringBefore('/').substringBefore('?').substringBefore('#')
          if (docGen != currentGeneration.toString()) return
        }
        view?.evaluateJavascript(WEBKIT_SHIM_JS, null)
        pageLoadedGeneration = currentGeneration
        flushPendingEvals()
        if (themedContext.hasActiveReactInstance()) {
          val event = Arguments.createMap().apply {
            putInt("generation", currentGeneration)
            putBoolean("success", true)
          }
          themedContext
            .getJSModule(RCTEventEmitter::class.java)
            .receiveEvent(id, "topLoadComplete", event)
        }
      }

      override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
        val targetUrl = request?.url?.toString() ?: return false
        return handleExternalNavigation(targetUrl)
      }

      @Deprecated("Deprecated in Java")
      override fun shouldOverrideUrlLoading(view: WebView?, targetUrl: String?): Boolean {
        if (targetUrl == null) return false
        return handleExternalNavigation(targetUrl)
      }

      override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
        pageLoadedGeneration = -1
        pendingEvals.clear()
        if (!destroyed && themedContext.hasActiveReactInstance()) {
          val event = Arguments.createMap().apply {
            putInt("generation", currentGeneration)
            putBoolean("success", false)
            putBoolean("crashed", true)
          }
          themedContext
            .getJSModule(RCTEventEmitter::class.java)
            .receiveEvent(id, "topLoadComplete", event)
        }
        return true
      }
    }
  }

  private fun handleExternalNavigation(targetUrl: String): Boolean {
    if (targetUrl.startsWith(PIX_WEBVIEW_BASE_URL)) return false
    if (targetUrl.startsWith("http://") || targetUrl.startsWith("https://") || targetUrl.startsWith("pixiv://")) {
      val payloadJson = org.json.JSONObject().put("url", targetUrl).toString()
      if (!destroyed && themedContext.hasActiveReactInstance()) {
        val event = Arguments.createMap().apply {
          putString("name", "openLink")
          putString("payload", payloadJson)
          putInt("generation", currentGeneration)
        }
        themedContext
          .getJSModule(RCTEventEmitter::class.java)
          .receiveEvent(id, "topScriptMessage", event)
      }
      return true
    }
    return false
  }

  @SuppressLint("ClickableViewAccessibility")
  override fun onTouchEvent(event: MotionEvent?): Boolean {
    if (event != null) {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE -> {
          parent?.requestDisallowInterceptTouchEvent(true)
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          parent?.requestDisallowInterceptTouchEvent(false)
        }
      }
    }
    return super.onTouchEvent(event)
  }

  private fun emitEvalResult(evalId: Int, rawResult: String?) {
    if (destroyed || !themedContext.hasActiveReactInstance()) return
    val event = Arguments.createMap().apply {
      putInt("evalId", evalId)
      if (rawResult != null) putString("result", rawResult) else putNull("result")
    }
    themedContext
      .getJSModule(RCTEventEmitter::class.java)
      .receiveEvent(id, "topEvalResult", event)
  }

  private fun flushPendingEvals() {
    while (pendingEvals.isNotEmpty() && !destroyed) {
      val (evalId, script) = pendingEvals.removeFirst()
      evaluateJavascript(script) { res -> emitEvalResult(evalId, res) }
    }
  }

  fun enqueueOrEvalJs(evalId: Int, script: String) {
    if (destroyed) return
    if (currentGeneration <= 0 || pageLoadedGeneration != currentGeneration) {
      if (pendingEvals.size >= MAX_PENDING_EVALS) {
        val dropped = pendingEvals.removeFirst()
        emitEvalResult(dropped.first, null)
      }
      pendingEvals.addLast(Pair(evalId, script))
      return
    }
    evaluateJavascript(script) { res -> emitEvalResult(evalId, res) }
  }

  fun applyHtmlPayload(payload: ReadableMap?) {
    if (payload == null || destroyed) return
    val generation = if (payload.hasKey("generation") && !payload.isNull("generation")) payload.getInt("generation") else 0
    val html = if (payload.hasKey("html") && !payload.isNull("html")) payload.getString("html") ?: "" else ""
    val key = "$generation:${html.length}:${html.hashCode()}"
    if (key == lastAppliedHtmlKey) return
    lastAppliedHtmlKey = key
    currentGeneration = generation
    pageLoadedGeneration = -1
    // Cancel stale queued evals from previous document generation
    while (pendingEvals.isNotEmpty()) {
      val dropped = pendingEvals.removeFirst()
      emitEvalResult(dropped.first, null)
    }

    val injectedHtml = injectWebkitShimIntoHtml(html)
    val docUrl = "${PIX_WEBVIEW_BASE_URL}doc/$generation"
    loadDataWithBaseURL(docUrl, injectedHtml, "text/html", "UTF-8", docUrl)
  }

  private sealed class LocalImageLookup {
    data class Ready(val file: File, val mime: String) : LocalImageLookup()
    data class Failed(val statusCode: Int, val reason: String) : LocalImageLookup()
  }

  private fun emptyErrorResponse(statusCode: Int, reason: String): WebResourceResponse =
    WebResourceResponse(
      "text/plain",
      "UTF-8",
      statusCode,
      reason,
      mapOf("Cache-Control" to "no-store"),
      ByteArrayInputStream(ByteArray(0)),
    )

  private fun resolveVerifiedLocalImage(rawPath: String?): LocalImageLookup {
    val trimmed = rawPath?.trim()?.let {
      if (it.startsWith("file://")) it.removePrefix("file://") else it
    }
    if (trimmed.isNullOrBlank()) {
      return LocalImageLookup.Failed(400, "Bad Request")
    }
    val file = runCatching { File(trimmed).canonicalFile }.getOrNull()
      ?: return LocalImageLookup.Failed(400, "Invalid Path")
    val canonicalPath = file.path
    if (allowedImageRoots.none { canonicalPath.startsWith(it) }) {
      return LocalImageLookup.Failed(403, "Forbidden")
    }
    if (!file.exists() || !file.isFile || file.length() <= 0L) {
      return LocalImageLookup.Failed(404, "Not Found")
    }
    val header = ByteArray(16)
    val bytesRead = runCatching {
      FileInputStream(file).use { input -> input.read(header) }
    }.getOrDefault(-1)
    if (bytesRead <= 0) {
      return LocalImageLookup.Failed(404, "Unreadable")
    }
    val mime = detectImageMimeType(header, bytesRead)
      ?: return LocalImageLookup.Failed(415, "Unsupported Media Type")
    return LocalImageLookup.Ready(file, mime)
  }

  private fun serveLocalSandboxImage(rawPath: String?): WebResourceResponse {
    val lookup = resolveVerifiedLocalImage(rawPath)
    if (lookup is LocalImageLookup.Failed) {
      return emptyErrorResponse(lookup.statusCode, lookup.reason)
    }
    val ready = lookup as LocalImageLookup.Ready
    val stream = runCatching { FileInputStream(ready.file) }.getOrNull()
      ?: return emptyErrorResponse(404, "Open Failed")
    return WebResourceResponse(
      ready.mime,
      null,
      200,
      "OK",
      mapOf(
        "Content-Type" to ready.mime,
        "Content-Length" to ready.file.length().toString(),
        "Cache-Control" to "no-store",
        "Access-Control-Allow-Origin" to "*",
        "Cross-Origin-Resource-Policy" to "cross-origin",
        "X-Content-Type-Options" to "nosniff",
      ),
      stream,
    )
  }

  private fun readLocalSandboxImageDataUrl(rawPath: String?): String {
    val lookup = resolveVerifiedLocalImage(rawPath)
    if (lookup !is LocalImageLookup.Ready) return ""
    if (lookup.file.length() > MAX_INLINE_IMAGE_FALLBACK_BYTES) return ""
    val bytes = runCatching { lookup.file.readBytes() }.getOrNull() ?: return ""
    if (bytes.isEmpty()) return ""
    return "data:${lookup.mime};base64,${Base64.encodeToString(bytes, Base64.NO_WRAP)}"
  }

  fun applyEvalQueue(queue: ReadableArray?) {
    if (queue == null || destroyed) return
    for (i in 0 until queue.size()) {
      val item = queue.getMap(i) ?: continue
      val evalId = if (item.hasKey("id") && !item.isNull("id")) item.getInt("id") else 0
      if (evalId <= lastPropEvalId) continue
      lastPropEvalId = evalId
      val script = item.getString("script") ?: continue
      enqueueOrEvalJs(evalId, script)
    }
  }

  fun markDestroyed() {
    destroyed = true
    pendingEvals.clear()
  }

  companion object {
    @SuppressLint("SetJavaScriptEnabled")
    fun configureWebView(wv: WebView) {
      wv.setBackgroundColor(Color.TRANSPARENT)
      wv.isVerticalScrollBarEnabled = true
      wv.isHorizontalScrollBarEnabled = true
      wv.overScrollMode = OVER_SCROLL_IF_CONTENT_SCROLLS
      wv.settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        databaseEnabled = true
        loadsImagesAutomatically = true
        blockNetworkImage = false
        allowFileAccess = true
        allowContentAccess = true
        mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        useWideViewPort = false
        loadWithOverviewMode = false
        textZoom = 100
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          isAlgorithmicDarkeningAllowed = false
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          @Suppress("DEPRECATION")
          forceDark = WebSettings.FORCE_DARK_OFF
        }
      }
    }

    fun injectWebkitShimIntoHtml(html: String): String {
      val shimTag = "<script>$WEBKIT_SHIM_JS</script>"
      val headIdx = html.indexOf("<head>", ignoreCase = true)
      if (headIdx >= 0) {
        val insertAt = headIdx + "<head>".length
        return html.substring(0, insertAt) + shimTag + html.substring(insertAt)
      }
      val headOpenIdx = html.indexOf("<head ", ignoreCase = true)
      if (headOpenIdx >= 0) {
        val closeAngle = html.indexOf('>', headOpenIdx)
        if (closeAngle >= 0) {
          return html.substring(0, closeAngle + 1) + shimTag + html.substring(closeAngle + 1)
        }
      }
      val htmlIdx = html.indexOf("<html", ignoreCase = true)
      if (htmlIdx >= 0) {
        val closeAngle = html.indexOf('>', htmlIdx)
        if (closeAngle >= 0) {
          return html.substring(0, closeAngle + 1) + shimTag + html.substring(closeAngle + 1)
        }
      }
      return shimTag + html
    }

    fun detectImageMimeType(header: ByteArray, length: Int): String? {
      if (length >= 3 &&
        (header[0].toInt() and 0xFF) == 0xFF &&
        (header[1].toInt() and 0xFF) == 0xD8 &&
        (header[2].toInt() and 0xFF) == 0xFF
      ) {
        return "image/jpeg"
      }
      if (length >= 8 &&
        (header[0].toInt() and 0xFF) == 0x89 &&
        header[1] == 0x50.toByte() &&
        header[2] == 0x4E.toByte() &&
        header[3] == 0x47.toByte() &&
        header[4] == 0x0D.toByte() &&
        header[5] == 0x0A.toByte() &&
        header[6] == 0x1A.toByte() &&
        header[7] == 0x0A.toByte()
      ) {
        return "image/png"
      }
      if (length >= 4 &&
        header[0] == 'G'.code.toByte() &&
        header[1] == 'I'.code.toByte() &&
        header[2] == 'F'.code.toByte() &&
        header[3] == '8'.code.toByte()
      ) {
        return "image/gif"
      }
      if (length >= 12 &&
        header[0] == 'R'.code.toByte() &&
        header[1] == 'I'.code.toByte() &&
        header[2] == 'F'.code.toByte() &&
        header[3] == 'F'.code.toByte() &&
        header[8] == 'W'.code.toByte() &&
        header[9] == 'E'.code.toByte() &&
        header[10] == 'B'.code.toByte() &&
        header[11] == 'P'.code.toByte()
      ) {
        return "image/webp"
      }
      if (length >= 12 &&
        header[4] == 'f'.code.toByte() &&
        header[5] == 't'.code.toByte() &&
        header[6] == 'y'.code.toByte() &&
        header[7] == 'p'.code.toByte()
      ) {
        val brand = String(header, 8, 4, Charsets.US_ASCII)
        if (brand == "avif" || brand == "avis") return "image/avif"
        if (brand == "heic" || brand == "heix" || brand == "mif1") return "image/heic"
      }
      if (length >= 2 &&
        header[0] == 'B'.code.toByte() &&
        header[1] == 'M'.code.toByte()
      ) {
        return "image/bmp"
      }
      return null
    }
  }
}

class PixWebViewManager : SimpleViewManager<PixManagedWebView>() {
  override fun getName(): String = "PixWebView"

  override fun createViewInstance(reactContext: ThemedReactContext): PixManagedWebView =
    PixManagedWebView(reactContext)

  @ReactProp(name = "htmlPayload")
  fun setHtmlPayload(view: PixManagedWebView, payload: ReadableMap?) {
    view.applyHtmlPayload(payload)
  }

  @ReactProp(name = "evalQueue")
  fun setEvalQueue(view: PixManagedWebView, queue: ReadableArray?) {
    view.applyEvalQueue(queue)
  }

  override fun getCommandsMap(): MutableMap<String, Int> =
    MapBuilder.of("evaluateJS", COMMAND_EVALUATE_JS)

  @Deprecated("Deprecated in Java")
  override fun receiveCommand(root: PixManagedWebView, commandId: Int, args: ReadableArray?) {
    if (commandId == COMMAND_EVALUATE_JS) {
      handleEvalCommand(root, args)
    }
  }

  override fun receiveCommand(root: PixManagedWebView, commandId: String, args: ReadableArray?) {
    if (commandId == "evaluateJS" || commandId == COMMAND_EVALUATE_JS.toString()) {
      handleEvalCommand(root, args)
    }
  }

  private fun handleEvalCommand(root: PixManagedWebView, args: ReadableArray?) {
    if (args == null || args.size() < 2) return
    val evalId = args.getInt(0)
    val script = args.getString(1) ?: return
    root.enqueueOrEvalJs(evalId, script)
  }

  override fun getExportedCustomDirectEventTypeConstants(): MutableMap<String, Any> =
    MapBuilder.of(
      "topScriptMessage",
      MapBuilder.of("registrationName", "onScriptMessage"),
      "topLoadComplete",
      MapBuilder.of("registrationName", "onLoadComplete"),
      "topEvalResult",
      MapBuilder.of("registrationName", "onEvalResult"),
    )

  override fun onDropViewInstance(view: PixManagedWebView) {
    super.onDropViewInstance(view)
    view.markDestroyed()
    runCatching {
      view.stopLoading()
      view.destroy()
    }
  }
}
