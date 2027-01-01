import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// A versão acompanha a do app de Windows, que o workflow de bump mantém no package.json.
val appVersion = Regex("\"version\":\\s*\"(\\d+)\\.(\\d+)\\.(\\d+)\"")
    .find(rootProject.file("../package.json").readText())!!.destructured.toList()

// Assinatura: android/keystore.properties (fora do git) ou nada, e aí só o debug instala.
val keystore = rootProject.file("keystore.properties").takeIf { it.exists() }
    ?.let { file -> Properties().apply { file.inputStream().use(::load) } }

android {
    namespace = "com.telinha.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.telinha.android"
        minSdk = 26
        targetSdk = 36
        versionName = appVersion.joinToString(".")
        versionCode = appVersion.fold(0) { total, part -> total * 1000 + part.toInt() }
        buildConfigField("String", "WEB_URL", "\"https://telinha-web.onrender.com\"")
    }

    signingConfigs {
        if (keystore != null) {
            create("release") {
                storeFile = rootProject.file(keystore.getProperty("storeFile"))
                storePassword = keystore.getProperty("storePassword")
                keyAlias = keystore.getProperty("keyAlias")
                keyPassword = keystore.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            // Para testar com o Vite: -PwebUrl=http://10.0.2.2:1420
            providers.gradleProperty("webUrl").orNull?.let {
                buildConfigField("String", "WEB_URL", "\"$it\"")
            }
        }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
        }
    }

    // Um APK por arquitetura: a biblioteca do WebRTC pesa em todas elas juntas.
    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a", "armeabi-v7a", "x86_64")
            isUniversalApk = false
        }
    }

    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.11.0")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("io.github.webrtc-sdk:android:144.7559.15")
    testImplementation("junit:junit:4.13.2")
}
