param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$AdbArgs
)

$adb = Get-Command adb -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
if (-not $adb) {
    $sdkCandidates = @($env:ANDROID_HOME, "$env:LOCALAPPDATA\Android\Sdk", "G:\Android\Sdk")
    $sdk = $sdkCandidates | Where-Object { $_ -and (Test-Path "$_\platform-tools\adb.exe") } | Select-Object -First 1
    if ($sdk) { $adb = "$sdk\platform-tools\adb.exe" }
}
if (-not $adb) { throw "未找到 adb，请设置 ANDROID_HOME 或将 platform-tools 加入 PATH" }
& $adb connect 127.0.0.1:16384 | Out-Null
& $adb -s 127.0.0.1:16384 @AdbArgs
