# Keep-alive loop for ngrok, using the user's reserved free static domain (stays fixed across
# restarts, unlike the earlier Cloudflare quick tunnel). Same restart-forever pattern as the
# other keepalive scripts.

$ngrok = "c:\Users\Administrator\Downloads\hcaptcha-solver\python-smart-discord\ngrok.exe"
$dir = "c:\Users\Administrator\Downloads\hcaptcha-solver\python-smart-discord"
$log = Join-Path $dir "keepalive_ngrok.log"
$staticDomain = "zone-unawake-relock.ngrok-free.dev"
$targetPort = "30120"

function Write-Log($msg) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg"
    Add-Content -Path $log -Value $line -Encoding utf8
}

Write-Log "=== ngrok keepalive loop starting (PID $PID) ==="

while ($true) {
    $ngrokOut = Join-Path $dir "ngrok_current.log"
    $ngrokErr = Join-Path $dir "ngrok_current.err.log"
    Remove-Item $ngrokOut, $ngrokErr -Force -ErrorAction SilentlyContinue

    Write-Log "Launching ngrok http --url=$staticDomain $targetPort ..."
    $proc = Start-Process -FilePath $ngrok -ArgumentList "http","--url=$staticDomain",$targetPort `
        -WorkingDirectory $dir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $ngrokOut `
        -RedirectStandardError  $ngrokErr

    Write-Log "Started PID $($proc.Id). Waiting for it to exit..."
    $proc.WaitForExit()
    Write-Log "PID $($proc.Id) exited (code $($proc.ExitCode)). Restarting in 5s..."
    Start-Sleep -Seconds 5
}
