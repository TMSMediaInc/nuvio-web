package com.nuvio.app.core.sync

import kotlinx.browser.document
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import org.w3c.dom.events.Event

private fun pageHidden(): Boolean = js("document.hidden")

internal actual object AppForegroundMonitor {
    actual fun events(): Flow<AppVisibility> = callbackFlow {
        fun report() { trySend(if (pageHidden()) AppVisibility.Background else AppVisibility.Foreground) }
        val listener: (Event) -> Unit = { report() }
        report()
        document.addEventListener("visibilitychange", listener)
        awaitClose { document.removeEventListener("visibilitychange", listener) }
    }.distinctUntilChanged()
}
