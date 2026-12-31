package com.nuvio.app.features.membership

import com.nuvio.app.core.storage.DesktopStorage
import kotlin.io.encoding.Base64
import kotlin.io.encoding.ExperimentalEncodingApi

/** Settings persist; pictures are kept in memory and re-read through the browser cache. */
@OptIn(ExperimentalEncodingApi::class)
internal actual object MemberAssetStorage {
    private val store = DesktopStorage.store("nuvio_member_assets")
    private val backgrounds = mutableMapOf<String, ByteArray>()
    private val avatars = mutableMapOf<String, String>()
    actual fun loadAccessPayload(): String? = store.getString("access")
    actual fun saveAccessPayload(payload: String) = store.putString("access", payload)
    actual fun loadProfileBackgroundCatalogPayload(): String? = store.getString("backgrounds")
    actual fun saveProfileBackgroundCatalogPayload(payload: String) = store.putString("backgrounds", payload)
    actual fun loadProfileBackground(cacheKey: String): ByteArray? = backgrounds[cacheKey]
    actual fun saveProfileBackground(cacheKey: String, bytes: ByteArray) { backgrounds[cacheKey] = bytes }
    actual fun loadProfileAvatar(cacheKey: String): String? = avatars[cacheKey]
    actual fun saveProfileAvatar(cacheKey: String, bytes: ByteArray): String? =
        ("data:image/png;base64," + Base64.encode(bytes)).also { avatars[cacheKey] = it }
    actual fun clearAccess() = store.putString("access", null)
}
