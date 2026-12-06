[CmdletBinding(DefaultParameterSetName = 'Runtime')]
param(
    [Parameter(ParameterSetName = 'Outbox')][switch]$OutboxOnly,
    [Parameter(ParameterSetName = 'Containment', Mandatory)][string]$ContainmentPackage
)

$ErrorActionPreference = 'Stop'
$fixtureDirectory = [System.IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\', '/')
$repository = [System.IO.Path]::GetFullPath((Join-Path $fixtureDirectory '../../..'))
$runtimeMigrations = Join-Path $repository 'apps/referidos-app/supabase/migrations'
$patch = [System.IO.Path]::GetFullPath((Join-Path $fixtureDirectory '../migration/20261202000001_runtime_usuario_authority.sql'))
$fixture = Join-Path $fixtureDirectory 'fixture.sql'
$assertions = Join-Path $fixtureDirectory 'authority.test.sql'
$rotationAssertions = Join-Path $fixtureDirectory 'password-rotation.test.sql'
$routeAssertions = Join-Path $fixtureDirectory 'alternative-routes.test.sql'
$preflight = Join-Path $fixtureDirectory '../preflight-dev.read-only.sql'
$sourceMigrations = @{
    tenant_migration = '20260303_000025_usuarios_auto_tenant.sql'
    session_migration = '20260206_000001_user_session_devices.sql'
    session_metadata_migration = '20260207_000002_user_session_devices_ua_hash_only.sql'
    session_hardening_migration = '20260208_000003_user_session_devices_hardening.sql'
    versioning_system = '20260220_000014_versioning_system.sql'
    versioning_deploy_gate = '20260221_000015_versioning_deploy_gate.sql'
    versioning_request_env_guard = '20260223_000017_versioning_request_deploy_env_guard.sql'
    versioning_finalize = '20260224_000018_versioning_deploy_artifact_finalize.sql'
}
$fixtureArguments = @()
foreach ($entry in $sourceMigrations.GetEnumerator()) {
    $file = Join-Path $runtimeMigrations $entry.Value
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Required migration missing: $($entry.Value)" }
    $fixtureArguments += @('-v', "$($entry.Key)=$($file.Replace('\','/'))")
}
foreach ($file in @($patch, $fixture, $assertions, $rotationAssertions, $routeAssertions, $preflight)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Required local test file missing: $file" }
}

$initdb = (Get-Command initdb.exe -CommandType Application).Source
$pgctl = (Get-Command pg_ctl.exe -CommandType Application).Source
$psql = (Get-Command psql.exe -CommandType Application).Source

$runDirectory = [System.IO.Path]::GetFullPath((Join-Path $fixtureDirectory ('.cluster-' + [guid]::NewGuid().ToString('N'))))
$fixturePrefix = $fixtureDirectory + [System.IO.Path]::DirectorySeparatorChar
if (-not $runDirectory.StartsWith($fixturePrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Generated cluster must stay under the tests directory.'
}
$dataDirectory = Join-Path $runDirectory 'data'
$clusterLog = Join-Path $runDirectory 'postgres.log'

$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
try {
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
} finally {
    $listener.Stop()
}

function Invoke-LocalPsql([string]$Database, [string[]]$Arguments, [string]$ExpectedError) {
    $connection = "host=127.0.0.1 hostaddr=127.0.0.1 port=$port dbname=$Database user=postgres sslmode=disable gssencmode=disable connect_timeout=5"
    if ($ExpectedError) {
        $ErrorActionPreference = 'Continue'
        $detail = & $psql -X -w -q --set=ON_ERROR_STOP=1 --dbname $connection @Arguments 2>&1 |
            ForEach-Object { $_.ToString() }
        if ($LASTEXITCODE -eq 0 -or ($detail -join "`n") -notlike "*$ExpectedError*") {
            throw "psql did not report the expected rollback: $ExpectedError"
        }
        return
    }
    $lines = & $psql -X -w -q --set=ON_ERROR_STOP=1 --dbname $connection @Arguments
    if ($LASTEXITCODE -ne 0) { throw "psql failed in $Database with exit code $LASTEXITCODE" }
    $lines | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
}

$clusterMayBeRunning = $false
New-Item -Path $runDirectory -ItemType Directory | Out-Null
try {
    & $initdb -D $dataDirectory -U postgres -A trust --encoding=UTF8 --no-locale | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "initdb failed with exit code $LASTEXITCODE" }

    $clusterMayBeRunning = $true
    $launcher = Start-Process -FilePath $pgctl -WindowStyle Hidden -PassThru -ArgumentList @(
        'start', '-w', '-t', '30', '-D', ('"' + $dataDirectory + '"'),
        '-l', ('"' + $clusterLog + '"'), '-o', ('"-h 127.0.0.1 -p ' + $port + '"')
    )
    try {
        if (-not $launcher.WaitForExit(40000)) { throw 'pg_ctl did not finish starting the isolated cluster.' }
        if ($launcher.ExitCode -ne 0) { throw "pg_ctl start failed with exit code $($launcher.ExitCode)" }
    } finally {
        $launcher.Dispose()
    }

    $reported = (Invoke-LocalPsql 'postgres' @('-At', '-c', 'show data_directory') | Out-String).Trim()
    if (-not [System.IO.Path]::GetFullPath($reported).Equals($dataDirectory, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Server data directory does not match the generated isolated cluster.'
    }

    if ($OutboxOnly -or $ContainmentPackage) {
        $legacy = Get-Content -Raw -LiteralPath (Join-Path $runtimeMigrations '20260301_000022_ops_telemetry_outbox_sync.sql')
        $first = $legacy.IndexOf('create table if not exists public.ops_sync_outbox')
        $last = $legacy.IndexOf('drop policy if exists ops_sync_outbox_select_support_admin')
        if ($first -lt 0 -or $last -le $first) { throw 'Cannot locate the outbox migration projection.' }
        $projection = Join-Path $runDirectory 'legacy-outbox.sql'
        [IO.File]::WriteAllText($projection, $legacy.Substring($first, $last - $first))
        $config = Join-Path $runtimeMigrations '20260302_000023_ops_sync_runtime_config_helper.sql'
    }

    if ($ContainmentPackage) {
        $package = (Resolve-Path -LiteralPath $ContainmentPackage).ProviderPath
        $plan = Get-Content -Raw -LiteralPath (Join-Path $package 'SHA256.json') | ConvertFrom-Json
        $bodyPath = Join-Path $package 'containment.sql'
        foreach ($entry in $plan.files.PSObject.Properties) {
            if ((Get-FileHash -LiteralPath (Join-Path $package $entry.Name)).Hash -ne $entry.Value) {
                throw "Prepared containment package changed: $($entry.Name)"
            }
        }
        if ((Get-FileHash -LiteralPath $patch).Hash -ne $plan.authoritySha256) { throw 'Unexpected authority SQL' }

        Invoke-LocalPsql 'postgres' @('-c', 'CREATE DATABASE runtime_role_fixture_dev TEMPLATE template0')
        Invoke-LocalPsql 'runtime_role_fixture_dev' ($fixtureArguments + @('-v', 'legacy_dev=true', '-f', $fixture))
        # Switch names inside the disposable cluster so the exact cron guard is tested.
        Invoke-LocalPsql 'template1' @('-c', 'ALTER DATABASE postgres RENAME TO fixture_control',
            '-c', 'ALTER DATABASE runtime_role_fixture_dev RENAME TO postgres')
        $window = Join-Path $fixtureDirectory '../transition/dev-window'
        $setup = Join-Path $window 'outbox-containment.fixture.sql'
        $test = Join-Path $window 'outbox-containment.test.sql'
        Invoke-LocalPsql 'postgres' @('-v', "legacy_outbox=$($projection.Replace('\','/'))",
            '-v', "legacy_config=$($config.Replace('\','/'))", '-f', $setup)
        $sessionSettings = @('-c', "SET cron.timezone = 'GMT'; SET cron.log_run = 'on'")
        Invoke-LocalPsql 'postgres' ($sessionSettings + @('-f', $bodyPath)) 'unexpected effective outbox RPC ACL'
        Invoke-LocalPsql 'postgres' @('-c', "SELECT testkit.assert_true((SELECT bool_and(active) FROM cron.job)
            AND NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.ops_sync_outbox'::regclass
            AND attname = 'dispatch_eligible'), 'cron and outbox changes rolled back together')",
            '-c', 'REVOKE fixture_outbox_grant FROM authenticated')
        $planFile = Join-Path $window 'cron-transition.plan.sql'
        $forbidden = Join-Path $runDirectory 'forbidden-restore.sql'
        $restore = (Get-Content -Raw -LiteralPath $planFile).Replace("'review';", "'restore-dispatch';")
        [IO.File]::WriteAllText($forbidden, $restore)
        Invoke-LocalPsql 'postgres' ($sessionSettings + @('-f', $bodyPath,
            '-f', (Join-Path $package 'cron/pause-integral.sql')))
        Invoke-LocalPsql 'postgres' ($sessionSettings + @('-f', $forbidden)) 'Cron transition conflicts with outbox containment'
        $versionedAuthority = Join-Path $package 'authority-migration/20261202000001_runtime_usuario_authority.sql'
        Invoke-LocalPsql 'postgres' @('--single-transaction', '-f', $versionedAuthority)
        Invoke-LocalPsql 'postgres' ($sessionSettings + @(
            '-f', (Join-Path $package 'cron/restore-integral-dispatch.sql'),
            '-f', (Join-Path $package 'cron/restore-integral-retention.sql'), '-f', $test))
        $reports = @('--csv', '-c', 'BEGIN READ ONLY')
        $hold = Invoke-LocalPsql 'postgres' ($reports + @('-f',
            (Join-Path $window 'inventory/outbox-containment.read-only.sql'), '-c', 'COMMIT')) | ConvertFrom-Csv
        $capacity = Invoke-LocalPsql 'postgres' ($reports + @('-f',
            (Join-Path $window 'inventory/outbox-capacity.read-only.sql'), '-c', 'COMMIT')) | ConvertFrom-Csv
        if ($hold.read_only -ne 'on' -or $hold.eligible_rows -ne '0' -or
            $hold.cold_trigger_inert -ne 't' -or $hold.eligibility_default -ne 'false' -or
            $capacity.read_only -ne 'on' -or $capacity.retained_rows -ne '6' -or
            [long]$capacity.outbox_total_bytes -le 0) {
            throw 'Unexpected results from the containment or capacity preflight reports'
        }
        'PASS read-only containment and capacity reports'
        return
    }

    if ($OutboxOnly) {
        $database = 'runtime_outbox_fixture'
        Invoke-LocalPsql 'postgres' @('-c', "CREATE DATABASE $database TEMPLATE template0")
        $outboxDirectory = Join-Path $fixtureDirectory '../transition/outbox-retry'
        $outboxTest = Join-Path $outboxDirectory 'outbox-safeguards.test.sql'
        Invoke-LocalPsql $database @('-v', "legacy_outbox=$($projection.Replace('\','/'))",
            '-v', "legacy_config=$($config.Replace('\','/'))", '-f', $outboxTest)

        $snapshotSql = Join-Path $outboxDirectory 'reconciliation-snapshot.read-only.sql'
        $snapshot = Invoke-LocalPsql $database @('-t', '-A', '-c', 'BEGIN READ ONLY', '-f', $snapshotSql, '-c', 'COMMIT') |
            ConvertFrom-Json
        if ($snapshot.expected_count -ne 12 -or $snapshot.rows.Count -ne $snapshot.expected_count -or
                $snapshot.read_only -ne 'on' -or $snapshot.rls_active -or
                $snapshot.rows[0].logical_group_sha256 -notmatch '^[0-9a-f]{64}$' -or
                $snapshot.rows[0].payload_sha256 -notmatch '^[0-9a-f]{64}$') {
            throw 'Incomplete or invalid isolated outbox snapshot.'
        }
        'PASS real PostgreSQL read-only reconciliation snapshot'
        return
    }

    foreach ($environment in @('dev','staging','prod')) {
        $database = "runtime_role_fixture_$environment"
        Invoke-LocalPsql 'postgres' @('-c', "CREATE DATABASE $database TEMPLATE template0")
        $legacyDev = if ($environment -eq 'dev') { 'true' } else { 'false' }
        Invoke-LocalPsql $database ($fixtureArguments + @('-v', "legacy_dev=$legacyDev", '-f', $fixture))
        Invoke-LocalPsql $database @('-f', $preflight) | Out-Null
        Invoke-LocalPsql $database @('-f', $patch)
        Invoke-LocalPsql $database @('-f', $patch)
        Invoke-LocalPsql $database @('-f', $assertions)
        Invoke-LocalPsql $database @('-f', $rotationAssertions)
        Invoke-LocalPsql $database @('-f', $routeAssertions)
        Invoke-LocalPsql $database @('-f', $preflight) | Out-Null
        Write-Output "PASS runtime-role fixture $environment (applied twice)"
    }
} finally {
    $mayRemove = $true
    if ($clusterMayBeRunning -and (Test-Path -LiteralPath (Join-Path $dataDirectory 'postmaster.pid'))) {
        & $pgctl stop -w -t 30 -m fast -D $dataDirectory | Out-Null
        $mayRemove = ($LASTEXITCODE -eq 0)
        if (-not $mayRemove) { Write-Warning 'The isolated cluster did not confirm shutdown. Its directory was retained.' }
    }
    if ($mayRemove -and (Test-Path -LiteralPath $runDirectory)) {
        $resolved = (Resolve-Path -LiteralPath $runDirectory).ProviderPath
        if (-not $resolved.Equals($runDirectory, [StringComparison]::OrdinalIgnoreCase) -or
            -not $resolved.StartsWith($fixturePrefix, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Refusing to clean up an unexpected directory.'
        }
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
