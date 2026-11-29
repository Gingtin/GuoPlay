$ErrorActionPreference = "Stop"

if (-not $env:ANDROID_HOME) {
    $sdkCandidates = @("$env:LOCALAPPDATA\Android\Sdk", "G:\Android\Sdk")
    $env:ANDROID_HOME = $sdkCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $env:ANDROID_HOME) { throw "请设置 ANDROID_HOME 指向 Android SDK" }
if (-not $env:NDK_HOME) { $env:NDK_HOME = "$env:ANDROID_HOME\ndk\28.2.13676358" }

$ndkBin = "$env:NDK_HOME\toolchains\llvm\prebuilt\windows-x86_64\bin"
$env:CC_aarch64_linux_android = "$ndkBin\aarch64-linux-android24-clang.cmd"
$env:CXX_aarch64_linux_android = "$ndkBin\aarch64-linux-android24-clang++.cmd"
$env:AR_aarch64_linux_android = "$ndkBin\llvm-ar.exe"
$env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = "$ndkBin\aarch64-linux-android24-clang.cmd"
$env:PATH = "$ndkBin;$env:PATH"

Set-Location -Path (Join-Path $PSScriptRoot "..\src-tauri")
Write-Host "Building Rust native lib for aarch64-linux-android..."
cargo.exe build --package guoplay-client --target aarch64-linux-android --release
