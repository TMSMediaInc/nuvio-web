package com.nuvio.app.features.simkl

import com.nuvio.app.core.storage.DesktopStorage
import com.nuvio.app.core.storage.ProfileScopedKey

internal actual object SimklPlatformClock {
    actual fun nowEpochMs(): Long = com.nuvio.app.web.nowMs()
}

internal actual object SimklPkceCrypto {

    actual fun secureRandomBytes(size: Int): ByteArray =
        ByteArray(size) { com.nuvio.app.web.randomByte().toByte() }

    actual fun sha256(value: ByteArray): ByteArray =
        com.nuvio.app.web.Sha256.digest(value)
}

internal actual object SimklAuthStorage {
    private const val metadataKey = "simkl_auth_metadata"
    private const val accessTokenKey = "simkl_access_token"
    private const val codeVerifierKey = "simkl_code_verifier"
    private val store = DesktopStorage.store("nuvio_simkl_auth")

    actual fun loadMetadataPayload(): String? =
        store.getString(ProfileScopedKey.of(metadataKey))

    actual fun saveMetadataPayload(payload: String) {
        store.putString(ProfileScopedKey.of(metadataKey), payload)
    }

    actual fun loadAccessToken(): String? =
        store.getString(ProfileScopedKey.of(accessTokenKey))

    actual fun saveAccessToken(value: String?) {
        store.putString(ProfileScopedKey.of(accessTokenKey), value)
    }

    actual fun loadCodeVerifier(): String? =
        store.getString(ProfileScopedKey.of(codeVerifierKey))

    actual fun saveCodeVerifier(value: String?) {
        store.putString(ProfileScopedKey.of(codeVerifierKey), value)
    }

    actual fun removeProfile(profileId: Int) {
        store.removeAll(
            listOf(
                ProfileScopedKey.of(metadataKey, profileId),
                ProfileScopedKey.of(accessTokenKey, profileId),
                ProfileScopedKey.of(codeVerifierKey, profileId),
            ),
        )
    }
}
