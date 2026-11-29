if (-not $env:JAVA_HOME) {
    $jdkCandidates = @("$env:LOCALAPPDATA\Programs\Android Studio\jbr", "G:\Program Files\Android\Android Studio\jbr")
    $env:JAVA_HOME = $jdkCandidates | Where-Object { Test-Path "$_\bin\java.exe" } | Select-Object -First 1
}
if (-not $env:JAVA_HOME) { throw "请设置 JAVA_HOME 指向 JDK 21" }
$env:PATH = "$env:JAVA_HOME\bin;$env:PATH"
if (-not $env:ANDROID_HOME) {
    $sdkCandidates = @("$env:LOCALAPPDATA\Android\Sdk", "G:\Android\Sdk")
    $env:ANDROID_HOME = $sdkCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $env:ANDROID_HOME) { throw "请设置 ANDROID_HOME 指向 Android SDK" }
$sdk = $env:ANDROID_HOME
$sdkmanager = "$sdk\cmdline-tools\latest\bin\sdkmanager.bat"

Write-Host "Accepting licenses..."
"y`ny`ny`ny`ny`ny`ny" | & $sdkmanager --sdk_root=$sdk --licenses | Out-Null

Write-Host "Installing platform-tools, platforms;android-34, build-tools;34.0.0..."
& $sdkmanager --sdk_root=$sdk "platform-tools" "platforms;android-34" "build-tools;34.0.0"
