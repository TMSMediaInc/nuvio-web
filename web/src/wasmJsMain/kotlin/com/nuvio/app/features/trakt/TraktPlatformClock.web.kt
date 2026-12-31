package com.nuvio.app.features.trakt

import com.nuvio.app.web.hardwareThreads
import com.nuvio.app.web.nowMs
import kotlin.time.Instant

internal actual object TraktPlatformClock {
    actual fun nowEpochMs(): Long = nowMs()
    actual fun parseIsoDateTimeToEpochMs(value: String): Long? = Instant.parseOrNull(value)?.toEpochMilliseconds()
    actual fun availableProcessors(): Int = hardwareThreads()
}
