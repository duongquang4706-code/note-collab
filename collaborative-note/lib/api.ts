/**
 * Client gọi API thật (API Gateway HTTP API + JWT authorizer).
 *
 * Mọi request đều kèm `Authorization: Bearer <id_token>`.
 * Token hết hạn → tự động refresh trong lib/auth.ts.
 */

import { clearTokens, getIdToken } from "./auth";
import { config } from "./config";

export type Role = "owner" | "editor" | "viewer";

export type Member = {
  email: string;
  role: "viewer" | "editor";
  invitedAt: string;
};

export type NoteSummary = {
  id: string;
  title: string;
  version: number;
  updatedAt: string;
  preview: string;
  /** "owner" là note của mình, còn lại là note được chia sẻ (M5). */
  role: Role;
  ownerEmail: string | null;
};

export type Note = {
  id: string;
  title: string;
  content: string;
  version: number;
  ownerId: string;
  ownerEmail: string | null;
  createdAt: string;
  updatedAt: string;
  role: Role;
  /** Chỉ có khi mình là chủ note. */
  members?: Member[];
  /** Note đang được chia sẻ cho những nhóm nào (M8). */
  groupShares?: GroupShare[];
};

export type GroupShare = { groupId: string; role: "viewer" | "editor" };

/** Một mục trong lịch sử phiên bản (không kèm content cho nhẹ). */
export type VersionSummary = {
  version: number;
  title: string;
  preview: string;
  editorEmail: string | null;
  savedAt: string | null;
  sizeBytes: number;
};

export type VersionDetail = {
  version: number;
  title: string;
  content: string;
  editorEmail: string | null;
  savedAt: string | null;
};

export type PresenceUser = {
  email: string;
  editing: boolean;
  updatedAt: string;
};

export type GroupRole = "owner" | "member";

export type GroupSummary = {
  groupId: string;
  name: string;
  role: GroupRole;
  joinedAt: string | null;
};

export type GroupMember = {
  email: string;
  role: GroupRole;
  addedAt: string | null;
};

export type Group = {
  groupId: string;
  name: string;
  ownerEmail: string | null;
  createdAt: string;
  role: GroupRole;
  members: GroupMember[];
};

export type UpdateNoteInput = {
  title?: string;
  content?: string;
  /** Nếu gửi kèm, backend trả 409 khi version đã đổi. */
  expectedVersion?: number;
};

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

type RequestOptions = {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
};

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const token = await getIdToken();
  if (!token) {
    throw new ApiError(401, "UNAUTHENTICATED", "Bạn cần đăng nhập.");
  }

  let res: Response;
  try {
    res = await fetch(`${config.apiUrl}${path}`, {
      method: options.method ?? "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
      },
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch {
    throw new ApiError(0, "NETWORK", "Không kết nối được tới API.");
  }

  if (res.status === 401) {
    clearTokens();
    throw new ApiError(401, "UNAUTHENTICATED", "Phiên đăng nhập đã hết hạn.");
  }

  // API Gateway throttle (M7): HTTP API trả 503 "Service Unavailable" khi vượt
  // ngưỡng (REST API mới trả 429), nên xử lý cả hai cho chắc.
  if (res.status === 429) {
    throw new ApiError(
      429,
      "RATE_LIMITED",
      "Bạn thao tác quá nhanh. Đợi vài giây rồi thử lại."
    );
  }
  if (res.status === 503) {
    throw new ApiError(
      503,
      "SERVICE_BUSY",
      "Máy chủ đang bận (có thể do gửi quá nhiều yêu cầu). Đợi vài giây rồi thử lại."
    );
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  let body: unknown = undefined;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  if (!res.ok) {
    const payload = body as { error?: string; message?: string } | undefined;
    throw new ApiError(
      res.status,
      payload?.error ?? `HTTP_${res.status}`,
      payload?.message ?? `Yêu cầu thất bại (HTTP ${res.status}).`
    );
  }

  return body as T;
}

export function listNotes(): Promise<{ items: NoteSummary[]; count: number }> {
  return request("/notes");
}

export function createNote(input: {
  title?: string;
  content?: string;
}): Promise<Note> {
  return request("/notes", { method: "POST", body: input });
}

export function getNote(id: string): Promise<Note> {
  return request(`/notes/${encodeURIComponent(id)}`);
}

export function updateNote(id: string, input: UpdateNoteInput): Promise<Note> {
  return request(`/notes/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: input,
  });
}

export function deleteNote(id: string): Promise<void> {
  return request(`/notes/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Chỉ chủ note gọi được; trả về danh sách thành viên sau khi cập nhật. */
export function shareNote(
  id: string,
  input: { email: string; role: "viewer" | "editor" }
): Promise<{ members: Member[] }> {
  return request(`/notes/${encodeURIComponent(id)}/share`, {
    method: "POST",
    body: input,
  });
}

export function unshareNote(
  id: string,
  email: string
): Promise<{ members: Member[] }> {
  return request(
    `/notes/${encodeURIComponent(id)}/share/${encodeURIComponent(email)}`,
    { method: "DELETE" }
  );
}

// ---------- M6: presence ----------

/** Ghi nhịp "tôi đang mở note" và nhận danh sách người đang mở. */
export function pingPresence(
  id: string,
  input: { editing: boolean }
): Promise<{ users: PresenceUser[]; ttlSeconds: number }> {
  return request(`/notes/${encodeURIComponent(id)}/presence`, {
    method: "POST",
    body: input,
  });
}

export function leavePresence(id: string): Promise<void> {
  return request(`/notes/${encodeURIComponent(id)}/presence`, {
    method: "DELETE",
  });
}

// ---------- M6: lịch sử phiên bản ----------

export function listVersions(
  id: string
): Promise<{ items: VersionSummary[]; count: number; maxKept: number }> {
  return request(`/notes/${encodeURIComponent(id)}/versions`);
}

export function getVersion(id: string, version: number): Promise<VersionDetail> {
  return request(
    `/notes/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`
  );
}

export function restoreVersion(
  id: string,
  version: number
): Promise<Note & { restoredFrom: number }> {
  return request(
    `/notes/${encodeURIComponent(id)}/versions/${encodeURIComponent(
      version
    )}/restore`,
    { method: "POST" }
  );
}

// ---------- M8: ảnh đính kèm ----------

export type ImageUploadTicket = {
  file: string;
  key: string;
  uploadUrl: string;
  /** Ghép với config.apiUrl để có URL hiển thị trong <img src>. */
  publicPath: string;
  maxBytes: number;
};

export function presignImage(
  id: string,
  input: { contentType: string; size: number }
): Promise<ImageUploadTicket> {
  return request(`/notes/${encodeURIComponent(id)}/images`, {
    method: "POST",
    body: input,
  });
}

export type ImageSession = {
  /** Thời điểm policy hết hiệu lực (ISO). Cookie chết trước đó 5 phút. */
  expiresAt: string;
};

/**
 * Xin bộ CloudFront signed cookie cho `/img/*`.
 *
 * Server trả 3 cookie `CloudFront-*` qua `Set-Cookie` (Path=/img/), trình duyệt
 * tự lưu và tự gửi khi tải ảnh — JS không đọc được. Nhờ vậy CloudFront kiểm
 * chữ ký ở edge, không chạy code cho từng request ảnh.
 */
export function mintImageSession(): Promise<ImageSession> {
  return request("/images/session", { method: "POST" });
}

// ---------- M8: nhóm ----------

export function listGroups(): Promise<{
  items: GroupSummary[];
  count: number;
}> {
  return request("/groups");
}

export function createGroup(name: string): Promise<Group> {
  return request("/groups", { method: "POST", body: { name } });
}

export function getGroup(gid: string): Promise<Group> {
  return request(`/groups/${encodeURIComponent(gid)}`);
}

export function deleteGroup(gid: string): Promise<{ deleted: boolean }> {
  return request(`/groups/${encodeURIComponent(gid)}`, { method: "DELETE" });
}

export function addGroupMember(
  gid: string,
  email: string
): Promise<{ members: GroupMember[] }> {
  return request(`/groups/${encodeURIComponent(gid)}/members`, {
    method: "POST",
    body: { email },
  });
}

export function removeGroupMember(
  gid: string,
  email: string
): Promise<{ members: GroupMember[] }> {
  return request(
    `/groups/${encodeURIComponent(gid)}/members/${encodeURIComponent(email)}`,
    { method: "DELETE" }
  );
}

export function shareNoteToGroup(
  id: string,
  input: { groupId: string; role: "viewer" | "editor" }
): Promise<{ groupShares: GroupShare[] }> {
  return request(`/notes/${encodeURIComponent(id)}/groups`, {
    method: "POST",
    body: input,
  });
}

export function unshareNoteFromGroup(
  id: string,
  gid: string
): Promise<{ groupShares: GroupShare[] }> {
  return request(
    `/notes/${encodeURIComponent(id)}/groups/${encodeURIComponent(gid)}`,
    { method: "DELETE" }
  );
}
