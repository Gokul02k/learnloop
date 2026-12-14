package com.learnloop.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import org.json.JSONException
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * What the LearnLoop page can ask the phone to do, exposed to JS as window.LearnLoopNative.
 *
 * The page posts a JSON request {id, op, ...} and gets a JSON reply with the same id:
 *   http    {method, url, headers, body} -> {status, body} or {error}   (no cross-origin limits)
 *   export  {name, text}                 -> {ok} or {cancelled} or {error}   (save a backup file)
 *   import  {}                           -> {text} or {cancelled} or {error} (read a backup file)
 *   open    {url}                        -> {ok}
 *   info    {}                           -> {version, versionCode, manifestUrl}
 *   updateInstall {}                     -> {ok} or {needsPermission} or {upToDate} or {error}
 *   reminderGet {}                       -> {enabled, hour, minute, allowed}
 *   reminderSet {enabled, hour, minute}  -> {ok}
 *   studySync {text, studiedToday}       -> {ok}   (wording for the next reminder)
 */
class Bridge(private val activity: MainActivity) : WebViewCompat.WebMessageListener {

    private companion object {
        const val REQUEST_EXPORT = 41
        const val REQUEST_IMPORT = 42
        const val REQUEST_NOTIFY = 43
        const val MAX_IMPORT_BYTES = 64 * 1024 * 1024
    }

    private class FileRequest(val id: String, val reply: JavaScriptReplyProxy, val text: String)

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newCachedThreadPool()
    private var fileRequest: FileRequest? = null

    override fun onPostMessage(
        view: WebView,
        message: WebMessageCompat,
        sourceOrigin: Uri,
        isMainFrame: Boolean,
        replyProxy: JavaScriptReplyProxy,
    ) {
        if (!isMainFrame) return
        val request = try {
            JSONObject(message.data ?: return)
        } catch (e: JSONException) {
            return
        }
        val id = request.optString("id")
        when (request.optString("op")) {
            "http" -> io.execute { send(replyProxy, id, http(request)) }
            "info" -> send(
                replyProxy, id,
                JSONObject()
                    .put("version", BuildConfig.VERSION_NAME)
                    .put("versionCode", Updater.versionCode(activity))
                    .put("manifestUrl", Updater.MANIFEST_URL),
            )
            "updateInstall" -> io.execute { send(replyProxy, id, Updater.downloadAndInstall(activity)) }
            "reminderGet" -> send(replyProxy, id, Reminder.get(activity))
            "reminderSet" -> {
                val enabled = request.optBoolean("enabled")
                Reminder.set(activity, enabled, request.optInt("hour", 19), request.optInt("minute", 0))
                if (enabled) askToNotify()
                send(replyProxy, id, JSONObject().put("ok", true))
            }
            "studySync" -> {
                Reminder.sync(activity, request.optString("text"), request.optBoolean("studiedToday"))
                send(replyProxy, id, JSONObject().put("ok", true))
            }
            "open" -> send(replyProxy, id, JSONObject().put("ok", activity.openExternal(request.optString("url"))))
            "export" -> pickFile(
                FileRequest(id, replyProxy, request.optString("text")),
                Intent(Intent.ACTION_CREATE_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("application/json")
                    .putExtra(Intent.EXTRA_TITLE, request.optString("name", "learnloop-backup.json")),
                REQUEST_EXPORT,
            )
            "import" -> pickFile(
                FileRequest(id, replyProxy, ""),
                Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"),
                REQUEST_IMPORT,
            )
            else -> send(replyProxy, id, JSONObject().put("error", "Unknown request."))
        }
    }

    /** Android 13+ shows its "allow notifications" prompt the first time this is asked. */
    private fun askToNotify() {
        if (Build.VERSION.SDK_INT < 33) return
        if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFY)
    }

    private fun send(reply: JavaScriptReplyProxy, id: String, data: JSONObject) {
        val text = data.put("id", id).toString()
        main.post {
            try {
                reply.postMessage(text)
            } catch (e: Exception) {
                // The page was closed or reloaded before the answer arrived.
            }
        }
    }

    private fun http(request: JSONObject): JSONObject {
        val out = JSONObject()
        try {
            val url = URL(request.optString("url"))
            if (url.protocol != "https" && url.protocol != "http") return out.put("error", "Only web addresses are allowed.")
            val conn = url.openConnection() as HttpURLConnection
            try {
                conn.requestMethod = request.optString("method", "GET").uppercase()
                conn.connectTimeout = 20_000
                conn.readTimeout = 180_000
                val headers = request.optJSONObject("headers") ?: JSONObject()
                headers.keys().forEach { conn.setRequestProperty(it, headers.optString(it)) }
                val body = request.optString("body")
                if (body.isNotEmpty() && conn.requestMethod != "GET") {
                    conn.doOutput = true
                    conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                }
                val status = conn.responseCode
                val stream = if (status >= 400) conn.errorStream else conn.inputStream
                val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
                out.put("status", status).put("body", text)
            } finally {
                conn.disconnect()
            }
        } catch (e: Exception) {
            out.put("error", "Network error: ${e.message ?: e.javaClass.simpleName}")
        }
        return out
    }

    private fun pickFile(request: FileRequest, intent: Intent, code: Int) {
        fileRequest?.let { send(it.reply, it.id, JSONObject().put("cancelled", true)) }
        fileRequest = request
        try {
            activity.startActivityForResult(intent, code)
        } catch (e: Exception) {
            fileRequest = null
            send(request.reply, request.id, JSONObject().put("error", "No app on this phone can choose a file."))
        }
    }

    /** Called by the activity when the file chooser closes; uri is null if it was cancelled. */
    fun onFilePicked(code: Int, uri: Uri?) {
        val request = fileRequest ?: return
        if (code != REQUEST_EXPORT && code != REQUEST_IMPORT) return
        fileRequest = null
        if (uri == null) {
            send(request.reply, request.id, JSONObject().put("cancelled", true))
            return
        }
        io.execute {
            val out = JSONObject()
            try {
                val resolver = activity.contentResolver
                if (code == REQUEST_EXPORT) {
                    val stream = resolver.openOutputStream(uri, "wt") ?: throw IllegalStateException("The file could not be opened.")
                    stream.use { it.write(request.text.toByteArray(Charsets.UTF_8)) }
                    out.put("ok", true)
                } else {
                    val stream = resolver.openInputStream(uri) ?: throw IllegalStateException("The file could not be opened.")
                    val bytes = java.io.ByteArrayOutputStream()
                    stream.use { input ->
                        val chunk = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(chunk)
                            if (n < 0) break
                            bytes.write(chunk, 0, n)
                            if (bytes.size() > MAX_IMPORT_BYTES) throw IllegalStateException("That file is too large to be a LearnLoop backup.")
                        }
                    }
                    out.put("text", bytes.toString("UTF-8"))
                }
            } catch (e: Exception) {
                out.put("error", e.message ?: "The file could not be used.")
            }
            send(request.reply, request.id, out)
        }
    }

    fun destroy() {
        io.shutdownNow()
    }
}
