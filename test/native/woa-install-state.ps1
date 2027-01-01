# Read-only NSIS / Windows inventory. Never run an uninstall string from the registry.
param([Parameter(Mandatory=$true)][guid]$Guid, [Parameter(Mandatory=$true)][string]$Product)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$windows = Get-CimInstance -ClassName Win32_OperatingSystem
$arch = @(Get-CimInstance -ClassName Win32_Processor | Select-Object -ExpandProperty Architecture -Unique)
$running = $false
foreach ($name in @($Product, 'amdl-service', 'amdl-desktop')) {
    if ([Diagnostics.Process]::GetProcessesByName($name).Length -gt 0) { $running = $true }
}
$install = @()
$uninstall = @()
foreach ($hive in 'CurrentUser', 'LocalMachine') {
    foreach ($view in 'Registry32', 'Registry64') {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
        try {
            $key = $base.OpenSubKey("Software\$Guid")
            if ($null -ne $key) {
                $install += @{hive = $hive; location = [string]$key.GetValue('InstallLocation')}
                $key.Dispose()
            }
            $key = $base.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\Uninstall\$Guid")
            if ($null -ne $key) {
                $uninstall += @{
                    hive = $hive
                    version = [string]$key.GetValue('DisplayVersion')
                    command = [string]$key.GetValue('UninstallString')
                }
                $key.Dispose()
            }
        } finally { $base.Dispose() }
    }
}
$shortcuts = @('DesktopDirectory', 'Programs', 'CommonDesktopDirectory', 'CommonPrograms') | ForEach-Object {
    Join-Path ([Environment]::GetFolderPath($_)) "$Product.lnk"
}
$existing = @(
    (Join-Path $env:LOCALAPPDATA "Programs\$Product")
    (Join-Path $env:LOCALAPPDATA 'Programs\applemusic-downloader-native')
    (Join-Path $env:ProgramFiles $Product)
    (Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'AppleMusicDownloader-v2-test')
    (Join-Path ([Environment]::GetFolderPath('ApplicationData')) $Product)
    (Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'applemusic-downloader-native')
)
[ordered]@{
    build = [int]$windows.BuildNumber
    windowsClient = $windows.ProductType -eq 1
    x64 = $arch.Count -eq 1 -and $arch[0] -eq 9
    arm64 = $arch.Count -eq 1 -and $arch[0] -eq 12
    running = $running
    install = $install
    uninstall = $uninstall
    shortcuts = @($shortcuts | Where-Object { Test-Path -LiteralPath $_ }).Count -gt 0
    existing = @($existing | Where-Object { Test-Path -LiteralPath $_ }).Count -gt 0
} | ConvertTo-Json -Depth 4 -Compress
