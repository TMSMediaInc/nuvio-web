package com.nuvio.app.features.player

import androidx.compose.runtime.Composable
import com.nuvio.app.core.ui.isFullscreenActionActive

internal actual val isPlayerFullscreenSupported: Boolean = canFullscreen()

@Composable
internal actual fun isPlayerFullscreen(): Boolean = isFullscreenActionActive()

internal actual fun togglePlayerFullscreen() = toggle()

private fun canFullscreen(): Boolean = js("nuvioPlayer.canFullscreen")
private fun toggle(): Unit = js("nuvioPlayer.toggleFullscreen()")
