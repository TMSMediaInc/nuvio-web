package com.nuvio.app.features.autosync

import com.nuvio.app.web.webRequest
import kotlinx.coroutines.withTimeout

internal actual suspend fun <T> autoSyncHttpGet(
    url: String,
    headers: Map<String, String>,
    kind: AutoSyncHttpClientKind,
    timeoutMs: Long?,
    block: suspend (AutoSyncHttpResponse) -> T,
): T {
    suspend fun run(): T {
        val response = webRequest("GET", url, headers)
        var position = 0
        val body = object : AutoSyncHttpBody {
            override suspend fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                if (position >= response.body.size) return -1
                val count = minOf(length, response.body.size - position)
                response.body.copyInto(buffer, offset, position, position + count)
                position += count
                return count
            }
        }
        return block(AutoSyncHttpResponse(response.status, response.statusText, response.url, response.headers, body))
    }
    return if (timeoutMs == null) run() else withTimeout(timeoutMs) { run() }
}

private fun charsetSupported(name: String): Boolean =
    js("(() => { try { new TextDecoder(name); return true; } catch (e) { return false; } })()")

/** Bytes cross as Latin-1 text, one character per byte. */
private fun decode(latin1: String, name: String, strict: Boolean): String? =
    js("(() => { try { return new TextDecoder(name, { fatal: strict, ignoreBOM: true }).decode(Uint8Array.from(latin1, c => c.charCodeAt(0))); } catch (e) { return null; } })()")

internal actual fun autoSyncIsCharsetSupported(charsetName: String): Boolean = charsetSupported(charsetName)

internal actual fun autoSyncDecodeBytes(bytes: ByteArray, offset: Int, length: Int, charsetName: String, strict: Boolean): String? =
    decode(CharArray(length) { (bytes[offset + it].toInt() and 255).toChar() }.concatToString(), charsetName, strict)

private fun textUrl(text: String): String = js("URL.createObjectURL(new Blob([text], { type: 'text/plain' }))")
private fun releaseUrl(url: String): Unit = js("URL.revokeObjectURL(url)")

/** Retimed subtitles stay in memory; only the newest is kept. */
internal object BrowserAutoSync : AutoSyncMpvPlatform {
    private var current: String? = null

    override suspend fun writeSubtitleFile(fileName: String, stalePrefix: String, content: String): String {
        current?.let(::releaseUrl)
        return textUrl(content).also { current = it }
    }
}
