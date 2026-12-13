plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.learnloop.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.learnloop.app"
        minSdk = 26
        targetSdk = 35
        // CI builds count up (100 + run number) so each one installs as an update over the last.
        val run = System.getenv("GITHUB_RUN_NUMBER")?.toIntOrNull()
        versionCode = if (run != null) 100 + run else 1
        versionName = if (run != null) "build $run" else "dev build"
    }

    buildFeatures { buildConfig = true }

    // A fixed key so new builds install as updates over old ones. It is public on purpose and
    // only suits sideloading; a store release needs a private key.
    signingConfigs {
        create("sideload") {
            storeFile = file("learnloop-sideload.keystore")
            storePassword = "learnloop"
            keyAlias = "learnloop"
            keyPassword = "learnloop"
        }
    }

    buildTypes {
        debug { signingConfig = signingConfigs.getByName("sideload") }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("sideload")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }

    // The web front end and on-device engine (../../static) are bundled as the app's assets:
    // the same files the Python server serves.
    sourceSets {
        getByName("main") { assets.srcDirs("../../static") }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.webkit:webkit:1.12.1")
}
