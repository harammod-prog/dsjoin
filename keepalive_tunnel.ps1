# Keep-alive loop for the Cloudflare quick tunnel (cloudflared). Same pattern as keepalive_api.ps1:
# launches cloudflared, and the moment it exits for any reason, waits a few seconds and starts it
# again, forever. NOTE: quick tunnels (trycloudflare.com) hand out a NEW random URL every time the
# process restarts -- this keeps the TUNNEL PROCESS itself always running, but the public URL is
# only stable for as long as this particular run keeps going without a restart. For a URL that
# never changes even across restarts, this needs to be swapped for a named tunnel later.

$cloudflared = "c:\Users\Administrator\Downloads\hcaptcha-solver\python-smart-discord\cloudflared.exe"
$dir = "c:\Users\Administrator\Downloads\hcaptcha-solver\python-smart-discord"
$log = Join-Path $dir "keepalive_tunnel.log"
$targetUrl = "http://127.0.0.1:30120"

function Write-Log($msg) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg"
    Add-Content -Path $log -Value $line -Encoding utf8
}

Write-Log "=== tunnel keepalive loop starting (PID $PID) ==="

while ($true) {
    $tunnelOut = Join-Path $dir "tunnel_current.log"
    $tunnelErr = Join-Path $dir "tunnel_current.err.log"
    Remove-Item $tunnelOut, $tunnelErr -Force -ErrorAction SilentlyContinue

    Write-Log "Launching cloudflared quick tunnel -> $targetUrl ..."
    $proc = Start-Process -FilePath $cloudflared -ArgumentList "tunnel","--url",$targetUrl `
        -WorkingDirectory $dir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $tunnelOut `
        -RedirectStandardError  $tunnelErr

    Write-Log "Started PID $($proc.Id). Waiting for it to exit..."
    $proc.WaitForExit()
    Write-Log "PID $($proc.Id) exited (code $($proc.ExitCode)). Restarting in 5s..."
    Start-Sleep -Seconds 5
}
