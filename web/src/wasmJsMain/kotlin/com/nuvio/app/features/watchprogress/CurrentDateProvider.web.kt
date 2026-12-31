package com.nuvio.app.features.watchprogress

import com.nuvio.app.web.localIsoDate
import com.nuvio.app.web.nowMs
import com.nuvio.app.web.parseDateMs

actual object CurrentDateProvider {
    actual fun todayIsoDate(): String = localIsoDate(nowMs().toDouble())
    actual fun localStartOfDayEpochMs(isoDate: String): Long? =
        parseDateMs("${isoDate}T00:00:00").takeUnless(Double::isNaN)?.toLong()
}
