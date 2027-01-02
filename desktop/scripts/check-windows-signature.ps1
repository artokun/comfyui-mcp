# Stops the build unless Windows accepts our signature on the installer and on every exe and dll it installs:
#   pwsh check-windows-signature.ps1 -Installer <setup.exe> -Publisher <name> -NodeSha256 <hash of Node as downloaded> -InstallTo <new folder>
# It installs the app for the current user, so use it on a throwaway computer.
# It never prints the whole subject, which also holds the publisher's city.
param(
  [Parameter(Mandatory)][string]$Installer,
  [Parameter(Mandatory)][string]$Publisher,
  [Parameter(Mandatory)][string]$NodeSha256,
  [Parameter(Mandatory)][string]$InstallTo,
  # Microsoft numbers these and changes between them.
  [string]$Issuer = 'Microsoft ID Verified CS *'
)
$ErrorActionPreference = 'Stop'
$problems = [Collections.Generic.List[string]]::new()

function Get-NamePart($Name, [string]$Oid) {
  ($Name.EnumerateRelativeDistinguishedNames() | Where-Object { $_.GetSingleElementType().Value -eq $Oid } | ForEach-Object { $_.GetSingleElementValue() }) -join ' + '
}

function Test-Signature([string]$File, [string]$By, [string]$From) {
  $name = Split-Path $File -Leaf
  $s = Get-AuthenticodeSignature -LiteralPath $File
  if ($s.Status -ne 'Valid') { $problems.Add("${name}: signature is $($s.Status)"); return }
  $cn = Get-NamePart $s.SignerCertificate.SubjectName '2.5.4.3'
  $o = Get-NamePart $s.SignerCertificate.SubjectName '2.5.4.10'
  $ca = Get-NamePart $s.SignerCertificate.IssuerName '2.5.4.3'
  if ($cn -cne $By -or $o -cne $By) { $problems.Add("${name}: signed by '$cn' of '$o', expected '$By'") }
  if ($ca -cnotlike $From) { $problems.Add("${name}: certificate from '$ca', expected '$From'") }
  # The certificates last days. Without a timestamp the signature would end with them.
  if (-not $s.TimeStamperCertificate) { $problems.Add("${name}: no timestamp") }
  Write-Host "${name}: $($s.Status), $cn, from $ca, timestamp $([bool]$s.TimeStamperCertificate)"
}

Test-Signature $Installer $Publisher $Issuer
if (-not $problems.Count) {
  if (Test-Path -LiteralPath $InstallTo) { throw "$InstallTo already exists" }
  # NSIS wants /D last and without quotes.
  $p = Start-Process -FilePath $Installer -ArgumentList "/S /D=$InstallTo" -PassThru
  $null = $p.Handle # without this, ExitCode can stay empty
  if (-not $p.WaitForExit(300000)) { $p.Kill(); throw 'The installer did not finish in 5 minutes' }
  if ($p.ExitCode -ne 0) { throw "The installer failed with exit code $($p.ExitCode)" }

  $files = @(Get-ChildItem -LiteralPath $InstallTo -Recurse -File -Force | Where-Object Extension -in '.exe', '.dll')
  foreach ($name in 'comfyui-mcp-desktop.exe', 'uninstall.exe', 'comfyui-mcp-node.exe') {
    if ($name -notin $files.Name) { $problems.Add("${name}: not installed") }
  }
  foreach ($file in $files) {
    if ($file.Name -ne 'comfyui-mcp-node.exe') { Test-Signature $file.FullName $Publisher $Issuer; continue }
    # Node keeps the signature it came with.
    Test-Signature $file.FullName 'OpenJS Foundation' '*'
    if ((Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash -ne $NodeSha256) { $problems.Add("$($file.Name): not the Node we downloaded") }
  }
}
if ($problems.Count) {
  $problems | ForEach-Object { Write-Host "::error::$_" }
  exit 1
}
Write-Host 'The installer and every installed exe and dll are signed'
