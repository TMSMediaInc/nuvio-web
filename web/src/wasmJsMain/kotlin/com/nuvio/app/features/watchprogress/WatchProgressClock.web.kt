package com.nuvio.app.features.watchprogress

import com.nuvio.app.web.nowMs

internal actual object WatchProgressClock { actual fun nowEpochMs(): Long = nowMs() }
