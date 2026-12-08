# The AI Signal — recording station installer (Windows 10/11).
# Run in PowerShell:  irm https://raw.githubusercontent.com/BestSiteIsrael/ai-news-channel/main/station/install.ps1 | iex
#
# What it does:
#   1. Installs Node.js LTS, Git and Google Chrome if they are missing (winget).
#   2. Downloads the project to %USERPROFILE%\ai-news-channel and installs its packages.
#   3. Saves your two keys in station.env (only on this computer).
#   4. Adds a Task Scheduler task that checks every 15 minutes whether there is an episode to record.
#   5. Opens Chrome with the bot's separate profile so you can sign in to the bot accounts once.

$ErrorActionPreference = 'Stop'
$Repo = 'https://github.com/BestSiteIsrael/ai-news-channel.git'
$Dir = Join-Path $env:USERPROFILE 'ai-news-channel'

function Need($cmd, $wingetId, $name) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Write-Host "Installing $name..." -ForegroundColor Cyan
    winget install --id $wingetId -e --accept-source-agreements --accept-package-agreements --silent
    $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')
  }
}

Need 'node' 'OpenJS.NodeJS.LTS' 'Node.js'
Need 'git' 'Git.Git' 'Git'
$chrome = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chrome) { winget install --id Google.Chrome -e --accept-source-agreements --accept-package-agreements --silent }

if (Test-Path (Join-Path $Dir '.git')) {
  git -C $Dir pull --ff-only
} else {
  git clone $Repo $Dir
}
Set-Location $Dir
Write-Host 'Installing packages (a few minutes the first time)...' -ForegroundColor Cyan
npm ci --no-audit --no-fund

$envFile = Join-Path $Dir 'station.env'
if (-not (Test-Path $envFile)) {
  Write-Host ''
  Write-Host 'Paste the GitHub token you created for the station (Contents + Actions: read and write):' -ForegroundColor Yellow
  $gh = Read-Host 'GitHub token'
  Write-Host 'Paste your Gemini API key (the same one as the AINEWS secret):' -ForegroundColor Yellow
  $gem = Read-Host 'Gemini key'
  @(
    "STATION_GITHUB_TOKEN=$gh",
    "GEMINI_API_KEY=$gem",
    "STATION_PROFILE=$(Join-Path $env:USERPROFILE 'ai-signal-chrome')"
  ) | Set-Content -Path $envFile -Encoding ascii
}

# Every 15 minutes, only while you are signed in to Windows (the recorder needs a visible Chrome window).
$cmd = "cmd.exe /c cd /d `"$Dir`" && npm run station >> station.log 2>&1"
schtasks /Create /F /SC MINUTE /MO 15 /TN 'AI Signal recording station' /TR $cmd /IT | Out-Null
Write-Host 'Scheduled task "AI Signal recording station" added (every 15 minutes).' -ForegroundColor Green

Write-Host ''
Write-Host 'Last step: Chrome will open with the bot profile. Sign in to the bot Google account,' -ForegroundColor Yellow
Write-Host 'then to Claude and ChatGPT with "Continue with Google". Close that Chrome window when done.' -ForegroundColor Yellow
npm run station:login
