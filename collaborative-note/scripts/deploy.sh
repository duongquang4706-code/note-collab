#!/usr/bin/env bash
# Build + deploy frontend tinh len S3 private + invalidate CloudFront.
#
# Chay bang Git Bash (PowerShell hay treo voi script AWS dai):
#   "D:/Program Files/Git/bin/bash.exe" collaborative-note/scripts/deploy.sh
set -uo pipefail
export MSYS_NO_PATHCONV=1

BUCKET="notecollab-frontend-602316870279"
DISTRIBUTION="E1HMOE7JWM15WS"
REGION="ap-southeast-1"

cd "$(dirname "$0")/.."

echo "=== build ==="
npm.cmd run build || exit 1

echo "=== sync HTML/asset (hash trong ten -> cache vinh vien) ==="
aws s3 sync out/_next/static "s3://$BUCKET/_next/static" --region "$REGION" \
  --cache-control "public, max-age=31536000, immutable" --delete

echo "=== sync phan con lai (HTML khong cache) ==="
aws s3 sync out "s3://$BUCKET" --region "$REGION" --delete \
  --exclude "_next/static/*" \
  --cache-control "no-cache, must-revalidate"

echo "=== invalidate ==="
aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION" --paths "/*" \
  --query "Invalidation.{Id:Id,Status:Status}" --output table
