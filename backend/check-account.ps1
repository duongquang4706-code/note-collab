# Kiem tra account AWS da du quyen de deploy NoteCollab chua.
# Chay:  pwsh -File backend/check-account.ps1
# Hoac:  powershell -ExecutionPolicy Bypass -File backend/check-account.ps1

$Region = "ap-southeast-1"

function Check($Name, [scriptblock]$Command) {
    $output = & $Command 2>&1
    $code = $LASTEXITCODE
    if ($code -eq 0) {
        Write-Host "[OK]   $Name" -ForegroundColor Green
        if ($output) { Write-Host "       $($output -join ', ')" -ForegroundColor DarkGray }
        return $true
    }
    $firstLine = ($output | Out-String).Trim() -split "`n" | Select-Object -First 1
    Write-Host "[FAIL] $Name" -ForegroundColor Red
    Write-Host "       $($firstLine.Trim())" -ForegroundColor DarkGray
    return $false
}

Write-Host ""
Write-Host "Kiem tra quyen AWS - vung $Region" -ForegroundColor Cyan
Write-Host ("-" * 60)

$results = @()
$results += Check "Danh tinh (STS)"          { aws sts get-caller-identity --query 'Arn' --output text }
$results += Check "CloudFormation"           { aws cloudformation list-stacks --region $Region --stack-status-filter CREATE_COMPLETE --query 'StackSummaries[].StackName' --output json }
$results += Check "Lambda"                   { aws lambda get-account-settings --region $Region --query 'AccountLimit.TotalCodeSize' --output text }
$results += Check "DynamoDB"                 { aws dynamodb list-tables --region $Region --query 'TableNames' --output json }
$results += Check "API Gateway (HTTP API)"   { aws apigatewayv2 get-apis --region $Region --query 'Items[].Name' --output json }
$results += Check "Cognito"                  { aws cognito-idp list-user-pools --max-results 1 --region $Region --query 'UserPools[].Name' --output json }
$results += Check "S3"                       { aws s3api list-buckets --query 'Buckets[].Name' --output json }
$results += Check "CloudFront"               { aws cloudfront list-distributions --query 'DistributionList.Items[].Id' --output json }

Write-Host ("-" * 60)
$passed = ($results | Where-Object { $_ }).Count
$total = $results.Count

if ($passed -eq $total) {
    Write-Host "SAN SANG: $passed/$total dich vu OK. Chay: cd backend; sam deploy" -ForegroundColor Green
} else {
    Write-Host "CHUA SAN SANG: $passed/$total dich vu OK." -ForegroundColor Yellow
    Write-Host "Dich vu FAIL thuong do SCP hoac Free plan chan." -ForegroundColor Yellow
    Write-Host "Xem PLAN.md muc 12 de biet cach go." -ForegroundColor Yellow
}
Write-Host ""
