# NoteCollab — Bản tóm tắt đồ án

## 1. Problem Statement

Các nhóm nhỏ (5–50 người: nhóm học tập, nhóm đồ án, nhóm nội bộ) cần một nơi ghi
chú chung, nhưng ba vấn đề thường bị xử lý kém:

1. **Ghi đè im lặng khi sửa đồng thời.** Cách làm phổ biến là "ai lưu sau thì
   thắng", nên người sửa trước mất nội dung mà không biết.
2. **Phân quyền thô.** Chia sẻ theo cả tài liệu thay vì từng ghi chú; khó thu hồi
   quyền của một người mà không ảnh hưởng người khác.
3. **Dữ liệu nằm ngoài tầm kiểm soát của tổ chức.** Với đơn vị có quy định dữ
   liệu phải nằm trong AWS account của mình, dùng SaaS bên ngoài là không được
   phép.

Ngoài ra, một nhóm tự dựng công cụ ghi chú nội bộ thường phải làm lại từ đầu:
xác thực, phân quyền, xử lý xung đột, lưu ảnh, giám sát và kiểm soát chi phí

**Mục tiêu của đồ án:** xây một prototype chạy thật, giải quyết đúng ba vấn đề
trên ở tầng server, với chi phí vận hành đo được và hạ tầng dựng lại được bằng
code.

## 2. Proposed Solution

NoteCollab là ứng dụng web ghi chú cộng tác chạy hoàn toàn trên AWS serverless,
không có server nào chạy thường trực.

**Kiến trúc**

- **Frontend:** Next.js static export, đặt trên S3 private, phân phối qua
  CloudFront (OAC). CloudFront có 3 behavior: trang tĩnh, `/api/*` và `/img/*`.
- **Xác thực:** Amazon Cognito Hosted UI, authorization code + PKCE, client không
  secret. JWT được kiểm tại API Gateway; `ownerId` lấy từ claim `sub`.
- **API:** API Gateway HTTP API + JWT authorizer + Lambda Node.js 22 (một router
  xử lý toàn bộ nghiệp vụ).
- **Dữ liệu:** DynamoDB một bảng (PK/SK + GSI1 + TTL), on-demand.
- **Ảnh:** S3 private; trình duyệt xin presigned URL để upload trực tiếp, xem qua
  CloudFront `/img/*` với signed cookie.
- **Bảo vệ biên:** AWS WAF (managed rules + rate-limit theo IP), throttle ở API
  Gateway, giới hạn kích thước nội dung.
- **Vận hành:** CloudWatch Logs/Metrics + 5 alarm + dashboard; AWS Budgets;
  CloudFormation cho lớp edge, SAM cho backend.

**Các tính năng chính**

- Tạo, sửa, xoá ghi chú có định dạng (Tiptap), tự lưu sau 0,8 giây.
- **Chống ghi đè:** mỗi ghi chú có `version`; khi lưu, client gửi
  `expectedVersion`, DynamoDB kiểm bằng `ConditionExpression`. Lệch version →
  **409 Conflict** kèm bản mới nhất để người dùng quyết định.
- **Chia sẻ theo từng ghi chú** với vai trò `viewer`/`editor`; quyền kiểm trong
  Lambda ở mọi thao tác, không chỉ ẩn nút trên giao diện.
- **Nhóm (team workspace):** quyền động, không fan-out; thêm người vào nhóm là
  người đó thấy ghi chú được chia sẻ ngay.
- **Lịch sử phiên bản:** giữ 30 bản gần nhất, xem trước và khôi phục (khôi phục
  tạo phiên bản mới, không xoá lịch sử).
- **Presence:** polling 10 giây, biết ai đang mở/đang gõ (không phải realtime).
- **Ảnh đính kèm:** tối đa 2 MB, kiểm loại file ở server.

**Bảo mật**

- S3 chặn toàn bộ public access; chỉ CloudFront đọc qua OAC (điều kiện
  `AWS:SourceArn`).
- JWT xác thực tại biên; mọi truy vấn scope theo chủ sở hữu hoặc quyền thành
  viên/nhóm.
- Ảnh yêu cầu signed cookie do backend ký; không có cookie thì 403.
- Header `X-Origin-Verify` chặn gọi thẳng endpoint `execute-api`.
- WAF lọc bot/scan; rate-limit 300 request/5 phút/IP; giới hạn title 200 ký tự,
  nội dung 100 KB.

## 3. End-to-End Workflow

**A. Người dùng**

1. Mở trang → CloudFront trả `index.html` từ S3 private (OAC).
2. Bấm đăng nhập → chuyển sang Cognito Hosted UI → quay lại `/auth/callback` kèm
   `code` → đổi lấy `id_token` bằng PKCE.
3. Danh sách ghi chú: `GET /notes` lấy ghi chú của mình, được chia sẻ trực tiếp và
   qua nhóm; mỗi item có `role`.
4. Tạo ghi chú mới → soạn trong editor → autosave gửi `PUT` kèm
   `expectedVersion` sau 0,8 giây.
5. Nếu người khác vừa lưu: nhận **409**, hiện bản mới nhất, người dùng chọn giữ
   bản của mình hoặc lấy bản kia.
6. Chia sẻ: chủ ghi chú mời theo email hoặc chia sẻ cho cả nhóm với quyền
   viewer/editor.
7. Ảnh: bấm 🖼 → xin presigned URL → upload thẳng lên S3 → chèn vào nội dung.
   Khi xem, trình duyệt tải ảnh qua `/img/*` với signed cookie.
8. Lịch sử: mở panel, xem trước một phiên bản, khôi phục nếu cần.
9. Presence: khi mở ghi chú, client gửi nhịp 10 giây/lần và hiển thị người đang
   mở.

**B. Hệ thống (một request API)**

1. Trình duyệt gọi `https://<cloudfront>/api/...` kèm `Authorization: Bearer`.
2. CloudFront (WAF đã lọc trước) thêm header `X-Origin-Verify` rồi chuyển tới API
   Gateway.
3. API Gateway kiểm JWT; thiếu/sai token → 401, request không vào Lambda.
4. Lambda kiểm quyền trên ghi chú (chủ → thành viên trực tiếp → nhóm), đọc/ghi
   DynamoDB, trả JSON.
5. Lambda ghi log/metrics; alarm theo dõi 5xx, lỗi hàm, độ trễ, throttle.

**C. Triển khai và vận hành**

1. Backend: `sam build` + `sam deploy` (CloudFormation tự rollback nếu lỗi).
2. Lớp edge: CloudFormation stack `notecollab-edge` (CloudFront, WAF, function,
   OAC, key group).
3. Frontend: build static → sync S3 → invalidate CloudFront.
4. Kiểm thử: bộ smoke test 33 assert qua API thật (đăng nhập, CRUD, chia sẻ,
   nhóm, ảnh, phiên bản, quyền, dọn dẹp).
5. Giám sát: dashboard + 5 alarm; chi phí theo dõi bằng AWS Budgets.

## 4. Additional (Optional)

Phần bổ sung, không ảnh hưởng điểm chấm:

- **Hạ tầng là code:** backend bằng SAM, lớp edge bằng CloudFormation; cấu hình
  bucket policy bằng script để tránh CloudFormation ghi đè policy có sẵn.
- **Kiểm thử tự động:** smoke test 33 assert qua API thật, chạy lại sau mỗi thay
  đổi lớn.
- **Giám sát:** 5 alarm (lỗi Lambda, lỗi không xử lý, 5xx, độ trễ p95, throttle
  DynamoDB), dashboard, log retention 7 ngày.
- **Kiểm soát chi phí:** AWS Budgets, rate limit, log retention, danh sách dịch
  vụ đắt cần tránh (NAT Gateway, RDS, ECS luôn chạy).
- **Bảo mật nâng cao:** WAF managed rules, signed cookie cho ảnh, header chặn gọi
  tắt, giới hạn kích thước/loại file.
- **Tài liệu và cộng đồng:** 3 bài blog kỹ thuật (SCP/Free plan, chi phí
  serverless, CloudFront + OAC), tham gia 3 sự kiện AWS/AI và ghi lại bài học.
- **Khả năng mở rộng:** Lambda và DynamoDB on-demand tự scale; nút thắt đầu tiên
  là concurrency của account và chi phí log, còn xa với quy mô nhóm nhỏ.

## 5. Cost

Giả định: 50 người dùng hoạt động, 10.000 request API/tháng, 200 MB dữ liệu ghi
chú, 2 GB truyền ra qua CloudFront.

| Dịch vụ                    | Cách tính                          | USD/tháng                    |
| -------------------------- | ---------------------------------- | ---------------------------- |
| AWS WAF                    | 1 web ACL (5 USD) + 4 rule (4 USD) | **9,00**                     |
| API Gateway                | 10.000 request                     | 0,01                         |
| AWS Lambda                 | 10.000 request, 256 MB             | ~0,00 (free tier)            |
| Amazon DynamoDB            | on-demand, dưới 1 GB               | ~0,00–0,01                   |
| Amazon S3 (frontend + ảnh) | 0,3 GB + request                   | ~0,01                        |
| Amazon CloudFront          | 2 GB, dưới 10 triệu request        | 0,00 (free tier)             |
| CloudWatch Logs            | ~100 MB, retention 7 ngày          | 0,00–0,05                    |
| CloudWatch Alarms          | 5 alarm                            | 0,00 (10 alarm đầu miễn phí) |
| Amazon Cognito             | dưới 10.000 MAU                    | 0,00                         |
| AWS Budgets                | 1 budget                           | 0,00                         |
| **Tổng**                   |                                    | **≈ 9,05–9,15**              |

**Nhận xét**

- **WAF là khoản cố định lớn nhất**, chiếm gần như toàn bộ hoá đơn. Khi chưa mở
  cho người ngoài, không bật WAF thì chi phí chỉ khoảng **0,05–0,10 USD/tháng**.
- Phần biến đổi theo tải rất nhỏ: ước tính 1/10/100 người dùng lần lượt khoảng
  0,003 / 0,03 / 0,28 USD/tháng (chưa gồm WAF).
- Từ 01/02/2027, WAF chuyển sang tính theo resource (~7,30 USD/tháng) + request,
  tổng chi phí giảm nhẹ.
- Ngân sách đặt **15 USD/tháng** để có khoảng an toàn; vượt ngưỡng có thể kích
  hoạt guardrail ngân sách của tài khoản.
- Chi phí phát triển gần 0 USD vì nằm trong hạn mức miễn phí; công cụ (VS Code,
  draw.io, Git) miễn phí; tên miền riêng (tuỳ chọn) ~12 USD/năm.
- Cách tối ưu đang áp dụng: chỉ dùng dịch vụ trả theo request, log retention 7
  ngày, không dùng NAT Gateway/RDS/ECS, xoá tài nguyên không dùng sau mỗi lần thử.
