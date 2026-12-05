[CmdletBinding()]
param([Parameter(Mandatory)][string]$Workdir)

$ErrorActionPreference = 'Stop'
$lab = (Resolve-Path -LiteralPath $Workdir).ProviderPath
$config = Join-Path $lab 'supabase/config.toml'
$expected = '22AD5AD3239D16CFD9AD8BADD418062E8732BB2E0ED87E97E72C65E8F35242D9'
$candidate = Join-Path $lab 'assets/candidate.sql'
if ((Split-Path -Leaf $lab) -ne 'ri9752lab' -or
    -not (Select-String -LiteralPath $config -SimpleMatch 'project_id = "ri9752lab"') -or
    (Test-Path -LiteralPath (Join-Path $lab 'supabase/.temp/project-ref')) -or
    (Get-FileHash -LiteralPath $candidate).Hash -ne $expected) {
    throw 'Expected the unlinked ri9752lab workdir and the approved SQL hash.'
}

$net = docker --context desktop-linux network inspect ri9752lab-net | ConvertFrom-Json
$db = docker --context desktop-linux inspect ri9752lab-db | ConvertFrom-Json
if (-not $net.Internal -or $net.Labels.'referidos.local-lab' -ne 'ri9752lab' -or
    $db.Config.Labels.'referidos.local-lab' -ne 'ri9752lab' -or
    $db.NetworkSettings.Networks.'ri9752lab-net'.NetworkID -ne $net.Id -or
    (docker --context desktop-linux inspect ri9752lab-db --format '{{len .HostConfig.PortBindings}}') -ne '0') {
    throw 'Database is outside the intended Docker isolation.'
}

function Read-Pg([string]$Query) {
    $answer = docker --context desktop-linux exec ri9752lab-db psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d postgres -c $Query
    if ($LASTEXITCODE -ne 0) { throw 'Local SQL catalog check failed.' }
    return $answer
}

$modeCheck = @'
const r = await fetch("https://ri9752lab.invalid:9443/__lab/state");
const s = await r.json();
if (!r.ok || s.phase !== "hold" || s.inflight !== 0) process.exit(1);
'@
$modeCheck | Set-Content -LiteralPath (Join-Path $lab 'assets/require-hold.mjs') -Encoding ascii
docker --context desktop-linux exec ri9752lab-gateway node /lab/require-hold.mjs
if ($LASTEXITCODE -ne 0) { throw 'The Edge hold and drain must complete first.' }

$completion = "select (to_regprocedure('public.runtime_confirm_password_rotation(uuid,uuid)') is not null)::int"
if ((Read-Pg $completion) -ne '0') { throw 'Expected the initial lab database.' }
docker --context desktop-linux cp $candidate 'ri9752lab-db:/tmp/ri9752lab-candidate.sql'
if ($LASTEXITCODE -ne 0) { throw 'Could not copy the approved SQL to the lab.' }

$job = Start-Job -ScriptBlock {
    docker --context desktop-linux exec ri9752lab-db psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d postgres -c "begin; set local application_name='ri9752lab-lock-check'; lock table public.usuarios in access exclusive mode; select pg_sleep(13); rollback;"
}
try {
    $held = 'f'
    for ($n = 0; $n -lt 40 -and $held -eq 'f'; $n++) {
        $held = Read-Pg "select exists (select from pg_stat_activity a join pg_locks l on l.pid = a.pid where a.application_name='ri9752lab-lock-check' and l.relation='public.usuarios'::regclass and l.mode='AccessExclusiveLock' and l.granted)"
        if ($held -eq 'f') { Start-Sleep -Milliseconds 200 }
    }
    if ($held -ne 't') { throw 'The competing transaction failed to acquire the lock.' }
    $errMode = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $attempt = Join-Path $lab 'sql-contended.local.log'
    docker --context desktop-linux exec ri9752lab-db psql -Xq -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -U postgres -d postgres -f /tmp/ri9752lab-candidate.sql *> $attempt
    $contendedExit = $LASTEXITCODE
    $ErrorActionPreference = $errMode
    if ($contendedExit -eq 0 -or -not (Select-String -LiteralPath $attempt -SimpleMatch '55P03')) {
        throw 'Expected a lock timeout on the isolated migration.'
    }
    if ((Read-Pg $completion) -ne '0') { throw 'Objects changed after the aborted transaction.' }
    Write-Output '{"name":"sql_lock_timeout","status":"pass","sqlstate":"55P03","partialChange":false}'
} finally {
    Receive-Job $job -Wait | Out-Null
    Remove-Job $job
}

$ErrorActionPreference = 'Continue'
docker --context desktop-linux exec ri9752lab-db psql -Xq -v ON_ERROR_STOP=1 -U postgres -d postgres -f /tmp/ri9752lab-candidate.sql *> (Join-Path $lab 'sql-apply.local.log')
$sqlExit = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($sqlExit -ne 0 -or (Read-Pg $completion) -ne '1') { throw 'SQL did not commit. Check sql-apply.local.log.' }
Read-Pg "notify pgrst, 'reload schema'" | Out-Null
$expectedVersioning = "select count(*) from pg_proc p where p.pronamespace='public'::regnamespace and p.proname in ('versioning_promote_release','versioning_request_deploy','versioning_approve_deploy_request','versioning_reject_deploy_request','versioning_execute_deploy_request','versioning_finalize_deploy_request') and not has_function_privilege('anon',p.oid,'EXECUTE') and has_function_privilege('authenticated',p.oid,'EXECUTE') and has_function_privilege('service_role',p.oid,'EXECUTE')"
if ((Read-Pg $expectedVersioning) -ne '6') { throw 'Unexpected versioning ACLs.' }
Write-Output '{"name":"sql_commit_and_versioning_acl","status":"pass","mutatorsProtected":6}'
