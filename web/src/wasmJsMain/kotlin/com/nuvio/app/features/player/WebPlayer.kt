package com.nuvio.app.features.player

import kotlin.js.JsAny

/** One player made by player.js. */
internal external interface JsPlayer : JsAny {
    fun open(source: String)
    fun play()
    fun pause()
    fun seek(ms: Double)
    fun setSpeed(speed: Double)
    fun setVolume(level: Double)
    fun setMuted(muted: Boolean)
    fun setResizeMode(mode: Int)
    fun setBounds(x: Double, y: Double, width: Double, height: Double)
    fun setControls(json: String)
    fun setStyle(json: String)
    fun selectAudio(index: Int)
    fun selectSubtitle(index: Int)
    fun setExternalSubtitle(url: String)
    fun clearExternal()
    fun snapshot(): String
    fun mediaInfo(): String
    fun stop()
    fun close()
}

internal fun createJsPlayer(withControls: Boolean, onEvent: (String, Double) -> Unit, onError: (String) -> Unit): JsPlayer =
    js("globalThis.nuvioPlayer.create(withControls, onEvent, onError)")
internal fun jsAudioTracks(player: JsPlayer): String = js("JSON.stringify(player.audioTracks())")
internal fun jsSubtitleTracks(player: JsPlayer): String = js("JSON.stringify(player.subtitleTracks())")
internal fun setJsSubtitleOffset(player: JsPlayer, ms: Double): Unit = js("{ player.delay = ms; }")
internal fun setJsSubtitlesVisible(player: JsPlayer, visible: Boolean): Unit = js("{ player.subtitlesVisible = visible; }")
internal fun jsNowPlaying(title: String, subtitle: String, artwork: String): Unit =
    js("globalThis.nuvioPlayer.nowPlaying(title, subtitle, artwork)")
internal fun focusApp(): Unit = js("{ const c = document.querySelector('#app canvas') || document.querySelector('#app compose-component'); if (c && c.focus) c.focus(); }")
