package com.nuvio.app

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.window.ComposeViewport
import com.nuvio.app.features.profiles.ProfileRepository
import com.nuvio.app.features.settings.AppIconRepository
import com.nuvio.app.web.BrowserBack
import com.nuvio.app.web.joinFamilySession
import com.nuvio.app.web.preloadStrings
import kotlin.js.JsAny
import kotlin.js.Promise
import kotlinx.browser.document
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.await
import kotlinx.coroutines.launch

private fun storageReady(): Promise<JsAny?> = js("globalThis.nuvioStorage.ready")
private fun markStarted(): Unit = js("{ globalThis.__nuvioStarted = true; document.body.classList.add('started'); }")

@OptIn(ExperimentalComposeUiApi::class)
fun main() {
    MainScope().launch {
        // Shared code reads settings and strings synchronously, so they must be in memory first.
        storageReady().await<JsAny?>()
        preloadStrings()
        ProfileRepository.loadCachedProfiles()
        AppIconRepository.ensureLoaded()
        joinFamilySession()
        BrowserBack.install()
        ComposeViewport(document.getElementById("app")!!) {
            val icon by AppIconRepository.state.collectAsState()
            CompositionLocalProvider(LocalLaunchIcon provides icon.selected) {
                Box(Modifier.fillMaxSize()) { App() }
            }
        }
        markStarted()
    }
}
