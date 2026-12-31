package com.nuvio.app.web

private fun origin(url: String): String = js("(() => { try { return new URL(url).origin; } catch (e) { return ''; } })()")
private fun pathAndQuery(url: String): String = js("(() => { const u = new URL(url); return u.pathname + u.search; })()")
private fun encode(value: String): String = js("encodeURIComponent(value)")
internal fun pageOrigin(): String = js("location.origin")

/** The server's pass-through address for a stream, carrying the headers its host asks for. */
internal fun relayUrl(url: String, headers: Map<String, String>, capabilities: String = ""): String {
    val source = origin(url)
    if (!source.startsWith("http") || source == pageOrigin()) return url
    val options = buildString {
        append("d=").append(encode(source))
        if (capabilities.isNotEmpty()) append("&nuvioCaps=").append(encode(capabilities))
        headers.forEach { (name, value) ->
            if (name.isNotBlank() && value.isNotBlank() && !name.equals("range", true)) {
                append("&h=").append(encode("$name:" + encode(value)))
            }
        }
    }
    return "/relay/$options${pathAndQuery(url)}"
}
