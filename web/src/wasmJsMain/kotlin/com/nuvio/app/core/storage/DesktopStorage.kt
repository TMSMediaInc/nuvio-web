package com.nuvio.app.core.storage

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

private fun read(key: String): String? = js("globalThis.nuvioStorage.get(key)")
private fun write(key: String, value: String?): Unit = js("globalThis.nuvioStorage.set(key, value)")
private fun removeStartingWith(prefix: String): Unit = js("globalThis.nuvioStorage.clear(prefix)")

/**
 * Browser version of Desktop's properties-file storage, with the same API, so Desktop's own
 * `*Storage.desktop.kt` files run unchanged. storage.js holds the values and saves them in IndexedDB.
 */
internal object DesktopStorage {
    private val json = Json { ignoreUnknownKeys = true }

    fun store(name: String): Store = Store("$name/")

    fun wipe() = removeStartingWith("")

    class Store(private val prefix: String) {
        fun contains(key: String): Boolean = getString(key) != null
        fun getString(key: String): String? = read(prefix + key)
        fun putString(key: String, value: String?) = write(prefix + key, value)
        fun getBoolean(key: String): Boolean? = getString(key)?.toBooleanStrictOrNull()
        fun putBoolean(key: String, value: Boolean) = putString(key, value.toString())
        fun getInt(key: String): Int? = getString(key)?.toIntOrNull()
        fun putInt(key: String, value: Int) = putString(key, value.toString())
        fun getFloat(key: String): Float? = getString(key)?.toFloatOrNull()
        fun putFloat(key: String, value: Float) = putString(key, value.toString())
        fun getStringSet(key: String): Set<String>? =
            getString(key)?.let { runCatching { json.decodeFromString<List<String>>(it).toSet() }.getOrNull() }
        fun putStringSet(key: String, values: Set<String>) = putString(key, json.encodeToString(values.toList()))
        fun remove(key: String) = putString(key, null)
        fun clear() = removeStartingWith(prefix)
        fun removeAll(keys: Iterable<String>) = keys.forEach(::remove)
    }
}
