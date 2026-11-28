# Start the SnapKYC backend so it is easy to stop again.
#
#   .\run.ps1              # dev server with --reload (Ctrl+C to stop)
#   .\run.ps1 -NoReload    # single process - the quickest to stop cleanly
#   .\run.ps1 -Port 8001   # a different port
#   .\stop.ps1             # stop it from another terminal
#
# Two things this guarantees, both of which have bitten us:
#
#  1. It always uses THIS venv's interpreter. Running bare `uvicorn app.main:app`
#     can pick up the system Python, which has no loguru/pipecat and dies on
#     import - while still holding the port.
#  2. It frees the port before binding, so you can never end up with two servers
#     fighting over 8000 (the state where the backend appears to "not start and
#     not stop").
#
# It runs in the FOREGROUND on purpose: Ctrl+C in this terminal is then the
# whole stop story. --reload adds a child worker, so if Ctrl+C ever leaves
# something behind, run .\stop.ps1.
#
# NOTE: ASCII only. Windows PowerShell 5.1 reads .ps1 as ANSI unless the file
# has a BOM, so non-ASCII characters (em dashes, arrows) break parsing.

param(
    [switch]$NoReload,
    [int]$Port = 8000
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$python = Join-Path $root ".venv\Scripts\python.exe"

if (-not (Test-Path $python)) {
    throw "venv interpreter not found at $python. Create it, then run: .\.venv\Scripts\python.exe -m pip install -r requirements.txt"
}

# Clear the port first; quiet because "nothing was running" is the normal case.
& (Join-Path $root "stop.ps1") -Port $Port -Quiet

$uvArgs = @("-m", "uvicorn", "app.main:app", "--port", $Port)
if (-not $NoReload) { $uvArgs += "--reload" }

Write-Host ""
Write-Host "SnapKYC backend on http://localhost:$Port   (Ctrl+C to stop)" -ForegroundColor Cyan
Write-Host "  interpreter: $python" -ForegroundColor DarkGray
Write-Host "  reload     : $(-not $NoReload)" -ForegroundColor DarkGray
Write-Host ""

Push-Location $root
try { & $python @uvArgs } finally { Pop-Location }
