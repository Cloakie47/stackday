# Verifies a Stackday deployment on Sourcify through its API (v2), one contract at a time, and prints the result.
# Used because `forge verify-contract --verifier sourcify` failed silently on December 2.
# Needs a fresh `forge build` of the same commit that was deployed. Sends only public data (source code and
# compiler settings), never a key.
#
#   powershell -ExecutionPolicy Bypass -File script/verify-sourcify.ps1 -File deployments/base-mainnet.json -Chain 8453
#
# Optional: -Only payroll,vaultFactory  (keys from the deployment file)
param(
  [Parameter(Mandatory = $true)][string]$File,
  [Parameter(Mandatory = $true)][int]$Chain,
  [string[]]$Only = @()
)
$ErrorActionPreference = "Stop"
$api = "https://sourcify.dev/server"

# Deployment file key -> contract in this repo.
$contracts = [ordered]@{
  payroll             = "src/Payroll.sol:Payroll"
  vaultFactory        = "src/VaultFactory.sol:VaultFactory"
  vaultImplementation = "src/EmployeeVault.sol:EmployeeVault"
  priceAdapter        = "src/adapters/ChainlinkPriceAdapter.sol:ChainlinkPriceAdapter"
  swapAdapter         = "src/adapters/SlipstreamSwapAdapter.sol:SlipstreamSwapAdapter"
  AAPLcLendingAdapter = "src/adapters/MorphoLendingAdapter.sol:MorphoLendingAdapter"
  giftBox             = "src/GiftBox.sol:GiftBox"
  yieldAdapter        = "src/adapters/ERC4626YieldAdapter.sol:ERC4626YieldAdapter"
  NVDAcLendingAdapter = "src/adapters/MorphoLendingAdapter.sol:MorphoLendingAdapter"
  GOOGLcLendingAdapter = "src/adapters/MorphoLendingAdapter.sol:MorphoLendingAdapter"
  METAcLendingAdapter = "src/adapters/MorphoLendingAdapter.sol:MorphoLendingAdapter"
  AMZNcLendingAdapter = "src/adapters/MorphoLendingAdapter.sol:MorphoLendingAdapter"
  MSFTcLendingAdapter = "src/adapters/MorphoLendingAdapter.sol:MorphoLendingAdapter"
  SPCXcLendingAdapter = "src/adapters/MorphoLendingAdapter.sol:MorphoLendingAdapter"
  cbBTCLendingAdapter = "src/adapters/MorphoLendingAdapter.sol:MorphoLendingAdapter"
  WETHLendingAdapter  = "src/adapters/MorphoLendingAdapter.sol:MorphoLendingAdapter"
  PAXGLendingAdapter  = "src/adapters/MorphoLendingAdapter.sol:MorphoLendingAdapter"
}

$deployment = Get-Content -Raw -Path $File | ConvertFrom-Json
if ($deployment.chainId -and [int]$deployment.chainId -ne $Chain) { throw "The file says chain $($deployment.chainId), not $Chain." }
if ($deployment.dryRun -eq $true) { throw "This is a dry-run file: nothing was deployed." }

$Only = @($Only | ForEach-Object { $_ -split "," } | Where-Object { $_ })
$failed = 0
foreach ($key in $contracts.Keys) {
  if ($Only.Count -gt 0 -and $Only -notcontains $key) { continue }
  $address = $deployment.$key
  if (-not $address) { Write-Host "$key : not in the file, skipped"; continue }
  $id = $contracts[$key]
  $name = $id.Split(":")[1]
  $src = $id.Split(":")[0]

  $artifact = Get-Content -Raw -Path ("out/" + (Split-Path $src -Leaf) + "/" + $name + ".json") | ConvertFrom-Json
  $compiler = ($artifact.rawMetadata | ConvertFrom-Json).compiler.version
  $std = (& forge verify-contract $address $id --show-standard-json-input) -join "`n"
  if ($LASTEXITCODE -ne 0 -or -not $std.Trim().StartsWith("{")) { throw "forge could not produce the standard JSON input for $id" }

  $body = '{"stdJsonInput":' + $std + ',"compilerVersion":"' + $compiler + '","contractIdentifier":"' + $id + '"}'
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
  try {
    $job = Invoke-RestMethod -Method Post -Uri "$api/v2/verify/$Chain/$address" -ContentType "application/json" -Body $bytes
  } catch {
    $msg = $_.ErrorDetails.Message
    if ($msg -match "already_verified|already verified") { Write-Host "$key $address : already verified"; continue }
    Write-Host "$key $address : request refused: $msg"; $failed++; continue
  }

  $result = $null
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Seconds 3
    $status = Invoke-RestMethod -Method Get -Uri "$api/v2/verify/$($job.verificationId)"
    if ($status.isJobCompleted) { $result = $status; break }
  }
  if (-not $result) { Write-Host "$key $address : still running, check https://repo.sourcify.dev/$Chain/$address"; $failed++; continue }
  if ($result.error) { Write-Host "$key $address : FAILED: $($result.error.message)"; $failed++; continue }
  Write-Host "$key $address : $($result.contract.match) (creation: $($result.contract.creationMatch), runtime: $($result.contract.runtimeMatch))"
}
if ($failed -gt 0) { Write-Host "$failed contract(s) not verified."; exit 1 }
Write-Host "Done. Check: https://repo.sourcify.dev/$Chain/<address>"
