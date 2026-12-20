$ErrorActionPreference = 'Stop'
$pgRoot = 'C:\Program Files\PostgreSQL\19'
$sourceRoot = Join-Path $PSScriptRoot 'extracted'
$serviceName = 'postgresql-x64-19'

if (-not (Test-Path -LiteralPath (Join-Path $sourceRoot 'lib\vector.dll')) -or
    -not (Test-Path -LiteralPath (Join-Path $sourceRoot 'share\extension\vector.control'))) {
  throw 'The PostgreSQL 19 pgvector package is incomplete.'
}
if (-not (Test-Path -LiteralPath (Join-Path $pgRoot 'bin\pg_ctl.exe'))) {
  throw "PostgreSQL 19 was not found at $pgRoot."
}
if ((Test-Path -LiteralPath (Join-Path $pgRoot 'lib\vector.dll')) -or
    (Test-Path -LiteralPath (Join-Path $pgRoot 'share\extension\vector.control'))) {
  throw 'A vector extension file already exists in PostgreSQL 19; stopping to avoid overwriting it.'
}

$service = Get-Service -Name $serviceName
if ($service.Status -ne 'Running') {
  throw "The $serviceName service is not running."
}

try {
  Stop-Service -Name $serviceName -Force
  Copy-Item -LiteralPath (Join-Path $sourceRoot 'include\server\extension\vector') `
    -Destination (Join-Path $pgRoot 'include\server\extension') -Recurse
  Copy-Item -LiteralPath (Join-Path $sourceRoot 'lib\vector.dll') `
    -Destination (Join-Path $pgRoot 'lib')
  Get-ChildItem -LiteralPath (Join-Path $sourceRoot 'share\extension') -File |
    Copy-Item -Destination (Join-Path $pgRoot 'share\extension')
} finally {
  if ((Get-Service -Name $serviceName).Status -ne 'Running') {
    Start-Service -Name $serviceName
  }
}

$service = Get-Service -Name $serviceName
if ($service.Status -ne 'Running') {
  throw "The $serviceName service did not restart successfully."
}
& (Join-Path $pgRoot 'bin\pg_isready.exe') -h 127.0.0.1 -p 5432
if ($LASTEXITCODE -ne 0) {
  throw 'PostgreSQL 19 restarted, but it is not accepting connections on port 5432.'
}
Get-Item -LiteralPath (Join-Path $pgRoot 'lib\vector.dll') | Select-Object FullName, Length
Get-Item -LiteralPath (Join-Path $pgRoot 'share\extension\vector.control') | Select-Object FullName
