package com.nuvio.app.features.addons

import com.nuvio.app.core.storage.DesktopStorage
import com.nuvio.app.web.webRequest
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import nuvio.composeapp.generated.resources.*
import org.jetbrains.compose.resources.getString

internal actual object AddonStorage {
    private val store = DesktopStorage.store("nuvio_addons")
    private val json = Json { ignoreUnknownKeys = true }

    actual fun loadInstalledAddonUrls(profileId: Int): List<String> =
        store.getString("installed_addon_urls_$profileId")
            ?.let { payload -> runCatching { json.decodeFromString<List<String>>(payload) }.getOrNull() }
            ?: emptyList()

    actual fun saveInstalledAddonUrls(profileId: Int, urls: List<String>) {
        store.putString("installed_addon_urls_$profileId", json.encodeToString(urls))
    }

    actual fun loadAddonEnabledStates(profileId: Int): Map<String, Boolean> =
        store.getString("addon_enabled_states_$profileId")
            ?.let { payload -> runCatching { json.decodeFromString<Map<String, Boolean>>(payload) }.getOrNull() }
            ?: emptyMap()

    actual fun saveAddonEnabledStates(profileId: Int, states: Map<String, Boolean>) {
        store.putString("addon_enabled_states_$profileId", json.encodeToString(states))
    }
}

private const val TruncationSuffix = "\n...[truncated]"

actual suspend fun httpGetText(url: String): String =
    textRequest("GET", url, mapOf("Accept" to "application/json"))

actual suspend fun httpPostJson(url: String, body: String): String =
    textRequest("POST", url, mapOf("Accept" to "application/json", "Content-Type" to "application/json"), body)

actual suspend fun httpGetTextWithHeaders(url: String, headers: Map<String, String>): String =
    textRequest("GET", url, mapOf("Accept" to "application/json") + headers)

actual suspend fun httpPostJsonWithHeaders(url: String, body: String, headers: Map<String, String>): String =
    textRequest("POST", url, mapOf("Accept" to "application/json", "Content-Type" to "application/json") + headers, body)

actual suspend fun httpRequestRaw(
    method: String,
    url: String,
    headers: Map<String, String>,
    body: String,
    followRedirects: Boolean,
    maxResponseBodyBytes: Int,
    bodyBytes: ByteArray?,
): RawHttpResponse {
    val response = webRequest(method, url, headers, bodyBytes ?: body.encodeToByteArray(), followRedirects)
    val limit = maxResponseBodyBytes.coerceAtLeast(0)
    val truncated = response.body.size > limit
    val bytes = if (truncated) response.body.copyOf(limit) else response.body
    return RawHttpResponse(
        status = response.status,
        statusText = response.statusText,
        url = response.url,
        body = bytes.decodeToString() + if (truncated) TruncationSuffix else "",
        headers = response.headers,
        bodyBytes = bytes,
    )
}

private suspend fun textRequest(method: String, url: String, headers: Map<String, String>, body: String = ""): String {
    val response = webRequest(method, url, headers, body.encodeToByteArray())
    if (response.status !in 200..299) error(getString(Res.string.network_request_failed_http, response.status))
    val payload = response.body.decodeToString()
    check(payload.isNotBlank()) { getString(Res.string.network_empty_response_body) }
    return payload
}
