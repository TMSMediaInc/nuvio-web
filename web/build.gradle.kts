@file:OptIn(org.jetbrains.kotlin.gradle.ExperimentalWasmDsl::class)

plugins {
    alias(libs.plugins.kotlinMultiplatform)
    alias(libs.plugins.composeMultiplatform)
    alias(libs.plugins.composeCompiler)
    alias(libs.plugins.kotlinxSerialization)
}

val upstream = file("../composeApp/src")

/** Upstream sources stay untouched; the few browser-only rewrites are applied to a build copy. */
val syncUpstream = tasks.register<Sync>("syncUpstream") {
    into(layout.buildDirectory.dir("upstream/kotlin"))
    from(upstream.resolve("commonMain/kotlin")) {
        filesMatching(listOf("**/PlatformVirtualKeyboard.kt", "**/ControllerSoundPlayer.kt", "**/PlayerControllerBridge.kt")) {
            filter { it.replace("@Volatile", "@kotlin.concurrent.Volatile") }
        }
        filesMatching("**/MpvErrorLog.kt") { filter { it.replace("@Synchronized", "") } }
        filesMatching("**/ComposePopupFocus.kt") {
            filter { it.replace(Regex("synchronized\\(managers\\)"), "run") }
        }
    }
    // A full screen button next to the close button, in both of the phone player's layouts.
    val fullscreenButtons = mapOf(
        "PlayerControls.kt" to "PlayerHeaderIconButton(icon = icon, contentDescription = text, onClick = toggle, " +
            "buttonSize = metrics.headerIconSize + 16.dp, iconSize = metrics.headerIconSize)",
        "PlayerControlActions.kt" to "PlayerAction(icon = icon, description = text, onClick = toggle)",
    )
    fullscreenButtons.forEach { (name, button) ->
        filesMatching("**/features/player/$name") {
            filter { line ->
                if (line.trim() == "NuvioBackButton(") "PlayerFullscreenButton { icon, text, toggle -> $button }\n$line" else line
            }
        }
    }
    doLast {
        fullscreenButtons.keys.forEach { name ->
            val added = "PlayerFullscreenButton {" in destinationDir.resolve("com/nuvio/app/features/player/$name").readText()
            check(added) { "$name changed upstream: the full screen button has no place to go" }
        }
    }
    from("src/shims/kotlin") { into("shims") }
    filteringCharset = "UTF-8"
}

/** Desktop's own platform files that contain nothing JVM-specific, reused verbatim. */
val syncDesktop = tasks.register<Sync>("syncDesktop") {
    into(layout.buildDirectory.dir("desktop/kotlin"))
    val reuse = file("reuse.txt")
    inputs.file(reuse)
    from(upstream) {
        include(reuse.readLines().filter(String::isNotBlank))
        filesMatching("**/DesktopEscapeShortcut.kt") {
            filter { it.replace("@Volatile", "").replace("synchronized(modalHandlers)", "run") }
        }
    }
    // Plugins and trailers.
    from(upstream.resolve("fullCommonMain/kotlin")) {
        into("full")
        filesMatching("**/JsRuntime.kt") { filter { it.replace("@Volatile", "") } }
    }
}

/** Gamepad button and stick handling, without the parts that talk to Windows, macOS and Linux. */
val syncGamepad = tasks.register("syncGamepad") {
    val source = upstream.resolve("desktopMain/kotlin/com/nuvio/app/controller/DesktopControllerInput.kt")
    val out = layout.buildDirectory.dir("gamepad/kotlin")
    inputs.file(source)
    outputs.dir(out)
    doLast {
        val text = source.readText()
        fun part(from: String, to: String) = text.substring(text.indexOf(from), text.indexOf(to))
        val constants = text.lines().filter { "private const val REPEAT_" in it || "private const val STICK_" in it || "private const val ANALOG_" in it }
        out.get().file("GamepadState.kt").asFile.apply { parentFile.mkdirs() }.writeText(
            "package com.nuvio.app.controller\n\nimport kotlin.math.abs\n\ninternal object GamepadState {\n" + constants.joinToString("\n") + "\n\n" +
                part("    internal class PadState(", "    /**\n     * Keeps a pad from driving the app") +
                part("    private fun directionsFromAxes(", "    private fun sleepQuietly").replace("private fun", "internal fun") + "}\n",
        )
    }
}

/** The part of Desktop's player that turns its state into JSON for the web controls. */
val syncControls = tasks.register("syncControls") {
    val source = upstream.resolve("desktopMain/kotlin/com/nuvio/app/features/player/desktop/NativePlayerController.kt")
    val out = layout.buildDirectory.dir("controls/kotlin")
    inputs.file(source)
    outputs.dir(out)
    doLast {
        val text = source.readText()
        val imports = text.lines().filter { it.startsWith("import com.nuvio") || it.startsWith("import kotlinx") || it.startsWith("import kotlin.") || it.startsWith("import androidx") }
            .filterNot { it.endsWith("SubtitleFontResolver") }
        val body = text.substring(text.indexOf("private fun String.toPlayerControlsAction()"))
            .replace("private fun String.toPlayerControlsAction()", "internal fun String.toPlayerControlsAction()")
            .replace("private data class NativeControlsStructureKey", "internal data class NativeControlsStructureKey")
            .replace("private fun PlayerControlsState.nativeControlsStructureKey()", "internal fun PlayerControlsState.nativeControlsStructureKey()")
            .replace(".setCharAt(", ".set(")
        val shadow = text.substring(text.indexOf("private const val OUTLINED_SHADOW"), text.indexOf("private fun SubtitleStyleState.toMpvSubtitleFontSize"))
            .replace("private data class", "internal data class").replace("private fun SubtitleStyleState", "internal fun SubtitleStyleState")
        val colour = text.substring(text.indexOf("private fun Color.toMpvColorString"), text.indexOf("private const val OUTLINED_SHADOW"))
            .replace("private fun", "internal fun")
        val hex = text.substring(text.indexOf("private fun Int.toHexByte"), text.indexOf("private data class PendingSource"))
        out.get().file("ControlsJson.kt").asFile.apply { parentFile.mkdirs() }.writeText(
            "package com.nuvio.app.features.player.desktop\n\n" + (imports + listOf("DesktopHostOs", "DesktopPlayerPictureInPicture", "WebviewImages").map { "import com.nuvio.app.web.$it" }).joinToString("\n") +
                "\n\n" + colour + shadow + hex + body,
        )
    }
}

val versions = tasks.register("generateVersions") {
    val app = file("../iosApp/Configuration/Version.xcconfig")
    val desktop = file("../composeApp/Configuration/DesktopVersion.properties")
    val out = layout.buildDirectory.dir("versions/kotlin")
    inputs.files(app, desktop)
    outputs.dir(out)
    doLast {
        fun read(f: File, k: String) = f.readLines().first { it.startsWith("$k=") }.substringAfter('=').trim()
        out.get().file("AppVersionConfig.kt").asFile.apply { parentFile.mkdirs() }.writeText(
            """
            package com.nuvio.app.core.build

            object AppVersionConfig {
                const val VERSION_NAME = "${read(app, "MARKETING_VERSION")}"
                const val VERSION_CODE = ${read(app, "CURRENT_PROJECT_VERSION")}
                const val DESKTOP_VERSION_NAME = "${read(desktop, "VERSION_NAME")}"
                const val DESKTOP_VERSION_CODE = ${read(desktop, "VERSION_CODE")}
            }
            """.trimIndent(),
        )
    }
}

compose.resources {
    packageOfResClass = "nuvio.composeapp.generated.resources"
    publicResClass = false
    customDirectory("commonMain", provider { layout.projectDirectory.dir("../composeApp/src/commonMain/composeResources") })
}

kotlin {
    wasmJs {
        outputModuleName = "nuvio"
        browser { commonWebpackConfig { outputFileName = "nuvio.js" } }
        binaries.executable()
    }
    compilerOptions {
        freeCompilerArgs.add("-Xexpect-actual-classes")
        optIn.add("kotlin.js.ExperimentalWasmJsInterop")
    }
    sourceSets {
        commonMain {
            kotlin.srcDir(syncUpstream)
            kotlin.srcDir("src/config/kotlin")
            kotlin.srcDir(versions)
        }
        commonMain.dependencies {
            implementation(libs.coil.compose)
            implementation(libs.coil.network.ktor3)
            implementation(libs.coil.network.cache.control)
            implementation(libs.coil.svg)
            implementation("dev.chrisbanes.haze:haze:1.7.3")
            implementation(libs.compose.runtime)
            implementation(libs.compose.foundation)
            implementation(libs.compose.material3)
            implementation(libs.compose.materialRipple)
            implementation(compose.materialIconsExtended)
            implementation(libs.compose.ui)
            implementation(libs.compose.components.resources)
            implementation(libs.compottie.lite)
            implementation(libs.compose.uiToolingPreview)
            implementation(libs.androidx.lifecycle.viewmodelCompose)
            implementation(libs.androidx.lifecycle.runtimeCompose)
            implementation(libs.androidx.savedstate)
            implementation(libs.androidx.savedstate.compose)
            implementation(libs.kotlinx.coroutines.core)
            implementation(libs.kotlinx.serialization.json)
            implementation(libs.kotlinx.atomicfu)
            implementation(libs.kmpalette.core)
            implementation(libs.androidx.navigation3.ui)
            implementation(libs.kermit)
            implementation(libs.supabase.postgrest)
            implementation(libs.supabase.auth)
            implementation(libs.supabase.functions)
            implementation(libs.supabase.storage)
            implementation(libs.supabase.realtime)
            implementation(libs.reorderable)
        }
        wasmJsMain {
            kotlin.srcDir(syncDesktop)
            kotlin.srcDir(syncControls)
            kotlin.srcDir(syncGamepad)
        }
        wasmJsMain.dependencies {
            implementation("org.jetbrains.kotlinx:kotlinx-browser:0.5.0")
            implementation(libs.ksoup)
        }
    }
}

// Desktop's own player controls are a web page already; the browser shows the same page in a frame.
tasks.named<Copy>("wasmJsProcessResources") {
    from("../composeApp/src/desktopMain/resources/controller/audio") { into("sounds") }
    from("../composeApp/src/desktopMain/resources/player-ui") {
        into("player-ui")
        filesMatching("controls.html") {
            filter { it.replace("<script src=\"loading-indicator.js\">", "<script src=\"../controls-bridge.js\"></script>\n  <script src=\"loading-indicator.js\">") }
        }
    }
}
