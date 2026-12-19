$ErrorActionPreference = "Stop"

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  Write-Error "Node.js is required. Install the current Node.js LTS release, then run this file again."
}

Set-Location -LiteralPath $PSScriptRoot
& $nodeCommand.Source .\server.mjs

