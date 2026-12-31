package com.nuvio.app.features.home.components

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import com.nuvio.app.core.ui.NuvioAsyncImage
import com.nuvio.app.core.ui.NuvioDesktopAnimation
import com.nuvio.app.core.ui.NuvioDesktopImageScaling
import com.nuvio.app.web.isPhone

@Composable
internal actual fun CollectionCardRemoteImage(
    imageUrl: String,
    staticImageUrl: String?,
    contentDescription: String,
    modifier: Modifier,
    contentScale: ContentScale,
    animateIfPossible: Boolean,
) {
    // Touch screens have no hover, so an animation there always plays.
    NuvioAsyncImage(
        model = if (animateIfPossible) imageUrl else staticImageUrl?.takeIf(String::isNotBlank) ?: imageUrl,
        contentDescription = contentDescription,
        modifier = modifier,
        contentScale = contentScale,
        desktopImageScaling = NuvioDesktopImageScaling.Card,
        desktopAnimation = when {
            !animateIfPossible -> NuvioDesktopAnimation.Off
            isPhone || staticImageUrl.isNullOrBlank() -> NuvioDesktopAnimation.Always
            else -> NuvioDesktopAnimation.OnHover
        },
    )
}
