package com.nuvio.app.features.audiosync

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

internal actual fun ensureAudioSyncInitialized() = Unit

internal actual fun startAudioSyncThread(name: String, body: () -> Unit) {
    CoroutineScope(Dispatchers.Default).launch { body() }
}

internal actual fun audioSyncIso3Language(value: String, code: String): String? = null
