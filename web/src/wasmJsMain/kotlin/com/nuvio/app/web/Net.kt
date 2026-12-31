package com.nuvio.app.web

import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.header
import io.ktor.client.request.request
import io.ktor.client.request.setBody
import io.ktor.client.statement.readRawBytes
import io.ktor.http.ContentType
import io.ktor.http.HttpMethod
import io.ktor.http.content.ByteArrayContent

internal class WebResponse(
    val status: Int,
    val statusText: String,
    val url: String,
    val headers: Map<String, String>,
    val body: ByteArray,
)

/** net.js sends every cross-origin fetch through the server; it understands these two headers. */
private const val NoRedirectHeader = "x-nuvio-no-redirect"

private val client by lazy {
    HttpClient {
        expectSuccess = false
        install(HttpTimeout) { requestTimeoutMillis = 60_000 }
    }
}

internal suspend fun webRequest(
    method: String,
    url: String,
    headers: Map<String, String> = emptyMap(),
    body: ByteArray = ByteArray(0),
    followRedirects: Boolean = true,
): WebResponse {
    val verb = method.trim().uppercase().ifBlank { "GET" }
    val response = client.request(url) {
        this.method = HttpMethod(verb)
        var contentType: String? = null
        headers.forEach { (name, value) ->
            when {
                name.isBlank() || value.isBlank() || name.equals("Accept-Encoding", true) -> Unit
                name.equals("Content-Type", true) -> contentType = value
                else -> header(name, value)
            }
        }
        if (!followRedirects) header(NoRedirectHeader, "1")
        if (verb in setOf("POST", "PUT", "PATCH", "DELETE")) {
            val type = contentType ?: if (verb == "POST") "application/x-www-form-urlencoded" else "application/json"
            setBody(ByteArrayContent(body, ContentType.parse(type)))
        }
    }
    val received = response.headers.entries().associate { (name, values) -> name.lowercase() to values.joinToString(",") }
    return WebResponse(
        status = response.status.value,
        statusText = response.status.description,
        url = received["x-nuvio-final-url"] ?: url,
        headers = received,
        body = response.readRawBytes(),
    )
}
