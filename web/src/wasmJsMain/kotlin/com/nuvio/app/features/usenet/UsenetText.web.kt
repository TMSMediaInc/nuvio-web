package com.nuvio.app.features.usenet

import com.nuvio.app.web.Sha256
import com.nuvio.app.web.isLatin
import com.nuvio.app.web.normalizeText
import com.nuvio.app.web.timezoneOffsetMs
import io.ktor.client.HttpClient
import io.ktor.client.plugins.HttpTimeout

internal actual object UsenetText {
    actual fun decomposed(value: String): String = normalizeText(value, "NFD")
    actual fun composed(value: String): String = normalizeText(value, "NFC")
    actual fun isLatinLetter(char: Char): Boolean = char.isLetter() && isLatin(char.toString())
    actual fun sha256Hex(value: String): String = Sha256.hex(value)
    actual fun localOffsetMs(epochMs: Long): Long = timezoneOffsetMs(epochMs.toDouble()).toLong()
}

private val unsupportedSyntax = Regex("""\(\?(?:[=!]|<[=!])|\\[1-9]|\\k<""")

internal actual class UserPattern actual constructor(value: String) {
    init { require(!unsupportedSyntax.containsMatchIn(value)) { "Lookaround and backreferences are not supported" } }
    private val pattern = Regex(value, RegexOption.IGNORE_CASE)
    actual fun containsMatchIn(input: CharSequence): Boolean = pattern.containsMatchIn(input)
}

internal actual fun isValidRankingPattern(value: String): Boolean = runCatching { UserPattern(value) }.isSuccess

internal actual fun createUsenetHttpClient(socketTimeoutMillis: Long, requestTimeoutMillis: Long): HttpClient = HttpClient {
    expectSuccess = false
    install(HttpTimeout) { this.requestTimeoutMillis = requestTimeoutMillis }
}
