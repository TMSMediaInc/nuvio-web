package com.nuvio.app.core.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.FocusManager
import androidx.compose.ui.platform.LocalFocusManager
import com.nuvio.app.controller.BrowserSounds
import com.nuvio.app.controller.ControllerDirection
import com.nuvio.app.controller.ControllerEvent
import com.nuvio.app.controller.ControllerFocusEngine
import com.nuvio.app.controller.ControllerManager
import com.nuvio.app.controller.ControllerScreenType
import com.nuvio.app.controller.XboxButton
import com.nuvio.app.controller.audio.ControllerSoundPlayer
import com.nuvio.app.controller.audio.ControllerSoundSettings
import com.nuvio.app.controller.rememberIsControllerNavigationActive
import com.nuvio.app.controller.runGamepads
import com.nuvio.app.features.player.PlayerCommand
import com.nuvio.app.features.player.PlayerControllerBridge
import com.nuvio.app.web.isPhone
import com.nuvio.app.web.nowMs
import kotlin.js.JsAny
import kotlinx.coroutines.delay

private fun isTyping(): Boolean = js("globalThis.nuvioInput.isTyping()")
private fun pressEnter(): Unit = js("globalThis.nuvioInput.pressEnter()")
private fun onKey(handler: (String, Boolean, Boolean, Boolean) -> Boolean): JsAny = js("globalThis.nuvioInput.onKey(handler)")
private fun hidePointer(onUsed: () -> Unit): JsAny = js("globalThis.nuvioInput.hidePointer(onUsed)")
private fun undo(action: JsAny): Unit = js("{ action(); }")

private const val EscapeDebounceMs = 300L
private var seededRoute = -1

private fun FocusManager.seedRouteFocusIfNeeded(): Boolean {
    val generation = ControllerFocusEngine.routeGeneration.value
    if (seededRoute == generation) return false
    seededRoute = generation
    clearFocus(force = true)
    return moveFocus(FocusDirection.Next)
}

private fun FocusManager.moveSpatialFocus(direction: ControllerDirection): Boolean {
    val to = when (direction) {
        ControllerDirection.Left -> FocusDirection.Left
        ControllerDirection.Right -> FocusDirection.Right
        ControllerDirection.Up -> FocusDirection.Up
        ControllerDirection.Down -> FocusDirection.Down
    }
    if (moveFocus(to)) return true
    if (!FocusPresence.hasAnyFocus) {
        clearFocus(force = true)
        if (moveFocus(FocusDirection.Next)) return moveFocus(to)
    }
    return seedRouteFocusIfNeeded() && moveFocus(to)
}

/** Desktop's keyboard and gamepad behaviour (PlatformKeyboardNavigation.desktop.kt) on browser events. */
@Composable
actual fun PlatformKeyboardNavigationHost() {
    if (isPhone) return
    val focusManager = LocalFocusManager.current
    val activeFocusManager = { ComposePopupFocus.active ?: focusManager }

    DisposableEffect(Unit) {
        ControllerSoundSettings.ensureLoaded()
        ControllerSoundPlayer.backend = BrowserSounds
        onDispose { ControllerSoundPlayer.backend = null }
    }
    LaunchedEffect(Unit) { runGamepads() }

    val navigationActive = rememberIsControllerNavigationActive()
    DisposableEffect(navigationActive) {
        val restore = if (navigationActive) hidePointer { ControllerManager.forceDeactivateController() } else null
        onDispose { restore?.let(::undo) }
    }

    LaunchedEffect(Unit) {
        ControllerFocusEngine.routeGeneration.collect {
            delay(180)
            if (ControllerFocusEngine.hasInteractiveContent || FocusPresence.hasAnyFocus) return@collect
            focusManager.clearFocus(force = true)
            if (!ContentEntry.request()) focusManager.moveFocus(FocusDirection.Next)
        }
    }

    LaunchedEffect(focusManager) {
        ControllerManager.unhandledEvents.collect { event ->
            if (event is ControllerEvent.Navigate) {
                ControllerManager.notifyNavigationInput()
                val vertical = event.direction == ControllerDirection.Up || event.direction == ControllerDirection.Down
                if (activeFocusManager().moveSpatialFocus(event.direction)) {
                    ControllerSoundPlayer.playNavigate()
                } else if (vertical) {
                    ControllerFocusEngine.scrollActivePage(down = event.direction == ControllerDirection.Down)
                }
            } else if (event is ControllerEvent.ButtonPressed && event.button == XboxButton.A) {
                ControllerSoundPlayer.playSelect()
                pressEnter()
            } else if (event is ControllerEvent.ButtonPressed && event.button == XboxButton.B) {
                ControllerSoundPlayer.playBack()
                DesktopEscapeShortcut.onBack?.invoke()
            }
        }
    }

    DisposableEffect(Unit) {
        var lastEscape = 0L

        fun handle(key: String, command: Boolean, shift: Boolean, alt: Boolean): Boolean {
            val inPlayer = ControllerManager.screenContext.value.screenType == ControllerScreenType.Player
            if (key == "Escape") {
                val now = nowMs()
                if (now - lastEscape < EscapeDebounceMs) return true
                lastEscape = now
                val back = DesktopEscapeShortcut.onBack ?: return false
                back()
                return true
            }
            if (inPlayer && (key == " " || key == "Enter") && PlayerControllerBridge.dispatch(PlayerCommand.TogglePlayback)) return true
            if (!inPlayer && !alt) {
                val shortcut = when {
                    command && !shift && key.lowercase() == "k" -> XboxButton.Y
                    command && !shift && key.lowercase() == "b" -> XboxButton.Menu
                    (key == "ContextMenu" || shift && key == "F10") && !isTyping() -> XboxButton.X
                    else -> null
                }
                if (shortcut != null && ControllerManager.dispatchKeyboardShortcut(shortcut)) return true
            }
            if (key == "Enter") return !isTyping() && ControllerManager.dispatchKeyboardSelect()
            if (key == "Tab") {
                ControllerFocusEngine.clearFocus()
                ControllerManager.notifyNavigationInput()
                return false
            }
            val direction = when (key) {
                "ArrowLeft" -> ControllerDirection.Left
                "ArrowRight" -> ControllerDirection.Right
                "ArrowUp" -> ControllerDirection.Up
                "ArrowDown" -> ControllerDirection.Down
                else -> return false
            }
            val horizontal = direction == ControllerDirection.Left || direction == ControllerDirection.Right
            // Alt+Left and Cmd+Left are the browser's own Back.
            if (alt || command) return false
            if ((horizontal || shift) && isTyping()) return false

            if (inPlayer) {
                val playback = when (direction) {
                    ControllerDirection.Left -> PlayerCommand.SeekBack
                    ControllerDirection.Right -> PlayerCommand.SeekForward
                    ControllerDirection.Up -> PlayerCommand.VolumeUp
                    ControllerDirection.Down -> PlayerCommand.VolumeDown
                }
                if (PlayerControllerBridge.dispatch(playback)) {
                    ControllerManager.notifyNavigationInput()
                    ControllerSoundPlayer.playNavigate()
                    return true
                }
            }
            if (ControllerManager.dispatchKeyboardNavigation(direction)) {
                if (isTyping() && ControllerFocusEngine.focusedNodeSnapshot.value?.isTextInput == false) activeFocusManager().clearFocus()
                return true
            }
            ControllerManager.notifyNavigationInput()
            if (activeFocusManager().moveSpatialFocus(direction)) {
                ControllerSoundPlayer.playNavigate()
            } else if (!horizontal) {
                ControllerFocusEngine.scrollActivePage(down = direction == ControllerDirection.Down)
            }
            return true
        }

        val listener = onKey(::handle)
        focusManager.moveFocus(FocusDirection.Next)
        onDispose { undo(listener) }
    }
}
