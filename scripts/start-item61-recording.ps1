# Ordinary Item 6.1 recording startup. This script does not reset, reseed, or clear application data.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Test-Port([int]$Port, [int]$TimeoutMs = 800) {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $pending = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
    if (-not $pending.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) {
      return $false
    }
    $client.EndConnect($pending)
    return $true
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Wait-Until([scriptblock]$Condition, [int]$TimeoutSeconds, [string]$Failure) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    if (& $Condition) { return }
    Start-Sleep -Milliseconds 400
  }
  throw $Failure
}

function Invoke-Adb([string[]]$AdbArgs, [int]$TimeoutSeconds = 20) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $adb
  $psi.Arguments = ($AdbArgs | ForEach-Object { if ($_ -match "\s") { '"' + $_ + '"' } else { $_ } }) -join " "
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.UseShellExecute = $false
  $process = [System.Diagnostics.Process]::Start($psi)
  if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
    try { $process.Kill() } catch { }
    throw "adb $($AdbArgs -join ' ') did not finish within $TimeoutSeconds seconds."
  }
  $stdout = $process.StandardOutput.ReadToEnd()
  $stderr = $process.StandardError.ReadToEnd()
  if ($process.ExitCode -ne 0) {
    throw "adb $($AdbArgs -join ' ') failed. $($stderr.Trim()) $($stdout.Trim())".Trim()
  }
  return $stdout
}

Write-Host "Starting the Item 6.1 recording environment. Existing shop and kiosk databases are not touched."

function Invoke-TimedProcess([string]$FilePath, [string]$Arguments, [int]$TimeoutSeconds) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.Arguments = $Arguments
  $psi.WorkingDirectory = $root
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.UseShellExecute = $false
  $process = [System.Diagnostics.Process]::Start($psi)
  if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
    try { $process.Kill() } catch { }
    throw "$FilePath $Arguments did not finish within $TimeoutSeconds seconds."
  }
  return @{
    ExitCode = $process.ExitCode
    Output = ($process.StandardOutput.ReadToEnd() + "`n" + $process.StandardError.ReadToEnd())
  }
}

try {
  $status = Invoke-TimedProcess "cmd.exe" "/c npx supabase status -o env" 25
} catch {
  throw "Local Supabase status did not finish within 25 seconds. Start Docker Desktop, then run this helper again."
}
if ($status.ExitCode -ne 0 -or $status.Output -notmatch "API_URL=") {
  Write-Host "Local Supabase is not running. Starting the existing local stack."
  $start = Invoke-TimedProcess "cmd.exe" "/c npx supabase start" 180
  if ($start.ExitCode -ne 0) { throw "Local Supabase did not start. Check Docker Desktop and try again." }
} else {
  Write-Host "Local Supabase is already running."
}

if (-not (Test-Port 54321 1200)) {
  throw "Local Supabase is not accepting connections on 127.0.0.1:54321."
}

if (-not (Test-Port 54329)) {
  Write-Host "Starting the trusted enrollment helper on 127.0.0.1:54329."
  Start-Process -FilePath "cmd.exe" -ArgumentList "/c","npm run enroll:android" -WorkingDirectory $root -WindowStyle Minimized
  Wait-Until { Test-Port 54329 } 20 "The enrollment helper did not start on port 54329 within 20 seconds."
} else {
  Write-Host "The enrollment helper is already running."
}

if (-not (Test-Port 4173)) {
  if (-not (Test-Path (Join-Path $root "out\index.html"))) {
    Write-Host "Hosted administrator files are missing. Run npm run build:local, then start this helper again."
  } else {
    Write-Host "Serving the hosted administrator approval page on 127.0.0.1:4173."
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c","npm run start" -WorkingDirectory $root -WindowStyle Minimized
    Wait-Until { Test-Port 4173 } 30 "The hosted administrator page did not start on port 4173 within 30 seconds. Run npm run build:local if the local export is missing, then start this helper again."
  }
} else {
  Write-Host "The hosted administrator page is already available on 127.0.0.1:4173."
}

$sdk = $env:ANDROID_HOME
if (-not $sdk) { $sdk = $env:ANDROID_SDK_ROOT }
if (-not $sdk) { $sdk = Join-Path $env:LOCALAPPDATA "Android\Sdk" }
$adb = Join-Path $sdk "platform-tools\adb.exe"
$emulator = Join-Path $sdk "emulator\emulator.exe"
if (-not (Test-Path $adb)) { throw "adb was not found. Set ANDROID_HOME to the Android SDK." }

$devices = Invoke-Adb @("devices") 15
if ($devices -notmatch "emulator-5554\s+device") {
  if (-not (Test-Path $emulator)) { throw "The Android emulator is not running and emulator.exe was not found." }
  $avds = & $emulator -list-avds
  if (-not $avds) { throw "No Android virtual device is available." }
  $avd = ($avds | Select-Object -First 1)
  Write-Host "Starting emulator $avd."
  Start-Process -FilePath $emulator -ArgumentList "-avd",$avd
  Wait-Until {
    $listed = Invoke-Adb @("devices") 10
    $listed -match "emulator-5554\s+device"
  } 90 "The emulator did not become ready within 90 seconds."
}

Wait-Until {
  try {
    ((Invoke-Adb @("-s", "emulator-5554", "shell", "getprop", "sys.boot_completed") 10).Trim() -eq "1")
  } catch {
    $false
  }
} 180 "The emulator started, but Android did not finish booting within 3 minutes."

Wait-Until {
  try {
    $activity = Invoke-Adb @("-s", "emulator-5554", "shell", "service", "check", "activity") 10
    $activity -match "found"
  } catch {
    $false
  }
} 30 "Android activity service is not ready."

Invoke-Adb @("-s", "emulator-5554", "reverse", "tcp:54321", "tcp:54321") 15 | Out-Null
Invoke-Adb @("-s", "emulator-5554", "reverse", "tcp:54329", "tcp:54329") 15 | Out-Null
$reverse = Invoke-Adb @("-s", "emulator-5554", "reverse", "--list") 10
if ($reverse -notmatch "tcp:54321" -or $reverse -notmatch "tcp:54329") {
  throw "USB reverse mappings for ports 54321 and 54329 are missing."
}
Write-Host "USB reverse mappings are active for ports 54321 and 54329."

$packages = Invoke-Adb @("-s", "emulator-5554", "shell", "pm", "path", "ph.sylvias.eatery") 15
if ($packages -notmatch "ph.sylvias.eatery") {
  throw "Sylvia's Eatery is not installed on the emulator. Install the recording APK with adb install -r. This helper does not install or wipe the application."
}
Write-Host "The operational administrator application is installed."
Write-Host "Ordinary startup left existing demonstration data in place."
Write-Host "To prepare the 20-product recording catalog, run the separate preparation procedure in docs/ITEM61_RECORDING.md."
Write-Host "Open Sylvia's Eatery on the emulator after this helper finishes."
Write-Host "If the phone asks for sign-in, use the local synthetic administrator. Passwords stay in the process environment."
