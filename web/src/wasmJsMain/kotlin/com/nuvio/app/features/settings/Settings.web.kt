package com.nuvio.app.features.settings

import com.nuvio.app.core.storage.DesktopStorage
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

internal actual object DesktopRendererSettings {
    actual val isSupported: Boolean = false
    actual val useOpenGl: Boolean = false
    actual val isExternallyControlled: Boolean = false
    actual fun setUseOpenGl(enabled: Boolean) = Unit
}

internal actual object DesktopTraySettings {
    actual val isSupported: Boolean = false
    actual val closeToTray: StateFlow<Boolean> = MutableStateFlow(false)
    actual fun setCloseToTray(enabled: Boolean) = Unit
}

/** An installed web app's icon cannot change at run time. */
internal actual object AppIconPlatform {
    private val store = DesktopStorage.store("nuvio_app_icon")
    actual val isSupported: Boolean = false
    actual val requiresCloseConfirmation: Boolean = false
    actual fun loadSelectedIconKey(): String? = store.getString("selected_icon_key")
    actual fun saveSelectedIconKey(key: String) = store.putString("selected_icon_key", key)
    actual fun currentIconName(): String? = store.getString("selected_icon")
    actual suspend fun activateIcon(name: String?): Boolean = false
}
