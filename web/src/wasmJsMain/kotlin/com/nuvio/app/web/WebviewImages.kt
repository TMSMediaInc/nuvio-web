package com.nuvio.app.web

/** Desktop inlines pictures from its own disk for the controls page; the browser has none. */
@Suppress("UNUSED_PARAMETER")
internal object WebviewImages {
    fun resolve(url: String, onReady: () -> Unit): String = url
}

/** Desktop offers picture-in-picture on the first two; browsers have it as well. */
internal enum class DesktopHostOs { MACOS, WINDOWS; companion object { val current = WINDOWS } }

internal object DesktopPlayerPictureInPicture { const val isEnabled = false }
