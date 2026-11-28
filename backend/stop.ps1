# Stop the SnapKYC backend.
#
#   .\stop.ps1              # stop whatever is serving port 8000
#   .\stop.ps1 -Port 8001   # a different port
#
# Kills by PORT first (that is what actually blocks a restart), then sweeps up
# any stray uvicorn/python processes belonging to this repo - including ones
# started with the SYSTEM python instead of the venv, which cannot work here
# (no loguru/pipecat) but still hold the port.
#
# NOTE: ASCII only. Windows PowerShell 5.1 reads .ps1 as ANSI unless the file
# has a BOM, so non-ASCII characters (em dashes, arrows) break parsing.

param(
    [int]$Port = 8000,
    [switch]$Quiet
)

function Write-Note($msg) { if (-not $Quiet) { Write-Host $msg } }

$killed = @()

# 1. Whatever owns the port. NB: $pid is a read-only automatic variable in
#    PowerShell, so the loop variable must be named something else.
$conns = Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue
foreach ($procId in ($conns | Select-Object -ExpandProperty OwningProcess -Unique)) {
    if ($procId -and $procId -ne 0) {
        try { Stop-Process -Id $procId -Force -ErrorAction Stop; $killed += $procId } catch {}
    }
}

# 2. Any uvicorn/python process whose command line points at this repo.
$repo = Split-Path -Parent $MyInvocation.MyCommand.Path
$procs = Get-CimInstance Win32_Process -Filter "Name like '%python%' or Name = 'uvicorn.exe'" |
    Where-Object { $_.CommandLine -and ($_.CommandLine -like "*$repo*" -or $_.CommandLine -like '*app.main:app*') }
foreach ($p in $procs) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $killed += $p.ProcessId } catch {}
}

Start-Sleep -Milliseconds 500

if ($killed.Count -gt 0) {
    Write-Note "Stopped: $(($killed | Sort-Object -Unique) -join ', ')"
} else {
    Write-Note "Nothing was running."
}

$still = Get-NetTCPConnection -LocalPort $Port -ErrorAction SilentlyContinue
if ($still) {
    Write-Warning "Port $Port is STILL bound by PID $(($still.OwningProcess | Sort-Object -Unique) -join ', ')"
} else {
    Write-Note "Port $Port is free."
}
