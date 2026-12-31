package com.nuvio.app.features.details.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import com.nuvio.app.features.player.PlayerResizeMode
import com.nuvio.app.features.player.WebPlayerController
import com.nuvio.app.features.player.videoWindow
import kotlinx.coroutines.delay

@Composable
actual fun HeroTrailerPlayerSurface(
    sourceUrl: String,
    sourceAudioUrl: String?,
    playWhenReady: Boolean,
    muted: Boolean,
    startPositionMillis: Long,
    fillFrame: Boolean,
    modifier: Modifier,
    onReady: () -> Unit,
    onEnded: () -> Unit,
    onError: () -> Unit,
) = key(sourceUrl, sourceAudioUrl, startPositionMillis) {
    val controller = remember { WebPlayerController(withControls = false) }
    val ready = rememberUpdatedState(onReady)
    val ended = rememberUpdatedState(onEnded)
    val failed = rememberUpdatedState(onError)

    DisposableEffect(controller) {
        controller.onError = { failed.value() }
        onDispose { controller.dispose() }
    }
    LaunchedEffect(controller) {
        controller.setMuted(muted)
        controller.setResizeMode(if (fillFrame) PlayerResizeMode.Zoom else PlayerResizeMode.Fit)
        controller.open(sourceUrl, sourceAudioUrl, emptyMap(), null, null, playWhenReady, startPositionMillis, null)
        while (controller.snapshot().let { it.isLoading || it.durationMs <= 0L }) delay(100)
        ready.value()
        while (!controller.snapshot().isEnded) delay(250)
        ended.value()
    }
    LaunchedEffect(controller, playWhenReady) { if (playWhenReady) controller.play() else controller.pause() }
    LaunchedEffect(controller, muted) { controller.setMuted(muted) }

    Box(modifier.fillMaxSize().videoWindow(controller))
}
