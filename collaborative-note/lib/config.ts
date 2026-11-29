/**
 * Cau hinh cong khai cua frontend.
 *
 * Cac bien NEXT_PUBLIC_* duoc Next nhung thang vao bundle luc build,
 * nen doi gia tri phai build lai. Chung deu la thong tin cong khai
 * (domain Cognito, app client id khong secret, API URL) — khong phai secret.
 */
export const config = {
  /**
   * Gọi API qua CloudFront (`/api/*` -> API Gateway), không gọi thẳng
   * execute-api nữa. Nhờ vậy IP allowlist ở CloudFront Function phủ luôn API,
   * và Lambda kiểm header X-Origin-Verify để chặn đường gọi tắt.
   */
  apiUrl:
    process.env.NEXT_PUBLIC_API_URL ??
    "https://d1xcr5mjpcmabb.cloudfront.net/api",
  /** Gốc để ghép URL ảnh: /img/<noteId>/<file> cũng đi qua CloudFront. */
  assetBase:
    process.env.NEXT_PUBLIC_ASSET_BASE ??
    "https://d1xcr5mjpcmabb.cloudfront.net",
  cognitoDomain:
    process.env.NEXT_PUBLIC_COGNITO_DOMAIN ??
    "https://notecollab-dev-602316870279.auth.ap-southeast-1.amazoncognito.com",
  clientId:
    process.env.NEXT_PUBLIC_COGNITO_CLIENT_ID ?? "11etk34q8tetjsfa6r6h4db3bd",
  scopes: "openid email profile",
} as const;

/**
 * Tinh luc chay de dung duoc ca localhost va CloudFront.
 * Phai khop CHINH XAC mot CallbackURL da khai bao trong Cognito.
 */
export function redirectUri(): string {
  return `${window.location.origin}/auth/callback/`;
}

export function logoutUri(): string {
  return `${window.location.origin}/`;
}
