package com.nuvio.app.core.ui

import androidx.compose.ui.Modifier
import org.jetbrains.skia.impl.Managed

/** Skia's JVM classes are AutoCloseable; the browser build only has close(). */
internal inline fun <T : Managed, R> T.use(block: (T) -> R): R = try { block(this) } finally { close() }

/** Browsers scroll by touch without help. */
internal actual fun Modifier.platformTouchScroll(): Modifier = this
