package com.nuvio.app.features.debrid

import com.nuvio.app.web.webConfig

object PremiumizeConfig {
    val CLIENT_ID: String get() = webConfig("PREMIUMIZE_CLIENT_ID") ?: ""
}
