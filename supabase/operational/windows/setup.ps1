<#
  M1 operational setup for Windows (PLAT-0012). Run it in PowerShell as your normal user:
      powershell -ExecutionPolicy Bypass -File setup.ps1 -Commit <the approved 40-character commit>
  It installs what is missing (Node.js LTS, Git, PostgreSQL 17, age) with winget, fetches and builds the admin website, writes its settings to files that only
  your Windows account can read, creates the encrypted daily backup (14 copies, plus a second location) with a weekly restore check, and puts two shortcuts on
  your desktop. The website is installed at exactly the commit you pass (no branch is followed, nothing is pulled); the script stops at the first failure. It can be run again with the same command; it keeps what already exists. Nothing secret is printed: the two SQL statements you must paste into the
  Supabase SQL editor are copied to the clipboard.
#>
param(
  [string]$ProjectRef = 'vhtfuhicounxgvfqylop',
  [Parameter(Mandatory = $true)][ValidatePattern('^[0-9a-f]{40}$')][string]$Commit,
  [string]$Repo = 'https://github.com/mahmoud-hany-eng/m1pcs-website.git'
)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'M1Ops'
$app = Join-Path $root 'app'
$cfg = Join-Path $root 'config'
$keys = Join-Path $root 'keys'
$backups = Join-Path $root 'backups'
foreach ($d in @($root, $cfg, $keys, $backups)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }

# A native program's failure does not stop PowerShell by itself: every external command goes through Exec, which stops the whole script on a bad exit code.
function Exec([string]$What, [scriptblock]$Cmd, [int[]]$Ok = @(0)) {
  & $Cmd
  if ($Ok -notcontains $LASTEXITCODE) { throw "$What failed (exit code $LASTEXITCODE). The setup stopped here; fix the problem and run the same command again." }
}
function Refresh-Path { $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') }
function Say($m) { Write-Host "== $m" -ForegroundColor Cyan }
function New-Secret([int]$bytes = 24) { $b = New-Object byte[] $bytes; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b | ForEach-Object { $_.ToString('x2') }) }
function Protect-File($p) { icacls $p /inheritance:r /grant:r "$($env:USERNAME):(R,W)" | Out-Null }
# builds the connection URL piece by piece (the password is only ever written into the protected settings files)
function New-PgUrl($user, $pass, $dbHost, $port) { return ('postgresql://' + $user + ':' + $pass + [string][char]64 + $dbHost + ':' + $port + '/postgres') }
function Has($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }
function Install-Pkg($cmd, $id, $extra = @()) {
  if (Has $cmd) { return }
  Say "Installing $id"
  Exec "Installing $id" { winget install --id $id --exact --silent --accept-package-agreements --accept-source-agreements @extra } @(0, -1978335189)
  Refresh-Path
  if (-not (Has $cmd)) { throw "$id was installed but '$cmd' is still not found. Close PowerShell, open it again and run the same command." }
}

if (-not (Has winget)) { throw 'winget is missing. Install "App Installer" from the Microsoft Store, then run this script again.' }
Install-Pkg node 'OpenJS.NodeJS.LTS'
Install-Pkg git 'Git.Git'
Install-Pkg age 'FiloSottile.age'
$pgSecretFile = Join-Path $cfg 'local-postgres.secret'
if (-not (Test-Path 'C:\Program Files\PostgreSQL\17\bin\pg_dump.exe')) {
  Say 'Installing PostgreSQL 17 (it asks for administrator approval; it is used only for the restore check)'
  $pgPass = New-Secret 16
  Set-Content -Path $pgSecretFile -Value $pgPass -Encoding ASCII; Protect-File $pgSecretFile
  Exec 'Installing PostgreSQL 17' { winget install --id PostgreSQL.PostgreSQL.17 --exact --silent --accept-package-agreements --accept-source-agreements --override "--mode unattended --unattendedmodeui none --superpassword $pgPass --servicename postgresql-x64-17" } @(0, -1978335189)
  if (-not (Test-Path 'C:\Program Files\PostgreSQL\17\bin\pg_dump.exe')) { throw 'PostgreSQL 17 did not install (pg_dump.exe is missing). Run the same command again and approve the administrator prompt.' }
}
if (-not (Test-Path $pgSecretFile)) { throw "PostgreSQL 17 is installed but its local administrator password file ($pgSecretFile) is missing. Create that file containing the postgres password (set it again with pgAdmin if needed) and run this script again." }
$pgBin = 'C:\Program Files\PostgreSQL\17\bin'
$node = (Get-Command node).Source
$ageDir = Split-Path (Get-Command age).Source
$ageKeygen = Join-Path $ageDir 'age-keygen.exe'

Say "Fetching the website at commit $Commit"
if (-not (Test-Path (Join-Path $app '.git'))) {
  if (Test-Path $app) { throw "$app exists but is not a Git checkout. Rename or delete it and run the same command again." }
  Exec 'git clone' { git clone $Repo $app }
}
Exec 'git fetch' { git -C $app fetch --quiet origin }
if (@(git -C $app status --porcelain).Count -gt 0) { throw "$app has local changes. The approved commit is installed only on a clean checkout: remove the changes (or delete the folder) and run the same command again." }
Exec 'git checkout of the approved commit' { git -C $app checkout --quiet --detach $Commit }
$head = (git -C $app rev-parse HEAD).Trim()
if ($head -ne $Commit) { throw "The checkout is at $head, not the approved commit $Commit." }

# ---- settings (secrets stay in files only your account can read) ----
$envLocal = Join-Path $app '.env.local'
$gatewaySql = $null
$setup = Join-Path $cfg 'setup.json'
if (-not (Test-Path $envLocal)) {
  Say 'Settings'
  $anon = Read-Host 'Supabase publishable (anon) key of the OPERATIONAL project (Dashboard > Project Settings > API Keys)'
  $poolerHost = Read-Host 'Pooler host (Dashboard > Connect > Transaction pooler), for example aws-0-ap-south-1.pooler.supabase.com'
  $gwPass = New-Secret 24
  $bkPass = New-Secret 24
  $lines = @(
    "NEXT_PUBLIC_SUPABASE_URL=https://$ProjectRef.supabase.co",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY=$anon",
    'STAFF_ADMIN_ENABLED=true',
    'CUSTOMER_ACCOUNTS_ENABLED=true',
    ('STAFF_GATEWAY_DATABASE_URL=' + (New-PgUrl "m1_staff_gateway.$ProjectRef" $gwPass $poolerHost 6543))
  )
  Set-Content -Path $envLocal -Value $lines -Encoding ASCII; Protect-File $envLocal
  $bk = Join-Path $cfg 'backup.env'
  $secondCopy = Read-Host 'Folder for the SECOND backup copy (another disk, USB drive or a synced private cloud folder). Press Enter to skip (not recommended)'
  $bkLines = @(
    ('M1_BACKUP_DATABASE_URL=' + (New-PgUrl "m1_backup.$ProjectRef" $bkPass $poolerHost 5432)),
    "M1_BACKUP_DIR=$backups",
    "M1_BACKUP_COPY_DIR=$secondCopy",
    'M1_BACKUP_KEEP=14',
    "M1_PG_BIN=$pgBin",
    "M1_AGE_BIN=$ageDir",
    "M1_AGE_IDENTITY=$(Join-Path $keys 'm1-backup-key.txt')",
    ('M1_VERIFY_ADMIN_URL=' + (New-PgUrl 'postgres' (Get-Content $pgSecretFile -Raw).Trim() '127.0.0.1' 5432))
  )
  $keyFile = Join-Path $keys 'm1-backup-key.txt'
  if (-not (Test-Path $keyFile)) { & $ageKeygen -o $keyFile 2>$null; Protect-File $keyFile }
  $recipient = ((Get-Content $keyFile) | Where-Object { $_ -match '^# public key: (age1\S+)' } | ForEach-Object { $Matches[1] })[0]
  $bkLines += "M1_AGE_RECIPIENT=$recipient"
  Set-Content -Path $bk -Value $bkLines -Encoding ASCII; Protect-File $bk
  # The backup login reads every row and can never write: BYPASSRLS (pg_read_all_data does not bypass row-level security), pg_read_all_data, and read-only sessions.
  $gatewaySql = "alter role m1_staff_gateway login password '$gwPass';`ndo `$`$ begin if not exists (select 1 from pg_roles where rolname = 'm1_backup') then create role m1_backup login; end if; end `$`$;`nalter role m1_backup login bypassrls password '$bkPass';`ngrant pg_read_all_data to m1_backup;`nalter role m1_backup set default_transaction_read_only = on;"
} else { Say 'Settings already exist; kept' }

if ($gatewaySql) {
  Set-Clipboard -Value $gatewaySql
  Write-Host ''
  Write-Host 'ACTION 1 (one time): the SQL that gives the website and the backup their database logins is now on your clipboard.' -ForegroundColor Yellow
  Write-Host '  Supabase Dashboard > the operational project > SQL Editor > New query > paste > Run. Then clear the clipboard (copy any other text).'
  Read-Host 'Press Enter when it has run'
  Set-Clipboard -Value ' '
}

Say 'Building the website (a few minutes)'
Push-Location $app
try { Exec 'npm ci' { npm ci }; Exec 'the website build' { npm run build } } finally { Pop-Location }

Say 'Encrypted daily backup'
$bkEnv = Join-Path $cfg 'backup.env'
$backupJs = Join-Path $app 'supabase\operational\backup\backup.mjs'
$verifyJs = Join-Path $app 'supabase\operational\backup\verify-restore.mjs'
$act = New-ScheduledTaskAction -Execute $node -Argument "`"$backupJs`" --env `"$bkEnv`"" -WorkingDirectory $app
Register-ScheduledTask -TaskName 'M1 Ops Backup (daily)' -Action $act -Trigger (New-ScheduledTaskTrigger -Daily -At 2:30am) -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable -RunOnlyIfNetworkAvailable) -Force | Out-Null
$act2 = New-ScheduledTaskAction -Execute $node -Argument "`"$verifyJs`" --env `"$bkEnv`"" -WorkingDirectory $app
Register-ScheduledTask -TaskName 'M1 Ops Restore Check (weekly)' -Action $act2 -Trigger (New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At 3:30am) -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable) -Force | Out-Null

Say 'First backup and restore check (must end with RESTORE VERIFIED)'
Exec 'the first backup' { & $node $backupJs --env $bkEnv }
Exec 'the first restore check' { & $node $verifyJs --env $bkEnv }

# ---- shortcuts ----
$desk = [Environment]::GetFolderPath('Desktop')
$nextBin = Join-Path $app 'node_modules\.bin\next.cmd'
Set-Content -Path (Join-Path $desk 'Start M1 Admin.cmd') -Encoding ASCII -Value @(
  '@echo off', "cd /d `"$app`"", 'start "" http://127.0.0.1:3000/auth/sign-in?next=/admin', "`"$nextBin`" start -H 127.0.0.1 -p 3000")
Set-Content -Path (Join-Path $desk 'M1 Backup Now.cmd') -Encoding ASCII -Value @(
  '@echo off', "cd /d `"$app`"", "`"$node`" `"$backupJs`" --env `"$bkEnv`"", "`"$node`" `"$verifyJs`" --env `"$bkEnv`"", 'pause')

Write-Host ''
Write-Host 'DONE. Remaining one-time actions:' -ForegroundColor Green
Write-Host "  2. Save a copy of your backup KEY somewhere that is NOT this PC (password manager or USB): $keys\m1-backup-key.txt. Without it a backup cannot be opened."
Write-Host '  3. Supabase Dashboard > Authentication: Confirm email ON, Site URL and Redirect URL http://127.0.0.1:3000 (and http://127.0.0.1:3000/**), TOTP (MFA) ON, and the email templates from supabase\templates (token-hash links).'
Write-Host '  4. Double-click "Start M1 Admin", sign up with your email, confirm it, then run in the SQL Editor (replace the address):'
Write-Host "       insert into private.staff_members (user_id, role_code, display_name) select id, 'owner', 'Owner' from auth.users where lower(email) = lower('YOU@EXAMPLE.COM');"
Write-Host '     Sign in again and set up your authenticator app (MFA). The first backup and restore check already ran during setup.'
