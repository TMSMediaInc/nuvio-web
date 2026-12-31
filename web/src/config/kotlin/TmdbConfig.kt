package com.nuvio.app.features.tmdb

import com.nuvio.app.web.webConfig

object TmdbConfig {
    val API_KEY: String get() = webConfig("TMDB_API_KEY") ?: ""
}
