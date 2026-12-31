package com.nuvio.app.features.trailer

import com.nuvio.app.web.pageOrigin
import com.nuvio.app.web.relayUrl
import com.nuvio.app.web.webRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull

/**
 * YouTube ties a stream's address to whoever asked for it. The server asks, so the server also has to
 * fetch the video: every address handed to the player is a pass-through one.
 */
internal object TrailerExtractionPlatform {
    val diagnosticsEnabled: Boolean = false

    val defaultHeaders: Map<String, String> = mapOf(
        "accept-language" to "en-US,en;q=0.9",
        "user-agent" to
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
    )

    fun supportsSeparateVideo(candidate: StreamCandidate): Boolean = candidate.ext == "mp4"

    fun supportsSeparateAudio(candidate: StreamCandidate): Boolean = candidate.ext == "m4a"

    fun diagnostic(message: String) = Unit

    fun describeUrl(url: String): String = url.substringBefore('?')

    suspend fun performRequest(
        url: String,
        method: String,
        headers: Map<String, String>,
        body: String?,
        timeoutMillis: Long,
    ): TrailerRequestResponse = withTimeout(timeoutMillis) {
        val sent = if (headers.keys.any { it.equals("user-agent", true) }) headers else headers + ("user-agent" to defaultHeaders.getValue("user-agent"))
        val response = webRequest(method, url, sent, body.orEmpty().encodeToByteArray())
        TrailerRequestResponse(
            ok = response.status in 200..299,
            status = response.status,
            statusText = response.statusText,
            url = response.url,
            body = response.body.decodeToString(),
        )
    }

    suspend fun buildPlaybackSource(
        bestManifest: ManifestCandidate?,
        bestProgressive: StreamCandidate?,
        bestVideo: StreamCandidate?,
        bestAudio: StreamCandidate?,
    ): TrailerPlaybackSource? {
        // A manifest keeps picture and sound together, so it wins unless the separate files are sharper.
        if (bestManifest != null && bestManifest.height >= maxOf(bestVideo?.height ?: 0, bestProgressive?.height ?: 0)) {
            return TrailerPlaybackSource(videoUrl = relayed(bestManifest.manifestUrl), audioUrl = null)
        }
        if (bestVideo != null && bestAudio != null && reachable(bestVideo.url) && reachable(bestAudio.url)) {
            return TrailerPlaybackSource(videoUrl = relayed(bestVideo.url), audioUrl = relayed(bestAudio.url))
        }
        val single = bestManifest?.manifestUrl
            ?: bestProgressive?.url?.takeIf { reachable(it) }
            ?: return null
        return TrailerPlaybackSource(videoUrl = relayed(single), audioUrl = null)
    }

    private fun relayed(url: String): String = pageOrigin() + relayUrl(url, mapOf("User-Agent" to defaultHeaders.getValue("user-agent")))

    private suspend fun reachable(url: String): Boolean = try {
        withTimeoutOrNull(4_000L) { webRequest("GET", url, defaultHeaders + ("Range" to "bytes=0-1023")).status == 206 } == true
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Throwable) {
        false
    }
}
