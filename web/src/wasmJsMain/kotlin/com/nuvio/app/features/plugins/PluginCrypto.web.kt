package com.nuvio.app.features.plugins

import com.nuvio.app.web.randomByte
import kotlin.io.encoding.Base64

/** web/vendor/crypto.js does the work; bytes cross as hex and a leading "!" marks an error. */
private fun crypto(operation: String, a: String, b: String, c: String, d: String, e: String): String =
    js("globalThis.nuvioCrypto(operation, a, b, c, d, e)")

private fun call(operation: String, a: String, b: String, c: String = "", d: String = "", e: String = ""): String =
    crypto(operation, a, b, c, d, e).also { require(!it.startsWith("!")) { it.drop(1) } }

private fun ByteArray.hex(): String = buildString(size * 2) {
    for (byte in this@hex) {
        val value = byte.toInt() and 0xFF
        append("0123456789abcdef"[value shr 4]).append("0123456789abcdef"[value and 15])
    }
}

internal fun pluginGetRandomValues(length: Int): ByteArray {
    require(length >= 0) { "Random byte length must be non-negative" }
    return ByteArray(length) { randomByte().toByte() }
}

internal fun pluginDigest(algorithm: String, data: ByteArray): ByteArray =
    pluginHexToByteArray(call("digest", algorithm, data.hex()))

internal fun pluginPbkdf2(password: ByteArray, salt: ByteArray, iterations: Int, keySizeBits: Int, algorithm: String): ByteArray {
    require(iterations > 0) { "PBKDF2 iterations must be positive" }
    require(keySizeBits > 0 && keySizeBits % 8 == 0) { "PBKDF2 key size must be a positive byte-aligned bit length" }
    return pluginHexToByteArray(call("pbkdf2", algorithm, password.hex(), salt.hex(), iterations.toString(), keySizeBits.toString()))
}

internal fun pluginAesEncrypt(mode: String, key: ByteArray, iv: ByteArray, data: ByteArray): ByteArray =
    pluginHexToByteArray(call("encrypt", mode, key.hex(), iv.hex(), data.hex()))

internal fun pluginAesDecrypt(mode: String, key: ByteArray, iv: ByteArray, data: ByteArray): ByteArray =
    pluginHexToByteArray(call("decrypt", mode, key.hex(), iv.hex(), data.hex()))

internal fun pluginSign(algorithm: String, privateKey: ByteArray, data: ByteArray): ByteArray =
    pluginHexToByteArray(call("sign", algorithm, privateKey.hex(), data.hex()))

internal fun pluginVerify(algorithm: String, publicKey: ByteArray, signature: ByteArray, data: ByteArray): Boolean =
    call("verify", algorithm, publicKey.hex(), signature.hex(), data.hex()) == "true"

internal fun pluginDigestHex(algorithm: String, data: String): String = call("digest", algorithm, pluginUtf8ToHex(data))

internal fun pluginHmac(algorithm: String, key: ByteArray, data: ByteArray): ByteArray =
    pluginHexToByteArray(call("hmac", algorithm, key.hex(), data.hex()))

internal fun pluginHmacHex(algorithm: String, key: String, data: String): String =
    call("hmac", algorithm, pluginUtf8ToHex(key), pluginUtf8ToHex(data))

internal fun pluginBase64Encode(data: String): String = Base64.encode(data.encodeToByteArray())

internal fun pluginBase64Decode(data: String): String {
    val normalized = data.filterNot { it == '\n' || it == '\r' || it == ' ' }.replace('-', '+').replace('_', '/').trimEnd('=')
    return Base64.withPadding(Base64.PaddingOption.ABSENT_OPTIONAL).decode(normalized).decodeToString()
}

internal fun pluginUtf8ToHex(value: String): String = value.encodeToByteArray().hex()

internal fun pluginHexToByteArray(hex: String): ByteArray {
    val normalized = hex.trim().replace(" ", "").removePrefix("0x").removePrefix("0X")
    val even = if (normalized.length % 2 == 0) normalized else "0$normalized"
    return ByteArray(even.length / 2) { index -> even.substring(index * 2, index * 2 + 2).toInt(16).toByte() }
}

internal fun pluginHexToUtf8(hex: String): String = pluginHexToByteArray(hex).decodeToString()
