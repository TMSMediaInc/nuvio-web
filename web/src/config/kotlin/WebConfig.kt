package com.nuvio.app.web

/** Runtime configuration, served by the Nuvio Web server after sign-in (never compiled in). */
expect fun webConfig(key: String): String?
