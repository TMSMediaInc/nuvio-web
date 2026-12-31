package com.nuvio.app.features.simkl

import com.nuvio.app.web.webConfig

object SimklConfig {
    val CLIENT_ID: String get() = webConfig("SIMKL_CLIENT_ID") ?: ""
    val REDIRECT_URI: String get() = webConfig("SIMKL_REDIRECT_URI") ?: "nuvio://auth/simkl"
    val APP_NAME: String get() = webConfig("SIMKL_APP_NAME") ?: "nuvio"
}
