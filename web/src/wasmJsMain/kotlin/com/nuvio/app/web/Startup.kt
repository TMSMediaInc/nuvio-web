package com.nuvio.app.web

import com.nuvio.app.core.ui.DesktopEscapeShortcut
import kotlinx.browser.window
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import nuvio.composeapp.generated.resources.Res
import nuvio.composeapp.generated.resources.allStringResources
import org.jetbrains.compose.resources.getString
import org.w3c.dom.events.Event

/** Compose keeps every string it has read, so reading each one once makes later reads immediate. */
internal suspend fun preloadStrings() = coroutineScope {
    Res.allStringResources.values.chunked(400).forEach { chunk -> chunk.map { async { runCatching { getString(it) } } }.awaitAll() }
}

private fun pushEntry(): Unit = js("history.pushState({ nuvio: 1 }, '')")

/**
 * The app has one page, so the browser's Back button (and the phone's back gesture) is turned into the
 * app's own Back: one spare history entry absorbs the press and is put back.
 */
internal object BrowserBack {
    fun install() {
        pushEntry()
        window.addEventListener("popstate") { _: Event ->
            pushEntry()
            DesktopEscapeShortcut.onBack?.invoke()
        }
    }
}
