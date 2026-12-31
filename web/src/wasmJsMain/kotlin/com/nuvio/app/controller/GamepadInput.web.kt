package com.nuvio.app.controller

import com.nuvio.app.controller.audio.ControllerSoundPlayer
import com.nuvio.app.controller.audio.ControllerSoundSettings
import com.nuvio.app.web.nowMs
import kotlin.math.abs
import kotlinx.coroutines.delay

private fun readPads(): String = js("globalThis.nuvioInput.pads()")
private fun pageInFront(): Boolean = js("globalThis.nuvioInput.inFront()")
private fun playSound(name: String): Unit = js("globalThis.nuvioInput.sound(name)")

/** Button order of the browser's "standard" gamepad. */
private val buttonOrder = listOf(
    XboxButton.A, XboxButton.B, XboxButton.X, XboxButton.Y, XboxButton.LB, XboxButton.RB, XboxButton.LT, XboxButton.RT,
    XboxButton.View, XboxButton.Menu, XboxButton.LS, XboxButton.RS,
)
private val directionOrder = listOf(ControllerDirection.Up, ControllerDirection.Down, ControllerDirection.Left, ControllerDirection.Right)

/** Reads gamepads while one is connected; the button and stick rules are Desktop's own. */
internal suspend fun runGamepads() {
    val pads = mutableMapOf<String, GamepadState.PadState>()
    val scroll = GamepadState.AnalogScrollState()
    var inFront = true
    while (true) {
        val connected = readPads().split(';').filter(String::isNotEmpty).map { it.split(':') }
        if (connected.size != ControllerManager.connectedControllerCount.value) ControllerManager.updateConnectedCount(connected.size)
        pads.keys.retainAll(connected.map { it[0] }.toSet())
        if (connected.isEmpty()) {
            delay(1_000)
            continue
        }
        val nowInFront = pageInFront() && controllerInputEnabled
        if (inFront && !nowInFront) {
            pads.values.forEach { it.releaseAll() }
            scroll.stop()
        }
        var scrollX = 0f
        var scrollY = 0f
        for ((index, bits, axes) in connected) {
            val pad = pads.getOrPut(index) { GamepadState.PadState() }
            val pressed = bits.toInt()
            val sticks = axes.split(',').map { it.toFloatOrNull() ?: 0f }
            val buttons = buttonOrder.filterIndexedTo(mutableSetOf()) { position, _ -> pressed and (1 shl position) != 0 }
            val directions = GamepadState.directionsFromAxes(sticks.getOrElse(0) { 0f }, sticks.getOrElse(1) { 0f }, pad.activeDirections()) +
                directionOrder.filterIndexed { position, _ -> pressed and (1 shl (12 + position)) != 0 }
            if (!nowInFront) continue
            if (!inFront) pad.suppressHeld(directions, buttons) else pad.update(directions, buttons, nowMs())
            sticks.getOrElse(2) { 0f }.let { if (abs(it) > 0.28f && abs(it) > abs(scrollX)) scrollX = it }
            sticks.getOrElse(3) { 0f }.let { if (abs(it) > 0.28f && abs(it) > abs(scrollY)) scrollY = it }
        }
        if (nowInFront) {
            if (!inFront) scroll.suppressUntilCentered()
            scroll.update(scrollX, scrollY, nowMs())
        }
        inFront = nowInFront
        delay(16)
    }
}

internal object BrowserSounds : ControllerSoundPlayer.Backend {
    private var lastNavigate = 0L

    override fun playNavigate() {
        val now = nowMs()
        if (now - lastNavigate < 60L) return
        lastNavigate = now
        play("navigate")
    }

    override fun playSelect() = play("select")
    override fun playBack() = play("back")

    private fun play(name: String) {
        if (ControllerSoundSettings.isEnabled()) playSound(name)
    }
}
