param([string]$Name = 'bugtest', [string]$Session = 'sess-dbl')
$r = Invoke-RestMethod -Method Post -Uri http://localhost:4000/api/incidents -ContentType 'application/json' -Body (@{ name = "$Name-incident"; ownerDisplayName = 'owner'; sessionId = "$Session-owner" } | ConvertTo-Json)
$body = @{ token = $r.inviteToken; displayName = $Name; sessionId = $Session } | ConvertTo-Json
1..2 | ForEach-Object { Start-Job -ScriptBlock { param($u,$b) try { Invoke-RestMethod -Method Post -Uri $u -ContentType 'application/json' -Body $b | Out-Null; 'ok' } catch { 'ERROR: ' + $_.Exception.Message } } -ArgumentList "http://localhost:4000/api/incidents/$($r.incident.incidentId)/join", $body } | Wait-Job | Receive-Job
(Select-String -Path backend\data\incidents.jsonl -Pattern "`"type`":`"join`".*$Name").Count
