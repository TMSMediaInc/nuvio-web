pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement {
    repositories { google(); mavenCentral() }
    versionCatalogs {
        create("libs") {
            from(files("../gradle/libs.versions.toml"))
            // Kotlin/Wasm links the standard library with the compiler's own tables, so the two must be
            // the same version, and Compose for the browser asks for this one.
            version("kotlin", "2.4.20")
        }
    }
}
rootProject.name = "nuvio-web"
