import org.gradle.api.GradleException
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

val releaseKeystorePath = System.getenv("GUOPLAY_RELEASE_KEYSTORE_PATH")?.trim().orEmpty()
val releaseStorePassword = System.getenv("GUOPLAY_RELEASE_STORE_PASSWORD").orEmpty()
val releaseKeyAlias = System.getenv("GUOPLAY_RELEASE_KEY_ALIAS")?.trim().orEmpty()
val releaseKeyPassword = System.getenv("GUOPLAY_RELEASE_KEY_PASSWORD").orEmpty()

val releaseSigningEntries = linkedMapOf(
    "GUOPLAY_RELEASE_KEYSTORE_PATH" to releaseKeystorePath,
    "GUOPLAY_RELEASE_STORE_PASSWORD" to releaseStorePassword,
    "GUOPLAY_RELEASE_KEY_ALIAS" to releaseKeyAlias,
    "GUOPLAY_RELEASE_KEY_PASSWORD" to releaseKeyPassword,
)
val missingReleaseSigningVars = releaseSigningEntries.filterValues { it.isEmpty() }.keys
val hasAllReleaseSigning = missingReleaseSigningVars.isEmpty()
val hasPartialReleaseSigning = missingReleaseSigningVars.size in 1 until releaseSigningEntries.size

val isCiBuild = System.getenv("CI").equals("true", ignoreCase = true)
val allowDebugReleaseSigning =
    !isCiBuild && System.getenv("GUOPLAY_ALLOW_DEBUG_RELEASE_SIGNING") == "1"
val isReleaseTaskRequested = gradle.startParameter.taskNames.any { name ->
    val lower = name.lowercase()
    lower.contains("release") && !lower.contains("clean")
}

if (hasPartialReleaseSigning) {
    throw GradleException(
        "Android Release 签名环境变量配置不完整，缺少: ${missingReleaseSigningVars.joinToString(", ")}。" +
            "请同时配置全部 4 项 GUOPLAY_RELEASE_* 环境变量，或全部留空。"
    )
}

val releaseKeystoreFile = if (hasAllReleaseSigning) file(releaseKeystorePath) else null
if (releaseKeystoreFile != null && !releaseKeystoreFile.isFile) {
    throw GradleException(
        "GUOPLAY_RELEASE_KEYSTORE_PATH 指向的 Keystore 文件不存在或不是普通文件: ${releaseKeystoreFile.absolutePath}"
    )
}

var warnedDebugFallback = false
fun validateReleaseSigningForExecution() {
    if (hasAllReleaseSigning) {
        return
    }
    if (isCiBuild) {
        throw GradleException(
            "CI 环境下禁止静默使用 debug 签名构建 Release 产物！请配置 GitHub Secrets 并注入: " +
                releaseSigningEntries.keys.joinToString(", ")
        )
    }
    if (allowDebugReleaseSigning) {
        if (!warnedDebugFallback) {
            warnedDebugFallback = true
            logger.warn(
                "========================================================================\n" +
                    "[WARN] GUOPLAY_ALLOW_DEBUG_RELEASE_SIGNING=1 已启用：当前 Release 构建正临时回退使用 debug keystore 签名！\n" +
                    "[WARN] 仅限本地排查/测试，严禁将该产物作为正式 Release 分发！\n" +
                    "========================================================================"
            )
        }
        return
    }
    throw GradleException(
        "Release 构建缺少独立签名环境变量 (${releaseSigningEntries.keys.joinToString(", ")})。" +
            "为防止静默产出 debug 签名的 Release 包，构建已中止。本地测试如需临时回退 debug 签名，请显式设置 GUOPLAY_ALLOW_DEBUG_RELEASE_SIGNING=1。"
    )
}

if (isReleaseTaskRequested) {
    validateReleaseSigningForExecution()
}

android {
    compileSdk = 36
    namespace = "io.guoplay.app"
    defaultConfig {
        applicationId = "io.guoplay.app"
        minSdk = 24
        targetSdk = 36
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        if (hasAllReleaseSigning && releaseKeystoreFile != null) {
            create("release") {
                storeFile = releaseKeystoreFile
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }
    buildTypes {
        getByName("debug") {
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            signingConfig = when {
                hasAllReleaseSigning -> signingConfigs.getByName("release")
                allowDebugReleaseSigning -> signingConfigs.getByName("debug")
                else -> null
            }
            isMinifyEnabled = false
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
        }
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
    buildFeatures {
        buildConfig = true
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    val media3Version = "1.5.1"
    implementation("androidx.media3:media3-exoplayer:$media3Version")
    implementation("androidx.media3:media3-exoplayer-hls:$media3Version")
    implementation("androidx.media3:media3-ui:$media3Version")
    implementation("androidx.media3:media3-session:$media3Version")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

afterEvaluate {
    tasks.matching { task ->
        val name = task.name
        name.endsWith("Release") && (
            name.startsWith("assemble") ||
                name.startsWith("bundle") ||
                name.startsWith("package") ||
                name.startsWith("validateSigning")
            )
    }.configureEach {
        doFirst {
            validateReleaseSigningForExecution()
        }
    }
}

apply(from = "tauri.build.gradle.kts")
