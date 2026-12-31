package com.nuvio.app.features.player

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.platform.Font
import androidx.compose.ui.unit.IntSize
import com.nuvio.app.core.storage.DesktopStorage
import com.nuvio.app.web.decimalSeparator
import com.nuvio.app.web.deviceLanguage
import kotlin.io.encoding.Base64
import kotlin.io.encoding.ExperimentalEncodingApi

internal actual object DeviceLanguagePreferences {
    actual fun preferredLanguageCodes(): List<String> = listOf(deviceLanguage())
}

internal actual fun decimalSeparatorFor(languageTag: String): Char = decimalSeparator(languageTag).first()

actual object SubtitleCacheProvider {
    actual suspend fun cacheForExternalPlayer(subtitles: List<SubtitleInput>): List<SubtitleInput>? = subtitles
}

internal actual object ExternalPlayerPlatform {
    actual fun defaultPlayerId(): String? = null
    actual fun availablePlayers(refresh: Boolean): List<ExternalPlayerApp> = emptyList()
    actual suspend fun chooseCustomPlayer(title: String): ExternalPlayerApp? = null
    actual fun open(request: ExternalPlayerPlaybackRequest, playerId: String?): ExternalPlayerOpenResult =
        ExternalPlayerOpenResult.NoPlayerAvailable
    actual fun buildIntent(request: ExternalPlayerPlaybackRequest, playerId: String?): ExternalPlayerIntentResult =
        ExternalPlayerIntentResult.NotConfigured
}

@Composable
actual fun rememberExternalPlayerLauncher(
    onResult: (ExternalPlaybackResult?) -> Unit,
): (ExternalPlayerIntentResult.Success) -> Boolean = { false }

@OptIn(ExperimentalEncodingApi::class)
internal actual object SubtitleFontStorage {
    private val store = DesktopStorage.store("nuvio_subtitle_fonts")
    actual fun defaultFamily(): FontFamily = FontFamily.SansSerif
    actual fun read(name: String): ByteArray? = store.getString(name)?.let(Base64::decode)
    actual fun write(name: String, bytes: ByteArray) = store.putString(name, Base64.encode(bytes))
    actual fun remove(name: String) = store.putString(name, null)
    actual fun fontFamily(id: String): FontFamily? = read(id)?.let { FontFamily(Font(id, it)) }
    actual fun lineHeightEm(id: String): Float? = if (id.startsWith("custom-")) read(id)?.let(::subtitleFontLineHeightEm) else null
}

/** Opens a file picker and passes the font's name and base64 content on. */
private fun pickFont(onPicked: (String, String) -> Unit): Unit =
    js("{ const i = document.createElement('input'); i.type = 'file'; i.accept = '.ttf,.otf'; i.onchange = () => { const f = i.files[0]; if (!f) return; const r = new FileReader(); r.onload = () => onPicked(f.name, r.result.slice(r.result.indexOf(',') + 1)); r.readAsDataURL(f); }; i.click(); }")

@OptIn(ExperimentalEncodingApi::class)
@Composable
internal actual fun rememberSubtitleFontImporter(onResult: (Result<SubtitleFont>) -> Unit): () -> Unit {
    val latest = rememberUpdatedState(onResult)
    return { pickFont { name, data -> latest.value(runCatching { SubtitleFonts.import(name, Base64.decode(data)) }) } }
}

private fun lockLandscape(): Unit =
    js("{ try { const p = screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape'); if (p) p.catch(() => {}); } catch (e) {} }")
private fun unlockOrientation(): Unit = js("{ try { screen.orientation.unlock(); } catch (e) {} }")

@Composable
actual fun LockPlayerToLandscape() {
    DisposableEffect(Unit) {
        lockLandscape()
        onDispose { unlockOrientation() }
    }
}

@Composable
actual fun FullscreenPlayerDialog(onDismiss: () -> Unit, content: @Composable () -> Unit) = content()

@Composable
actual fun HidePlayerSystemBars() = Unit

private fun keepAwake(enabled: Boolean): Unit =
    js("{ if (globalThis.nuvioPlayer) globalThis.nuvioPlayer.keepAwake(enabled); }")

@Composable
actual fun EnterImmersivePlayerMode(keepScreenAwake: Boolean) {
    LaunchedEffect(keepScreenAwake) { keepAwake(keepScreenAwake) }
    DisposableEffect(Unit) { onDispose { keepAwake(false) } }
}

@Composable
actual fun ManagePlayerPictureInPicture(isPlaying: Boolean, videoSize: IntSize) = Unit

private fun togglePip(): Unit = js("{ if (globalThis.nuvioPlayer) globalThis.nuvioPlayer.togglePip(); }")
actual fun togglePlayerPictureInPicture() = togglePip()

/** The browser floats the video by itself; the page keeps its controls. */
@Composable
actual fun rememberIsInPictureInPicture(): Boolean = false

@Composable
internal actual fun rememberAudioOutputKey(enabled: Boolean): String? = null

@Composable
internal actual fun rememberPlatformPlayerGestureController(): PlayerGestureController? = null

private const val HashChunk = 65_536L

/** OpenSubtitles hash: size plus the 64-bit little-endian sums of the first and last 64 KB. */
internal actual suspend fun computeVideoHash(url: String, headers: Map<String, String>): Pair<String, Long>? = runCatching {
    val clean = headers.filterKeys { !it.equals("Range", true) }
    val head = com.nuvio.app.web.webRequest("GET", com.nuvio.app.web.relayUrl(url, clean), mapOf("Range" to "bytes=0-${HashChunk - 1}"))
    if (head.status != 206) return null
    val size = head.headers["content-range"]?.substringAfterLast('/')?.toLongOrNull() ?: return null
    if (size < HashChunk * 2) return null
    val tail = com.nuvio.app.web.webRequest("GET", com.nuvio.app.web.relayUrl(url, clean), mapOf("Range" to "bytes=${size - HashChunk}-${size - 1}"))
    if (tail.status != 206) return null
    var hash = size.toULong()
    for (block in listOf(head.body, tail.body)) {
        for (start in 0 until block.size / 8 * 8 step 8) {
            var word = 0uL
            for (i in 7 downTo 0) word = (word shl 8) or (block[start + i].toInt() and 255).toULong()
            hash += word
        }
    }
    hash.toString(16).padStart(16, '0') to size
}.getOrNull()
