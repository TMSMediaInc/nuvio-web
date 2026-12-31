package com.nuvio.app.core.time

import com.nuvio.app.web.localIsoDate
import com.nuvio.app.web.nowMs
import com.nuvio.app.web.parseDateMs

internal actual object EpisodeReleaseDatePlatform {
    actual fun nowEpochMs(): Long = nowMs()
    actual fun localIsoDateAtEpochMs(epochMs: Long): String? = localIsoDate(epochMs.toDouble()).takeUnless { "NaN" in it }
    actual fun localDateTimeToEpochMs(normalizedIsoDateTime: String): Long? =
        parseDateMs(normalizedIsoDateTime).takeUnless(Double::isNaN)?.toLong()
}
