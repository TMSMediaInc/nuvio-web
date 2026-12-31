package com.nuvio.app.features.streams

import com.nuvio.app.web.nowMs

internal actual fun epochMs(): Long = nowMs()

internal actual fun compileBadgeRegex(pattern: String): BadgeRegex? = kotlinBadgeRegex(pattern)
