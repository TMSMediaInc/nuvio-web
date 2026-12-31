package com.nuvio.app.features.updater

import com.nuvio.app.core.build.AppVersionConfig

/** The server delivers new versions, so the in-app updater stays hidden. */
actual object AppUpdaterPlatform {
    actual val isSupported: Boolean = false
    actual val isDebugBuild: Boolean = false
    actual val hasSingleUpdateChannel: Boolean = true
    actual fun getSupportedAbis(): List<String> = emptyList()
    actual val releaseSource: AppUpdateReleaseSource = AppUpdateReleaseSource("NuvioMedia", "NuvioDesktop", userAgent = "NuvioWeb")
    actual val assetSelector: AppUpdateAssetSelector = AppUpdateAssetSelector(emptyList())
    actual val currentVersionName: String = AppVersionConfig.DESKTOP_VERSION_NAME
    actual fun getIgnoredTag(): String? = null
    actual fun setIgnoredTag(tag: String?) = Unit
    actual fun getUpdateChannel(): String? = null
    actual fun setUpdateChannel(channel: String) = Unit
    actual fun deleteDownloadedUpdate(path: String) = Unit
    actual suspend fun downloadUpdateAsset(
        assetUrl: String,
        assetName: String,
        onProgress: (downloadedBytes: Long, totalBytes: Long?) -> Unit,
    ): Result<String> = Result.failure(UnsupportedOperationException())
    actual fun canInstallDownloadedUpdate(): Boolean = false
    actual fun openInstallPermissionSettings() = Unit
    actual fun installDownloadedUpdate(path: String): Result<Unit> = Result.failure(UnsupportedOperationException())
}
