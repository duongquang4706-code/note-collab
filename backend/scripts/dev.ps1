# Chay toan bo backend o local chi bang 1 lenh.
#   powershell -ExecutionPolicy Bypass -File backend/scripts/dev.ps1
#   powershell -ExecutionPolicy Bypass -File backend/scripts/dev.ps1 -Reset   # xoa sach du lieu

param(
    [switch]$Reset,
    [int]$Port = 3001
)

$ErrorActionPreference = "Stop"
$root = Resolve-Path "$PSScriptRoot\.."
Push-Location $root

function Test-Port([int]$p) {
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $client.Connect("127.0.0.1", $p)
        $client.Close()
        return $true
    } catch {
        return $false
    }
}

try {
    Write-Host "`n[1/4] Khoi dong DynamoDB Local (Docker)..." -ForegroundColor Cyan
    docker compose up -d
    if ($LASTEXITCODE -ne 0) { throw "docker compose that bai. Docker Desktop da bat chua?" }

    for ($i = 0; $i -lt 30; $i++) {
        if (Test-Port 8000) { break }
        Start-Sleep -Seconds 1
    }
    if (-not (Test-Port 8000)) { throw "DynamoDB Local khong mo cong 8000 sau 30s." }

    Write-Host "`n[2/4] Tao bang..." -ForegroundColor Cyan
    & "$PSScriptRoot\create-table.ps1" -Reset:$Reset

    Write-Host "`n[3/4] sam build..." -ForegroundColor Cyan
    sam build
    if ($LASTEXITCODE -ne 0) { throw "sam build that bai." }

    Write-Host "`n[4/4] API chay tai http://127.0.0.1:$Port" -ForegroundColor Green
    Write-Host "     Thu: curl http://127.0.0.1:$Port/hello" -ForegroundColor DarkGray
    Write-Host "     Thu: curl http://127.0.0.1:$Port/notes" -ForegroundColor DarkGray
    Write-Host "     Ctrl+C de dung API (DynamoDB van chay nen).`n" -ForegroundColor DarkGray

    sam local start-api --port $Port --skip-pull-image `
        --parameter-overrides "Stage=local" "DdbEndpoint=http://host.docker.internal:8000"
}
finally {
    Pop-Location
}
