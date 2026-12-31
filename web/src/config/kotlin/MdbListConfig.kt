package com.nuvio.app.features.mdblist

import com.nuvio.app.web.webConfig

object MdbListConfig {
    val CLIENT_ID: String get() = webConfig("MDBLIST_CLIENT_ID") ?: ""
}
