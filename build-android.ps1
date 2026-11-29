param(
    [string]$Mode = "release",
    [switch]$AllowDebugSign
)

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
Set-Location -Path $scriptDir

# 1. 环境变量配置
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

$ndkBin = "$env:NDK_HOME\toolchains\llvm\prebuilt\windows-x86_64\bin"
$env:CC_aarch64_linux_android = "$ndkBin\aarch64-linux-android24-clang.cmd"
$env:CXX_aarch64_linux_android = "$ndkBin\aarch64-linux-android24-clang++.cmd"
$env:AR_aarch64_linux_android = "$ndkBin\llvm-ar.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = "$ndkBin\aarch64-linux-android24-clang.cmd"
$env:PATH = "$ndkBin;$env:JAVA_HOME\bin;$env:PATH"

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

$needRelease = ($Mode -eq "release" -or $Mode -eq "all")
$usingDebugFallback = $false
$setTempDebugFallbackEnv = $false

if ($needRelease) {
    $requiredVars = @(
        "GUOPLAY_RELEASE_KEYSTORE_PATH",
        "GUOPLAY_RELEASE_STORE_PASSWORD",
        "GUOPLAY_RELEASE_KEY_ALIAS",
        "GUOPLAY_RELEASE_KEY_PASSWORD"
    )
    $missingVars = @($requiredVars | Where-Object { [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($_)) })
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
}

Write-Host "=== GuoPlay Android 打包环境 ===" -ForegroundColor Cyan
Write-Host "JAVA_HOME:        $env:JAVA_HOME"
Write-Host "ANDROID_HOME:     $env:ANDROID_HOME"
Write-Host "NDK_HOME:         $env:NDK_HOME"
Write-Host "GRADLE_USER_HOME: $env:GRADLE_USER_HOME"

try {
    # 2. 构建前端
    Write-Host "`n[1/3] 构建前端资源..." -ForegroundColor Green
    cmd.exe /c npm run build
    if ($LASTEXITCODE -ne 0) {
        throw "前端构建失败 (exit=$LASTEXITCODE)"
    }
    if (Test-Path "$scriptDir\scripts\sync-android-icons.mjs") {
        node scripts/sync-android-icons.mjs
        if ($LASTEXITCODE -ne 0) {
            throw "同步 Android 图标失败 (exit=$LASTEXITCODE)"
        }
    }

    # 3. 编译/同步 Rust aarch64 native 动态库
    Write-Host "`n[2/3] 准备 Rust aarch64 动态库..." -ForegroundColor Green
    $soSrc = "$scriptDir\src-tauri\target\aarch64-linux-android\release\libguoplay_client_lib.so"
    $jniDir = "$scriptDir\src-tauri\gen\android\app\src\main\jniLibs\arm64-v8a"
    New-Item -ItemType Directory -Force -Path $jniDir | Out-Null

    if (Get-Command cargo.exe -ErrorAction SilentlyContinue) {
        Set-Location -Path "$scriptDir\src-tauri"
        cargo.exe build --package guoplay-client --target aarch64-linux-android --release
        if ($LASTEXITCODE -ne 0) {
            throw "Rust aarch64 编译失败 (exit=$LASTEXITCODE)"
        }
    } elseif (Test-Path $soSrc) {
        Write-Host "使用已编译的 native 库: $soSrc" -ForegroundColor Yellow
    } else {
        throw "未找到 cargo.exe 且无预编译好的 libguoplay_client_lib.so"
    }

    Copy-Item $soSrc "$jniDir\libguoplay_client_lib.so" -Force

    # 4. 执行 Gradle 打包
    Set-Location -Path "$scriptDir\src-tauri\gen\android"
    New-Item -ItemType Directory -Force -Path "$scriptDir\build-apk" | Out-Null
    $pkgVersion = (Get-Content "$scriptDir\package.json" -Raw | ConvertFrom-Json).version

    if ($needRelease) {
        Write-Host "`n[3/3] 执行 Gradle assembleArm64Release..." -ForegroundColor Green
        .\gradlew.bat assembleArm64Release --no-daemon
        if ($LASTEXITCODE -ne 0) {
            throw "Gradle assembleArm64Release 失败 (exit=$LASTEXITCODE)"
        }

        $relApk = "$scriptDir\src-tauri\gen\android\app\build\outputs\apk\arm64\release\app-arm64-release.apk"
        $unsigned = "$scriptDir\src-tauri\gen\android\app\build\outputs\apk\arm64\release\app-arm64-release-unsigned.apk"
        $outName = if ($usingDebugFallback) {
            "GuoPlay-v$pkgVersion-arm64-release-debugsigned.apk"
        } else {
            "GuoPlay-v$pkgVersion-arm64-release.apk"
        }
        $signed = "$scriptDir\build-apk\$outName"

        if (Test-Path $unsigned) {
            throw "发现未签名的 Release APK ($unsigned)，请检查 Gradle 签名配置。"
        }
        if (-not (Test-Path $relApk)) {
            throw "未找到已签名的 Release APK: $relApk"
        }

        Copy-Item $relApk $signed -Force
        Verify-ReleaseApkSignature -ApkPath $signed -ExpectDebugFallback $usingDebugFallback
        Write-Host "已生成 Release APK: $signed" -ForegroundColor Yellow
    }

    if ($Mode -eq "debug" -or $Mode -eq "all") {
        Write-Host "`n[3/3] 执行 Gradle assembleArm64Debug..." -ForegroundColor Green
        .\gradlew.bat assembleArm64Debug --no-daemon
        if ($LASTEXITCODE -ne 0) {
            throw "Gradle assembleArm64Debug 失败 (exit=$LASTEXITCODE)"
        }
        $debugApk = "$scriptDir\src-tauri\gen\android\app\build\outputs\apk\arm64\debug\app-arm64-debug.apk"
        $outDebug = "$scriptDir\build-apk\GuoPlay-v$pkgVersion-arm64-debug.apk"
        Copy-Item $debugApk $outDebug -Force
        Write-Host "已生成 Debug APK: $outDebug" -ForegroundColor Yellow
    }

    Write-Host "`n=== 打包完成！生成文件目录: $scriptDir\build-apk ===" -ForegroundColor Green
    Get-ChildItem "$scriptDir\build-apk" | Format-Table Name, Length, LastWriteTime
} finally {
    if ($setTempDebugFallbackEnv) {
        Remove-Item Env:GUOPLAY_ALLOW_DEBUG_RELEASE_SIGNING -ErrorAction SilentlyContinue
    }
}
