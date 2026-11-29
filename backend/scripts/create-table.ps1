# Tao bang DynamoDB Local (chi dung khi phat trien offline).
# Chay:  powershell -ExecutionPolicy Bypass -File backend/scripts/create-table.ps1

param(
    [string]$Endpoint = "http://localhost:8000",
    [string]$Table = "notecollab-local",
    [switch]$Reset
)

$ErrorActionPreference = "Stop"

Write-Host "Kiem tra DynamoDB Local tai $Endpoint ..." -ForegroundColor Cyan
$raw = aws dynamodb list-tables --endpoint-url $Endpoint --query 'TableNames' --output json 2>$null
if ($LASTEXITCODE -ne 0 -or -not $raw) {
    Write-Host "Khong ket noi duoc DynamoDB Local." -ForegroundColor Red
    Write-Host "Chay truoc: docker compose -f backend/docker-compose.yml up -d" -ForegroundColor Yellow
    exit 1
}

$tables = $raw | ConvertFrom-Json
if ($tables -contains $Table) {
    if ($Reset) {
        Write-Host "Xoa bang $Table ..." -ForegroundColor Yellow
        aws dynamodb delete-table --endpoint-url $Endpoint --table-name $Table | Out-Null
        Start-Sleep -Seconds 2
    } else {
        Write-Host "Bang '$Table' da ton tai, bo qua. (Dung -Reset de xoa tao lai)" -ForegroundColor Green
        exit 0
    }
}

Write-Host "Tao bang '$Table' ..." -ForegroundColor Cyan

# PowerShell lam mat dau " khi truyen JSON truc tiep cho aws,
# nen ghi ra file tam roi dung file:// de tranh hoan toan van de quoting.
$gsiFile = Join-Path $env:TEMP "notecollab-gsi.json"
@'
[
  {
    "IndexName": "GSI1",
    "KeySchema": [
      { "AttributeName": "GSI1PK", "KeyType": "HASH" },
      { "AttributeName": "GSI1SK", "KeyType": "RANGE" }
    ],
    "Projection": { "ProjectionType": "ALL" }
  }
]
'@ | Set-Content -Path $gsiFile -Encoding ascii

aws dynamodb create-table `
    --endpoint-url $Endpoint `
    --table-name $Table `
    --billing-mode PAY_PER_REQUEST `
    --attribute-definitions AttributeName=PK,AttributeType=S AttributeName=SK,AttributeType=S AttributeName=GSI1PK,AttributeType=S AttributeName=GSI1SK,AttributeType=S `
    --key-schema AttributeName=PK,KeyType=HASH AttributeName=SK,KeyType=RANGE `
    --global-secondary-indexes "file://$gsiFile" | Out-Null

if ($LASTEXITCODE -ne 0) {
    Write-Host "Tao bang that bai." -ForegroundColor Red
    exit 1
}

Write-Host "Xong. Bang '$Table' san sang." -ForegroundColor Green
