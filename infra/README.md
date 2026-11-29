# Edge layer (CloudFormation) — CloudFront + WAF

Thư mục này chứa **IaC cho phần edge**, thứ trước đây tạo tay bằng CLI.

| Stack | Region | Quản lý |
|---|---|---|
| `notecollab` (backend, SAM) | `ap-southeast-1` | API Gateway, Lambda, DynamoDB, Cognito, S3 ảnh, SNS, alarms |
| **`notecollab-edge`** (file này) | **`us-east-1`** | CloudFront distribution, WAF, function rewrite, OAC, key group, bucket policy |

Vì sao `us-east-1`: WAF scope `CLOUDFRONT` **bắt buộc** tạo ở `us-east-1`. CloudFront là
dịch vụ global nên đặt chung stack này là hợp lý.

## Tham số

| Tham số | Mặc định | Ghi chú |
|---|---|---|
| `FrontendBucket` | `notecollab-frontend-602316870279` | bucket có sẵn |
| `ImagesBucket` | `notecollab-images-dev-602316870279` | bucket có sẵn |
| `BucketRegion` | `ap-southeast-1` | region thật của bucket |
| `ApiDomain` | `mgeumylzf0.execute-api...` | origin API Gateway |
| `OriginVerify` | `nc-cf-2026-6f3a91` | header chặn gọi tắt (phải khớp Lambda) |
| `PublicKeyPem` | SSM `/notecollab/edge-public-key` | kiểu `AWS::SSM::Parameter::Value<String>`; phải tồn tại ở **us-east-1** |

## Tài nguyên

- `AWS::CloudFront::PublicKey` + `KeyGroup` — ký signed cookie cho `/img/*`
  (dùng lại đúng cặp khoá đang có, nên private key trong SSM không đổi).
- `AWS::CloudFront::OriginAccessControl` — đọc 2 bucket S3 private.
- `AWS::CloudFront::Function` `nc-rewrite` — thêm `index.html`, bỏ tiền tố `/api`, `/img`.
- `AWS::WAFv2::WebACL` `notecollab-edge-waf` — 3 managed rule group + rate-limit
  300 req/5 phút/IP; `SizeRestrictions_BODY` override → Count.
- `AWS::CloudFront::Distribution` — 3 behavior (`/`, `/api/*`, `/img/*`),
  `WebACLId` lấy từ WebACL ở trên.

Bucket policy **không** nằm trong stack: CloudFormation không adopt được policy đã
tồn tại trên bucket. Dùng `infra/update_bucket_policies.py`:

```bash
python infra/update_bucket_policies.py <dist-moi> [dist-cu]
```

## Lệnh

```bash
# Tạo/ cập nhật
aws cloudformation deploy \
  --template-file infra/edge.template.yaml \
  --stack-name notecollab-edge --region us-east-1

# Xem output
aws cloudformation describe-stacks --stack-name notecollab-edge --region us-east-1 \
  --query "Stacks[0].Outputs" --output table

# Cấp quyền đọc bucket cho distribution mới (giữ cả cái cũ trong lúc chuyển)
python infra/update_bucket_policies.py <dist-moi> <dist-cu>
```

## Chuyển domain (cutover) — các bước

Distribution mới có **domain mới**, nên phải đổi cấu hình ở 3 nơi:

1. **Cấp bucket policy** cho distribution mới (và cả cũ):
   `python infra/update_bucket_policies.py <moi> <cu>`.
2. **Backend**: `FrontendUrl=https://<domain-moi>` (Cognito callback + CORS) và
   `ImageCookieKeyPairId=<PublicKeyId moi>`. Trong lúc chuyển, thêm domain cũ
   vào `CorsConfiguration.AllowOrigins` để cả hai cùng chạy.
3. **Frontend**: `NEXT_PUBLIC_API_URL=https://<domain-moi>/api`,
   `NEXT_PUBLIC_ASSET_BASE=https://<domain-moi>` → build lại → sync S3 →
   invalidate **cả hai** distribution.
4. **Kiểm tra** domain mới: `/notes/` 200, `/api/hello` 200, `/api/notes` có token
   200, ảnh có cookie 200.
5. Xoá distribution cũ + WAF cũ + function `ip-filter` + OAC cũ + key group/public
   key cũ (các tài nguyên tạo tay trước đây), rồi chạy lại
   `update_bucket_policies.py <moi>` và bỏ domain cũ khỏi CORS.

## Ghi chú

- Public key nằm ở SSM `/notecollab/edge-public-key` (tạo ở **cả** `ap-southeast-1`
  và `us-east-1`, vì CloudFormation đọc parameter theo region của stack).
- Private key vẫn ở `/notecollab/cloudfront-image-signer` (SecureString) — không
  nằm trong repo.
- Bucket policy từ nay do stack quản lý; sửa tay trên console sẽ bị ghi đè ở lần
  deploy sau.
