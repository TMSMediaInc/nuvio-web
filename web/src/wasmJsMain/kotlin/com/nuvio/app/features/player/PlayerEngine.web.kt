package com.nuvio.app.features.player

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import com.nuvio.app.core.ui.isFullscreenActionActive
import com.nuvio.app.features.autosync.AutoSyncMpvCoordinator
import com.nuvio.app.features.autosync.BrowserAutoSync
import com.nuvio.app.isDesktop
import com.nuvio.app.web.devicePixelRatio
import kotlinx.coroutines.delay

/**
 * The video is an HTML element. With Desktop's controls it lies on top of the app together with them; on
 * phones, and for trailers inside a page, it lies underneath and the app leaves a clear window for it.
 */
@Composable
actual fun PlatformPlayerSurface(
    sourceUrl: String,
    sourceAudioUrl: String?,
    sourceHeaders: Map<String, String>,
    sourceResponseHeaders: Map<String, String>,
    clearKeys: String?,
    externalSubtitles: List<com.nuvio.app.features.streams.StreamSubtitle>,
    streamType: String?,
    useYoutubeChunkedPlayback: Boolean,
    modifier: Modifier,
    playWhenReady: Boolean,
    initialPositionMs: Long?,
    initialProgressFraction: Float?,
    initialPositionRequestKey: String?,
    resizeMode: PlayerResizeMode,
    playbackEngine: AndroidPlaybackEngine?,
    useNativeController: Boolean,
    playerControlsState: PlayerControlsState,
    onPlayerControlsAction: (PlayerControlsAction) -> Boolean,
    onPlayerControlsEvent: (String, Double) -> Boolean,
    onPlayerControlsScrubChange: (Long) -> Boolean,
    onPlayerControlsScrubFinished: (Long) -> Boolean,
    onInitialPositionHandled: (key: String, handled: Boolean) -> Unit,
    onControllerReady: (PlayerEngineController) -> Unit,
    onSnapshot: (PlayerPlaybackSnapshot) -> Unit,
    onError: (String?) -> Unit,
    sourceAvailable: Boolean,
) {
    val withControls = isDesktop && !useYoutubeChunkedPlayback
    val controller = remember { WebPlayerController(withControls) }
    val headers = remember(sourceHeaders) { sanitizePlaybackHeaders(sourceHeaders) }
    val latestInitialPositionHandled = rememberUpdatedState(onInitialPositionHandled)
    val latestSnapshot = rememberUpdatedState(onSnapshot)
    val latestPlay = rememberUpdatedState(playWhenReady)
    val fullscreen = isFullscreenActionActive()

    // Desktop's subtitle auto-sync, reading the timing of the subtitles inside the file.
    val autoSyncScope = rememberCoroutineScope()
    val subtitleHeaders = rememberUpdatedState(externalSubtitles)
    val autoSync = remember(sourceUrl, headers) {
        AutoSyncMpvCoordinator(
            scope = autoSyncScope,
            sourceUrl = sourceUrl,
            sourceHeaders = headers,
            getSubtitleHeaders = { url -> subtitleHeaders.value.firstOrNull { it.url == url }?.headers.orEmpty() },
            getPreferredLanguage = { PlayerSettingsRepository.uiState.value.preferredSubtitleLanguage },
            platform = BrowserAutoSync,
        )
    }
    DisposableEffect(autoSync) { onDispose { autoSync.dispose() } }
    val readyController = remember(controller, autoSync) { autoSync.wrap(controller) { _, path -> controller.setSubtitleUri(path) } }

    SideEffect {
        controller.onAction = onPlayerControlsAction
        controller.onEvent = onPlayerControlsEvent
        controller.onScrubChange = onPlayerControlsScrubChange
        controller.onScrubFinished = onPlayerControlsScrubFinished
        controller.onError = onError
        onControllerReady(readyController)
    }
    DisposableEffect(controller) { onDispose { controller.dispose() } }

    LaunchedEffect(
        controller, sourceAvailable, sourceUrl, sourceAudioUrl, headers, clearKeys,
        initialPositionMs, initialProgressFraction, initialPositionRequestKey,
    ) {
        if (!sourceAvailable || sourceUrl.isBlank()) return@LaunchedEffect
        val startMs = initialPositionMs ?: 0L
        val fraction = initialProgressFraction.resumeStartFraction(startMs)
        controller.open(sourceUrl, sourceAudioUrl, headers, clearKeys, streamType, latestPlay.value, startMs, fraction)
        initialPositionRequestKey?.let { latestInitialPositionHandled.value(it, startMs > 0L || fraction != null) }
    }
    LaunchedEffect(controller, sourceAvailable, playWhenReady) {
        if (sourceAvailable) if (playWhenReady) controller.play() else controller.pause()
    }
    LaunchedEffect(controller, resizeMode) { controller.setResizeMode(resizeMode) }
    if (withControls) {
        LaunchedEffect(controller, playerControlsState) { controller.updateControls(playerControlsState) }
        LaunchedEffect(controller, fullscreen) { controller.refreshControls() }
    }
    LaunchedEffect(controller) {
        while (true) {
            latestSnapshot.value(controller.snapshot())
            delay(250L)
        }
    }

    Box(modifier.fillMaxSize().videoWindow(controller))
}

/** Keeps the HTML video under this element and leaves the canvas clear there. */
internal fun Modifier.videoWindow(controller: WebPlayerController): Modifier = this
    .onGloballyPositioned { layout ->
        val bounds = layout.boundsInWindow()
        val pixelRatio = devicePixelRatio().toFloat()
        controller.setBounds(bounds.left / pixelRatio, bounds.top / pixelRatio, bounds.width / pixelRatio, bounds.height / pixelRatio)
    }
    .drawBehind { drawRect(Color.Transparent, blendMode = BlendMode.Clear) }
