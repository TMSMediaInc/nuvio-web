package com.nuvio.app.core.ui

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.dp
import com.nuvio.app.core.ui.jelly.JellyNavigationBar
import com.nuvio.app.core.ui.jelly.jellyTabLabelHeight
import com.nuvio.app.features.settings.NavBarStyle
import com.nuvio.app.web.isPhone
import dev.chrisbanes.haze.HazeState
import dev.chrisbanes.haze.HazeTint
import dev.chrisbanes.haze.hazeEffect

internal actual val floatingNavigationGlowSupported: Boolean = true

private val GlassColor = Color(0xFF1C1C1E)

/** Phones get the mobile app's bar, with labels under the icons; computers get Desktop's. */
@Composable
internal actual fun FloatingNavigationBar(
    items: List<FloatingNavigationItem>,
    modifier: Modifier,
    scrollState: NuvioNavBarScrollState?,
    hazeState: HazeState?,
    contentPadding: PaddingValues,
    compactSize: Boolean,
    glowEnabled: Boolean,
) {
    if (items.isEmpty()) return
    if (!isPhone) {
        DesktopNavigationBar(
            items = items,
            modifier = modifier,
            scrollState = scrollState,
            hazeState = hazeState,
            contentPadding = contentPadding,
            navBarStyle = if (compactSize || scrollState?.labelVisibility == 0f) NavBarStyle.COMPACT else NavBarStyle.EXPANDED,
            glowEnabled = glowEnabled,
        )
        return
    }
    val glow by animateFloatAsState(if (glowEnabled) 1f else 0f, tween(420, easing = NuvioTokens.Motion.standard))
    val labels by animateFloatAsState(
        scrollState?.labelVisibility ?: 1f,
        tween(NuvioTokens.Motion.sheetEnterMillis, easing = NuvioTokens.Motion.standard),
    )
    val iconSize = if (compactSize) 24.dp else 28.dp
    val height = maxOf(
        48.dp + (if (compactSize) 8.dp else 16.dp) * labels,
        iconSize + jellyTabLabelHeight(items, compactSize) * labels + 16.dp,
    )
    Box(
        modifier.fillMaxWidth().padding(contentPadding).padding(horizontal = 58.dp - 30.dp * labels),
        contentAlignment = Alignment.BottomCenter,
    ) {
        JellyNavigationBar(
            items = items,
            labelFraction = labels,
            compactSize = compactSize,
            glowStrength = glow,
            modifier = Modifier.widthIn(max = 400.dp).fillMaxWidth().height(height),
        ) {
            Box(Modifier.matchParentSize().glass(hazeState, glow))
        }
    }
}

private fun Modifier.glass(hazeState: HazeState?, glow: Float): Modifier =
    then(
        if (hazeState == null) Modifier
        else Modifier.hazeEffect(state = hazeState) {
            blurRadius = 24.dp
            backgroundColor = GlassColor
            tints = listOf(HazeTint(Color.Transparent))
            noiseFactor = 0f
        },
    ).drawWithCache {
        val fill = GlassColor.copy(alpha = if (hazeState != null) 0.55f else 0.82f)
        val edge = Brush.verticalGradient(listOf(Color.White.copy(alpha = 0.27f), Color.White.copy(alpha = 0.02f)))
        val width = 0.75.dp.toPx()
        onDrawBehind {
            drawRect(fill)
            drawRoundRect(
                brush = edge,
                topLeft = Offset(width / 2, width / 2),
                size = Size(size.width - width, size.height - width),
                cornerRadius = CornerRadius((size.height - width) / 2),
                style = Stroke(width),
                alpha = glow,
            )
        }
    }
