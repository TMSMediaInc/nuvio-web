@file:Suppress("PackageDirectoryMismatch")

package com.nuvio.app.controller

import kotlin.time.Clock

internal object System {
    fun currentTimeMillis(): Long = Clock.System.now().toEpochMilliseconds()
}
