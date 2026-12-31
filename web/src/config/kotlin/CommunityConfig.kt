package com.nuvio.app.features.settings

import com.nuvio.app.web.webConfig

object CommunityConfig {
    val CONTRIBUTIONS_URL: String get() = webConfig("CONTRIBUTIONS_URL") ?: ""
    val SUPPORTERS_WALL_URL: String get() = webConfig("SUPPORTERS_WALL_URL") ?: "https://nuvio.tv/api/supporters/wall"
    val DONATIONS_BASE_URL: String get() = webConfig("DONATIONS_BASE_URL") ?: ""
    val DONATIONS_DONATE_URL: String get() = webConfig("DONATIONS_DONATE_URL") ?: ""
}
