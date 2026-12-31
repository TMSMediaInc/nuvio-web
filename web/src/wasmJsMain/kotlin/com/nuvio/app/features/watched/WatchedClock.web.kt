package com.nuvio.app.features.watched

import com.nuvio.app.web.nowMs

actual object WatchedClock { actual fun nowEpochMs(): Long = nowMs() }
