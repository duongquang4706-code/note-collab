// LEGACY: function nay da chuyen vao infra/edge.template.yaml (ten nc-rewrite).
// Giu file de tham chieu lich su; sua hanh vi phai sua trong template.
// CloudFront Function (viewer-request) cho NoteCollab.
//
// Nhiem vu: rewrite duong dan cho static export + tach tien to /api, /img.
//
// 1) Next.js static export dung trailingSlash: true nen /notes/ phai tra object
//    notes/index.html. CloudFront chi ap DefaultRootObject cho "/", nen phai
//    rewrite moi duong dan kieu thu muc o day.
// 2) /api/<path> -> /<path>  (origin: API Gateway)
//    /img/<noteId>/<file> -> /<noteId>/<file>  (origin: S3 anh)
//    Hai nhanh nay phai return NGAY, khong chay tiep quy tac them index.html.
//
// KHONG con allowlist IP: site da mo cho nguoi ngoai xem (danh gia du an).
// Bao ve du lieu van la JWT + kiem quyen trong Lambda; WAF la buoc tiep theo
// (xem docs/cloudfront/README.md).
//
// Cach cap nhat (dung ETag cua stage DEVELOPMENT, xem AGENTS.md Gotcha 3):
//   aws cloudfront update-function --name ip-filter --if-match <etag-dev> \
//     --function-config file://function-config.json \
//     --function-code fileb://backend/scripts/cloudfront-ip-filter.js
//   aws cloudfront publish-function --name ip-filter --if-match <etag-moi>
function handler(event) {
  var request = event.request;
  var uri = request.uri;

  // /img/<noteId>/<file>  ->  /<noteId>/<file>
  if (uri.indexOf("/img/") === 0) {
    request.uri = uri.substring(4);
    return request;
  }

  // /api/<path>  ->  /<path>
  if (uri.indexOf("/api/") === 0) {
    request.uri = uri.substring(4);
    return request;
  }

  if (uri.endsWith("/")) {
    request.uri = uri + "index.html";
  } else if (uri.indexOf(".") === -1) {
    // /notes -> /notes/index.html
    request.uri = uri + "/index.html";
  }

  return request;
}
