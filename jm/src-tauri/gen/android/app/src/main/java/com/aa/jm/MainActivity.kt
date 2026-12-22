package com.aa.jm

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.KeyEvent
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.documentfile.provider.DocumentFile
import java.io.File

/**
 * Native side of the shell bridge exposed to the web layer as `window.JMShell`.
 *
 * Responsibilities:
 *
 * 1. Keep the status/navigation bar icons in sync with the in-app theme.
 *    `tauri-plugin-edge-to-edge` derives them from the *system* night mode once,
 *    at plugin load, and exposes no command to change it later.
 *
 * 2. Handle the Android back gesture. Tauri's generated `TauriActivity` sets
 *    `handleBackNavigation = false` and registers no callback of its own, and
 *    since Android 15 predictive back is on by default — where the legacy
 *    `onKeyDown(KEYCODE_BACK)` route is not taken at all — an unhandled back
 *    press finishes the activity. Without the callback below, back drops the
 *    user out of the app from any page, the reader included.
 *
 * 3. Immersive reading: hide the system bars while a chapter is open, keep the
 *    screen awake, and optionally let the volume rocker turn pages.
 *
 * 4. Make "export to a directory of my choosing" work on Android. Anything
 *    outside the app's own folders is only writable through the Storage Access
 *    Framework, so the tree URI is captured with a system folder picker, its
 *    permission persisted, and files are streamed into it from a staged copy.
 *
 * 5. Report default-network changes and foreground transitions to the WebView.
 *
 * The bridge is only reachable from the bundled frontend, which is the only
 * content this WebView loads.
 */
class MainActivity : TauriActivity() {
  private var webViewRef: WebView? = null
  private var openBackup: ActivityResultLauncher<Array<String>>? = null
  private var saveBackup: ActivityResultLauncher<String>? = null
  private var backupFile: File? = null
  private val fileWorker = java.util.concurrent.Executors.newSingleThreadExecutor()
  private var pickDirLauncher: ActivityResultLauncher<Uri?>? = null

  /** Set from JS while a page wants to answer the back gesture itself. */
  @Volatile private var backInterception = false

  /** Set from JS while the reader has claimed the volume rocker. */
  @Volatile private var volumeKeyPaging = false

  private val networkHandler = Handler(Looper.getMainLooper())
  private val connectivity by lazy { getSystemService(ConnectivityManager::class.java) }
  private val generation = java.util.concurrent.atomic.AtomicLong()
  private var listening = false
  private var currentNetwork: Network? = null
  private var fingerprint: NetworkFingerprint? = null
  private var pendingMajor = false
  private val publishNetwork = Runnable {
    val major = pendingMajor
    pendingMajor = false
    val gen = generation.incrementAndGet()
    notifyJs("window.__jmNetworkChanged?.($gen, $major)")
  }

  private fun fingerprint(network: Network, caps: NetworkCapabilities?): NetworkFingerprint {
    val transports = setOf(NetworkCapabilities.TRANSPORT_WIFI,
      NetworkCapabilities.TRANSPORT_CELLULAR, NetworkCapabilities.TRANSPORT_VPN)
    return NetworkFingerprint(network.networkHandle,
      caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true,
      caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true,
      transports.filterTo(mutableSetOf()) { caps?.hasTransport(it) == true })
  }

  // Serialize callbacks on the main thread, including API 24/25 where the
  // registerDefaultNetworkCallback overload taking a Handler is unavailable.
  private fun updateNetwork(network: Network, caps: NetworkCapabilities?) {
    val previous = fingerprint
    currentNetwork = network
    val next = fingerprint(network, caps)
    fingerprint = next
    val major = next.changeFrom(previous) ?: return
    pendingMajor = pendingMajor || major
    networkHandler.removeCallbacks(publishNetwork)
    networkHandler.postDelayed(publishNetwork, 800L)
  }

  private val networkCallback = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) {
      networkHandler.post {
        if (listening && currentNetwork != network) updateNetwork(network, null)
      }
    }

    override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
      networkHandler.post {
        if (listening && currentNetwork == network) updateNetwork(network, caps)
      }
    }

    override fun onLost(network: Network) {
      networkHandler.post {
        if (listening && currentNetwork == network) {
          currentNetwork = null
          fingerprint = null
          pendingMajor = false
          networkHandler.removeCallbacks(publishNetwork)
        }
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    val initial = connectivity.activeNetwork
    currentNetwork = initial
    fingerprint = initial?.let { fingerprint(it, connectivity.getNetworkCapabilities(it)) }
    try {
      connectivity.registerDefaultNetworkCallback(networkCallback)
      listening = true
    } catch (e: RuntimeException) {
      Log.w(TAG, "Network callback unavailable", e)
    }

    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          val view = webViewRef
          if (view == null) {
            finish()
            return
          }
          if (!backInterception) {
            goBackOrFinish(view)
            return
          }
          // Let the page decide first: it may be closing a menu or a sheet, in
          // which case the WebView history must not move.
          view.evaluateJavascript(CONSUME_BACK_JS) { result ->
            if (result != "true") goBackOrFinish(view)
          }
        }
      },
    )

    openBackup = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
      if (uri == null) finishFile(null) else fileWorker.execute {
        val temp = File(cacheDir, "jm-import.zip")
        try {
          contentResolver.openInputStream(uri)?.use { input ->
            temp.outputStream().use { output ->
              val buffer = ByteArray(65536)
              var total = 0L
              while (true) {
                val count = input.read(buffer)
                if (count == -1) break
                total += count
                require(total <= 256L * 1024 * 1024) { "备份文件超过 256 MB" }
                output.write(buffer, 0, count)
              }
            }
          } ?: error("无法读取备份")
          finishFile(temp.absolutePath)
        } catch (e: Exception) { temp.delete(); finishFile(null, e.toString()) }
      }
    }
    saveBackup = registerForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
      val file = backupFile
      backupFile = null
      if (uri == null || file == null) { file?.delete(); finishFile(null) }
      else fileWorker.execute {
        try {
          contentResolver.openOutputStream(uri, "wt")?.use { out ->
            file.inputStream().use { it.copyTo(out) }
          } ?: error("无法写入备份")
          finishFile("ok")
        } catch (e: Exception) { finishFile(null, e.toString()) }
        finally { file.delete() }
      }
    }

    pickDirLauncher =
      registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        if (uri != null) {
          try {
            contentResolver.takePersistableUriPermission(
              uri,
              Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
            )
            prefs().edit().putString(PREF_TREE_URI, uri.toString()).apply()
          } catch (e: Exception) {
            Log.w(TAG, "persist tree permission failed: $e")
          }
        }
        val arg = if (uri != null) "\"$uri\"" else "null"
        notifyJs("window.__jmShellOnDirPicked && window.__jmShellOnDirPicked($arg);")
      }
  }

  private fun goBackOrFinish(view: WebView) {
    if (view.canGoBack()) view.goBack() else finish()
  }

  /** Volume rocker as a page turn, while the reader has claimed it. */
  override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
    if (
      volumeKeyPaging &&
        (keyCode == KeyEvent.KEYCODE_VOLUME_UP || keyCode == KeyEvent.KEYCODE_VOLUME_DOWN)
    ) {
      val view = webViewRef
      if (view != null) {
        // Ignore auto-repeat: holding the key should not fly through a chapter.
        // (Android's KeyEvent has repeatCount, not a `repeat` flag.)
        if ((event?.repeatCount ?: 0) > 0) return true
        // Up = previous page, down = next page, as in every other reader.
        val delta = if (keyCode == KeyEvent.KEYCODE_VOLUME_UP) -1 else 1
        view.post {
          view.evaluateJavascript("window.__jmVolumeKey && window.__jmVolumeKey($delta)", null)
        }
        return true
      }
    }
    return super.onKeyDown(keyCode, event)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webViewRef = webView
    webView.addJavascriptInterface(ShellBridge(), "JMShell")
  }

  override fun onResume() {
    super.onResume()
    notifyJs("window.__jmAppResumed?.()")
  }

  override fun onDestroy() {
    if (listening) {
      listening = false
      connectivity.unregisterNetworkCallback(networkCallback)
    }
    networkHandler.removeCallbacksAndMessages(null)
    fileWorker.shutdown()
    webViewRef = null
    super.onDestroy()
  }

  private fun prefs(): SharedPreferences = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)

  private fun notifyJs(script: String) {
    val view = webViewRef ?: return
    view.post { view.evaluateJavascript(script, null) }
  }

  private fun finishFile(value: String?, reason: String = "") {
    val result = if (value == null) "null" else org.json.JSONObject.quote(value)
    val message = org.json.JSONObject.quote(reason)
    notifyJs("window.__jmFileDone?.($result, $message)")
  }

  inner class ShellBridge {
    @JavascriptInterface
    fun networkGeneration(): Long = generation.get()

    @JavascriptInterface
    fun pickBackup(path: String) {
      runOnUiThread {
        try {
          if (path.isBlank()) {
            openBackup?.launch(arrayOf("application/zip", "application/x-zip-compressed", "application/octet-stream"))
          } else {
            val file = File(path).canonicalFile
            require(file.isFile && file.parentFile?.name == "data" && file.name.matches(Regex("read-progress-export-[0-9]+[.]zip")))
            backupFile = file
            saveBackup?.launch(file.name)
          }
        } catch (e: Exception) { finishFile(null, e.toString()) }
      }
    }

    @JavascriptInterface
    fun releaseImport() { File(cacheDir, "jm-import.zip").delete() }

    @JavascriptInterface
    fun setReadingOrientation(lock: Boolean) {
      runOnUiThread {
        requestedOrientation = if (lock) android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LOCKED
          else android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
      }
    }

    @JavascriptInterface
    fun batteryPercent(): Int = getSystemService(android.os.BatteryManager::class.java)
      ?.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1

    @JavascriptInterface
    fun copyExport(relativePath: String, sourcePath: String) {
      fileWorker.execute { finishFile("ok", copyToTree(relativePath, sourcePath)) }
    }

    @Synchronized
    private fun sessionKey(): SecretKey {
      val alias = "jm-session-v1"
      val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      val key = store.getKey(alias, null) as? SecretKey
      if (key != null) return key
      val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
      generator.init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
      return generator.generateKey()
    }

    @JavascriptInterface
    fun seal(value: String): String = try {
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.ENCRYPT_MODE, sessionKey())
      Base64.encodeToString(cipher.iv + cipher.doFinal(value.toByteArray()), Base64.NO_WRAP)
    } catch (_: Exception) { "" }

    @JavascriptInterface
    fun unseal(value: String): String = try {
      val bytes = Base64.decode(value, Base64.NO_WRAP)
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, sessionKey(), GCMParameterSpec(128, bytes, 0, 12))
      String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8)
    } catch (_: Exception) { "" }

    // ---- Theme -----------------------------------------------------------

    @JavascriptInterface
    fun setDarkSystemBars(dark: Boolean) {
      runOnUiThread {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        // Light bars means dark icons. Same API the edge-to-edge plugin uses
        // once at startup from the system night mode.
        controller.isAppearanceLightStatusBars = !dark
        controller.isAppearanceLightNavigationBars = !dark
      }
    }

    // ---- Reading experience ---------------------------------------------

    /**
     * Hides both system bars for a full-bleed reader. The transient-bars
     * behaviour keeps them reachable with an edge swipe, and the edge-to-edge
     * plugin reports zero insets while they are hidden, so the safe-area
     * padding collapses with them.
     */
    @JavascriptInterface
    fun setImmersive(enabled: Boolean) {
      runOnUiThread {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.systemBarsBehavior =
          WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (enabled) {
          controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
          controller.show(WindowInsetsCompat.Type.systemBars())
        }
      }
    }

    /** Without this Android dims the panel in the middle of a page. */
    @JavascriptInterface
    fun setKeepScreenOn(enabled: Boolean) {
      runOnUiThread {
        if (enabled) {
          window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
          window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
      }
    }

    /** Claim (or hand back) the volume rocker for page turns. */
    @JavascriptInterface
    fun setVolumeKeyPaging(enabled: Boolean) {
      volumeKeyPaging = enabled
    }

    /**
     * Told by `registerBackHandler` whether any page currently wants to answer
     * the back gesture. While nothing is registered the native side is the only
     * decider, which keeps the common case free of a JS round trip.
     */
    @JavascriptInterface
    fun setBackInterception(enabled: Boolean) {
      backInterception = enabled
    }

    // ---- Export destination ---------------------------------------------

    /**
     * Always-writable location that needs no permission and is still reachable
     * from a file manager: `Android/data/<pkg>/files/JM`.
     */
    @JavascriptInterface
    fun defaultExportDir(): String {
      val dir = File(getExternalFilesDir(null), "JM")
      if (!dir.exists()) dir.mkdirs()
      return dir.absolutePath
    }

    /** Tree URI of the folder the user picked, or null. */
    @JavascriptInterface
    fun savedExportDir(): String? = prefs().getString(PREF_TREE_URI, null)

    /** Human readable name of the picked folder, or empty. */
    @JavascriptInterface
    fun savedExportDirLabel(): String {
      val uri = prefs().getString(PREF_TREE_URI, null) ?: return ""
      return try {
        DocumentFile.fromTreeUri(this@MainActivity, Uri.parse(uri))?.name ?: ""
      } catch (e: Exception) {
        ""
      }
    }

    /** Opens the system folder picker; the result arrives via a JS callback. */
    @JavascriptInterface
    fun pickExportDir() {
      runOnUiThread {
        try {
          pickDirLauncher?.launch(null)
        } catch (e: Exception) {
          Log.w(TAG, "launch folder picker failed: $e")
          notifyJs("window.__jmShellOnDirPicked && window.__jmShellOnDirPicked(null);")
        }
      }
    }

    @JavascriptInterface
    fun clearExportDir(): Boolean {
      val uri = prefs().getString(PREF_TREE_URI, null) ?: return true
      return try {
        contentResolver.releasePersistableUriPermission(
          Uri.parse(uri),
          Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
        )
        prefs().edit().remove(PREF_TREE_URI).apply()
        true
      } catch (e: Exception) {
        Log.w(TAG, "release tree permission failed: $e")
        prefs().edit().remove(PREF_TREE_URI).apply()
        false
      }
    }

    /**
     * Streams `sourcePath` into the picked folder at `relativePath`
     * (e.g. `漫画名/001-第一话/0001.jpg`), creating directories as needed.
     * Returns an empty string on success, otherwise an error message.
     */
    private fun copyToTree(relativePath: String, sourcePath: String): String {
      val uriString = prefs().getString(PREF_TREE_URI, null) ?: return "未选择导出目录"
      val parts = relativePath.split('/').filter { it.isNotBlank() }
      if (parts.isEmpty() || parts.any { it == "." || it == ".." }) return "路径无效"
      val source = File(sourcePath)
      if (!source.isFile || !source.absolutePath.contains("/jmcomic-cache/export-staging/")) return "源文件不存在"

      return try {
        val tree = DocumentFile.fromTreeUri(this@MainActivity, Uri.parse(uriString))
          ?: return "无法访问所选目录"
        var dir = tree
        for (i in 0 until parts.size - 1) {
          val name = parts[i]
          dir = dir.findFile(name) ?: dir.createDirectory(name)
            ?: return "创建目录失败：$name"
        }
        val fileName = parts.last()
        // Let the document provider allocate a distinct name on collision.
        val target = dir.createFile(mimeOf(fileName), fileName)
          ?: return "创建文件失败：$fileName"
        try {
          contentResolver.openOutputStream(target.uri)?.use { output ->
            source.inputStream().use { input -> input.copyTo(output, 64 * 1024) }
          } ?: error("无法写入：$fileName")
        } catch (e: Exception) {
          target.delete()
          throw e
        }
        ""
      } catch (e: Exception) {
        Log.w(TAG, "copyToTree failed: $e")
        e.toString()
      }
    }

    /** Whether the persisted grant still resolves to a usable folder. */
    @JavascriptInterface
    fun exportDirWritable(): Boolean {
      val uriString = prefs().getString(PREF_TREE_URI, null) ?: return false
      return try {
        DocumentFile.fromTreeUri(this@MainActivity, Uri.parse(uriString))?.canWrite() == true
      } catch (e: Exception) {
        false
      }
    }
  }

  private fun mimeOf(name: String): String =
    when (name.substringAfterLast('.', "").lowercase()) {
      "pdf" -> "application/pdf"
      "png" -> "image/png"
      "webp" -> "image/webp"
      "gif" -> "image/gif"
      "txt" -> "text/plain"
      "json" -> "application/json"
      "zip" -> "application/zip"
      else -> "image/jpeg"
    }

  companion object {
    private const val TAG = "jm-shell"
    private const val PREFS_NAME = "jm_shell_prefs"
    private const val PREF_TREE_URI = "export_tree_uri"

    /** Answers the back gesture; see `src/platform/shell.ts`. */
    private const val CONSUME_BACK_JS =
      "(function(){try{return !!(window.__jmConsumeBack&&window.__jmConsumeBack())}catch(e){return false}})()"
  }
}
