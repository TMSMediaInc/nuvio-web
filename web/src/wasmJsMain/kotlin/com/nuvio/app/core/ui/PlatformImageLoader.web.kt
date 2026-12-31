package com.nuvio.app.core.ui

import coil3.ComponentRegistry
import coil3.ImageLoader
import coil3.memory.MemoryCache
import coil3.request.crossfade
import com.nuvio.app.web.isPhone

internal actual val platformProvidesImageLoader: Boolean = false

/** The browser's own HTTP cache is the disk cache. */
internal actual fun ImageLoader.Builder.configurePlatformImageLoader(): ImageLoader.Builder =
    crossfade(false).memoryCache {
        MemoryCache.Builder().maxSizeBytes((if (isPhone) 96L else 256L) * 1024 * 1024).build()
    }

internal actual fun ComponentRegistry.Builder.addPlatformDecoders() {
    add(SkiaGifDecoder.Factory())
    add(HighQualitySkiaImageDecoder.Factory())
}
