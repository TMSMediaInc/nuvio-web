package com.nuvio.app.core.auth

import com.nuvio.app.web.userAgent

internal actual fun currentDeviceClientMetadata(): DeviceClientMetadata {
    val system = listOf("iPhone", "iPad", "Android", "Mac", "Windows", "Linux").firstOrNull { it in userAgent } ?: "Browser"
    val browser = listOf("Edg" to "Edge", "Firefox" to "Firefox", "Chrome" to "Chrome", "Safari" to "Safari")
        .firstOrNull { it.first in userAgent }?.second ?: "Browser"
    return DeviceClientMetadata(clientName = "Nuvio Web", deviceName = "$browser on $system", platform = system)
}
