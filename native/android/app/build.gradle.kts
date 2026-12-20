plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// The site the app opens: a bare domain such as nirapad.example.gov.in. Set it in gradle.properties or with -PappHost=.
val appHost: String = (project.findProperty("appHost") as String?)?.trim().orEmpty()
val hostPattern = Regex("^([a-z0-9]([a-z0-9-]*[a-z0-9])?\\.)+[a-z]{2,}$")

// Refuse to build an app that cannot open the site. A missing or placeholder host would ship a broken app.
val checkAppHost by tasks.registering {
    doLast {
        if (!hostPattern.matches(appHost)) {
            throw GradleException(
                "appHost must be the bare site domain, for example nirapad.example.gov.in. " +
                    "Set it in android/gradle.properties or with -PappHost=. Current value: '$appHost'"
            )
        }
    }
}

tasks.named("preBuild") {
    dependsOn(checkAppHost)
}

android {
    namespace = "in.nirapad.app"
    compileSdk = 36

    buildFeatures {
        buildConfig = true
    }

    defaultConfig {
        minSdk = 24
        targetSdk = 36
        versionCode = 1
        versionName = "1.0.0"
        manifestPlaceholders["appHost"] = appHost
    }

    flavorDimensions += "audience"
    productFlavors {
        create("field") {
            dimension = "audience"
            applicationId = "in.nirapad.field"
            resValue("string", "app_name", "NIRAPAD Field")
            manifestPlaceholders["appStartUrl"] = "https://$appHost/field/"
            buildConfigField("String", "APP_START_URL", "\"https://$appHost/field/\"")
        }
        create("citizen") {
            dimension = "audience"
            applicationId = "in.nirapad.citizen"
            resValue("string", "app_name", "NIRAPAD Citizen")
            manifestPlaceholders["appStartUrl"] = "https://$appHost/citizen/"
            buildConfigField("String", "APP_START_URL", "\"https://$appHost/citizen/\"")
        }
    }

    // Release signing for CI: set all four variables. Without them, bundleRelease is unsigned and Android Studio's
    // "Generate Signed Bundle" wizard can sign it instead.
    signingConfigs {
        create("release") {
            val keystore = System.getenv("NIRAPAD_KEYSTORE")
            if (keystore != null) {
                storeFile = file(keystore)
                storePassword = System.getenv("NIRAPAD_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("NIRAPAD_KEY_ALIAS")
                keyPassword = System.getenv("NIRAPAD_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = if (System.getenv("NIRAPAD_KEYSTORE") != null) signingConfigs.getByName("release") else null
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    // Trusted Web Activity launcher: opens the site full screen in Chrome, verified by Digital Asset Links.
    implementation("com.google.androidbrowserhelper:androidbrowserhelper:2.8.0")
    implementation(platform("androidx.compose:compose-bom:2024.10.01"))
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.browser:browser:1.8.0")
    implementation("androidx.security:security-crypto:1.1.0-alpha06")
}
