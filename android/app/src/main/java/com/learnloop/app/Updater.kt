package com.learnloop.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

/**
 * In-app updates for the sideloaded APK: download the latest build from GitHub Releases and
 * hand it to Android's installer. Same signing key and a higher versionCode, so it installs
 * over the current app and keeps its data.
 */
object Updater {
    private const val REPO = "Gokul02k/learnloop"
    const val MANIFEST_URL = "https://github.com/$REPO/releases/download/latest/version.json"
    private const val APK_URL = "https://github.com/$REPO/releases/download/latest/LearnLoop.apk"

    fun versionCode(ctx: Context): Long =
        PackageInfoCompat.getLongVersionCode(ctx.packageManager.getPackageInfo(ctx.packageName, 0))

    private fun canInstall(ctx: Context) = ctx.packageManager.canRequestPackageInstalls()

    /**
     * Blocking: downloads the APK and launches the installer. Call off the main thread.
     * Returns {ok} | {needsPermission} | {upToDate} | {error}.
     */
    fun downloadAndInstall(ctx: Context): JSONObject {
        if (!canInstall(ctx)) {
            // Opens the "Install unknown apps" switch for LearnLoop.
            try {
                ctx.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${ctx.packageName}"))
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            } catch (ignored: Exception) {
            }
            return JSONObject().put("needsPermission", true)
        }
        val dir = File(ctx.cacheDir, "updates").apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() }
        val apk = File(dir, "LearnLoop.apk")

        try {
            val conn = URL(APK_URL).openConnection() as HttpURLConnection
            conn.connectTimeout = 20_000
            conn.readTimeout = 60_000
            conn.instanceFollowRedirects = true
            try {
                val status = conn.responseCode
                if (status !in 200..299) return fail("Download failed (HTTP $status).")
                val total = conn.contentLengthLong
                var done = 0L
                conn.inputStream.use { input ->
                    apk.outputStream().use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                            done += n
                        }
                    }
                }
                if (total > 0 && done != total) return fail("The download was interrupted. Try again.")
            } finally {
                conn.disconnect()
            }
        } catch (e: Exception) {
            return fail("Could not download the update: ${e.message ?: e.javaClass.simpleName}")
        }

        // Make sure it really is a newer LearnLoop before asking Android to install it.
        val archive = ctx.packageManager.getPackageArchiveInfo(apk.path, 0)
            ?: return fail("The downloaded file isn't a valid app. Try again later.")
        if (archive.packageName != ctx.packageName) return fail("The download isn't LearnLoop.")
        if (PackageInfoCompat.getLongVersionCode(archive) <= versionCode(ctx)) return JSONObject().put("upToDate", true)

        return try {
            val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", apk)
            ctx.startActivity(
                Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            )
            JSONObject().put("ok", true)
        } catch (e: Exception) {
            fail("Android's installer could not be opened.")
        }
    }

    private fun fail(msg: String) = JSONObject().put("error", msg)
}
