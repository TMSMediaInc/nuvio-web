package com.nuvio.app.features.player.skip

import com.nuvio.app.web.webConfig

object IntroDbConfig {
    val URL: String get() = webConfig("INTRODB_API_URL") ?: ""
}
