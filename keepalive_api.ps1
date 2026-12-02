# PM2-style keep-alive loop for the bot's REST API (Python has no built-in equivalent to PM2,
# so this is the Windows-native substitute): runs _run_api_only.py, and the moment it exits
# for ANY reason (crash, killed, etc.) waits a few seconds and starts it again, forever.
# Meant to be launched once (by the Scheduled Task "BotControllerAPI-KeepAlive") and then left alone.

$py  = "C:\Program Files\Python313\python.exe"
$dir = "c:\Users\Administrator\Downloads\hcaptcha-solver\python-smart-discord"
$log = Join-Path $dir "keepalive.log"

function Write-Log($msg) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $msg"
    Add-Content -Path $log -Value $line -Encoding utf8
}

Write-Log "=== keepalive loop starting (PID $PID) ==="

while ($true) {
    Write-Log "Launching _run_api_only.py ..."
    $proc = Start-Process -FilePath $py -ArgumentList "_run_api_only.py" `
        -WorkingDirectory $dir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $dir "_api_only.log") `
        -RedirectStandardError  (Join-Path $dir "_api_only.err.log")

    Write-Log "Started PID $($proc.Id). Waiting for it to exit..."
    $proc.WaitForExit()
    Write-Log "PID $($proc.Id) exited (code $($proc.ExitCode)). Restarting in 5s..."
    Start-Sleep -Seconds 5
}
