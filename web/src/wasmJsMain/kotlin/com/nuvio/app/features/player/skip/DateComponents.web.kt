package com.nuvio.app.features.player.skip

import com.nuvio.app.web.localIsoDate
import com.nuvio.app.web.nowMs

internal actual fun currentDateComponents(): DateComponents {
    val (year, month, day) = localIsoDate(nowMs().toDouble()).split('-').map(String::toInt)
    return DateComponents(year, month, day)
}
