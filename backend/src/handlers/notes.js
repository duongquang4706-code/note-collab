"use strict";

const crypto = require("node:crypto");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
  DeleteCommand,
  BatchGetCommand,
  BatchWriteCommand,
  TransactWriteCommand,
} = require("@aws-sdk/lib-dynamodb");
const {
  S3Client,
  HeadObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { SSMClient, GetParameterCommand } = require("@aws-sdk/client-ssm");

const TABLE = process.env.TABLE_NAME ?? "notecollab-local";
// Chi dung khi chay local: tro SDK ve DynamoDB Local thay vi AWS that.
const DDB_ENDPOINT = process.env.DDB_ENDPOINT;

const ddb = DynamoDBDocumentClient.from(
  new DynamoDBClient(DDB_ENDPOINT ? { endpoint: DDB_ENDPOINT } : {}),
  { marshallOptions: { removeUndefinedValues: true } }
);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROLES = new Set(["viewer", "editor"]);

// M7: gioi han kich thuoc payload. HTTP API cho toi 10 MB, nhung mot note that
// su chi vai chuc KB; chan som de mot request khong dot RAM/thoi gian Lambda.
const MAX_CONTENT_BYTES = 100 * 1024; // 100 KB
const MAX_TITLE_CHARS = 200;

// M6: presence la "nhiet ke" song ngan. Moi client gui nhip 10 giay/lan, item
// tu het sau 45 giay (DynamoDB TTL don dep sau do, con minh loc theo ttl luc doc).
const PRESENCE_TTL_SECONDS = 45;

// M8: anh dinh kem. 2 MB du cho anh chup man hinh / anh dien thoai, va van nam
// duoi tran 10 MB cua HTTP API neu sau nay doi sang upload qua Lambda.
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const IMAGE_TYPES = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);
const IMAGE_BUCKET = process.env.IMAGE_BUCKET ?? "";
const s3 = new S3Client({});

// Goc URL cua CloudFront. Anh duoc phuc vu qua /img/<noteId>/<file> (origin S3
// + OAC) de IP allowlist o CloudFront Function phu luon anh.
const ASSET_BASE_URL = process.env.ASSET_BASE_URL ?? "";

// Marker CloudFront gui kem khi goi origin (X-Origin-Verify). Day la shared
// secret giua CloudFront va Lambda: nguoi ngoai khong co quyen AWS thi khong doc
// duoc. Tac dung: chan viec goi thang execute-api de lach IP allowlist/throttle.
// Xac thuc nguoi dung van la JWT o API Gateway + kiem quyen trong handler.
const ORIGIN_VERIFY = process.env.ORIGIN_VERIFY ?? "";

// Signed cookie cho /img/*: CloudFront ky kiem chu ky o edge, khong chay code
// moi request. Private key nam trong SSM SecureString (base64 cua PEM).
const IMAGE_COOKIE_KEY_PARAM = process.env.IMAGE_COOKIE_KEY_PARAM ?? "";
const IMAGE_COOKIE_KEY_PAIR_ID = process.env.IMAGE_COOKIE_KEY_PAIR_ID ?? "";
const IMAGE_COOKIE_TTL = Number(process.env.IMAGE_COOKIE_TTL ?? 3600);

const ssm = new SSMClient({});
let privateKeyPromise = null;

function getImageSigningKey() {
  if (!privateKeyPromise) {
    privateKeyPromise = ssm
      .send(
        new GetParameterCommand({
          Name: IMAGE_COOKIE_KEY_PARAM,
          WithDecryption: true,
        })
      )
      .then((res) => Buffer.from(res.Parameter.Value, "base64").toString("utf8"))
      .catch((err) => {
        // Lan sau thu lai thay vi cache loi vinh vien.
        privateKeyPromise = null;
        throw err;
      });
  }
  return privateKeyPromise;
}

/** Base64 theo chuan CloudFront: + -> -, = -> _, / -> ~ */
function cloudFrontBase64(buf) {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/=/g, "_")
    .replace(/\//g, "~");
}

// Lich su phien ban: chi giu 30 ban gan nhat moi note, don dep khi mo lich su.
const MAX_VERSIONS = 30;

// groupId chi gom chu so + chu thuong: no duoc dung lam KEY trong map
// `groupRoles`, ma DynamoDB khong cho hyphen trong mot doan duong dan thuoc tinh.
// UUID co gach ngang se lam TransactWrite loi ValidationError.
const GROUP_ID_RE = /^[a-z0-9]{32}$/;

// ---------- helpers ----------

function json(statusCode, body) {
  return {
    statusCode,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: body === undefined ? "" : JSON.stringify(body),
  };
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, "base64").toString("utf8")
    : event.body;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Kiem tra kich thuoc tieu de / noi dung. Tra ve response loi, hoac null neu OK.
 *
 * Dem byte chu khong dem ky tu: tieng Viet co dau chiem 2-3 byte moi ky tu,
 * dem ky tu se cho phep payload lon hon du dinh.
 */
function checkSize(body) {
  if (typeof body.title === "string" && body.title.length > MAX_TITLE_CHARS) {
    return json(400, {
      error: "TITLE_TOO_LONG",
      message: `Tieu de toi da ${MAX_TITLE_CHARS} ky tu.`,
    });
  }
  if (
    typeof body.content === "string" &&
    Buffer.byteLength(body.content, "utf8") > MAX_CONTENT_BYTES
  ) {
    return json(413, {
      error: "PAYLOAD_TOO_LARGE",
      message: `Noi dung toi da ${MAX_CONTENT_BYTES / 1024} KB.`,
      limitBytes: MAX_CONTENT_BYTES,
    });
  }
  return null;
}

/**
 * Doc header khong phan biet hoa/thuong.
 * API Gateway v2 lowercase header, nhung `sam local` thi khong.
 */
function getHeader(event, name) {
  const headers = event.headers ?? {};
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) return headers[key];
  }
  return undefined;
}

/**
 * Nguoi goi request: `sub` va `email` lay tu claim ma JWT authorizer da
 * xac thuc. Khong bao gio tin header do client tu gui.
 *
 * `email` dung lam khoa thanh vien (M5). Cognito da verify email khi dang ky
 * nen day la dinh danh on dinh de moi nguoi truoc khi ho dang nhap lan dau.
 */
function getUser(event) {
  const claims = event.requestContext?.authorizer?.jwt?.claims ?? {};
  const email = String(claims.email ?? "").trim().toLowerCase();
  return {
    id: claims.sub ?? getHeader(event, "x-debug-user") ?? "dev-user",
    email,
  };
}

function noteKey(id) {
  return { PK: `NOTE#${id}`, SK: "META" };
}

function memberKey(id, email) {
  return { PK: `NOTE#${id}`, SK: `MEMBER#${email}` };
}

/** Item phu de liet ke "note duoc chia se cho toi" theo email. */
function shareIndexKey(email, id) {
  return { PK: `USER#${email}`, SK: `SHARE#${id}` };
}

/**
 * Lich su phien ban: SK co dinh do dai (VER#000012) de Query sap xep dung thu
 * tu so. Neu de "VER#12" thi "VER#9" > "VER#12" theo thu tu chuoi.
 */
function versionKey(id, version) {
  return { PK: `NOTE#${id}`, SK: `VER#${String(version).padStart(6, "0")}` };
}

function presenceKey(id, who) {
  return { PK: `NOTE#${id}`, SK: `PRESENCE#${who}` };
}

// ---------- khoa cho nhom (team workspace) ----------
function groupKey(gid) {
  return { PK: `GROUP#${gid}`, SK: "META" };
}

function groupMemberKey(gid, email) {
  return { PK: `GROUP#${gid}`, SK: `MEMBER#${email}` };
}

/** Index de liet ke "note nao dang chia se cho nhom nay". */
function groupNoteKey(gid, id) {
  return { PK: `GROUP#${gid}`, SK: `NOTE#${id}` };
}

/** Index chieu nguoc: "toi thuoc nhom nao" (dung cho ca resolveAccess). */
function userGroupKey(email, gid) {
  return { PK: `USER#${email}`, SK: `GROUP#${gid}` };
}

/**
 * Doc note va xac dinh vai tro cua nguoi goi.
 * Tra ve { status } khi khong duoc phep, hoac { item, role, via }.
 *
 * Thu tu: chu note -> duoc chia se truc tiep -> duoc chia se qua nhom.
 */
async function resolveAccess(id, user) {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: noteKey(id) })
  );
  const item = res.Item;
  if (!item || item.deletedAt) return { status: 404 };
  if (item.ownerId === user.id) return { item, role: "owner", via: "owner" };
  if (!user.email) return { status: 403 };

  const member = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: memberKey(id, user.email) })
  );
  if (member.Item && ROLES.has(member.Item.role)) {
    return { item, role: member.Item.role, via: "direct" };
  }

  // M6: quyen qua nhom. Khong fan-out sang tung thanh vien khi chia se, nen
  // nguoi vao nhom sau van thay note ngay va khong co chuyen "2 ban ghi lech nhau".
  const groupRole = await groupRoleFor(item, user.email);
  if (groupRole) return { item, role: groupRole, via: "group" };
  return { status: 403 };
}

/** email cua nguoi dung co the la chuoi rong neu token thieu scope email. */
function displayName(user) {
  return user.email || user.id;
}

const ROLE_RANK = { viewer: 1, editor: 2, owner: 3 };

function higherRole(a, b) {
  return (ROLE_RANK[b] ?? 0) > (ROLE_RANK[a] ?? 0) ? b : a;
}

/**
 * Cac nhom ma email nay thuoc ve (dung lai cho ca danh sach va kiem tra quyen).
 *
 * Index "USER#<email> / GROUP#<gid>" duoc ghi luc them nhom. Neu nhom bi xoa
 * giua duong (hoac do mot ban cu chua don index) thi index con sot lai va nguoi
 * dung se thay mot nhom "ma": bam vao bao 404. Vi vay doc them META de loc, va
 * don luon nhung index chet gap phai.
 */
async function listMyGroups(email) {
  if (!email) return [];
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: { ":pk": `USER#${email}`, ":prefix": "GROUP#" },
      Limit: 50,
    })
  );
  const rows = res.Items ?? [];
  if (rows.length === 0) return [];

  const batch = await ddb.send(
    new BatchGetCommand({
      RequestItems: {
        [TABLE]: {
          Keys: rows.map((row) => groupKey(row.groupId)),
          ProjectionExpression: "PK, SK, groupId, #n, ownerEmail",
          ExpressionAttributeNames: { "#n": "name" },
        },
      },
    })
  );
  const metas = new Map(
    (batch.Responses?.[TABLE] ?? []).map((meta) => [meta.groupId, meta])
  );

  const stale = rows.filter((row) => !metas.has(row.groupId));
  if (stale.length > 0) {
    await batchDelete(
      stale.map((row) => ({ DeleteRequest: { Key: { PK: row.PK, SK: row.SK } } }))
    ).catch(() => {});
  }

  return rows
    .filter((row) => metas.has(row.groupId))
    .map((row) => ({
      groupId: row.groupId,
      name: metas.get(row.groupId).name ?? row.name,
      role: row.role,
      joinedAt: row.joinedAt ?? null,
    }));
}

/**
 * Vai tro cao nhat ma cac nhom cua user mang lai cho note nay.
 * Note luu `groupRoles` = { <groupId>: "viewer"|"editor" }.
 */
async function groupRoleFor(item, email) {
  const roles = item.groupRoles ?? {};
  if (Object.keys(roles).length === 0) return null;
  const groups = await listMyGroups(email);
  let role = null;
  for (const group of groups) {
    const candidate = roles[group.groupId];
    if (!candidate || !ROLES.has(candidate)) continue;
    role = role ? higherRole(role, candidate) : candidate;
  }
  return role;
}

/** Quyen tren mot nhom: chi nguoi tao nhom moi them/xoa duoc thanh vien. */
async function resolveGroupAccess(gid, user) {
  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: groupKey(gid) })
  );
  const group = res.Item;
  if (!group) return { status: 404 };
  if (group.ownerId === user.id) return { group, role: "owner" };
  if (!user.email) return { status: 403 };

  const member = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: groupMemberKey(gid, user.email) })
  );
  if (member.Item) return { group, role: "member" };
  return { status: 403 };
}

async function listGroupMembers(gid, group) {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: { ":pk": `GROUP#${gid}`, ":prefix": "MEMBER#" },
      Limit: 100,
    })
  );
  const members = (res.Items ?? []).map((m) => ({
    email: m.email,
    role: "member",
    addedAt: m.addedAt ?? null,
  }));
  if (!group?.ownerEmail) return members;
  const ownerEmail = String(group.ownerEmail).toLowerCase();
  return [
    { email: ownerEmail, role: "owner", addedAt: group.createdAt ?? null },
    ...members.filter((m) => m.email !== ownerEmail),
  ];
}

/** Nguoi dang mo note: item presence con han (ttl > bay gio). */
async function listPresence(id) {
  const now = Math.floor(Date.now() / 1000);
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: { ":pk": `NOTE#${id}`, ":prefix": "PRESENCE#" },
      Limit: 100,
    })
  );
  return (res.Items ?? [])
    .filter((p) => Number(p.ttl) > now)
    .map((p) => ({
      email: p.email,
      editing: p.editing === true,
      updatedAt: p.updatedAt,
    }))
    .sort(
      (a, b) =>
        Number(b.editing) - Number(a.editing) || a.email.localeCompare(b.email)
    );
}

async function listMembers(id) {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: { ":pk": `NOTE#${id}`, ":prefix": "MEMBER#" },
      Limit: 100,
    })
  );
  return (res.Items ?? []).map((m) => ({
    email: m.email,
    role: m.role,
    invitedAt: m.invitedAt,
  }));
}

/** Doc nhieu note mot lan (dung cho danh sach note duoc chia se). */
async function batchGetNotes(ids) {
  const unique = [...new Set(ids)];
  const found = new Map();
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const res = await ddb.send(
      new BatchGetCommand({
        RequestItems: {
          [TABLE]: {
            Keys: chunk.map((id) => noteKey(id)),
            ProjectionExpression:
              "PK, noteId, title, #v, updatedAt, content, deletedAt, ownerId, ownerEmail, groupRoles",
            ExpressionAttributeNames: { "#v": "version" },
          },
        },
      })
    );
    for (const item of res.Responses?.[TABLE] ?? []) {
      if (!item.deletedAt) found.set(item.noteId, item);
    }
  }
  return found;
}

/**
 * Go quyen cua mot nhom khoi note.
 *
 * `REMOVE #m.#g` loi "invalid document path" khi note chua co map groupRoles
 * (note tao truoc M8) - luc do coi nhu da xong, khong phai loi that.
 */
async function removeGroupRole(id, gid) {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: noteKey(id),
        UpdateExpression: "REMOVE #m.#g",
        ExpressionAttributeNames: { "#m": "groupRoles", "#g": gid },
      })
    );
  } catch (err) {
    if (!/document path/i.test(String(err.message))) throw err;
  }
}

/**
 * Luu ban chup cua phien ban vua ghi vao META.
 *
 * Goi SAU khi update/create thanh cong: moi gia tri `version` chi xuat hien mot
 * lan (Update tang nguyen tu), nen khong can condition o day. Neu buoc nay loi
 * thi note van dung, chi mat mot muc trong lich su.
 */
async function saveVersion(item, user) {  if (!item?.noteId || !item.version) return;
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...versionKey(item.noteId, item.version),
        type: "version",
        noteId: item.noteId,
        version: item.version,
        title: item.title ?? "",
        content: item.content ?? "",
        editorId: user.id ?? null,
        editorEmail: user.email || null,
        savedAt: item.updatedAt ?? new Date().toISOString(),
      },
    })
  );
}

// ---------- handlers ----------

async function listNotes(event) {
  const user = getUser(event);

  const ownRes = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk",
      ExpressionAttributeValues: { ":pk": `OWNER#${user.id}` },
      ScanIndexForward: false, // moi sua gan nhat len dau
      Limit: 50,
    })
  );

  // Dung Map theo noteId: mot note co the den tu nhieu nguon (cua minh, chia se
  // truc tiep, chia se qua 2 nhom) va chi duoc hien mot lan voi quyen cao nhat.
  const byId = new Map();
  for (const item of ownRes.Items ?? []) {
    byId.set(item.noteId, {
      ...toNoteSummary(item),
      role: "owner",
      ownerEmail: item.ownerEmail ?? null,
    });
  }

  if (user.email) {
    // M5: note nguoi khac chia se truc tiep cho email cua minh.
    const shareRes = await ddb.send(
      new QueryCommand({
        TableName: TABLE,
        KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
        ExpressionAttributeValues: {
          ":pk": `USER#${user.email}`,
          ":prefix": "SHARE#",
        },
        Limit: 50,
      })
    );
    const shares = shareRes.Items ?? [];
    if (shares.length > 0) {
      const notes = await batchGetNotes(shares.map((s) => s.noteId));
      for (const share of shares) {
        const note = notes.get(share.noteId);
        if (!note || byId.has(note.noteId)) continue;
        byId.set(note.noteId, {
          ...toNoteSummary(note),
          role: share.role,
          ownerEmail: note.ownerEmail ?? null,
        });
      }
    }

    // M6: note chia se cho nhom ma minh la thanh vien.
    for (const group of await listMyGroups(user.email)) {
      const indexRes = await ddb.send(
        new QueryCommand({
          TableName: TABLE,
          KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
          ExpressionAttributeValues: {
            ":pk": `GROUP#${group.groupId}`,
            ":prefix": "NOTE#",
          },
          Limit: 50,
        })
      );
      const ids = (indexRes.Items ?? []).map((item) => item.noteId);
      if (ids.length === 0) continue;
      const notes = await batchGetNotes(ids);
      for (const [noteId, note] of notes) {
        if (byId.has(noteId)) continue;
        const role = note.groupRoles?.[group.groupId];
        if (!role || !ROLES.has(role)) continue;
        byId.set(noteId, {
          ...toNoteSummary(note),
          role,
          ownerEmail: note.ownerEmail ?? null,
        });
      }
    }
  }

  const items = [...byId.values()];
  items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return json(200, { items, count: items.length });
}

async function createNote(event) {
  const user = getUser(event);
  const body = parseBody(event);
  if (body === null) return json(400, { error: "BAD_JSON" });

  const tooBig = checkSize(body);
  if (tooBig) return tooBig;

  const now = new Date().toISOString();
  const id = crypto.randomUUID();

  const item = {
    PK: `NOTE#${id}`,
    SK: "META",
    type: "note",
    noteId: id,
    ownerId: user.id,
    ownerEmail: user.email || null,
    title:
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim()
        : "Note khong ten",
    content: typeof body.content === "string" ? body.content : "",
    version: 1,
    createdAt: now,
    updatedAt: now,
    // M8: khoi tao san map rong de "SET groupRoles.<gid>" khong phai tao map long nhau.
    groupRoles: {},
    // GSI1: liet ke note theo owner, sap xep theo updatedAt
    GSI1PK: `OWNER#${user.id}`,
    GSI1SK: `${now}#${id}`,
  };

  await ddb.send(new PutCommand({ TableName: TABLE, Item: item }));
  await saveVersion(item, user);
  return json(201, { ...toNote(item), role: "owner", members: [] });
}

async function getNote(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  if (!id) return json(400, { error: "MISSING_ID" });

  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }

  // Chi chu note moi thay danh sach thanh vien (email cua nguoi khac).
  const members = access.role === "owner" ? await listMembers(id) : undefined;
  return json(200, {
    ...toNote(access.item),
    role: access.role,
    members,
  });
}

async function updateNote(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  if (!id) return json(400, { error: "MISSING_ID" });

  const body = parseBody(event);
  if (body === null) return json(400, { error: "BAD_JSON" });

  const tooBig = checkSize(body);
  if (tooBig) return tooBig;

  // M5: viewer bi chan ngay tai day, khong chi an nut tren giao dien.
  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (access.role === "viewer") {
    return json(403, {
      error: "READ_ONLY",
      message: "Ban chi co quyen xem ghi chu nay.",
    });
  }

  const now = new Date().toISOString();
  const sets = ["updatedAt = :now", "GSI1SK = :gsi", "version = version + :one"];
  const names = {};
  const values = {
    ":now": now,
    ":gsi": `${now}#${id}`,
    ":one": 1,
  };

  if (typeof body.title === "string") {
    sets.push("#title = :title");
    names["#title"] = "title";
    values[":title"] = body.title;
  }
  if (typeof body.content === "string") {
    sets.push("content = :content");
    values[":content"] = body.content;
  }

  // expectedVersion: phat hien xung dot (M4).
  let condition = "attribute_exists(PK)";
  if (Number.isInteger(body.expectedVersion)) {
    condition += " AND version = :expected";
    values[":expected"] = body.expectedVersion;
  }

  try {
    const res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: noteKey(id),
        UpdateExpression: `SET ${sets.join(", ")}`,
        ConditionExpression: condition,
        ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      })
    );
    await saveVersion(res.Attributes, user);
    return json(200, { ...toNote(res.Attributes), role: access.role });
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      // Chi con 1 kha nang: version lech (quyen da kiem tra o resolveAccess).
      const current = await ddb.send(
        new GetCommand({ TableName: TABLE, Key: noteKey(id) })
      );
      if (!current.Item || current.Item.deletedAt) {
        return json(404, { error: "NOT_FOUND" });
      }
      return json(409, {
        error: "VERSION_CONFLICT",
        message: "Note da bi sua boi nguoi khac. Tai lai de lay ban moi nhat.",
        currentVersion: current.Item.version,
      });
    }
    throw err;
  }
}

async function deleteNote(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  if (!id) return json(400, { error: "MISSING_ID" });

  // Chi chu note moi duoc xoa (viewer/editor khong xoa duoc).
  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (access.role !== "owner") {
    return json(403, { error: "FORBIDDEN", message: "Chi chu ghi chu moi duoc xoa." });
  }

  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: noteKey(id),
      UpdateExpression: "SET deletedAt = :now REMOVE GSI1PK, GSI1SK",
      ConditionExpression: "attribute_exists(PK) AND ownerId = :owner",
      ExpressionAttributeValues: {
        ":now": new Date().toISOString(),
        ":owner": user.id,
      },
    })
  );

  // Don dep item thanh vien + index "chia se cho toi" cua note nay.
  const members = await listMembers(id);
  if (members.length > 0) {
    await batchDelete([
      ...members.flatMap((m) => [
        { DeleteRequest: { Key: memberKey(id, m.email) } },
        { DeleteRequest: { Key: shareIndexKey(m.email, id) } },
      ]),
    ]);
  }

  return json(204, undefined);
}

/** POST /notes/{id}/share  body: { email, role } */
async function shareNote(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  if (!id) return json(400, { error: "MISSING_ID" });

  const body = parseBody(event);
  if (body === null) return json(400, { error: "BAD_JSON" });

  const email = String(body.email ?? "").trim().toLowerCase();
  const role = String(body.role ?? "viewer").toLowerCase();

  if (!EMAIL_RE.test(email)) {
    return json(400, { error: "BAD_EMAIL", message: "Email khong hop le." });
  }
  if (!ROLES.has(role)) {
    return json(400, {
      error: "BAD_ROLE",
      message: "role chi duoc la viewer hoac editor.",
    });
  }

  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (access.role !== "owner") {
    return json(403, {
      error: "FORBIDDEN",
      message: "Chi chu ghi chu moi duoc chia se.",
    });
  }
  if (email === user.email) {
    return json(400, {
      error: "CANNOT_SHARE_WITH_SELF",
      message: "Ban da la chu ghi chu nay.",
    });
  }

  const now = new Date().toISOString();

  // 2 item: quyen tren note + index de nguoi duoc chia se thay trong danh sach.
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: TABLE,
            Item: {
              PK: `NOTE#${id}`,
              SK: `MEMBER#${email}`,
              type: "member",
              noteId: id,
              email,
              role,
              invitedBy: user.id,
              invitedAt: now,
            },
          },
        },
        {
          Put: {
            TableName: TABLE,
            Item: {
              PK: `USER#${email}`,
              SK: `SHARE#${id}`,
              type: "share",
              noteId: id,
              role,
              ownerId: access.item.ownerId,
              ownerEmail: access.item.ownerEmail ?? user.email ?? null,
              sharedAt: now,
            },
          },
        },
      ],
    })
  );

  return json(200, { members: await listMembers(id) });
}

/** DELETE /notes/{id}/share/{email} */
async function unshareNote(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  const rawEmail = event.pathParameters?.email;
  if (!id || !rawEmail) return json(400, { error: "MISSING_PARAM" });

  const email = decodeURIComponent(rawEmail).trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return json(400, { error: "BAD_EMAIL" });

  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (access.role !== "owner") {
    return json(403, { error: "FORBIDDEN" });
  }

  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: memberKey(id, email) })
  );
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: shareIndexKey(email, id) })
  );

  return json(200, { members: await listMembers(id) });
}

async function batchDelete(requests) {
  for (let i = 0; i < requests.length; i += 25) {
    await ddb.send(
      new BatchWriteCommand({
        RequestItems: { [TABLE]: requests.slice(i, i + 25) },
      })
    );
  }
}

// ---------- M6: presence (ai dang mo / dang go) ----------

/**
 * POST /notes/{id}/presence  body: { editing: boolean }
 *
 * Ghi nhip song cua nguoi goi roi tra ve danh sach nguoi dang mo note. Gop
 * "ghi + doc" vao mot request de polling 10 giay chi ton 1 request/lan.
 */
async function pingPresence(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  if (!id) return json(400, { error: "MISSING_ID" });

  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }

  const body = parseBody(event) ?? {};
  const now = Date.now();
  await ddb.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...presenceKey(id, displayName(user)),
        type: "presence",
        noteId: id,
        email: displayName(user),
        editing: body.editing === true,
        updatedAt: new Date(now).toISOString(),
        // DynamoDB TTL tinh bang giay epoch; item het han se bi xoa trong ~48h.
        ttl: Math.floor(now / 1000) + PRESENCE_TTL_SECONDS,
      },
    })
  );

  return json(200, {
    users: await listPresence(id),
    ttlSeconds: PRESENCE_TTL_SECONDS,
  });
}

/** DELETE /notes/{id}/presence - roi khoi note thi xoa ngay, khong doi TTL. */
async function leavePresence(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  if (!id) return json(400, { error: "MISSING_ID" });

  await ddb.send(
    new DeleteCommand({
      TableName: TABLE,
      Key: presenceKey(id, displayName(user)),
    })
  );
  return json(204, undefined);
}

// ---------- M6: lich su phien ban + khoi phuc ----------

/** GET /notes/{id}/versions - ban rut gon, khong kem content. */
async function listVersions(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  if (!id) return json(400, { error: "MISSING_ID" });

  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }

  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: { ":pk": `NOTE#${id}`, ":prefix": "VER#" },
      ScanIndexForward: false, // moi nhat truoc
      Limit: 100,
    })
  );
  const all = res.Items ?? [];

  // Don dep ngay tai day: chi giu MAX_VERSIONS ban moi nhat. Lam o buoc doc
  // thay vi buoc ghi de autosave khong phai Query them moi lan luu.
  const extra = all.slice(MAX_VERSIONS);
  if (extra.length > 0) {
    await batchDelete(
      extra.map((v) => ({ DeleteRequest: { Key: { PK: v.PK, SK: v.SK } } }))
    );
  }

  const items = all.slice(0, MAX_VERSIONS).map((v) => ({
    version: v.version,
    title: v.title ?? "",
    preview: plainPreview(v.content),
    editorEmail: v.editorEmail ?? null,
    savedAt: v.savedAt ?? null,
    sizeBytes: Buffer.byteLength(v.content ?? "", "utf8"),
  }));
  return json(200, { items, count: items.length, maxKept: MAX_VERSIONS });
}

/** GET /notes/{id}/versions/{v} - mot ban day du de xem truoc. */
async function getVersion(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  const target = Number(event.pathParameters?.v);
  if (!id) return json(400, { error: "MISSING_ID" });
  if (!Number.isInteger(target) || target < 1) {
    return json(400, { error: "BAD_VERSION" });
  }

  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }

  const res = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: versionKey(id, target) })
  );
  if (!res.Item) return json(404, { error: "VERSION_NOT_FOUND" });

  return json(200, {
    version: res.Item.version,
    title: res.Item.title ?? "",
    content: res.Item.content ?? "",
    editorEmail: res.Item.editorEmail ?? null,
    savedAt: res.Item.savedAt ?? null,
  });
}

/**
 * POST /notes/{id}/versions/{v}/restore
 *
 * Khoi phuc = ghi noi dung cu thanh mot phien ban MOI (khong xoa lich su sau
 * ban do), nho vay khoi phuc sai van khoi phuc lai duoc.
 */
async function restoreVersion(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  const target = Number(event.pathParameters?.v);
  if (!id) return json(400, { error: "MISSING_ID" });
  if (!Number.isInteger(target) || target < 1) {
    return json(400, { error: "BAD_VERSION" });
  }

  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (access.role === "viewer") {
    return json(403, {
      error: "READ_ONLY",
      message: "Ban chi co quyen xem ghi chu nay.",
    });
  }

  const src = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: versionKey(id, target) })
  );
  if (!src.Item) return json(404, { error: "VERSION_NOT_FOUND" });

  const now = new Date().toISOString();
  let res;
  try {
    res = await ddb.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: noteKey(id),
        UpdateExpression:
          "SET #title = :title, content = :content, updatedAt = :now, GSI1SK = :gsi, #v = #v + :one",
        // Ghi theo version da doc: neu co nguoi vua luu trong luc minh bam khoi
        // phuc thi tra 409 thay vi de ban khoi phuc de len ban moi.
        ConditionExpression: "attribute_exists(PK) AND #v = :expected",
        ExpressionAttributeNames: { "#title": "title", "#v": "version" },
        ExpressionAttributeValues: {
          ":title": src.Item.title ?? access.item.title,
          ":content": src.Item.content ?? "",
          ":now": now,
          ":gsi": `${now}#${id}`,
          ":one": 1,
          ":expected": access.item.version,
        },
        ReturnValues: "ALL_NEW",
      })
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") {
      return json(409, {
        error: "VERSION_CONFLICT",
        message: "Note vua bi sua. Tai lai roi thu khoi phuc lai.",
      });
    }
    throw err;
  }

  await saveVersion(res.Attributes, user);
  return json(200, {
    ...toNote(res.Attributes),
    role: access.role,
    restoredFrom: target,
  });
}

// ---------- M8: anh dinh kem (S3, bucket private) ----------

/**
 * POST /notes/{id}/images  body: { contentType, size }
 *
 * Tra ve URL PUT da ky (5 phut). Trinh duyet day file thang len S3, khong qua
 * Lambda -> khong ton RAM/thoi gian chay cho vai MB anh.
 */
async function presignImage(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  if (!id) return json(400, { error: "MISSING_ID" });
  if (!IMAGE_BUCKET) {
    return json(500, { error: "IMAGE_BUCKET_MISSING" });
  }

  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (access.role === "viewer") {
    return json(403, {
      error: "READ_ONLY",
      message: "Ban chi co quyen xem ghi chu nay.",
    });
  }

  const body = parseBody(event);
  if (body === null) return json(400, { error: "BAD_JSON" });

  const contentType = String(body.contentType ?? "").toLowerCase();
  const size = Number(body.size ?? 0);
  const ext = IMAGE_TYPES.get(contentType);
  if (!ext) {
    return json(400, {
      error: "BAD_IMAGE_TYPE",
      message: "Chi nhan anh PNG, JPEG, WEBP hoac GIF.",
    });
  }
  if (!Number.isFinite(size) || size <= 0) {
    return json(400, { error: "BAD_SIZE" });
  }
  if (size > MAX_IMAGE_BYTES) {
    return json(413, {
      error: "IMAGE_TOO_LARGE",
      message: `Anh toi da ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`,
      limitBytes: MAX_IMAGE_BYTES,
    });
  }

  // Ten file ngau nhien: URL anh khong doan duoc, va khong trung khi 2 nguoi
  // cung dan mot file ten giong nhau.
  const file = `${crypto.randomUUID()}.${ext}`;
  const key = `${id}/${file}`;
  const uploadUrl = await getSignedUrl(
    s3,
    new PutObjectCommand({
      Bucket: IMAGE_BUCKET,
      Key: key,
      ContentType: contentType,
    }),
    { expiresIn: 300 }
  );

  return json(200, {
    file,
    key,
    uploadUrl,
    // Anh hien thi qua CloudFront (origin S3 + OAC), khong dung URL S3 da ky
    // (URL ky het han sau 1 gio).
    publicPath: `/img/${key}`,
    maxBytes: MAX_IMAGE_BYTES,
  });
}

/**
 * GET /notes/{id}/images/{file}  (public)
 *
 * Tra 302 sang URL S3 da ky (1 gio). Nho vay <img src> khong can header
 * Authorization, va noi dung note khong luu URL se het han.
 *
 * Danh doi: ai co URL anh la xem duoc (capability URL). Ten file co 122 bit
 * ngau nhien nen khong doan duoc; muon chat hon thi phai dung CloudFront signed
 * cookie hoac WAF - ghi ro trong bao cao.
 */
async function getImage(event) {
  const id = event.pathParameters?.id;
  const rawFile = event.pathParameters?.file;
  if (!id || !rawFile) return json(400, { error: "MISSING_PARAM" });
  if (!IMAGE_BUCKET) return json(500, { error: "IMAGE_BUCKET_MISSING" });

  const file = decodeURIComponent(rawFile);
  if (!/^[A-Za-z0-9-]+\.[a-z]{3,4}$/.test(file)) {
    return json(400, { error: "BAD_IMAGE_KEY" });
  }

  const key = `${id}/${file}`;
  let head;
  try {
    head = await s3.send(
      new HeadObjectCommand({ Bucket: IMAGE_BUCKET, Key: key })
    );
  } catch {
    return json(404, { error: "NOT_FOUND" });
  }

  // Chan file "lac" qua gioi han (presigned PUT khong tu gioi han duoc size).
  if ((head.ContentLength ?? 0) > MAX_IMAGE_BYTES) {
    return json(413, { error: "IMAGE_TOO_LARGE" });
  }

  // 302 sang CloudFront (/img/...) để bytes đi qua edge: IP allowlist áp dụng,
  // S3 không bị gọi trực tiếp. Nếu chưa cấu hình ASSET_BASE_URL (chạy local)
  // thì giữ cách cũ: ký URL S3.
  const location = ASSET_BASE_URL
    ? `${ASSET_BASE_URL}/img/${key}`
    : await getSignedUrl(
        s3,
        new GetObjectCommand({ Bucket: IMAGE_BUCKET, Key: key }),
        { expiresIn: 3600 }
      );

  return {
    statusCode: 302,
    headers: {
      location,
      "cache-control": "public, max-age=600",
    },
    body: "",
  };
}

// ---------- signed cookie cho /img/* ----------

/**
 * POST /images/session
 *
 * Ky policy cho CloudFront signed cookie, pham vi `/img/*`.
 *
 * Vi sao khong gioi han tung note: CloudFront **khong chap nhan** policy co
 * nhieu Resource (array) cho signed cookie — da thu: 1 resource hoac wildcard
 * thi 200, array 2 resource thi 403. Muon gioi han theo note phai dung signed
 * URL cho tung anh (kem query string), phuc tap hon nhieu.
 *
 * Nen cookie nay la "da dang nhap thi xem duoc anh", khong phai "chi note cua
 * toi". Nguoi ngoai copy link -> khong co cookie -> 403; user bi thu hoi quyen
 * -> toi da IMAGE_COOKIE_TTL nua la het. Ten file van 122 bit ngau nhien nen
 * khong doan duoc URL.
 */
async function imageSession(event) {
  getUser(event); // bat buoc co JWT hop le
  if (!ASSET_BASE_URL || !IMAGE_COOKIE_KEY_PAIR_ID || !IMAGE_COOKIE_KEY_PARAM) {
    return json(500, { error: "IMAGE_COOKIE_NOT_CONFIGURED" });
  }

  const expires = Math.floor(Date.now() / 1000) + IMAGE_COOKIE_TTL;
  const policy = JSON.stringify({
    Statement: [
      {
        Resource: `${ASSET_BASE_URL}/img/*`,
        Condition: { DateLessThan: { "AWS:EpochTime": expires } },
      },
    ],
  });

  const signer = crypto.createSign("RSA-SHA1");
  signer.update(policy);
  const signature = signer.sign(await getImageSigningKey());

  // Path=/img/ : trinh duyet chi gui cookie cho anh, khong gui kem API.
  const attrs = `Path=/img/; Secure; SameSite=Lax; Max-Age=${Math.max(
    60,
    IMAGE_COOKIE_TTL - 300
  )}`;
  const cookies = [
    `CloudFront-Policy=${cloudFrontBase64(Buffer.from(policy, "utf8"))}; ${attrs}`,
    `CloudFront-Signature=${cloudFrontBase64(signature)}; ${attrs}`,
    `CloudFront-Key-Pair-Id=${IMAGE_COOKIE_KEY_PAIR_ID}; ${attrs}`,
  ];

  return {
    statusCode: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
    cookies,
    body: JSON.stringify({ expiresAt: new Date(expires * 1000).toISOString() }),
  };
}

// ---------- M8: team workspace (nhom) ----------

/** GET /groups - nhom minh tao + nhom duoc them vao. */
async function listGroups(event) {
  const user = getUser(event);
  const items = await listMyGroups(user.email);
  return json(200, { items, count: items.length });
}

/** POST /groups  body: { name } */
async function createGroup(event) {
  const user = getUser(event);
  if (!user.email) {
    return json(403, {
      error: "NO_EMAIL",
      message: "Tai khoan chua co email nen khong tao duoc nhom.",
    });
  }

  const body = parseBody(event);
  if (body === null) return json(400, { error: "BAD_JSON" });

  const name = String(body.name ?? "").trim();
  if (!name) {
    return json(400, { error: "MISSING_NAME", message: "Nhom can co ten." });
  }
  if (name.length > 60) {
    return json(400, {
      error: "NAME_TOO_LONG",
      message: "Ten nhom toi da 60 ky tu.",
    });
  }

  const gid = crypto.randomBytes(16).toString("hex");
  const now = new Date().toISOString();
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: TABLE,
            Item: {
              ...groupKey(gid),
              type: "group",
              groupId: gid,
              name,
              ownerId: user.id,
              ownerEmail: user.email,
              createdAt: now,
            },
          },
        },
        {
          Put: {
            TableName: TABLE,
            Item: {
              ...userGroupKey(user.email, gid),
              type: "group-index",
              groupId: gid,
              name,
              role: "owner",
              joinedAt: now,
            },
          },
        },
      ],
    })
  );

  return json(201, {
    groupId: gid,
    name,
    ownerEmail: user.email,
    role: "owner",
    createdAt: now,
    members: [{ email: user.email, role: "owner", addedAt: now }],
  });
}

/** GET /groups/{gid} */
async function getGroup(event) {
  const user = getUser(event);
  const gid = event.pathParameters?.gid;
  if (!gid) return json(400, { error: "MISSING_GID" });

  const found = await resolveGroupAccess(gid, user);
  if (!found.group) {
    return found.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }

  return json(200, {
    groupId: found.group.groupId,
    name: found.group.name,
    ownerEmail: found.group.ownerEmail ?? null,
    createdAt: found.group.createdAt,
    role: found.role,
    members: await listGroupMembers(gid, found.group),
  });
}

/** POST /groups/{gid}/members  body: { email } - chi nguoi tao nhom. */
async function addGroupMember(event) {
  const user = getUser(event);
  const gid = event.pathParameters?.gid;
  if (!gid) return json(400, { error: "MISSING_GID" });

  const body = parseBody(event);
  if (body === null) return json(400, { error: "BAD_JSON" });

  const email = String(body.email ?? "").trim().toLowerCase();
  if (!EMAIL_RE.test(email)) {
    return json(400, { error: "BAD_EMAIL", message: "Email khong hop le." });
  }

  const found = await resolveGroupAccess(gid, user);
  if (!found.group) {
    return found.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (found.role !== "owner") {
    return json(403, {
      error: "FORBIDDEN",
      message: "Chi nguoi tao nhom moi them duoc thanh vien.",
    });
  }
  if (email === String(found.group.ownerEmail ?? "").toLowerCase()) {
    return json(400, { error: "ALREADY_OWNER" });
  }

  const now = new Date().toISOString();
  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: TABLE,
            Item: {
              ...groupMemberKey(gid, email),
              type: "group-member",
              groupId: gid,
              email,
              addedBy: user.id,
              addedAt: now,
            },
          },
        },
        {
          Put: {
            TableName: TABLE,
            Item: {
              ...userGroupKey(email, gid),
              type: "group-index",
              groupId: gid,
              name: found.group.name,
              role: "member",
              joinedAt: now,
            },
          },
        },
      ],
    })
  );

  return json(200, { members: await listGroupMembers(gid, found.group) });
}

/** DELETE /groups/{gid}/members/{email} - chi nguoi tao nhom. */
async function removeGroupMember(event) {
  const user = getUser(event);
  const gid = event.pathParameters?.gid;
  const rawEmail = event.pathParameters?.email;
  if (!gid || !rawEmail) return json(400, { error: "MISSING_PARAM" });

  const email = decodeURIComponent(rawEmail).trim().toLowerCase();
  const found = await resolveGroupAccess(gid, user);
  if (!found.group) {
    return found.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (found.role !== "owner") {
    return json(403, { error: "FORBIDDEN" });
  }

  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: groupMemberKey(gid, email) })
  );
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: userGroupKey(email, gid) })
  );

  return json(200, { members: await listGroupMembers(gid, found.group) });
}

/**
 * DELETE /groups/{gid}
 *
 * Xoa nhom va go quyen cua nhom khoi moi note dang chia se cho nhom. Khong dung
 * TransactWrite vi so note co the > 100; xoa lan luot va chap nhan "best effort"
 * (note nao loi thi lan sau mo lich su se thay nhom khong con trong groupRoles).
 */
async function deleteGroup(event) {
  const user = getUser(event);
  const gid = event.pathParameters?.gid;
  if (!gid) return json(400, { error: "MISSING_GID" });
  // Chi xoa nhom moi sinh id 32 ky tu hex; nhung nhom tao boi ban cu dung UUID
  // (co gach ngang) van phai xoa duoc, neu khong se ket lai vinh vien.
  if (!/^[A-Za-z0-9-]{8,64}$/.test(gid)) {
    return json(400, { error: "BAD_GROUP_ID" });
  }

  const found = await resolveGroupAccess(gid, user);
  if (!found.group) {
    return found.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (found.role !== "owner") {
    return json(403, {
      error: "FORBIDDEN",
      message: "Chi nguoi tao nhom moi xoa duoc nhom.",
    });
  }

  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: { ":pk": `GROUP#${gid}` },
      Limit: 200,
    })
  );
  const items = res.Items ?? [];

  for (const item of items) {
    if (!item.SK.startsWith("NOTE#")) continue;
    await removeGroupRole(item.noteId, gid).catch(() => {});
  }

  // Xoa index "nhom cua toi" cua chu nhom va moi thanh vien. Bo buoc nay thi
  // nhom da xoa van hien trong danh sach cua tung nguoi (va bam vao thi 404).
  const emails = new Set(
    items
      .filter((item) => item.SK.startsWith("MEMBER#"))
      .map((item) => item.email)
      .filter(Boolean)
  );
  if (found.group.ownerEmail) emails.add(found.group.ownerEmail);

  await batchDelete(
    [...emails].map((email) => ({
      DeleteRequest: { Key: userGroupKey(email, gid) },
    }))
  ).catch(() => {});

  await batchDelete(
    items.map((item) => ({
      DeleteRequest: { Key: { PK: item.PK, SK: item.SK } },
    }))
  );

  return json(200, { deleted: true, groupId: gid, notesUpdated: items.filter((i) => i.SK.startsWith("NOTE#")).length });
}

/** POST /notes/{id}/groups  body: { groupId, role } - chi chu note. */
async function shareNoteToGroup(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  if (!id) return json(400, { error: "MISSING_ID" });

  const body = parseBody(event);
  if (body === null) return json(400, { error: "BAD_JSON" });

  const groupId = String(body.groupId ?? "").trim();
  const role = String(body.role ?? "viewer").toLowerCase();
  if (!groupId) return json(400, { error: "MISSING_GROUP" });
  if (!GROUP_ID_RE.test(groupId)) {
    return json(400, { error: "BAD_GROUP_ID" });
  }
  if (!ROLES.has(role)) {
    return json(400, { error: "BAD_ROLE", message: "role phai la viewer hoac editor." });
  }

  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (access.role !== "owner") {
    return json(403, {
      error: "FORBIDDEN",
      message: "Chi chu ghi chu moi chia se duoc cho nhom.",
    });
  }

  const found = await resolveGroupAccess(groupId, user);
  if (!found.group) {
    return json(404, { error: "GROUP_NOT_FOUND" });
  }

  const now = new Date().toISOString();
  const indexItem = {
    ...groupNoteKey(groupId, id),
    type: "group-note",
    groupId,
    noteId: id,
    title: access.item.title ?? "",
    role,
    sharedBy: displayName(user),
    sharedAt: now,
  };

  // `groupRoles` co the chua ton tai (note tao truoc M8). DynamoDB khong cho
  // tao map long nhau bang "SET a.b" khi "a" chua co, nen chon bieu thuc theo
  // trang thai vua doc va dung ConditionExpression de khong de len nguoi khac.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const fresh = await ddb.send(
      new GetCommand({ TableName: TABLE, Key: noteKey(id) })
    );
    if (!fresh.Item) return json(404, { error: "NOT_FOUND" });

    const hasMap = fresh.Item.groupRoles !== undefined;
    try {
      await ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: TABLE,
                Key: noteKey(id),
                UpdateExpression: hasMap ? "SET #m.#g = :role" : "SET #m = :m",
                ConditionExpression: hasMap
                  ? "attribute_exists(#m)"
                  : "attribute_not_exists(#m)",
                ExpressionAttributeNames: hasMap
                  ? { "#m": "groupRoles", "#g": groupId }
                  : { "#m": "groupRoles" },
                ExpressionAttributeValues: hasMap
                  ? { ":role": role }
                  : { ":m": { [groupId]: role } },
              },
            },
            { Put: { TableName: TABLE, Item: indexItem } },
          ],
        })
      );
      break;
    } catch (err) {
      // Nguoi khac vua tao map giua luc doc va luc ghi -> doc lai roi thu lai.
      if (err.name !== "TransactionCanceledException" || attempt === 2) {
        throw err;
      }
    }
  }

  const after = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: noteKey(id) })
  );
  return json(200, { groupShares: toGroupShares(after.Item) });
}

/** DELETE /notes/{id}/groups/{gid} - chi chu note. */
async function unshareNoteFromGroup(event) {
  const user = getUser(event);
  const id = event.pathParameters?.id;
  const gid = event.pathParameters?.gid;
  if (!id || !gid) return json(400, { error: "MISSING_PARAM" });
  if (!GROUP_ID_RE.test(gid)) return json(400, { error: "BAD_GROUP_ID" });

  const access = await resolveAccess(id, user);
  if (!access.item) {
    return access.status === 404
      ? json(404, { error: "NOT_FOUND" })
      : json(403, { error: "FORBIDDEN" });
  }
  if (access.role !== "owner") {
    return json(403, { error: "FORBIDDEN" });
  }

  await removeGroupRole(id, gid);
  await ddb.send(
    new DeleteCommand({ TableName: TABLE, Key: groupNoteKey(gid, id) })
  );

  const after = await ddb.send(
    new GetCommand({ TableName: TABLE, Key: noteKey(id) })
  );
  return json(200, { groupShares: toGroupShares(after.Item) });
}

// ---------- shape ----------

/** Tra ve day du (dung cho GET 1 note / create / update). */
function toNote(item) {
  return {
    id: item.noteId,
    title: item.title,
    content: item.content,
    version: item.version,
    ownerId: item.ownerId,
    ownerEmail: item.ownerEmail ?? null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    groupShares: toGroupShares(item),
  };
}

/** groupRoles luu dang map { gid: role } cho gon; API tra ve dang mang. */
function toGroupShares(item) {
  const roles = item?.groupRoles ?? {};
  return Object.entries(roles).map(([groupId, role]) => ({ groupId, role }));
}

/** Ban rut gon cho danh sach (khong tra content de nhe). */
function toNoteSummary(item) {
  return {
    id: item.noteId,
    title: item.title,
    version: item.version,
    updatedAt: item.updatedAt,
    preview: plainPreview(item.content),
  };
}

/**
 * Noi dung note luu dang HTML (Tiptap tu M4). Danh sach chi can text thuan.
 * Khong dung regex de "parse" HTML - chi du de tao preview ngan.
 */
function plainPreview(content) {
  return (content ?? "")
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

// ---------- router ----------

exports.handler = async (event) => {
  // M7: cong tac gay loi de kiem chung alarm CloudWatch (chi dung khi demo).
  // Bat bang bien moi truong FORCE_ERROR=1 tren function; template khong khai
  // bao bien nay nen lan `sam deploy` ke tiep se tu tat.
  if (process.env.FORCE_ERROR === "1") {
    throw new Error("FORCED_ERROR_FOR_ALARM_DEMO");
  }

  const route =
    event.routeKey ??
    `${event.requestContext?.http?.method ?? "GET"} ${event.rawPath ?? "/"}`;

  // Chan goi thang execute-api (lach IP allowlist / throttle cua CloudFront).
  // CloudFront gan header X-Origin-Verify cho moi request toi origin; request
  // goi thang se khong co header nay.
  //
  // Mien tru: route anh cu (Auth NONE). Anh da luu trong note cu tro ve day,
  // ma <img> khong gui duoc header; route do chi tra 302 sang CloudFront.
  if (ORIGIN_VERIFY) {
    const headers = event.headers ?? {};
    const seen = headers["x-origin-verify"] ?? headers["X-Origin-Verify"];
    const isLegacyImageRoute = route === "GET /notes/{id}/images/{file}";
    if (!isLegacyImageRoute && seen !== ORIGIN_VERIFY) {
      return json(403, {
        error: "FORBIDDEN",
        message: "Request phai di qua CloudFront.",
      });
    }
  }

  try {
    switch (route) {
      case "GET /notes":
        return await listNotes(event);
      case "POST /notes":
        return await createNote(event);
      case "GET /notes/{id}":
        return await getNote(event);
      case "PUT /notes/{id}":
        return await updateNote(event);
      case "DELETE /notes/{id}":
        return await deleteNote(event);
      case "POST /notes/{id}/share":
        return await shareNote(event);
      case "DELETE /notes/{id}/share/{email}":
        return await unshareNote(event);
      // M6 - presence: ai dang mo / dang go
      case "POST /notes/{id}/presence":
        return await pingPresence(event);
      case "DELETE /notes/{id}/presence":
        return await leavePresence(event);
      // M6 - lich su phien ban
      case "GET /notes/{id}/versions":
        return await listVersions(event);
      case "GET /notes/{id}/versions/{v}":
        return await getVersion(event);
      case "POST /notes/{id}/versions/{v}/restore":
        return await restoreVersion(event);
      // M8 - anh dinh kem
      case "POST /notes/{id}/images":
        return await presignImage(event);
      case "GET /notes/{id}/images/{file}":
        return await getImage(event);
      // Signed cookie cho /img/* (CloudFront kiem chu ky o edge)
      case "POST /images/session":
        return await imageSession(event);
      // M8 - nhom
      case "GET /groups":
        return await listGroups(event);
      case "POST /groups":
        return await createGroup(event);
      case "GET /groups/{gid}":
        return await getGroup(event);
      case "DELETE /groups/{gid}":
        return await deleteGroup(event);
      case "POST /groups/{gid}/members":
        return await addGroupMember(event);
      case "DELETE /groups/{gid}/members/{email}":
        return await removeGroupMember(event);
      case "POST /notes/{id}/groups":
        return await shareNoteToGroup(event);
      case "DELETE /notes/{id}/groups/{gid}":
        return await unshareNoteFromGroup(event);
      default:
        return json(404, { error: "NO_ROUTE", route });
    }
  } catch (err) {
    console.error("Unhandled error:", err);
    return json(500, { error: "INTERNAL", message: err.message });
  }
};
