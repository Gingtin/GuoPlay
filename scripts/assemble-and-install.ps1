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

$adb = Get-Command adb -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
if (-not $adb) { $adb = "$env:ANDROID_HOME\platform-tools\adb.exe" }
if (-not $adb -or -not (Test-Path $adb)) { throw "未找到 adb，请设置 ANDROID_HOME 或将 platform-tools 加入 PATH" }

# 1. 复制最新生成的 libguoplay_client_lib.so 到 jniLibs
$soSrc = "$scriptDir\src-tauri\target\aarch64-linux-android\release\libguoplay_client_lib.so"
$jniDest = "$scriptDir\src-tauri\gen\android\app\src\main\jniLibs\arm64-v8a"
New-Item -ItemType Directory -Force -Path $jniDest | Out-Null
Copy-Item $soSrc "$jniDest\libguoplay_client_lib.so" -Force
Write-Host "已同步 native lib 到 jniLibs:" -ForegroundColor Green
Get-Item "$jniDest\libguoplay_client_lib.so" | Select-Object Length, LastWriteTime

# 2. 跑 Gradle 打包 Debug APK
Write-Host "`n执行 Gradle assembleArm64Debug..." -ForegroundColor Green
Set-Location -Path "$scriptDir\src-tauri\gen\android"
.\gradlew.bat assembleArm64Debug --no-daemon

$debugApk = "$scriptDir\src-tauri\gen\android\app\build\outputs\apk\arm64\debug\app-arm64-debug.apk"
New-Item -ItemType Directory -Force -Path "$scriptDir\build-apk" | Out-Null
Copy-Item $debugApk "$scriptDir\build-apk\GuoPlay-arm64-debug.apk" -Force
Write-Host "打包成功！产物已复制到: $scriptDir\build-apk\GuoPlay-arm64-debug.apk" -ForegroundColor Green

# 3. 安装到模拟器
Write-Host "`n连接模拟器并安装..." -ForegroundColor Green
& $adb connect 127.0.0.1:16384 | Out-Null
& $adb -s 127.0.0.1:16384 install -r "$debugApk"

# 4. 重启应用
Write-Host "`n重启果果播放器并捕获截图..." -ForegroundColor Green
& $adb -s 127.0.0.1:16384 shell am force-stop io.guoplay.app
Start-Sleep -Seconds 1
& $adb -s 127.0.0.1:16384 shell monkey -p io.guoplay.app -c android.intent.category.LAUNCHER 1
Start-Sleep -Seconds 4

$screenshot = "$scriptDir\screen_upgraded.png"
cmd.exe /c "$adb -s 127.0.0.1:16384 exec-out screencap -p > `"$screenshot`""
Write-Host "新界面截图已保存至: $screenshot" -ForegroundColor Green
Get-Item $screenshot | Select-Object Length, LastWriteTime
