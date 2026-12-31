package com.nuvio.app.features.details

import com.nuvio.app.web.webConfig

object ImdbEpisodeRatingsConfig {
    val IMDB_RATINGS_API_BASE_URL: String get() = webConfig("IMDB_RATINGS_API_BASE_URL") ?: ""
}
