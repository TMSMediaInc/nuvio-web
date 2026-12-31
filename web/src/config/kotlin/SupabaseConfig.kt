package com.nuvio.app.core.network

import com.nuvio.app.web.webConfig

object SupabaseConfig {
    val URL: String get() = webConfig("NUVIO_SUPABASE_URL") ?: ""
    val ANON_KEY: String get() = webConfig("NUVIO_SUPABASE_ANON_KEY") ?: ""
    val FALLBACK_URL: String get() = webConfig("NUVIO_SUPABASE_FALLBACK_URL") ?: ""
}
