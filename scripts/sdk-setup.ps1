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

Write-Host "Checking Java..."
& java.exe -version

Write-Host "Checking sdkmanager..."
& "$env:ANDROID_HOME\cmdline-tools\latest\bin\sdkmanager.bat" --sdk_root="$env:ANDROID_HOME" --version
