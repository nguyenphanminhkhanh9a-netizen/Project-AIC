param(
    [switch]$SkipTests,
    [switch]$NoBundle,
    [switch]$EnableUpdaterArtifacts,
    [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"

function Invoke-Step {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Label,
        [Parameter(Mandatory = $true)]
        [string]$WorkingDirectory,
        [Parameter(Mandatory = $true)]
        [scriptblock]$Command
    )

    Write-Host "==> $Label" -ForegroundColor Cyan
    Push-Location $WorkingDirectory
    try {
        & $Command
        if ($LASTEXITCODE -ne 0) {
            throw "Command failed with exit code ${LASTEXITCODE}: $Label"
        }
    }
    finally {
        Pop-Location
    }
}

$RepoRoot = Split-Path -Parent $PSScriptRoot
$BackendDir = Join-Path $RepoRoot "backend"
$DesktopDir = Join-Path $RepoRoot "apps\desktop"
$TauriDir = Join-Path $DesktopDir "src-tauri"
$NsisBundleDir = Join-Path $TauriDir "target\release\bundle\nsis"

if (-not (Test-Path $BackendDir)) {
    throw "Backend directory not found: $BackendDir"
}
if (-not (Test-Path $DesktopDir)) {
    throw "Desktop directory not found: $DesktopDir"
}
if (-not (Test-Path $TauriDir)) {
    throw "Tauri directory not found: $TauriDir"
}

if (-not $SkipTests) {
    Invoke-Step -Label "Backend Ruff Lint" -WorkingDirectory $BackendDir -Command {
        uv run ruff check .
    }
    Invoke-Step -Label "Backend Mypy Typecheck" -WorkingDirectory $BackendDir -Command {
        uv run mypy app tests
    }
    Invoke-Step -Label "Backend Pytest Suite" -WorkingDirectory $BackendDir -Command {
        uv run pytest -q
    }
    Invoke-Step -Label "Frontend TypeScript Check" -WorkingDirectory $DesktopDir -Command {
        npm run typecheck
    }
    Invoke-Step -Label "Frontend ESLint" -WorkingDirectory $DesktopDir -Command {
        npm run lint
    }
    Invoke-Step -Label "Frontend Unit Tests" -WorkingDirectory $DesktopDir -Command {
        npm test
    }
}

# Build frontend dist BEFORE running Cargo checks/tests because tauri::generate_context!() requires ../dist.
Invoke-Step -Label "Frontend Production Build" -WorkingDirectory $DesktopDir -Command {
    npm run build
}

if (-not $SkipTests) {
    Invoke-Step -Label "Rust Cargo Check" -WorkingDirectory $TauriDir -Command {
        cargo check
    }
    Invoke-Step -Label "Rust Cargo Test" -WorkingDirectory $TauriDir -Command {
        cargo test -- --nocapture
    }
}

if ($NoBundle) {
    Invoke-Step -Label "Tauri Release Build (no bundle)" -WorkingDirectory $DesktopDir -Command {
        npm run tauri build -- --no-bundle
    }

    $ReleaseExe = Join-Path $TauriDir "target\release\project-aic-desktop.exe"
    if (-not (Test-Path $ReleaseExe)) {
        throw "Expected release binary not found: $ReleaseExe"
    }

    $Hash = (Get-FileHash -Path $ReleaseExe -Algorithm SHA256).Hash.ToLowerInvariant()
    $SizeMB = [Math]::Round(((Get-Item $ReleaseExe).Length / 1MB), 2)
    Write-Host ""
    Write-Host "Release binary ready (no NSIS bundle requested):" -ForegroundColor Green
    Write-Host "  Binary : $ReleaseExe ($SizeMB MB)"
    Write-Host "  SHA-256: $Hash"
    exit 0
}

$ShouldCreateUpdaterArtifacts = $EnableUpdaterArtifacts -or (-not [string]::IsNullOrWhiteSpace($env:TAURI_SIGNING_PRIVATE_KEY))
Invoke-Step -Label "Tauri Windows NSIS Installer Build" -WorkingDirectory $DesktopDir -Command {
    if ($ShouldCreateUpdaterArtifacts) {
        $TempUpdaterConfig = Join-Path ([System.IO.Path]::GetTempPath()) "project-aic-updater-config-$([guid]::NewGuid().ToString('N')).json"
        $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($TempUpdaterConfig, '{"bundle":{"createUpdaterArtifacts":true}}', $Utf8NoBom)
        try {
            npm run tauri build -- --bundles nsis --config $TempUpdaterConfig
        }
        finally {
            Remove-Item -Force -ErrorAction SilentlyContinue $TempUpdaterConfig
        }
    }
    else {
        npm run tauri build -- --bundles nsis
    }
}

if (-not (Test-Path $NsisBundleDir)) {
    throw "NSIS bundle output directory not found: $NsisBundleDir"
}

$Installers = @(Get-ChildItem -Path $NsisBundleDir -Filter "*.exe" -File | Sort-Object LastWriteTime -Descending)
if ($Installers.Count -eq 0) {
    throw "No .exe NSIS installer was produced in: $NsisBundleDir"
}

$ResolvedOutDir = ""
if (-not [string]::IsNullOrWhiteSpace($OutDir)) {
    if ([System.IO.Path]::IsPathRooted($OutDir)) {
        $ResolvedOutDir = $OutDir
    }
    else {
        $ResolvedOutDir = Join-Path $RepoRoot $OutDir
    }
    if (-not (Test-Path $ResolvedOutDir)) {
        New-Item -ItemType Directory -Path $ResolvedOutDir -Force | Out-Null
    }
}

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

Write-Host ""
Write-Host "Windows NSIS Installer Artifacts:" -ForegroundColor Green
foreach ($Installer in $Installers) {
    $Hash = (Get-FileHash -Path $Installer.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $ChecksumPath = "$($Installer.FullName).sha256"
    $ChecksumLine = "$Hash  $($Installer.Name)"
    [System.IO.File]::WriteAllText($ChecksumPath, "$ChecksumLine`n", $Utf8NoBom)

    if (-not [string]::IsNullOrWhiteSpace($ResolvedOutDir)) {
        Copy-Item -Path $Installer.FullName -Destination (Join-Path $ResolvedOutDir $Installer.Name) -Force
        Copy-Item -Path $ChecksumPath -Destination (Join-Path $ResolvedOutDir "$($Installer.Name).sha256") -Force
    }

    $SizeMB = [Math]::Round(($Installer.Length / 1MB), 2)
    Write-Host "  Installer: $($Installer.FullName) ($SizeMB MB)"
    Write-Host "  Checksum : $ChecksumPath"
    Write-Host "  SHA-256  : $Hash"
}

$SignatureFiles = @(Get-ChildItem -Path $NsisBundleDir -Filter "*.sig" -File -ErrorAction SilentlyContinue)
foreach ($SigFile in $SignatureFiles) {
    if (-not [string]::IsNullOrWhiteSpace($ResolvedOutDir)) {
        Copy-Item -Path $SigFile.FullName -Destination (Join-Path $ResolvedOutDir $SigFile.Name) -Force
    }
    Write-Host "  Signature: $($SigFile.FullName)"
}

if (-not [string]::IsNullOrWhiteSpace($ResolvedOutDir)) {
    Write-Host "  Copied to: $ResolvedOutDir"
}
