package com.nuvio.app.features.player

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Fullscreen
import androidx.compose.material.icons.rounded.FullscreenExit
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.vector.ImageVector
import nuvio.composeapp.generated.resources.Res
import nuvio.composeapp.generated.resources.action_exit_fullscreen
import nuvio.composeapp.generated.resources.action_fullscreen
import org.jetbrains.compose.resources.stringResource

internal expect val isPlayerFullscreenSupported: Boolean

@Composable
internal expect fun isPlayerFullscreen(): Boolean

internal expect fun togglePlayerFullscreen()

/** Phone browsers keep their address bar around the player until asked for full screen. */
@Composable
internal fun PlayerFullscreenButton(button: @Composable (icon: ImageVector, description: String, onClick: () -> Unit) -> Unit) {
    if (!isPlayerFullscreenSupported) return
    val active = isPlayerFullscreen()
    button(
        if (active) Icons.Rounded.FullscreenExit else Icons.Rounded.Fullscreen,
        stringResource(if (active) Res.string.action_exit_fullscreen else Res.string.action_fullscreen),
        ::togglePlayerFullscreen,
    )
}
