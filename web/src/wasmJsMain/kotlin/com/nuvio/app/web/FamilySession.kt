package com.nuvio.app.web

import com.nuvio.app.core.network.SupabaseProvider
import io.github.jan.supabase.auth.auth
import io.github.jan.supabase.auth.user.UserSession
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject

private val json = Json { ignoreUnknownKeys = true }

/** Signs this device in with the family's Nuvio session when somebody already signed in on another one. */
internal suspend fun joinFamilySession() {
    try {
        val response = webRequest("GET", "/nuvio/session")
        if (response.status != 200) return
        val shared = json.parseToJsonElement(response.body.decodeToString()).jsonObject["session"] as? JsonObject ?: return
        val session = json.decodeFromJsonElement<UserSession>(shared)
        val auth = SupabaseProvider.client.auth
        auth.awaitInitialization()
        if (auth.currentSessionOrNull()?.user?.id != session.user?.id) auth.importSession(session)
    } catch (error: CancellationException) {
        throw error
    } catch (_: Throwable) {
        // Offline or not signed in anywhere: the app shows its own sign-in screen.
    }
}
