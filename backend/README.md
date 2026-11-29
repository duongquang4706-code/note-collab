# Backend — NoteCollab

Backend chạy trên AWS Lambda, đóng gói bằng SAM. Chạy local hoàn toàn được với
DynamoDB Local (Docker), không cần AWS account.

## Cấu trúc

```
backend/
├─ template.yaml            # mô tả tài nguyên: HTTP API + 2 Lambda + DynamoDB + log group
├─ docker-compose.yml       # DynamoDB Local (port 8000)
├─ samconfig.toml           # cấu hình mặc định cho sam deploy
├─ check-account.ps1        # kiểm tra 8 service AWS sau khi gỡ SCP
├─ events/                  # event mẫu cho sam local invoke
├─ scripts/
│  ├─ create-table.ps1      # tạo bảng notecollab-local + GSI1
│  └─ dev.ps1               # 1 lệnh: Docker + tạo bảng + build + start-api
└─ src/handlers/
   ├─ hello.js              # GET /hello — health check
   └─ notes.js              # CRUD /notes
```

## API

| Method | Path          | Mô tả                                   |
|--------|---------------|-----------------------------------------|
| GET    | `/hello`      | Health check                            |
| GET    | `/notes`      | Danh sách note của user (mới sửa trước) |
| POST   | `/notes`      | Tạo note                                |
| GET    | `/notes/{id}` | Lấy 1 note                              |
| PUT    | `/notes/{id}` | Cập nhật note                           |
| DELETE | `/notes/{id}` | Xoá mềm                                 |

## Auth (Cognito)

Trên cloud, **mọi route `/notes/*` bắt buộc JWT**; chỉ `/hello` là public.

- User Pool: `notecollab-users-dev` (`ap-southeast-1_6ArV2fRVG`)
- App Client (SPA, không secret): `11etk34q8tetjsfa6r6h4db3bd`
- Hosted UI: `https://notecollab-dev-602316870279.auth.ap-southeast-1.amazoncognito.com`
- JWT issuer: `https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_6ArV2fRVG`

Không có token:

```powershell
curl.exe -i https://<api-id>.execute-api.ap-southeast-1.amazonaws.com/notes
# HTTP/1.1 401 Unauthorized
```

Có token:

```powershell
$tok = aws cognito-idp initiate-auth --region ap-southeast-1 `
  --client-id 11etk34q8tetjsfa6r6h4db3bd `
  --auth-flow USER_PASSWORD_AUTH `
  --auth-parameters USERNAME=alice@example.com,PASSWORD=TestPass123 `
  --query 'AuthenticationResult.IdToken' --output text

curl.exe https://<api-id>.execute-api.ap-southeast-1.amazonaws.com/notes `
  -H "Authorization: Bearer $tok"
```

Lambda lấy `sub` từ `event.requestContext.authorizer.jwt.claims.sub` làm `ownerId`.

> User test hiện có trên account dev: `alice@example.com` và `bob@example.com`
> (mật khẩu `TestPass123`). Chỉ dùng để demo — xoá hoặc đổi mật khẩu trước khi
> public repo/account.

**Local dev:** `sam local start-api` bỏ qua JWT authorizer (SAM CLI không mô phỏng
JWT), nên dùng header `x-debug-user` như cũ. Header này **bị bỏ qua trên cloud**
vì JWT claims được ưu tiên.

> Lưu ý: SAM local giữ nguyên case header, còn API Gateway v2 lowercase.
> Handler đọc header không phân biệt hoa/thường để chạy đúng cả hai môi trường.

### PUT và xung đột phiên bản

Gửi `expectedVersion` trong body để bật kiểm tra lạc hậu:

```json
{ "content": "noi dung moi", "expectedVersion": 1 }
```

Nếu version hiện tại khác → `409 VERSION_CONFLICT` kèm `currentVersion`.

## Chạy local

Yêu cầu: Docker Desktop đang chạy, SAM CLI, Node 22.

### Cách nhanh (khuyến nghị)

```powershell
powershell -ExecutionPolicy Bypass -File backend/scripts/dev.ps1
```

Script làm 4 việc: bật DynamoDB Local → tạo bảng → `sam build` → `sam local start-api`.

- API: <http://127.0.0.1:3001>
- Reset dữ liệu: thêm `-Reset`
- Đổi port: thêm `-Port 3002`

### Cách thủ công

```powershell
cd backend

# 1. DynamoDB Local
docker compose up -d

# 2. Tạo bảng (chỉ lần đầu)
powershell -ExecutionPolicy Bypass -File scripts/create-table.ps1

# 3. Build
sam build

# 4. Chạy API trỏ vào DynamoDB Local
sam local start-api --port 3001 --skip-pull-image `
  --parameter-overrides "Stage=local" "DdbEndpoint=http://host.docker.internal:8000"
```

> `--skip-pull-image` rất quan trọng trên Windows: thiếu nó SAM sẽ build lại
> Lambda image ở **mỗi request**, khiến request chậm và timeout.
>
> `--env-vars` **không dùng được** cho biến môi trường trong SAM CLI 1.169 —
> phải dùng `--parameter-overrides`.

### Gọi thử

```powershell
# tạo note
curl.exe -X POST http://127.0.0.1:3001/notes `
  -H "content-type: application/json" `
  -d '{\"title\":\"Note dau tien\",\"content\":\"hello\"}'

# danh sách
curl.exe http://127.0.0.1:3001/notes
```

### Kiểm tra dữ liệu trực tiếp trong DynamoDB Local

```powershell
aws dynamodb scan --endpoint-url http://localhost:8000 --table-name notecollab-local
```

## Deploy lên AWS

```powershell
sam build
sam deploy --parameter-overrides Stage=dev FrontendUrl=https://<cloudfront-domain>
```

`Stage=dev` (mặc định) tạo bảng `notecollab-dev`. `DdbEndpoint` để trống nên
Lambda dùng DynamoDB thật.

`FrontendUrl` dùng cho 2 việc: CORS của API và callback URL của Cognito. Khi đổi
domain CloudFront, truyền lại tham số này.

Các Output sau khi deploy: `ApiUrl`, `TableName`, `UserPoolId`, `UserPoolClientId`,
`CognitoHostedUiDomain`, `CognitoIssuer`.

Xem `docs/aws-console-setup.md` nếu account bị SCP chặn, và `docs/aws-org-scp.md`
để hiểu vì sao `AdministratorAccess` vẫn có thể bị deny.

## Region

`samconfig.toml` ghim `ap-southeast-1` (Singapore).

## Lưu ý

- `.aws-sam/`, `node_modules/`, `.dynamodb/` đã nằm trong `.gitignore`.
- Runtime: `nodejs22.x`, JavaScript thuần (CommonJS) — không cần bundler.
- `TABLE_NAME` trong template dùng `!Sub "notecollab-${Stage}"`, **không** dùng
  `!Ref NotesTable` — vì SAM CLI local trả `!Ref` về logical ID (`"NotesTable"`),
  không phải tên bảng thật.
