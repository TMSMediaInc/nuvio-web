package com.nuvio.app.web

import com.nuvio.app.features.plugins.pluginDigest
import com.nuvio.app.features.plugins.pluginDigestHex

/** SHA-256 at once; the browser's own is asynchronous. web/vendor/crypto.js does the work. */
internal object Sha256 {
    fun digest(input: ByteArray): ByteArray = pluginDigest("SHA256", input)
    fun hex(value: String): String = pluginDigestHex("SHA256", value)
}
