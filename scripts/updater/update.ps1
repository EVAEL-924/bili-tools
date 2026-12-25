#requires -Version 5.1
param([string]$InstallDir = $PSScriptRoot)

$UpdateUrl = ''
$PublicKey = ''
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Get-Version([string]$Value) {
    if ($Value -notmatch '^\d+(\.\d+){1,3}$') { throw '版本号无效。' }
    $parts = @($Value.Split('.'))
    foreach ($part in $parts) { if ([long]$part -gt 65535) { throw '版本号无效。' } }
    while ($parts.Count -lt 4) { $parts += '0' }
    return [version]($parts -join '.')
}

function Read-Json([string]$Path) {
    return [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json
}

function Get-TreeFiles([string]$Root, [string]$Relative = '') {
    $directory = Join-Path $Root $Relative
    foreach ($item in Get-ChildItem -LiteralPath $directory -Force) {
        if ($Relative -eq '' -and $item.Name -eq '.bili-update') { continue }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '扩展目录中存在链接，请改用普通文件夹。' }
        $name = if ($Relative) { $Relative + '/' + $item.Name } else { $item.Name }
        if ($item.PSIsContainer) { Get-TreeFiles $Root $name }
        else { [pscustomobject]@{ Name = $name; Path = $item.FullName } }
    }
}

function Test-Package([string]$Root, [string]$ExpectedVersion = '') {
    $manifest = Read-Json (Join-Path $Root 'manifest.json')
    $null = Get-Version $manifest.version
    if ($manifest.manifest_version -ne 3 -or $manifest.name -ne '哔哩工具' -or
        ($ExpectedVersion -and $manifest.version -ne $ExpectedVersion)) { throw '安装包与当前扩展不匹配。' }
    $required = @('update.ps1', '更新扩展.bat', $manifest.background.service_worker, $manifest.action.default_popup)
    $required += @($manifest.icons.PSObject.Properties | ForEach-Object { $_.Value })
    foreach ($content in $manifest.content_scripts) { $required += @($content.js) }
    foreach ($name in $required) {
        if (-not (Test-SafeName $name) -or -not [IO.File]::Exists((Join-Path $Root $name))) { throw '安装包缺少必要文件。' }
    }
    return $manifest
}

function Test-SafeName([string]$Name) {
    if (-not $Name -or $Name.StartsWith('/') -or $Name.Contains('\')) { return $false }
    foreach ($part in $Name.Split('/')) {
        if (-not $part -or $part -in @('.', '..', '.bili-update') -or $part -match '[<>:"|?*\x00-\x1f]' -or
            $part -match '[. ]$' -or $part -match '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)') { return $false }
    }
    return $true
}

function Receive-File([string]$Url, [string]$Path, [long]$Limit) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $request = [Net.HttpWebRequest]::Create($Url)
    $request.Timeout = 20000
    $request.ReadWriteTimeout = 20000
    $request.AllowAutoRedirect = $false
    $request.UserAgent = 'BiliTools-Updater/1'
    $response = $null; $inputStream = $null; $outputStream = $null
    try {
        $response = $request.GetResponse()
        if ([int]$response.StatusCode -ne 200 -or $response.ContentLength -gt $Limit) { throw '下载响应无效。' }
        $inputStream = $response.GetResponseStream()
        $outputStream = [IO.File]::Create($Path)
        $buffer = New-Object byte[] 16384
        [long]$total = 0
        while (($count = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $total += $count
            if ($total -gt $Limit) { throw '下载文件超出大小限制。' }
            $outputStream.Write($buffer, 0, $count)
        }
        $outputStream.Flush($true)
    } finally {
        if ($outputStream) { $outputStream.Dispose() }
        if ($inputStream) { $inputStream.Dispose() }
        if ($response) { $response.Dispose() }
    }
}

function Test-Release($Release) {
    $null = Get-Version $Release.version
    if ($Release.sha256 -cnotmatch '^[0-9a-f]{64}$' -or [long]$Release.size -le 0 -or
        [long]$Release.size -gt 67108864 -or [string]$Release.size -notmatch '^\d+$') { throw '版本信息无效。' }
    $expected = ([uri]$UpdateUrl).GetLeftPart([UriPartial]::Authority) + '/updates/packages/bili-tools-' + $Release.version + '.zip'
    if ($Release.url -cne $expected) { throw '下载地址无效。' }
    $message = "bili-tools-update-v1`n$($Release.version)`n$($Release.url)`n$($Release.size)`n$($Release.sha256)`n"
    $rsa = New-Object Security.Cryptography.RSACryptoServiceProvider
    try {
        $rsa.FromXmlString($PublicKey)
        $valid = $rsa.VerifyData([Text.Encoding]::UTF8.GetBytes($message), 'SHA256', [Convert]::FromBase64String($Release.signature))
        if (-not $valid) { throw '版本签名校验失败，未修改扩展。' }
    } finally { $rsa.Dispose() }
}

function Expand-Package([string]$Zip, [string]$Destination) {
    $archive = [IO.Compression.ZipFile]::OpenRead($Zip)
    $names = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    [long]$total = 0
    try {
        if ($archive.Entries.Count -gt 2000) { throw '安装包文件过多。' }
        foreach ($entry in $archive.Entries) {
            $name = $entry.FullName.TrimEnd('/')
            if (-not (Test-SafeName $name) -or -not $names.Add($name) -or
                (($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000) { throw '安装包包含不安全的路径。' }
            $total += $entry.Length
            if ($total -gt 134217728) { throw '安装包解压大小超出限制。' }
            $path = Join-Path $Destination $name
            if ($entry.FullName.EndsWith('/')) { [void][IO.Directory]::CreateDirectory($path); continue }
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $path, $false)
        }
    } finally { $archive.Dispose() }
}

function Install-File([string]$Source, [string]$Destination) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Destination))
    if ([IO.File]::Exists($Destination)) { [IO.File]::Replace($Source, $Destination, [NullString]::Value) }
    else { [IO.File]::Move($Source, $Destination) }
}

function Set-Journal([string]$Work, [string]$Phase) {
    $temporary = Join-Path $Work 'journal.tmp'
    [IO.File]::WriteAllText($temporary, ('{"phase":"' + $Phase + '"}'), (New-Object Text.UTF8Encoding($false)))
    $stream = [IO.File]::OpenWrite($temporary)
    try { $stream.Flush($true) } finally { $stream.Dispose() }
    Install-File $temporary (Join-Path $Work 'journal.json')
}

function Remove-Obsolete([string]$Root, $Keep) {
    foreach ($file in @(Get-TreeFiles $Root)) {
        if (-not $Keep.Contains($file.Name)) { [IO.File]::Delete($file.Path) }
    }
    # Enumerate only known regular directories; never follow a junction.
    $directories = @(Get-ChildItem -LiteralPath $Root -Directory -Force | Where-Object { $_.Name -ne '.bili-update' })
    foreach ($directory in $directories) {
        Remove-EmptyDirectories $directory.FullName
    }
}

function Remove-EmptyDirectories([string]$Path) {
    foreach ($child in Get-ChildItem -LiteralPath $Path -Directory -Force) { Remove-EmptyDirectories $child.FullName }
    if (@(Get-ChildItem -LiteralPath $Path -Force).Count -eq 0) { [IO.Directory]::Delete($Path) }
}

function Restore-Backup([string]$Root, [string]$Work) {
    $backup = Join-Path $Work 'backup'
    $null = Test-Package $backup
    $files = @(Get-TreeFiles $backup)
    $null = @(Get-TreeFiles $Root)
    $keep = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
    foreach ($file in $files) {
        [void]$keep.Add($file.Name)
        $destination = Join-Path $Root $file.Name
        if ([IO.File]::Exists($destination) -and (Get-FileHash -LiteralPath $destination).Hash -eq (Get-FileHash -LiteralPath $file.Path).Hash) { continue }
        $temporary = Join-Path $Work 'restore.tmp'
        [IO.File]::Copy($file.Path, $temporary, $true)
        Install-File $temporary $destination
    }
    Remove-Obsolete $Root $keep
}

function Clear-Work([string]$Work) {
    foreach ($item in Get-ChildItem -LiteralPath $Work -Force) {
        if ($item.Name -ne 'update.lock') { Remove-Item -LiteralPath $item.FullName -Recurse -Force }
    }
}

function Invoke-ExtensionUpdate([string]$Root) {
    $Root = [IO.Path]::GetFullPath($Root).TrimEnd([IO.Path]::DirectorySeparatorChar)
    if (-not [IO.Directory]::Exists($Root) -or ((Get-Item -LiteralPath $Root).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw '请选择原扩展文件夹。' }
    $work = Join-Path $Root '.bili-update'
    if ([IO.Directory]::Exists($work) -and ((Get-Item -LiteralPath $work -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw '更新目录异常。' }
    [void][IO.Directory]::CreateDirectory($work)
    $lock = $null; $cleanup = $false; $applying = $false
    try {
        try { $lock = [IO.File]::Open((Join-Path $work 'update.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
        catch { throw '更新正在运行，请等待另一个更新窗口完成。' }
        $journal = Join-Path $work 'journal.json'
        if ([IO.File]::Exists($journal)) {
            $phase = (Read-Json $journal).phase
            if ($phase -eq 'applying') {
                Write-Host '正在恢复上次未完成的更新…'
                Restore-Backup $Root $work
                Set-Journal $work 'committed'
            } elseif ($phase -ne 'committed') { throw '更新记录异常，请保留 .bili-update 中的备份。' }
        }
        Clear-Work $work
        $cleanup = $true
        $current = Test-Package $Root
        $null = @(Get-TreeFiles $Root)
        Write-Host '正在检查更新…'
        $metadata = Join-Path $work 'latest.json'
        Receive-File $UpdateUrl $metadata 65536
        $release = Read-Json $metadata
        Test-Release $release
        if ((Get-Version $release.version) -le (Get-Version $current.version)) {
            Write-Host "当前已是最新版（$($current.version)）。"
            return
        }
        Write-Host "正在下载 $($release.version)…"
        $zip = Join-Path $work 'package.zip'
        Receive-File $release.url $zip ([long]$release.size)
        if ((Get-Item -LiteralPath $zip).Length -ne [long]$release.size -or
            (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant() -cne $release.sha256) { throw '安装包校验失败，未修改扩展。' }
        $stage = Join-Path $work 'stage'
        Expand-Package $zip $stage
        $null = Test-Package $stage $release.version
        $files = @(Get-TreeFiles $stage | Sort-Object @{Expression={ if ($_.Name -in @('update.ps1', '更新扩展.bat')) { 1 } else { 0 } }}, Name)
        $oldFiles = @(Get-TreeFiles $Root)
        $backup = Join-Path $work 'backup'
        foreach ($file in $oldFiles) {
            $destination = Join-Path $backup $file.Name
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
            [IO.File]::Copy($file.Path, $destination, $false)
            if ((Get-FileHash -LiteralPath $file.Path).Hash -ne (Get-FileHash -LiteralPath $destination).Hash) { throw '备份校验失败，未修改扩展。' }
        }
        Set-Journal $work 'applying'
        $cleanup = $false; $applying = $true
        Write-Host '正在更新…'
        $keep = New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
        foreach ($file in $files) {
            [void]$keep.Add($file.Name)
            Install-File $file.Path (Join-Path $Root $file.Name)
        }
        Remove-Obsolete $Root $keep
        $null = Test-Package $Root $release.version
        Set-Journal $work 'committed'
        $applying = $false
        Clear-Work $work
        $cleanup = $true
        Write-Host "已更新到 $($release.version)。"
        Write-Host '请保持开发者模式开启，在哔哩工具设置页点击“重新加载扩展”，再刷新 B 站页面。也可在 chrome://extensions/ 重新加载。'
    } catch {
        $failure = $_.Exception.Message
        if ($applying) {
            try {
                Restore-Backup $Root $work
                Set-Journal $work 'committed'
                $cleanup = $true
                throw "更新失败，已恢复原版本。$failure"
            } catch {
                if ($cleanup) { throw }
                throw "更新未完成，备份保留在 $work 。关闭占用文件的程序后再次双击更新脚本以恢复。$failure"
            }
        }
        throw
    } finally {
        if ($lock) {
            # Keep the lock while deleting backup/staging contents, then release it.
            try { if ($cleanup) { Clear-Work $work } } finally { $lock.Dispose() }
            if ($cleanup) {
                try { [IO.Directory]::Delete($work, $true) } catch { Write-Host '临时文件暂未清理，下次运行会重试。' }
            }
        }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try { Invoke-ExtensionUpdate $InstallDir; exit 0 }
    catch { Write-Host $_.Exception.Message -ForegroundColor Red; exit 1 }
}
