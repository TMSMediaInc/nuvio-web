package com.nuvio.app.features.profiles

import com.nuvio.app.web.Sha256

internal actual object ProfilePinCrypto { actual fun sha256Hex(value: String): String = Sha256.hex(value) }
