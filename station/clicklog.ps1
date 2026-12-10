# Logs left mouse clicks (screen position) and Enter key presses with wall-clock timestamps, one JSON
# line each, until the stop file appears. Other keys are never read, so typed text is not logged.
# Usage: powershell -NoProfile -File clicklog.ps1 <out.jsonl> <stopfile>
param([string]$Out, [string]$Stop)
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class In {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public struct POINT { public int X; public int Y; }
}
'@
[In]::SetProcessDPIAware() | Out-Null
$down = $false; $enter = $false
$w = [System.IO.StreamWriter]::new($Out, $true)
$w.AutoFlush = $true
$w.WriteLine((@{ type = 'start'; t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress))
while (-not (Test-Path $Stop)) {
  $l = ([In]::GetAsyncKeyState(0x01) -band 0x8000) -ne 0
  if ($l -and -not $down) {
    $p = New-Object In+POINT; [In]::GetCursorPos([ref]$p) | Out-Null
    $w.WriteLine((@{ type = 'click'; t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); x = $p.X; y = $p.Y } | ConvertTo-Json -Compress))
  }
  $down = $l
  $e = ([In]::GetAsyncKeyState(0x0D) -band 0x8000) -ne 0
  if ($e -and -not $enter) { $w.WriteLine((@{ type = 'enter'; t = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress)) }
  $enter = $e
  Start-Sleep -Milliseconds 8
}
$w.Close()
