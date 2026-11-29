param(
    [switch]$AllowDebugSign
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $PSScriptRoot
if (-not $env:JAVA_HOME) {
    $jdkCandidates = @("$env:LOCALAPPDATA\Programs\Android Studio\jbr", "G:\Program Files\Android\Android Studio\jbr")
    $env:JAVA_HOME = $jdkCandidates | Where-Object { Test-Path "$_\bin\java.exe" } | Select-Object -First 1
}
if (-not $env:JAVA_HOME) { throw "请设置 JAVA_HOME 指向 JDK 21" }
if (-not $env:ANDROID_HOME) {
    $sdkCandidates = @("$env:LOCALAPPDATA\Android\Sdk", "G:\Android\Sdk")
    $env:ANDROID_HOME = $sdkCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $env:ANDROID_HOME) { throw "请设置 ANDROID_HOME 指向 Android SDK" }
if (-not $env:NDK_HOME) { $env:NDK_HOME = "$env:ANDROID_HOME\ndk\28.2.13676358" }
if (-not $env:GRADLE_USER_HOME) { $env:GRADLE_USER_HOME = Join-Path $env:USERPROFILE ".gradle" }
$env:PATH = "$env:ANDROID_HOME\cmdline-tools\latest\bin;$env:JAVA_HOME\bin;$env:PATH"

function Resolve-ApkSigner {
    $preferred = "$env:ANDROID_HOME\build-tools\36.0.0\apksigner.bat"
    if (Test-Path $preferred) {
        return $preferred
    }
    $btRoot = "$env:ANDROID_HOME\build-tools"
    if (Test-Path $btRoot) {
        $found = Get-ChildItem $btRoot -Directory | Sort-Object Name -Descending | ForEach-Object {
            $cand = Join-Path $_.FullName "apksigner.bat"
            if (Test-Path $cand) { $cand }
        } | Select-Object -First 1
        if ($found) { return $found }
    }
    throw "未找到 apksigner.bat，请检查 ANDROID_HOME=$env:ANDROID_HOME 下的 build-tools"
}

function Verify-ReleaseApkSignature {
    param(
        [string]$ApkPath,
        [bool]$ExpectDebugFallback
    )
    $apksigner = Resolve-ApkSigner
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $verifyOut = & $apksigner verify --print-certs "$ApkPath" 2>&1 | Out-String
    $verifyCode = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($verifyCode -ne 0) {
        throw "apksigner verify 校验失败 (exit=$verifyCode):`n$verifyOut"
    }
    $certLines = ($verifyOut -split "`r?`n") | Where-Object { $_ -match "^Signer #\d+ certificate" }
    Write-Host "签名校验通过 ($ApkPath):" -ForegroundColor Cyan
    foreach ($line in $certLines) {
        Write-Host "  $line" -ForegroundColor Gray
    }
    if ((-not $ExpectDebugFallback) -and ($verifyOut -match "CN=Android Debug")) {
        Remove-Item -LiteralPath $ApkPath -Force -ErrorAction SilentlyContinue
        throw "安全拦截：Release APK 检测到 CN=Android Debug 证书！已删除违规产物。"
    }
}

$requiredVars = @(
    "GUOPLAY_RELEASE_KEYSTORE_PATH",
    "GUOPLAY_RELEASE_STORE_PASSWORD",
    "GUOPLAY_RELEASE_KEY_ALIAS",
    "GUOPLAY_RELEASE_KEY_PASSWORD"
)
$missingVars = @($requiredVars | Where-Object { [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($_)) })
$usingDebugFallback = $false
$setTempDebugFallbackEnv = $false

if ($missingVars.Count -eq 0) {
    $ksPath = $env:GUOPLAY_RELEASE_KEYSTORE_PATH.Trim()
    if (-not (Test-Path -LiteralPath $ksPath -PathType Leaf)) {
        throw "GUOPLAY_RELEASE_KEYSTORE_PATH 指向的文件不存在: $ksPath"
    }
} elseif ($missingVars.Count -lt $requiredVars.Count) {
    throw "Android Release 签名环境变量配置不完整，缺少: $($missingVars -join ', ')"
} else {
    if ($AllowDebugSign) {
        if ($env:CI -eq "true") {
            throw "CI 环境下禁止使用 -AllowDebugSign 回退到 debug 签名！"
        }
        $usingDebugFallback = $true
        $env:GUOPLAY_ALLOW_DEBUG_RELEASE_SIGNING = "1"
        $setTempDebugFallbackEnv = $true
        Write-Warning "已启用 -AllowDebugSign：当前 Release 构建将临时使用 debug keystore 签名，仅限本地测试，禁止分发！"
    } else {
        throw "Release 构建缺少签名环境变量 ($($requiredVars -join ', '))。请配置独立 Release Keystore 环境变量，或本地测试时显式传入 -AllowDebugSign。"
    }
}

try {
    # 1. 复制最新编译的 libguoplay_client_lib.so 到 jniLibs/arm64-v8a
    $soSrc = "$scriptDir\src-tauri\target\aarch64-linux-android\release\libguoplay_client_lib.so"
    $jniDest = "$scriptDir\src-tauri\gen\android\app\src\main\jniLibs\arm64-v8a"
    New-Item -ItemType Directory -Force -Path $jniDest | Out-Null
    Copy-Item $soSrc "$jniDest\libguoplay_client_lib.so" -Force
    Write-Host "已同步 native lib 到 jniLibs (arm64-v8a):" -ForegroundColor Green
    Get-Item "$jniDest\libguoplay_client_lib.so" | Select-Object Length, LastWriteTime

    # 2. 执行 Gradle 构建 Release 和 Debug APK
    Set-Location -Path "$scriptDir\src-tauri\gen\android"

    Write-Host "`n[1/2] 正在构建 Release APK (assembleArm64Release)..." -ForegroundColor Cyan
    .\gradlew.bat assembleArm64Release --no-daemon
    if ($LASTEXITCODE -ne 0) {
        throw "Gradle assembleArm64Release 失败 (exit=$LASTEXITCODE)"
    }

    Write-Host "`n[2/2] 正在构建 Debug APK (assembleArm64Debug)..." -ForegroundColor Cyan
    .\gradlew.bat assembleArm64Debug --no-daemon
    if ($LASTEXITCODE -ne 0) {
        throw "Gradle assembleArm64Debug 失败 (exit=$LASTEXITCODE)"
    }

    $outDir = "$scriptDir\build-apk"
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    $pkgVersion = (Get-Content "$scriptDir\package.json" -Raw | ConvertFrom-Json).version

    $relApk = "$scriptDir\src-tauri\gen\android\app\build\outputs\apk\arm64\release\app-arm64-release.apk"
    $unsigned = "$scriptDir\src-tauri\gen\android\app\build\outputs\apk\arm64\release\app-arm64-release-unsigned.apk"
    $dbgApk = "$scriptDir\src-tauri\gen\android\app\build\outputs\apk\arm64\debug\app-arm64-debug.apk"

    if (Test-Path $unsigned) {
        throw "发现未签名的 Release APK ($unsigned)，请检查 Gradle 签名配置。"
    }
    if (-not (Test-Path $relApk)) {
        throw "未找到已签名的 Release APK: $relApk"
    }

    $relOutName = if ($usingDebugFallback) {
        "GuoPlay-v$pkgVersion-arm64-release-debugsigned.apk"
    } else {
        "GuoPlay-v$pkgVersion-arm64-release.apk"
    }
    $relOutPath = "$outDir\$relOutName"
    Copy-Item $relApk $relOutPath -Force
    Verify-ReleaseApkSignature -ApkPath $relOutPath -ExpectDebugFallback $usingDebugFallback
    Write-Host "`nRelease APK 打包完成: $relOutPath" -ForegroundColor Green

    if (Test-Path $dbgApk) {
        Copy-Item $dbgApk "$outDir\GuoPlay-v$pkgVersion-arm64-debug.apk" -Force
        Write-Host "Debug APK 打包完成: $outDir\GuoPlay-v$pkgVersion-arm64-debug.apk" -ForegroundColor Green
    }

    # 3. 校验产物
    Get-ChildItem -Path $outDir -Filter "*.apk" | Select-Object Name, Length, LastWriteTime
} finally {
    if ($setTempDebugFallbackEnv) {
        Remove-Item Env:GUOPLAY_ALLOW_DEBUG_RELEASE_SIGNING -ErrorAction SilentlyContinue
    }
}
