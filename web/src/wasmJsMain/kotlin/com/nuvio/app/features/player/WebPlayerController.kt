package com.nuvio.app.features.player

import androidx.compose.ui.graphics.Color
import com.nuvio.app.core.storage.DesktopStorage
import com.nuvio.app.core.ui.isFullscreenActionActiveNow
import com.nuvio.app.core.ui.toggleFullscreenAction
import com.nuvio.app.features.player.desktop.NativeControlsStructureKey
import com.nuvio.app.features.player.desktop.coerceDesktopPlayerVolumeLevel
import com.nuvio.app.features.player.desktop.nativeControlsStructureKey
import com.nuvio.app.features.player.desktop.toControlsJson
import com.nuvio.app.features.player.desktop.toMpvSubtitleShadow
import com.nuvio.app.features.player.desktop.toPlayerControlsAction
import kotlin.io.encoding.Base64
import kotlin.math.roundToInt
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private val json = Json { ignoreUnknownKeys = true }
private val volumeStore = DesktopStorage.store("nuvio_player_runtime")

/** The browser's counterpart of Desktop's NativePlayerController: same events, same fallbacks. */
internal class WebPlayerController(withControls: Boolean) : PlayerEngineController {
    private var js: JsPlayer? = null
    private var source: JsonObject? = null
    private var volume = (volumeStore.getFloat("volume_level") ?: 1f).coerceDesktopPlayerVolumeLevel()
    private var controls = PlayerControlsState()
    private var sentControls: NativeControlsStructureKey? = null

    var onAction: (PlayerControlsAction) -> Boolean = { false }
    var onEvent: (String, Double) -> Boolean = { _, _ -> false }
    var onScrubChange: (Long) -> Boolean = { false }
    var onScrubFinished: (Long) -> Boolean = { false }
    var onError: (String?) -> Unit = {}

    init {
        js = createJsPlayer(withControls, ::handleEvent) { onError(it) }
        js?.setVolume(volume.toDouble())
    }

    fun open(
        url: String,
        audioUrl: String?,
        headers: Map<String, String>,
        clearKeys: String?,
        type: String?,
        play: Boolean,
        startMs: Long,
        startFraction: Float?,
    ) {
        val next = buildJsonObject {
            put("url", url)
            put("audioUrl", audioUrl)
            put("headers", JsonObject(headers.mapValues { JsonPrimitive(it.value) }))
            put("clearKeys", clearKeys)
            put("type", type)
            put("play", play)
            put("startMs", startMs)
            put("startFraction", startFraction)
        }
        source = next
        onError(null)
        js?.open(next.toString())
    }

    fun setBounds(x: Float, y: Float, width: Float, height: Float) {
        js?.setBounds(x.toDouble(), y.toDouble(), width.toDouble(), height.toDouble())
    }

    fun setResizeMode(mode: PlayerResizeMode) {
        js?.setResizeMode(
            when (mode) {
                PlayerResizeMode.Fit -> 0
                PlayerResizeMode.Fill -> 1
                PlayerResizeMode.Zoom -> 2
                PlayerResizeMode.Stretch -> 3
            },
        )
    }

    fun updateControls(state: PlayerControlsState, force: Boolean = false) {
        controls = state.copy(volumeLevel = volume)
        val fullscreen = isFullscreenActionActiveNow()
        val key = NativeControlsStructureKey(controls.nativeControlsStructureKey(), fullscreen, false)
        if (!force && key == sentControls) return
        sentControls = key
        js?.setControls(controls.toControlsJson(fullscreen) {})
    }

    fun refreshControls() = updateControls(controls, force = true)

    fun snapshot(): PlayerPlaybackSnapshot {
        val state = js?.snapshot()?.let { json.decodeFromString<JsState>(it) } ?: return PlayerPlaybackSnapshot(isLoading = true)
        return PlayerPlaybackSnapshot(
            isLoading = state.isLoading,
            isPlaying = state.isPlaying,
            isEnded = state.isEnded,
            durationMs = state.durationMs,
            positionMs = state.positionMs,
            bufferedPositionMs = state.bufferedMs,
            playbackSpeed = state.speed,
            videoWidth = state.width,
            videoHeight = state.height,
        )
    }

    fun dispose() {
        js?.close()
        js = null
        jsNowPlaying("", "", "")
        focusApp()
    }

    private fun handleEvent(type: String, value: Double) {
        when (type) {
            "scrubChange" -> onScrubChange(value.toLong())
            "scrubFinish" -> if (!onScrubFinished(value.toLong())) seekTo(value.toLong())
            "toggleFullscreen" -> if (!onEvent(type, value)) toggleFullscreenAction()
            "dragWindow", "resizeWindow" -> Unit
            "volumeChange" -> setVolume(value.toFloat(), remember = true)
            "volumeChangeTemporary" -> setVolume(value.toFloat(), remember = false)
            "setPlaybackSpeed" -> if (!onEvent(type, value)) setPlaybackSpeed(value.toFloat())
            else -> {
                if (onEvent(type, value)) return
                val action = type.toPlayerControlsAction() ?: return
                if (!onAction(action)) fallback(action)
            }
        }
    }

    private fun fallback(action: PlayerControlsAction) {
        when (action) {
            PlayerControlsAction.TogglePlayback, PlayerControlsAction.KeyboardTogglePlayback ->
                if (snapshot().let { it.isPlaying && !it.isEnded }) pause() else play()
            PlayerControlsAction.SeekBack, PlayerControlsAction.KeyboardSeekBack -> seekBy(-10_000L)
            PlayerControlsAction.SeekForward, PlayerControlsAction.KeyboardSeekForward -> seekBy(10_000L)
            PlayerControlsAction.KeyboardVolumeDown -> setVolume(volume - 0.1f, remember = true)
            PlayerControlsAction.KeyboardVolumeUp -> setVolume(volume + 0.1f, remember = true)
            PlayerControlsAction.PictureInPicture -> togglePlayerPictureInPicture()
            PlayerControlsAction.Speed -> {
                val speeds = listOf(1f, 1.25f, 1.5f, 2f)
                val now = snapshot().playbackSpeed
                setPlaybackSpeed(speeds.firstOrNull { it > now + 0.01f } ?: speeds.first())
            }
            else -> Unit
        }
    }

    private fun setVolume(level: Float, remember: Boolean) {
        volume = level.coerceDesktopPlayerVolumeLevel()
        if (remember) volumeStore.putFloat("volume_level", volume)
        js?.setVolume(volume.toDouble())
        updateControls(controls)
    }

    override fun play() { js?.play() }
    override fun pause() { js?.pause() }
    override fun seekTo(positionMs: Long) { js?.seek(positionMs.coerceAtLeast(0L).toDouble()) }
    override fun seekBy(offsetMs: Long) = seekTo(snapshot().positionMs + offsetMs)
    override fun setPlaybackSpeed(speed: Float) { js?.setSpeed(speed.toDouble()) }
    override fun setMuted(muted: Boolean) { js?.setMuted(muted) }

    override fun adjustVolumeBy(deltaFraction: Float): Boolean {
        setVolume(volume + deltaFraction, remember = true)
        return true
    }

    override fun retry() {
        val last = source ?: return
        val position = snapshot().positionMs
        onError(null)
        js?.open(JsonObject(last + mapOf("startMs" to JsonPrimitive(position), "play" to JsonPrimitive(true))).toString())
    }

    override fun playWithoutAudio() {
        source?.let { source = JsonObject(it + ("audioOff" to JsonPrimitive(true))) }
        retry()
    }

    private fun tracks(read: (JsPlayer) -> String): List<JsTrack> =
        js?.let { runCatching { json.decodeFromString<List<JsTrack>>(read(it)) }.getOrNull() }.orEmpty()

    override fun getAudioTracks(): List<AudioTrack> = tracks(::jsAudioTracks).map {
        AudioTrack(index = it.index, id = it.id, label = it.label, language = it.language.ifBlank { null }, isSelected = it.selected)
    }

    override fun getSubtitleTracks(): List<SubtitleTrack> = tracks(::jsSubtitleTracks).map {
        SubtitleTrack(
            index = it.index,
            id = it.id,
            label = it.label.takeUnless { label -> label.equals(it.language, ignoreCase = true) }.orEmpty(),
            language = it.language.ifBlank { null },
            isSelected = it.selected,
            isForced = it.forced || inferForcedSubtitleTrack(label = it.label, language = it.language, trackId = it.id),
            formatBadge = subtitleFormatBadgeForCodec(it.codec),
        )
    }

    override fun applyAudioLanguagePreferences(languages: List<String>) {
        findPreferredAudioTrackIndex(getAudioTracks(), languages).takeIf { it >= 0 }?.let(::selectAudioTrack)
    }

    override fun selectAudioTrack(index: Int) { js?.selectAudio(index) }
    override fun selectSubtitleTrack(index: Int) { js?.selectSubtitle(index) }
    override fun setSubtitleUri(url: String) { js?.setExternalSubtitle(url) }
    override fun clearExternalSubtitle() { js?.clearExternal() }
    override fun clearExternalSubtitleAndSelect(trackIndex: Int) {
        js?.clearExternal()
        selectSubtitleTrack(trackIndex)
    }
    override fun setSubtitleVisible(visible: Boolean) { js?.let { setJsSubtitlesVisible(it, visible) } }
    override fun setSubtitleDelayMs(delayMs: Int) {
        js?.let { setJsSubtitleOffset(it, delayMs.coerceIn(SUBTITLE_DELAY_MIN_MS, SUBTITLE_DELAY_MAX_MS).toDouble()) }
    }

    override fun applySubtitleStyle(style: SubtitleStyleState, useLibass: Boolean) {
        val shadow = style.toMpvSubtitleShadow()
        val fontId = style.appearance.fontId
        val font = SubtitleFontStorage.read(fontId)
        js?.setStyle(
            buildJsonObject {
                put("size", (style.fontSizeSp * 3f).coerceIn(18f, 120f))
                put("bold", style.bold)
                put("bottom", (style.bottomOffset / 2).coerceIn(-50, 100))
                put("color", style.textColor.css())
                put("background", style.backgroundColor.css())
                put("outline", shadow.outlineSize)
                put("outlineColor", argbToCss(shadow.outlineColor))
                put("shadow", shadow.offset)
                put("shadowBlur", shadow.blur)
                put("shadowColor", argbToCss(shadow.color))
                put("stripSdh", style.stripSdh)
                put("fontId", fontId.filter { it.isLetterOrDigit() || it == '-' })
                put("font", font?.let { "data:font/ttf;base64," + Base64.encode(it) })
            }.toString(),
        )
    }

    override fun updateNowPlayingMetadata(info: PlayerNowPlayingInfo) {
        jsNowPlaying(info.title, info.subtitle.orEmpty(), info.artworkUrl.orEmpty())
    }
    override fun clearNowPlayingInfo() = jsNowPlaying("", "", "")

    override suspend fun getMediaInfo(): PlayerMediaInfo {
        val info = js?.mediaInfo()?.let { json.decodeFromString<JsMedia>(it) } ?: return PlayerMediaInfo()
        return PlayerMediaInfo(
            videoCodec = info.videoCodec.ifBlank { null }?.uppercase(),
            videoWidth = info.width.takeIf { it > 0 },
            videoHeight = info.height.takeIf { it > 0 },
            videoFrameRate = info.frameRate.takeIf { it > 0f },
            videoBitrate = info.bitrate.roundToInt().takeIf { it > 0 },
            audioCodec = info.audioCodec.ifBlank { null }?.uppercase(),
            audioChannels = info.channels.takeIf { it > 0 },
        )
    }
}

private fun Color.css(): String =
    "rgba(${(red * 255).roundToInt()},${(green * 255).roundToInt()},${(blue * 255).roundToInt()},$alpha)"

/** mpv writes colours as #AARRGGBB, CSS as #RRGGBBAA. */
private fun argbToCss(value: String): String = "#" + value.substring(3) + value.substring(1, 3)

@Serializable
private data class JsState(
    val isLoading: Boolean, val isPlaying: Boolean, val isEnded: Boolean,
    val durationMs: Long, val positionMs: Long, val bufferedMs: Long,
    val speed: Float, val width: Int, val height: Int,
)

@Serializable
private data class JsTrack(
    val index: Int, val id: String, val label: String = "", val language: String = "",
    val codec: String = "", val selected: Boolean = false, val forced: Boolean = false,
)

@Serializable
private data class JsMedia(
    val videoCodec: String = "", val width: Int = 0, val height: Int = 0, val bitrate: Double = 0.0,
    val frameRate: Float = 0f, val audioCodec: String = "", val channels: Int = 0,
)
