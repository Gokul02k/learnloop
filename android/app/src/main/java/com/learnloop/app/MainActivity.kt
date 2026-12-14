package com.learnloop.app

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/**
 * The whole app: one WebView showing the bundled LearnLoop front end (assets = ../../static).
 * The learning engine runs in the page; [Bridge] gives it network access and file backup.
 */
class MainActivity : Activity() {

    companion object {
        private const val HOST = "appassets.androidplatform.net"
        const val ORIGIN = "https://$HOST"
    }

    private lateinit var frame: FrameLayout
    private lateinit var web: WebView
    private lateinit var bridge: Bridge
    private var fullscreenView: View? = null
    private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        frame = FrameLayout(this)
        web = WebView(this)
        val fill = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        frame.addView(web, fill)
        setContentView(frame)

        // Keep the page clear of the status bar, navigation bar and keyboard (Android 15 is edge-to-edge).
        ViewCompat.setOnApplyWindowInsetsListener(frame) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true // progress is kept in the page's IndexedDB
            allowFileAccess = false
            allowContentAccess = false
        }
        web.setBackgroundColor(getColor(R.color.ll_bg))

        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return false // the embedded YouTube player loads normally
                if (request.url.host == HOST) return false
                openExternal(request.url.toString()) // every other link opens in the browser or YouTube app
                return true
            }
        }

        // Lets the YouTube player go full screen.
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                if (fullscreenView != null) { callback.onCustomViewHidden(); return }
                fullscreenView = view
                fullscreenCallback = callback
                frame.addView(view, fill)
                web.visibility = View.GONE
            }

            override fun onHideCustomView() = leaveFullscreen()
        }

        Reminder.schedule(this) // in case the alarm was lost (the app was force-stopped)
        bridge = Bridge(this)
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            // Only pages from the app's own origin get the bridge; the YouTube frame does not.
            WebViewCompat.addWebMessageListener(web, "LearnLoopNative", setOf(ORIGIN), bridge)
            web.loadUrl("$ORIGIN/assets/index.html")
        } else {
            web.loadData(
                "<p style='font:18px sans-serif;padding:24px'>LearnLoop needs a newer Android System WebView. " +
                    "Update it in the Play Store, then open LearnLoop again.</p>",
                "text/html", "utf-8",
            )
        }
    }

    private fun leaveFullscreen() {
        val view = fullscreenView ?: return
        frame.removeView(view)
        fullscreenView = null
        web.visibility = View.VISIBLE
        fullscreenCallback?.onCustomViewHidden()
        fullscreenCallback = null
    }

    /** Opens a web link outside the app. Returns false when nothing can open it. */
    fun openExternal(url: String): Boolean {
        val uri = Uri.parse(url)
        if (uri.scheme != "https" && uri.scheme != "http") return false
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
            true
        } catch (e: Exception) {
            false
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        bridge.onFilePicked(requestCode, if (resultCode == RESULT_OK) data?.data else null)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        when {
            fullscreenView != null -> leaveFullscreen()
            web.canGoBack() -> web.goBack()
            else -> moveTaskToBack(true)
        }
    }

    override fun onDestroy() {
        bridge.destroy()
        web.destroy()
        super.onDestroy()
    }
}
