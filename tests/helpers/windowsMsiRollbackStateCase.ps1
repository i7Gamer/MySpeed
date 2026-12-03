# The shared batch driver captures exceptions. A nested script can instead print
# valid JSON and explicitly exit nonzero; -File would fail, so preserve that too.
param([ValidateSet('Simulate')][string]$Mode, [string]$InputJson)
$global:LASTEXITCODE = 0
& (Join-Path $PSScriptRoot '../../scripts/qualification/windows-msi-rollback-state.ps1') -Mode $Mode -InputJson $InputJson
if ($global:LASTEXITCODE -ne 0) { throw "Rollback simulation exited with code $global:LASTEXITCODE" }
