# Pull a copy of the repository service's data from the VM to this PC, so the
# data survives if the VM dies (the VM's own daily snapshots live on the VM).
# Portal passwords in it stay encrypted (enc:...), as on the server.
#
# Run by the Windows scheduled task "Repository data backup" (daily, and at the
# next logon if the PC was off). Needs Twingate connected and ~/.ssh/id_nas.
#
#   powershell -ExecutionPolicy Bypass -File server\deploy\Pull-RepositoryBackup.ps1
#
# Output: <Repository>\Files\vm-backups\repository-data-<date>.tar.gz
# A copy is kept only when the data changed since the last one; copies older
# than KeepDays are removed. Restore: extract the *.json files into
# /srv/data/capulongfarms-repository on a VM (owner repository) and restart the service.
param(
  [string]$Dest = (Join-Path (Split-Path (Split-Path $PSScriptRoot)) 'Files\vm-backups'),
  [int]$KeepDays = 90
)
$ErrorActionPreference = 'Stop'
$log = Join-Path $Dest 'backup.log'
New-Item -ItemType Directory -Force $Dest | Out-Null
function Write-Log($m) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $m" | Out-File -Append -Encoding utf8 $log; Write-Output $m }

$key = Join-Path $env:USERPROFILE '.ssh\id_nas'
$tmp = Join-Path $Dest 'incoming.tar.gz'
# Same input always gives the same bytes (sorted names, fixed times, gzip -n),
# so an unchanged data set can be recognised by its hash.
$remote = "cd /srv/data/capulongfarms-repository && tar -cf - --sort=name --mtime=2000-01-01 --owner=0 --group=0 --numeric-owner *.json | gzip -n"
# cmd's ">" keeps the bytes intact (PowerShell 5.1 pipes would mangle binary data).
cmd /c "ssh -i `"$key`" -o BatchMode=yes -o ConnectTimeout=10 root@192.168.0.123 `"$remote`" > `"$tmp`""
if ($LASTEXITCODE -ne 0 -or (Get-Item $tmp).Length -lt 100) {
  Remove-Item -Force -ErrorAction SilentlyContinue $tmp
  Write-Log "FAILED: could not fetch the data (is Twingate connected?)"; exit 1
}

$hash = (Get-FileHash $tmp -Algorithm SHA256).Hash
$last = Get-ChildItem $Dest -Filter 'repository-data-*.tar.gz' | Sort-Object LastWriteTime | Select-Object -Last 1
if ($last -and (Get-FileHash $last.FullName -Algorithm SHA256).Hash -eq $hash) {
  Remove-Item -Force $tmp
  Write-Log "No change since $($last.Name); nothing kept."
} else {
  $name = "repository-data-$(Get-Date -Format 'yyyyMMdd-HHmmss').tar.gz"
  Move-Item $tmp (Join-Path $Dest $name)
  Write-Log "Saved $name ($((Get-Item (Join-Path $Dest $name)).Length) bytes)"
}

Get-ChildItem $Dest -Filter 'repository-data-*.tar.gz' |
  Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$KeepDays) } |
  ForEach-Object { Remove-Item -Force $_.FullName; Write-Log "Removed old $($_.Name)" }
