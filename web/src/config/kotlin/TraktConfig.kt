package com.nuvio.app.features.trakt

import com.nuvio.app.web.webConfig

object TraktConfig {
    val CLIENT_ID: String get() = webConfig("TRAKT_CLIENT_ID") ?: ""
    const val CLIENT_SECRET = ""
    val REDIRECT_URI: String get() = webConfig("TRAKT_REDIRECT_URI") ?: "nuvio://auth/trakt"
}
