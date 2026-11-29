/**
 * Smoke test cho cac tinh nang M6/M8: presence, lich su phien ban, anh, nhom.
 *
 * Chay: node backend/scripts/smoke-test.mjs
 *
 * Script dang nhap that vao Cognito (USER_PASSWORD_AUTH) nen khong can
 * `aws lambda invoke` (bi SCP chan) va khong can quyen AWS nao.
 */

const API = "https://mgeumylzf0.execute-api.ap-southeast-1.amazonaws.com";
const CF = "https://d1xcr5mjpcmabb.cloudfront.net";
const CLIENT_ID = "11etk34q8tetjsfa6r6h4db3bd";
const REGION = "ap-southeast-1";
const PASSWORD = "TestPass123";
// Header CloudFront gan khi goi origin. Khong phai secret: chi de chan goi
// thang execute-api. Phai khop OriginVerify trong backend/template.yaml.
const ORIGIN_VERIFY = process.env.ORIGIN_VERIFY ?? "nc-cf-2026-6f3a91";

const ALICE = "alice@example.com";
const BOB = "bob@example.com";

let passed = 0;
let failed = 0;

function ok(name, detail = "") {
  passed += 1;
  console.log(`  PASS  ${name}${detail ? `  (${detail})` : ""}`);
}

function bad(name, detail) {
  failed += 1;
  console.log(`  FAIL  ${name}  -> ${detail}`);
}

function check(name, condition, detail = "") {
  if (condition) ok(name, detail);
  else bad(name, detail);
  return condition;
}

async function login(email) {
  const res = await fetch(`https://cognito-idp.${REGION}.amazonaws.com/`, {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "AWSCognitoIdentityProviderService.InitiateAuth",
    },
    body: JSON.stringify({
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: CLIENT_ID,
      AuthParameters: { USERNAME: email, PASSWORD },
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`login ${email}: ${JSON.stringify(body)}`);
  return body.AuthenticationResult.IdToken;
}

async function api(token, method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "x-origin-verify": ORIGIN_VERIFY,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = text;
  }
  return { status: res.status, body: parsed };
}

/** PNG 1x1 trong suot. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64"
);

async function main() {
  const alice = await login(ALICE);
  const bob = await login(BOB);
  console.log("dang nhap alice + bob: OK\n");

  // CloudFront la cua duy nhat vao API: goi thang execute-api phai bi chan.
  const bypass = await fetch(`${API}/notes`, {
    headers: { Authorization: `Bearer ${alice}` },
  });
  check(
    "goi thang execute-api (thieu header CF) -> 403",
    bypass.status === 403,
    `status=${bypass.status}`
  );

  // ---------- tao note ----------
  console.log("[1] Ghi chu + lich su phien ban");
  const created = await api(alice, "POST", "/notes", {
    title: "Smoke test M6",
    content: "<p>ban 1</p>",
  });
  if (created.status !== 201) throw new Error(`create: ${created.status}`);
  const id = created.body.id;
  ok("tao note", `id=${id.slice(0, 8)}…`);

  const v2 = await api(alice, "PUT", `/notes/${id}`, {
    content: "<p>ban 2</p>",
    expectedVersion: 1,
  });
  check("sua lan 2 -> version 2", v2.status === 200 && v2.body.version === 2, `v${v2.body?.version}`);

  const v3 = await api(alice, "PUT", `/notes/${id}`, {
    content: "<p>ban 3</p>",
    expectedVersion: 2,
  });
  check("sua lan 3 -> version 3", v3.status === 200 && v3.body.version === 3, `v${v3.body?.version}`);

  const versions = await api(alice, "GET", `/notes/${id}/versions`);
  check(
    "GET /versions tra 3 ban",
    versions.status === 200 && versions.body.count === 3,
    `count=${versions.body?.count}`
  );
  check(
    "ban moi nhat dung dau",
    versions.body?.items?.[0]?.version === 3,
    `first=v${versions.body?.items?.[0]?.version}`
  );
  check(
    "lich su khong tra content (nhe)",
    versions.body?.items?.[0]?.content === undefined,
    "chi co preview"
  );

  const one = await api(alice, "GET", `/notes/${id}/versions/1`);
  check(
    "GET /versions/1 co content cu",
    one.status === 200 && one.body.content === "<p>ban 1</p>",
    one.body?.content
  );

  const restored = await api(alice, "POST", `/notes/${id}/versions/1/restore`);
  check(
    "khoi phuc v1 -> version 4, noi dung ban 1",
    restored.status === 200 &&
      restored.body.version === 4 &&
      restored.body.content === "<p>ban 1</p>",
    `v${restored.body?.version}`
  );

  const afterRestore = await api(alice, "GET", `/notes/${id}/versions`);
  check(
    "khoi phuc tao them ban moi (khong xoa lich su)",
    afterRestore.body?.count === 4,
    `count=${afterRestore.body?.count}`
  );

  const staleRestore = await api(alice, "PUT", `/notes/${id}`, {
    content: "<p>ban 5</p>",
    expectedVersion: 3,
  });
  check("version cu -> 409", staleRestore.status === 409, `status=${staleRestore.status}`);

  // ---------- presence ----------
  console.log("\n[2] Presence");
  const p1 = await api(alice, "POST", `/notes/${id}/presence`, { editing: true });
  check(
    "ping presence -> thay chinh minh, editing=true",
    p1.status === 200 &&
      p1.body.users.some((u) => u.email === ALICE && u.editing === true),
    `users=${p1.body?.users?.length}`
  );

  const p2 = await api(bob, "POST", `/notes/${id}/presence`, { editing: false });
  check(
    "bob ping -> alice thay 2 nguoi (bob chua co quyen thi 403)",
    p2.status === 403 || (p2.status === 200 && p2.body.users.length === 2),
    `status=${p2.status}`
  );

  const leave = await api(alice, "DELETE", `/notes/${id}/presence`);
  check("roi note -> xoa presence", leave.status === 204, `status=${leave.status}`);

  // ---------- nhom ----------
  console.log("\n[3] Nhom");
  const group = await api(alice, "POST", "/groups", { name: "Nhom smoke test" });
  const gid = group.body?.groupId;
  check("tao nhom", group.status === 201 && !!gid, `gid=${String(gid).slice(0, 8)}…`);

  const addBob = await api(alice, "POST", `/groups/${gid}/members`, { email: BOB });
  check(
    "them bob vao nhom",
    addBob.status === 200 && addBob.body.members.some((m) => m.email === BOB),
    `members=${addBob.body?.members?.length}`
  );

  const bobGroup = await api(bob, "GET", `/groups/${gid}`);
  check(
    "bob xem duoc nhom, vai tro member",
    bobGroup.status === 200 && bobGroup.body.role === "member",
    bobGroup.body?.role
  );

  const bobAdd = await api(bob, "POST", `/groups/${gid}/members`, {
    email: "carol@example.com",
  });
  check("member khong them duoc nguoi khac (403)", bobAdd.status === 403, `status=${bobAdd.status}`);

  const shareToGroup = await api(alice, "POST", `/notes/${id}/groups`, {
    groupId: gid,
    role: "editor",
  });
  check(
    "chia se note cho nhom",
    shareToGroup.status === 200 && shareToGroup.body.groupShares.length === 1,
    `groupShares=${shareToGroup.body?.groupShares?.length}`
  );

  const bobList = await api(bob, "GET", "/notes");
  const bobSees = bobList.body?.items?.find((n) => n.id === id);
  check(
    "bob thay note qua nhom, role editor",
    bobSees?.role === "editor",
    `role=${bobSees?.role}`
  );

  const bobEdit = await api(bob, "PUT", `/notes/${id}`, {
    content: "<p>bob sua qua nhom</p>",
    expectedVersion: 4,
  });
  check(
    "bob sua duoc note qua quyen nhom",
    bobEdit.status === 200 && bobEdit.body.version === 5,
    `status=${bobEdit.status} v${bobEdit.body?.version}`
  );

  // ---------- anh ----------
  console.log("\n[4] Anh dinh kem");
  const presign = await api(alice, "POST", `/notes/${id}/images`, {
    contentType: "image/png",
    size: PNG.length,
  });
  check(
    "xin URL upload",
    presign.status === 200 && !!presign.body.uploadUrl,
    `file=${presign.body?.file}`
  );

  const upload = await fetch(presign.body.uploadUrl, {
    method: "PUT",
    headers: { "content-type": "image/png" },
    body: PNG,
  });
  check("PUT thang len S3 bang URL da ky", upload.ok, `status=${upload.status}`);

  const legacy = await fetch(`${API}/notes/${id}/images/${presign.body.file}`, {
    redirect: "manual",
  });
  check(
    "route anh cu -> 302 sang CloudFront /img",
    legacy.status === 302 &&
      String(legacy.headers.get("location")).startsWith(`${CF}/img/`),
    `status=${legacy.status}`
  );

  // Signed cookie: khong co cookie -> 403, co cookie -> 200.
  const asAnonymous = await fetch(`${CF}${presign.body.publicPath}`);
  check(
    "anh khong cookie -> 403 (CloudFront signed cookie)",
    asAnonymous.status === 403,
    `status=${asAnonymous.status}`
  );

  const session = await fetch(`${API}/images/session`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${alice}`,
      "x-origin-verify": ORIGIN_VERIFY,
    },
  });
  const cookieHeader = session.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  check(
    "xin signed cookie -> 200 + 3 Set-Cookie",
    session.status === 200 && cookieHeader.split("; ").length === 3,
    `cookies=${cookieHeader.split("; ").length}`
  );

  const img = await fetch(`${CF}${presign.body.publicPath}`, {
    headers: { cookie: cookieHeader },
  });
  const bytes = Buffer.from(await img.arrayBuffer());
  check(
    "tai anh qua CloudFront voi signed cookie",
    img.ok && bytes.length === PNG.length,
    `status=${img.status} bytes=${bytes.length}`
  );

  const evil = await fetch(`${API}/notes/${id}/images/..%2F..%2Fsecret.png`);
  check(
    "chan key la (400/401/404)",
    [400, 401, 404].includes(evil.status),
    `status=${evil.status}`
  );

  const bigName = await api(alice, "POST", `/notes/${id}/images`, {
    contentType: "image/png",
    size: 5 * 1024 * 1024,
  });
  check("anh > 2 MB -> 413", bigName.status === 413, `status=${bigName.status}`);

  // ---------- don dep ----------
  console.log("\n[5] Don dep");
  const unshare = await api(alice, "DELETE", `/notes/${id}/groups/${gid}`);
  check(
    "go chia se nhom",
    unshare.status === 200 && unshare.body.groupShares.length === 0,
    `groupShares=${unshare.body?.groupShares?.length}`
  );

  const bobList2 = await api(bob, "GET", "/notes");
  check(
    "bob khong con thay note sau khi go nhom",
    !bobList2.body?.items?.some((n) => n.id === id),
    "da go"
  );

  const del = await api(alice, "DELETE", `/notes/${id}`);
  check("xoa note", del.status === 204, `status=${del.status}`);

  check("xoa nhom", (await api(alice, "DELETE", `/groups/${gid}`)).status === 200);

  console.log(`\n===== ${passed} PASS / ${failed} FAIL =====`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("\nLOI:", err.message);
  process.exit(1);
});
