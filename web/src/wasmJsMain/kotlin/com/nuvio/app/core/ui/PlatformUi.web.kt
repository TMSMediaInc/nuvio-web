package com.nuvio.app.core.ui

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.navigationevent.NavigationEventInfo
import androidx.navigationevent.compose.NavigationBackHandler
import androidx.navigationevent.compose.rememberNavigationEventState
import com.nuvio.app.controller.RegisterControllerHandler
import com.nuvio.app.web.isPhone
import com.nuvio.app.web.reloadPage
import kotlinx.browser.document
import kotlinx.coroutines.flow.MutableStateFlow

actual fun platformExitApp() = reloadPage()

private fun safeArea(side: String): Double =
    js("(parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--safe-' + side)) || 0)")

internal actual val nuvioPlatformExtraTopPadding: Dp = 0.dp
internal actual val nuvioPlatformExtraBottomPadding: Dp = 0.dp
internal actual val nuvioBottomNavigationExtraVerticalPadding: Dp = 0.dp

@Composable
internal actual fun nuvioBottomNavigationBarInsets(): WindowInsets =
    if (isPhone) WindowInsets(bottom = safeArea("bottom").dp) else WindowInsets(0.dp)

@Composable
internal actual fun platformPhysicalTopInset(): Dp = safeArea("top").dp

@Composable
internal actual fun ResizeForKeyboard() = Unit

/** iPhone Safari only lets a video go fullscreen, not a page. */
private fun pageFullscreenSupported(): Boolean = js("!!document.documentElement.requestFullscreen")
private fun pageIsFullscreen(): Boolean = js("!!document.fullscreenElement")
private fun togglePageFullscreen(): Unit =
    js("{ const p = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen(); if (p) p.catch(() => {}); }")

private val fullscreenState = MutableStateFlow(false).also { state ->
    document.addEventListener("fullscreenchange") { state.value = pageIsFullscreen() }
}

internal actual val isFullscreenActionSupported: Boolean = pageFullscreenSupported()

@Composable
internal actual fun isFullscreenActionActive(): Boolean {
    val active by fullscreenState.collectAsState()
    return active
}

internal actual fun toggleFullscreenAction() = togglePageFullscreen()

@Composable
actual fun PlatformBackHandler(enabled: Boolean, onBack: () -> Unit) {
    if (enabled) {
        RegisterControllerHandler(onBack = {
            onBack()
            true
        })
    }
    NavigationBackHandler(
        state = rememberNavigationEventState(NavigationEventInfo.None),
        isBackEnabled = enabled,
        onBackCompleted = onBack,
    )
    // BrowserBack routes Escape and the browser's Back button to the newest enabled handler.
    val currentOnBack by rememberUpdatedState(onBack)
    val handler = remember { { currentOnBack() } }
    DisposableEffect(enabled, handler) {
        if (!enabled) return@DisposableEffect onDispose {}
        DesktopEscapeShortcut.push(handler)
        onDispose { DesktopEscapeShortcut.pop(handler) }
    }
}

@Composable
internal actual fun PlatformEscapeShortcut(handler: () -> Unit) {
    val current = rememberUpdatedState(handler)
    DisposableEffect(Unit) {
        val bridged: () -> Unit = { current.value() }
        DesktopEscapeShortcut.register(bridged)
        onDispose { DesktopEscapeShortcut.unregister(bridged) }
    }
}

internal fun isFullscreenActionActiveNow(): Boolean = pageIsFullscreen()
