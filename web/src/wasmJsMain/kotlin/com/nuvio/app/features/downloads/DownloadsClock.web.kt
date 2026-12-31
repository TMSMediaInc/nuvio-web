package com.nuvio.app.features.downloads

import com.nuvio.app.web.nowMs

internal actual object DownloadsClock { actual fun nowEpochMs(): Long = nowMs() }
