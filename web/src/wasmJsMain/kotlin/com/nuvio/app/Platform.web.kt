package com.nuvio.app

import com.nuvio.app.web.isPhone

private object WebPlatform : Platform { override val name = "Web" }

actual fun getPlatform(): Platform = WebPlatform
internal actual val isIos: Boolean = false
/** Large screens run Desktop's layout; phones run the touch variants of the same screens. */
internal actual val isDesktop: Boolean = !isPhone
internal actual val isWindows: Boolean = false
internal actual val supportsPosterNavigationMotion: Boolean = false
