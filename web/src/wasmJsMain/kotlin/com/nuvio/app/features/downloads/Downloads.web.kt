package com.nuvio.app.features.downloads

import com.nuvio.app.web.relayUrl

private fun saveFile(url: String, name: String): Unit =
    js("{ const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); }")

private val finishedTask = object : DownloadsTaskHandle { override fun cancel() = Unit }

/** Downloads are handed to the browser, which shows their progress and keeps the file. */
internal actual object DownloadsPlatformDownloader {
    actual fun start(
        request: DownloadPlatformRequest,
        onProgress: (downloadedBytes: Long, totalBytes: Long?) -> Unit,
        onSuccess: (localFileUri: String, totalBytes: Long?) -> Unit,
        onFailure: (message: String) -> Unit,
        onPaused: () -> Unit,
    ): DownloadsTaskHandle {
        saveFile(relayUrl(request.sourceUrl, request.sourceHeaders), request.destinationFileName)
        onSuccess(request.sourceUrl, null)
        return finishedTask
    }

    actual fun restoreItem(item: DownloadItem): DownloadItem = item
    actual fun removeFile(localFileUri: String?): Boolean = true
    actual fun removePartialFile(destinationFileName: String): Boolean = true
    actual fun resolveLocalFileUri(localFileUri: String?, destinationFileName: String): String? = localFileUri
    actual fun openDownloadsDirectory(): Boolean = false
}

internal actual class DownloadSubtitleStorage actual constructor(localVideoUri: String) {
    actual fun read(fileName: String): String? = null
    actual fun write(fileName: String, text: String) = Unit
    actual fun localFileUri(fileName: String): String? = null
    actual fun remove() = Unit
}
