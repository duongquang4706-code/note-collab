/* eslint-disable react-hooks/set-state-in-effect -- đọc sessionStorage và tải dữ liệu sau khi mount; static export không có server runtime */
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ApiError,
  addGroupMember,
  createGroup,
  createNote,
  deleteGroup,
  deleteNote,
  getGroup,
  getNote,
  getVersion,
  listGroups,
  listNotes,
  listVersions,
  mintImageSession,
  pingPresence,
  leavePresence,
  presignImage,
  removeGroupMember,
  restoreVersion,
  shareNote,
  shareNoteToGroup,
  unshareNote,
  unshareNoteFromGroup,
  updateNote,
  type Group,
  type GroupSummary,
  type Member,
  type Note,
  type NoteSummary,
  type PresenceUser,
  type VersionDetail,
  type VersionSummary,
} from "@/lib/api";
import { decodeClaims, getTokens, logout } from "@/lib/auth";
import { config } from "@/lib/config";
import RichEditor from "@/components/RichEditor";

type Notice =
  | { kind: "ok"; text: string }
  | { kind: "error"; text: string }
  | { kind: "conflict"; text: string };

type SaveStatus = "idle" | "dirty" | "saving" | "saved" | "error" | "conflict";

const AUTOSAVE_DELAY_MS = 800;
/** M6: presence gui nhip 10 giay/lan (backend giu item 45 giay). */
const PRESENCE_POLL_MS = 10000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Bo the HTML de hien preview trong danh sach. */
function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Noi dung cu duoc luu dang plain text (M2/M3). Chuyen sang HTML mot lan
 * de Tiptap doc duoc, sau do luu lai thanh HTML.
 */
function toEditorHtml(raw: string): string {
  const text = raw ?? "";
  if (!text) return "";
  if (/^\s*</.test(text)) return text;
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<p>${escaped.replace(/\n/g, "<br>")}</p>`;
}

function statusLabel(status: SaveStatus): string {
  switch (status) {
    case "dirty":
      return "Chưa lưu";
    case "saving":
      return "Đang lưu...";
    case "saved":
      return "Đã lưu";
    case "error":
      return "Lỗi khi lưu";
    case "conflict":
      return "Xung đột";
    default:
      return "";
  }
}

function statusColor(status: SaveStatus): string {
  switch (status) {
    case "saving":
      return "text-blue-600 dark:text-blue-400";
    case "saved":
      return "text-green-600 dark:text-green-400";
    case "error":
    case "conflict":
      return "text-red-600 dark:text-red-400";
    default:
      return "text-zinc-400";
  }
}

export default function NotesPage() {
  const router = useRouter();

  const [ready, setReady] = useState(false);
  const [email, setEmail] = useState("");
  /** Thời điểm signed cookie ảnh hết hiệu lực (epoch ms); 0 = cần mint lại. */
  const imageCookieUntil = useRef(0);
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const [selected, setSelected] = useState<Note | null>(null);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [docKey, setDocKey] = useState(0);
  const [status, setStatus] = useState<SaveStatus>("idle");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [loadingNote, setLoadingNote] = useState(false);
  const [busy, setBusy] = useState(false);

  // M5 - chia se
  const [shareOpen, setShareOpen] = useState(false);
  const [shareEmail, setShareEmail] = useState("");
  const [shareRole, setShareRole] = useState<"viewer" | "editor">("viewer");
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);

  // M6 - presence: ai dang mo / dang go
  const [presence, setPresence] = useState<PresenceUser[]>([]);

  // M6 - lich su phien ban
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [versions, setVersions] = useState<VersionSummary[]>([]);
  const [versionsBusy, setVersionsBusy] = useState(false);
  const [versionPeek, setVersionPeek] = useState<VersionDetail | null>(null);
  const [versionError, setVersionError] = useState<string | null>(null);

  // M8 - nhom
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [groupName, setGroupName] = useState("");
  const [groupBusy, setGroupBusy] = useState(false);
  const [groupError, setGroupError] = useState<string | null>(null);
  const [activeGroup, setActiveGroup] = useState<Group | null>(null);
  const [groupMemberEmail, setGroupMemberEmail] = useState("");
  const [groupShareId, setGroupShareId] = useState("");
  const [groupShareRole, setGroupShareRole] = useState<"viewer" | "editor">(
    "viewer"
  );

  // Refs de autosave khong doc phai state cu trong closure.
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedId = useRef<string | null>(null);
  const version = useRef(0);
  const latestTitle = useRef("");
  const latestContent = useRef("");
  const dirty = useRef(false);
  const conflict = useRef(false);
  const saving = useRef(false);
  const queued = useRef(false);

  useEffect(() => {
    const tokens = getTokens();
    if (!tokens || tokens.expiresAt <= Date.now()) {
      router.replace("/");
      return;
    }
    const claims = decodeClaims(tokens.idToken);
    setEmail(claims?.email ?? claims?.name ?? "");
    setReady(true);
  }, [router]);

  const refreshList = useCallback(async () => {
    setLoadingList(true);
    setListError(null);
    try {
      const data = await listNotes();
      setNotes(data.items);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setListError(
        err instanceof Error ? err.message : "Không tải được danh sách ghi chú."
      );
    } finally {
      setLoadingList(false);
    }
  }, [router]);

  useEffect(() => {
    if (ready) void refreshList();
  }, [ready, refreshList]);

  const refreshGroups = useCallback(async () => {
    try {
      const data = await listGroups();
      setGroups(data.items);
    } catch {
      // Khong co nhom / mat mang: khong lam hong trang ghi chu.
    }
  }, []);

  /**
   * Xin signed cookie cho /img/* (CloudFront kiem chu ky o edge).
   * Cookie do trình duyệt tự lưu, JS không đọc được. Chỉ mint khi sắp hết hạn
   * để không gọi API mỗi lần mở note.
   */
  const ensureImageCookies = useCallback(async (force = false) => {
    if (!force && Date.now() < imageCookieUntil.current) return;
    try {
      const res = await mintImageSession();
      // Trừ hao 2 phút để ảnh đang tải không rơi đúng lúc cookie hết hạn.
      imageCookieUntil.current = new Date(res.expiresAt).getTime() - 120_000;
    } catch {
      // Không chặn việc mở note; ảnh có thể 403 cho tới lần mint sau.
      imageCookieUntil.current = 0;
    }
  }, []);

  useEffect(() => {
    if (ready) void ensureImageCookies();
  }, [ready, ensureImageCookies]);

  useEffect(() => {
    if (ready) void refreshGroups();
  }, [ready, refreshGroups]);

  /**
   * M6: nhip presence moi 10 giay khi dang mo mot note. Gop "ghi nhip + doc
   * danh sach nguoi dang mo" vao 1 request, va dung lai ngay khi doi note.
   */
  const activeNoteId = selected?.id ?? null;
  useEffect(() => {
    if (!activeNoteId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    setPresence([]);

    const tick = async () => {
      try {
        const res = await pingPresence(activeNoteId, {
          editing: dirty.current && !conflict.current,
        });
        if (!stopped) {
          // Khong hien chinh minh trong danh sach "nguoi khac dang mo".
          setPresence(res.users.filter((u) => u.email !== email));
        }
      } catch {
        // 401 do het phien da duoc xu ly o request khac; 503/network thi bo qua.
      }
      if (!stopped) timer = setTimeout(tick, PRESENCE_POLL_MS);
    };
    void tick();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      void leavePresence(activeNoteId).catch(() => {});
    };
  }, [activeNoteId, email]);

  // Canh bao khi dong tab luc con thay doi chua luu.
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (!dirty.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, []);

  useEffect(() => {
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, []);

  function upsertSummary(note: Note) {
    const summary: NoteSummary = {
      id: note.id,
      title: note.title,
      version: note.version,
      updatedAt: note.updatedAt,
      preview: stripHtml(note.content).slice(0, 120),
      role: note.role,
      ownerEmail: note.ownerEmail,
    };
    setNotes((prev) => {
      const exists = prev.some((item) => item.id === note.id);
      const next = exists
        ? prev.map((item) => (item.id === note.id ? summary : item))
        : [summary, ...prev];
      return [...next].sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt)
      );
    });
  }

  function cancelTimer() {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
  }

  function scheduleSave(delay = AUTOSAVE_DELAY_MS) {
    cancelTimer();
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      void saveNow();
    }, delay);
  }

  async function saveNow(): Promise<boolean> {
    if (!selectedId.current) return true;
    if (conflict.current) return false;
    if (saving.current) {
      queued.current = true;
      return false;
    }

    saving.current = true;
    setStatus("saving");

    try {
      const updated = await updateNote(selectedId.current, {
        title: latestTitle.current,
        content: latestContent.current,
        expectedVersion: version.current,
      });
      version.current = updated.version;
      dirty.current = false;
      setSelected(updated);
      upsertSummary(updated);
      setStatus("saved");
      setNotice(null);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        conflict.current = true;
        setStatus("conflict");
        setNotice({
          kind: "conflict",
          text: "Ghi chú đã bị sửa ở tab hoặc thiết bị khác. Bản của bạn chưa được lưu — hãy tải bản mới nhất rồi sửa lại.",
        });
        return false;
      }
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return false;
      }
      setStatus("error");
      setNotice({
        kind: "error",
        text:
          err instanceof Error
            ? err.message
            : "Không lưu được ghi chú. Sẽ thử lại khi bạn sửa tiếp.",
      });
      return false;
    } finally {
      saving.current = false;
      if (queued.current) {
        queued.current = false;
        if (!conflict.current && dirty.current) scheduleSave(300);
      }
    }
  }

  /** Luu not thay doi cua note dang mo truoc khi chuyen note. */
  async function flushCurrent() {
    cancelTimer();
    if (dirty.current && !conflict.current) await saveNow();
  }

  async function openNote(id: string, force = false) {
    if (!force && id === selectedId.current) return;

    await flushCurrent();
    // Ảnh trong note sắp render; phải có signed cookie trước khi trình duyệt
    // gửi request tới /img/* (nếu không ảnh 403 và không tự thử lại).
    await ensureImageCookies();
    setLoadingNote(true);
    setNotice(null);

    try {
      const note = await getNote(id);
      selectedId.current = note.id;
      version.current = note.version;
      latestTitle.current = note.title;
      latestContent.current = note.content;
      dirty.current = false;
      conflict.current = false;
      setSelected(note);
      setTitle(note.title);
      setContent(note.content);
      setStatus("saved");
      setShareOpen(false);
      setShareEmail("");
      setShareError(null);
      setVersionsOpen(false);
      setVersions([]);
      setVersionPeek(null);
      setVersionError(null);
      setDocKey((key) => key + 1);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Không mở được ghi chú.",
      });
    } finally {
      setLoadingNote(false);
    }
  }

  async function handleCreate() {
    await flushCurrent();
    setBusy(true);
    setNotice(null);

    try {
      const note = await createNote({ title: "Ghi chú mới", content: "" });
      selectedId.current = note.id;
      version.current = note.version;
      latestTitle.current = note.title;
      latestContent.current = note.content;
      dirty.current = false;
      conflict.current = false;
      upsertSummary(note);
      setSelected(note);
      setTitle(note.title);
      setContent(note.content);
      setStatus("saved");
      setShareOpen(false);
      setShareEmail("");
      setShareError(null);
      setVersionsOpen(false);
      setVersions([]);
      setVersionPeek(null);
      setVersionError(null);
      setDocKey((key) => key + 1);
      setNotice({ kind: "ok", text: "Đã tạo ghi chú mới." });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Không tạo được ghi chú.",
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!selected) return;
    if (!window.confirm(`Xoá ghi chú "${selected.title}"?`)) return;

    cancelTimer();
    setBusy(true);
    setNotice(null);

    try {
      await deleteNote(selected.id);
      setNotes((prev) => prev.filter((item) => item.id !== selected.id));
      selectedId.current = null;
      dirty.current = false;
      conflict.current = false;
      setSelected(null);
      setTitle("");
      setContent("");
      setStatus("idle");
      setNotice({ kind: "ok", text: "Đã xoá ghi chú." });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Không xoá được ghi chú.",
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleShare() {
    if (!selected || selected.role !== "owner") return;
    const email = shareEmail.trim();
    if (!email) {
      setShareError("Nhập email người cần chia sẻ.");
      return;
    }

    setShareBusy(true);
    setShareError(null);
    try {
      const res = await shareNote(selected.id, { email, role: shareRole });
      setSelected({ ...selected, members: res.members });
      setShareEmail("");
      setNotice({
        kind: "ok",
        text: `Đã chia sẻ cho ${email} (${
          shareRole === "editor" ? "sửa được" : "chỉ xem"
        }).`,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setShareError(
        err instanceof Error ? err.message : "Không chia sẻ được ghi chú."
      );
    } finally {
      setShareBusy(false);
    }
  }

  async function handleUnshare(memberEmail: string) {
    if (!selected || selected.role !== "owner") return;

    setShareBusy(true);
    setShareError(null);
    try {
      const res = await unshareNote(selected.id, memberEmail);
      setSelected({ ...selected, members: res.members });
      setNotice({ kind: "ok", text: `Đã thu hồi quyền của ${memberEmail}.` });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setShareError(
        err instanceof Error ? err.message : "Không thu hồi được quyền."
      );
    } finally {
      setShareBusy(false);
    }
  }

  async function handleRoleChange(
    memberEmail: string,
    role: "viewer" | "editor"
  ) {
    if (!selected || selected.role !== "owner") return;

    setShareBusy(true);
    setShareError(null);
    try {
      const res = await shareNote(selected.id, { email: memberEmail, role });
      setSelected({ ...selected, members: res.members });
      setNotice({
        kind: "ok",
        text: `Đã đổi quyền của ${memberEmail} thành ${
          role === "editor" ? "sửa được" : "chỉ xem"
        }.`,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setShareError(
        err instanceof Error ? err.message : "Không đổi được quyền."
      );
    } finally {
      setShareBusy(false);
    }
  }

  // ---------- M6: lich su phien ban ----------

  async function loadVersions(id: string) {
    setVersionsBusy(true);
    setVersionError(null);
    try {
      const res = await listVersions(id);
      setVersions(res.items);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setVersionError(
        err instanceof Error ? err.message : "Không tải được lịch sử."
      );
    } finally {
      setVersionsBusy(false);
    }
  }

  async function toggleVersions() {
    if (!selected) return;
    const next = !versionsOpen;
    setVersionsOpen(next);
    setVersionPeek(null);
    setVersionError(null);
    if (next) await loadVersions(selected.id);
  }

  async function peekVersion(target: number) {
    if (!selected) return;
    if (versionPeek?.version === target) {
      setVersionPeek(null);
      return;
    }
    setVersionError(null);
    try {
      setVersionPeek(await getVersion(selected.id, target));
    } catch (err) {
      setVersionError(
        err instanceof Error ? err.message : "Không xem được phiên bản."
      );
    }
  }

  async function handleRestore(target: number) {
    if (!selected) return;
    if (
      !window.confirm(
        `Khôi phục nội dung phiên bản ${target}? Nội dung hiện tại vẫn nằm trong lịch sử, và bản khôi phục sẽ thành một phiên bản mới.`
      )
    ) {
      return;
    }

    setVersionsBusy(true);
    setVersionError(null);
    try {
      const note = await restoreVersion(selected.id, target);
      selectedId.current = note.id;
      version.current = note.version;
      latestTitle.current = note.title;
      latestContent.current = note.content;
      dirty.current = false;
      conflict.current = false;
      setSelected(note);
      setTitle(note.title);
      setContent(note.content);
      setDocKey((key) => key + 1);
      setStatus("saved");
      setVersionPeek(null);
      upsertSummary(note);
      setNotice({
        kind: "ok",
        text: `Đã khôi phục phiên bản ${target} (thành phiên bản ${note.version}).`,
      });
      await loadVersions(note.id);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setVersionError(
        err instanceof Error ? err.message : "Không khôi phục được."
      );
    } finally {
      setVersionsBusy(false);
    }
  }

  // ---------- M8: anh ----------

  async function handleImageUpload(file: File): Promise<string | null> {
    if (!selected) return null;
    if (file.size > MAX_IMAGE_BYTES) {
      setNotice({
        kind: "error",
        text: "Ảnh tối đa 2 MB. Hãy nén hoặc chụp lại ảnh nhỏ hơn.",
      });
      return null;
    }

    try {
      const ticket = await presignImage(selected.id, {
        contentType: file.type,
        size: file.size,
      });
      const res = await fetch(ticket.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": file.type },
        body: file,
      });
      if (!res.ok) {
        throw new Error(`Tải ảnh lên thất bại (HTTP ${res.status}).`);
      }
      // Ghi URL qua CloudFront (/img/<noteId>/<file>), không phải URL S3 đã ký,
      // để ảnh còn xem được sau này và được IP allowlist bảo vệ.
      return `${config.assetBase}/img/${ticket.key}`;
    } catch (err) {
      // fetch() nem TypeError khi khong ket noi duoc toi S3 (proxy/offline) —
      // thong bao goc "Failed to fetch" khong noi duoc gi cho nguoi dung.
      const text =
        err instanceof TypeError
          ? "Không kết nối được tới kho ảnh (S3). Kiểm tra mạng rồi thử lại."
          : err instanceof Error
            ? err.message
            : "Không tải được ảnh.";
      setNotice({ kind: "error", text });
      return null;
    }
  }

  // ---------- M8: nhom ----------

  async function handleCreateGroup() {
    const name = groupName.trim();
    if (!name) {
      setGroupError("Nhập tên nhóm.");
      return;
    }

    setGroupBusy(true);
    setGroupError(null);
    try {
      const group = await createGroup(name);
      setGroupName("");
      await refreshGroups();
      setActiveGroup(group);
      setNotice({ kind: "ok", text: `Đã tạo nhóm "${group.name}".` });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setGroupError(err instanceof Error ? err.message : "Không tạo được nhóm.");
    } finally {
      setGroupBusy(false);
    }
  }

  async function openGroup(gid: string) {
    if (activeGroup?.groupId === gid) {
      setActiveGroup(null);
      return;
    }
    setGroupBusy(true);
    setGroupError(null);
    try {
      setActiveGroup(await getGroup(gid));
    } catch (err) {
      setGroupError(err instanceof Error ? err.message : "Không mở được nhóm.");
    } finally {
      setGroupBusy(false);
    }
  }

  async function handleAddGroupMember() {
    if (!activeGroup) return;
    const memberEmail = groupMemberEmail.trim();
    if (!memberEmail) return;

    setGroupBusy(true);
    setGroupError(null);
    try {
      const res = await addGroupMember(activeGroup.groupId, memberEmail);
      setActiveGroup({ ...activeGroup, members: res.members });
      setGroupMemberEmail("");
      setNotice({ kind: "ok", text: `Đã thêm ${memberEmail} vào nhóm.` });
    } catch (err) {
      setGroupError(
        err instanceof Error ? err.message : "Không thêm được thành viên."
      );
    } finally {
      setGroupBusy(false);
    }
  }

  async function handleRemoveGroupMember(memberEmail: string) {
    if (!activeGroup) return;
    setGroupBusy(true);
    setGroupError(null);
    try {
      const res = await removeGroupMember(activeGroup.groupId, memberEmail);
      setActiveGroup({ ...activeGroup, members: res.members });
      setNotice({ kind: "ok", text: `Đã bỏ ${memberEmail} khỏi nhóm.` });
    } catch (err) {
      setGroupError(
        err instanceof Error ? err.message : "Không bỏ được thành viên."
      );
    } finally {
      setGroupBusy(false);
    }
  }

  async function handleDeleteGroup() {
    if (!activeGroup) return;
    if (
      !window.confirm(
        `Xoá nhóm "${activeGroup.name}"? Ghi chú đang chia sẻ cho nhóm sẽ không còn quyền truy cập qua nhóm.`
      )
    ) {
      return;
    }

    setGroupBusy(true);
    setGroupError(null);
    try {
      await deleteGroup(activeGroup.groupId);
      setActiveGroup(null);
      await refreshGroups();
      // Note dang mo co the vua mat quyen nhom -> tai lai de cap nhat role.
      if (selected) void openNote(selected.id, true);
      setNotice({ kind: "ok", text: "Đã xoá nhóm." });
    } catch (err) {
      setGroupError(err instanceof Error ? err.message : "Không xoá được nhóm.");
    } finally {
      setGroupBusy(false);
    }
  }

  async function handleShareToGroup() {
    if (!selected || !groupShareId) return;
    setShareBusy(true);
    setShareError(null);
    try {
      const res = await shareNoteToGroup(selected.id, {
        groupId: groupShareId,
        role: groupShareRole,
      });
      setSelected({ ...selected, groupShares: res.groupShares });
      setGroupShareId("");
      setNotice({
        kind: "ok",
        text: `Đã chia sẻ ghi chú cho nhóm (${
          groupShareRole === "editor" ? "sửa được" : "chỉ xem"
        }).`,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/");
        return;
      }
      setShareError(
        err instanceof Error ? err.message : "Không chia sẻ được cho nhóm."
      );
    } finally {
      setShareBusy(false);
    }
  }

  async function handleUnshareGroup(gid: string) {
    if (!selected) return;
    setShareBusy(true);
    setShareError(null);
    try {
      const res = await unshareNoteFromGroup(selected.id, gid);
      setSelected({ ...selected, groupShares: res.groupShares });
      setNotice({ kind: "ok", text: "Đã bỏ chia sẻ cho nhóm." });
    } catch (err) {
      setShareError(
        err instanceof Error ? err.message : "Không bỏ được chia sẻ nhóm."
      );
    } finally {
      setShareBusy(false);
    }
  }

  function handleTitleChange(value: string) {
    if (selected?.role === "viewer") return;
    setTitle(value);
    latestTitle.current = value;
    dirty.current = true;
    if (conflict.current) {
      setStatus("conflict");
      return;
    }
    setStatus("dirty");
    scheduleSave();
  }

  function handleContentChange(html: string) {
    if (selected?.role === "viewer") return;
    setContent(html);
    latestContent.current = html;
    dirty.current = true;
    if (conflict.current) {
      setStatus("conflict");
      return;
    }
    setStatus("dirty");
    scheduleSave();
  }

  const visibleNotes = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return notes;
    return notes.filter((item) =>
      `${item.title} ${stripHtml(item.preview)}`.toLowerCase().includes(keyword)
    );
  }, [notes, query]);

  const canSave = status === "dirty" || status === "error";
  const headerHint = loadingNote
    ? "Đang mở ghi chú..."
    : "Chọn một ghi chú bên trái, hoặc tạo ghi chú mới để bắt đầu.";

  if (!ready) {
    return (
      <main className="flex min-h-screen items-center justify-center">
        <p className="text-sm text-zinc-500">Đang kiểm tra phiên đăng nhập...</p>
      </main>
    );
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b border-zinc-200 dark:border-zinc-800">
        <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-4 px-6 py-4">
          <Link href="/" className="text-lg font-semibold tracking-tight">
            Note<span className="text-blue-600">Collab</span>
          </Link>
          <div className="flex items-center gap-4 text-sm">
            <span className="hidden text-zinc-500 sm:inline">{email}</span>
            <button
              type="button"
              onClick={logout}
              className="rounded-md border border-zinc-300 px-3 py-1.5 text-zinc-700 transition hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
            >
              Đăng xuất
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto grid w-full max-w-6xl flex-1 gap-6 px-6 py-6 lg:grid-cols-[320px_1fr]">
        {/* ---------- Danh sách ---------- */}
        <aside className="flex min-h-0 flex-col rounded-xl border border-zinc-200 dark:border-zinc-800">
          <div className="border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">Ghi chú của tôi</h2>
              <button
                type="button"
                onClick={() => void handleCreate()}
                disabled={busy}
                className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-blue-700 disabled:opacity-60"
              >
                + Mới
              </button>
            </div>
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Tìm theo tiêu đề hoặc nội dung..."
              className="mt-3 w-full rounded-md border border-zinc-200 bg-transparent px-3 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-800"
            />
            <button
              type="button"
              onClick={() => setGroupsOpen((open) => !open)}
              className="mt-2 w-full rounded-md border border-zinc-200 px-3 py-1.5 text-xs font-medium text-zinc-600 transition hover:bg-zinc-100 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-900"
            >
              Nhóm của tôi ({groups.length}) {groupsOpen ? "▲" : "▼"}
            </button>
          </div>

          {groupsOpen ? (
            <div className="border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
              <div className="flex gap-2">
                <input
                  value={groupName}
                  onChange={(event) => setGroupName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") void handleCreateGroup();
                  }}
                  placeholder="Tên nhóm mới"
                  className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-transparent px-2 py-1.5 text-xs outline-none focus:border-blue-500 dark:border-zinc-800"
                />
                <button
                  type="button"
                  onClick={() => void handleCreateGroup()}
                  disabled={groupBusy}
                  className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-60"
                >
                  Tạo
                </button>
              </div>
              {groupError ? (
                <p className="mt-2 text-xs text-red-600 dark:text-red-400">
                  {groupError}
                </p>
              ) : null}

              <ul className="mt-2 space-y-1">
                {groups.map((group) => (
                  <li key={group.groupId}>
                    <button
                      type="button"
                      onClick={() => void openGroup(group.groupId)}
                      className={`w-full truncate rounded px-2 py-1 text-left text-xs transition hover:bg-zinc-100 dark:hover:bg-zinc-900 ${
                        activeGroup?.groupId === group.groupId
                          ? "bg-blue-50 dark:bg-blue-950/40"
                          : ""
                      }`}
                    >
                      {group.name}
                      <span className="ml-1 text-[10px] text-zinc-400">
                        {group.role === "owner" ? "chủ nhóm" : "thành viên"}
                      </span>
                    </button>
                  </li>
                ))}
                {groups.length === 0 ? (
                  <li className="px-2 py-1 text-[11px] text-zinc-500">
                    Chưa có nhóm. Tạo nhóm rồi chia sẻ ghi chú cho cả nhóm.
                  </li>
                ) : null}
              </ul>

              {activeGroup ? (
                <div className="mt-3 rounded-lg border border-zinc-200 p-2 dark:border-zinc-800">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-medium">
                      {activeGroup.name}
                    </span>
                    <button
                      type="button"
                      onClick={() => setActiveGroup(null)}
                      className="text-[11px] text-zinc-500 underline"
                    >
                      Đóng
                    </button>
                  </div>
                  <ul className="mt-2 space-y-1">
                    {activeGroup.members.map((member) => (
                      <li
                        key={member.email}
                        className="flex items-center justify-between gap-2 text-[11px]"
                      >
                        <span className="truncate">{member.email}</span>
                        {member.role === "owner" ? (
                          <span className="shrink-0 text-zinc-400">chủ nhóm</span>
                        ) : activeGroup.role === "owner" ? (
                          <button
                            type="button"
                            onClick={() =>
                              void handleRemoveGroupMember(member.email)
                            }
                            disabled={groupBusy}
                            className="shrink-0 text-red-600 underline disabled:opacity-50 dark:text-red-400"
                          >
                            Bỏ
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>

                  {activeGroup.role === "owner" ? (
                    <>
                      <div className="mt-2 flex gap-2">
                        <input
                          value={groupMemberEmail}
                          onChange={(event) =>
                            setGroupMemberEmail(event.target.value)
                          }
                          onKeyDown={(event) => {
                            if (event.key === "Enter") {
                              void handleAddGroupMember();
                            }
                          }}
                          placeholder="thanhvien@example.com"
                          className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-transparent px-2 py-1 text-[11px] outline-none focus:border-blue-500 dark:border-zinc-800"
                        />
                        <button
                          type="button"
                          onClick={() => void handleAddGroupMember()}
                          disabled={groupBusy}
                          className="rounded-md border border-zinc-300 px-2 py-1 text-[11px] font-medium disabled:opacity-60 dark:border-zinc-700"
                        >
                          Thêm
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDeleteGroup()}
                        disabled={groupBusy}
                        className="mt-2 text-[11px] text-red-600 underline disabled:opacity-50 dark:text-red-400"
                      >
                        Xoá nhóm
                      </button>
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="min-h-0 flex-1 overflow-y-auto">
            {loadingList ? (
              <p className="px-4 py-6 text-sm text-zinc-500">Đang tải...</p>
            ) : listError ? (
              <div className="px-4 py-6 text-sm text-red-600 dark:text-red-400">
                <p>{listError}</p>
                <button
                  type="button"
                  onClick={() => void refreshList()}
                  className="mt-2 underline"
                >
                  Thử lại
                </button>
              </div>
            ) : visibleNotes.length === 0 ? (
              <p className="px-4 py-6 text-sm text-zinc-500">
                {notes.length === 0
                  ? "Chưa có ghi chú nào. Bấm + Mới để bắt đầu."
                  : "Không có ghi chú nào khớp từ khoá."}
              </p>
            ) : (
              <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {visibleNotes.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => void openNote(item.id)}
                      className={`w-full px-4 py-3 text-left transition hover:bg-zinc-50 dark:hover:bg-zinc-900 ${
                        selected?.id === item.id
                          ? "bg-blue-50 dark:bg-blue-950/40"
                          : ""
                      }`}
                    >
                      <span className="block truncate text-sm font-medium">
                        {item.title}
                      </span>
                      <span className="mt-1 block truncate text-xs text-zinc-500">
                        {stripHtml(item.preview) || "Chưa có nội dung"}
                      </span>
                      <span className="mt-1 block text-[11px] text-zinc-400">
                        {item.role !== "owner" ? (
                          <span className="mr-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                            {item.role === "viewer" ? "chỉ xem" : "sửa được"}
                          </span>
                        ) : null}
                        v{item.version} · {formatDate(item.updatedAt)}
                      </span>
                      {item.role !== "owner" && item.ownerEmail ? (
                        <span className="mt-1 block truncate text-[11px] text-zinc-400">
                          của {item.ownerEmail}
                        </span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>

        {/* ---------- Editor ---------- */}
        <section className="flex min-h-0 flex-col rounded-xl border border-zinc-200 dark:border-zinc-800">
          {notice ? (
            <div
              className={`m-4 rounded-lg border px-4 py-3 text-sm ${
                notice.kind === "ok"
                  ? "border-green-200 bg-green-50 text-green-800 dark:border-green-900 dark:bg-green-950 dark:text-green-300"
                  : notice.kind === "conflict"
                    ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200"
                    : "border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300"
              }`}
            >
              <p>{notice.text}</p>
              {notice.kind === "conflict" && selected ? (
                <button
                  type="button"
                  onClick={() => void openNote(selected.id, true)}
                  className="mt-2 rounded-md border border-amber-400 px-3 py-1 text-xs font-medium dark:border-amber-700"
                >
                  Tải bản mới nhất (bỏ thay đổi của tôi)
                </button>
              ) : null}
            </div>
          ) : null}

          {!selected ? (
            <div className="flex flex-1 items-center justify-center px-6 py-16 text-center">
              <p className="max-w-sm text-sm leading-6 text-zinc-500">
                {headerHint}
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
                <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-500">
                  <span>Phiên bản {selected.version}</span>
                  <span className="text-zinc-300 dark:text-zinc-700">|</span>
                  {selected.role === "viewer" ? (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                      Chỉ đọc
                    </span>
                  ) : selected.role === "editor" ? (
                    <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[11px] font-medium text-blue-800 dark:bg-blue-950 dark:text-blue-300">
                      Được sửa
                    </span>
                  ) : null}
                  <span className={statusColor(status)}>
                    {statusLabel(status) || "Đã lưu"}
                  </span>
                  <span className="hidden text-zinc-400 sm:inline">
                    sửa lần cuối {formatDate(selected.updatedAt)}
                  </span>
                  {presence.length > 0 ? (
                    <span className="flex flex-wrap items-center gap-1">
                      <span className="text-zinc-400">đang mở:</span>
                      {presence.slice(0, 3).map((user) => (
                        <span
                          key={user.email}
                          title={`${user.email} ${
                            user.editing ? "đang gõ" : "đang mở"
                          }`}
                          className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                            user.editing
                              ? "bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300"
                              : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                          }`}
                        >
                          {user.email.split("@")[0]}
                          {user.editing ? " ✎" : ""}
                        </span>
                      ))}
                      {presence.length > 3 ? (
                        <span className="text-[11px] text-zinc-400">
                          +{presence.length - 3}
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void toggleVersions()}
                    className={`rounded-md border px-3 py-1.5 text-xs font-medium transition ${
                      versionsOpen
                        ? "border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-300"
                        : "border-zinc-300 text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    }`}
                  >
                    Lịch sử
                  </button>
                  {selected.role === "owner" ? (
                    <button
                      type="button"
                      onClick={() => setShareOpen((open) => !open)}
                      className="rounded-md border border-zinc-300 px-3 py-1.5 text-xs font-medium text-zinc-700 transition hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    >
                      Chia sẻ
                      {selected.members && selected.members.length > 0
                        ? ` (${selected.members.length})`
                        : ""}
                    </button>
                  ) : null}
                  {selected.role === "owner" ? (
                    <button
                      type="button"
                      onClick={() => void handleDelete()}
                      disabled={busy || status === "saving"}
                      className="rounded-md border border-red-300 px-3 py-1.5 text-xs font-medium text-red-600 transition hover:bg-red-50 disabled:opacity-60 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950"
                    >
                      Xoá
                    </button>
                  ) : null}
                  {selected.role !== "viewer" ? (
                    <button
                      type="button"
                      onClick={() => void saveNow()}
                      disabled={!canSave}
                      className="rounded-md bg-blue-600 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {status === "saving" ? "Đang lưu..." : "Lưu ngay"}
                    </button>
                  ) : null}
                </div>
              </div>

              {versionsOpen ? (
                <div className="mx-4 mt-4 rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-zinc-600 dark:text-zinc-300">
                      Lịch sử phiên bản (giữ 30 bản gần nhất)
                    </h3>
                    <button
                      type="button"
                      onClick={() => void loadVersions(selected.id)}
                      disabled={versionsBusy}
                      className="text-xs text-zinc-500 underline disabled:opacity-50"
                    >
                      Tải lại
                    </button>
                  </div>

                  {versionError ? (
                    <p className="mt-2 text-xs text-red-600 dark:text-red-400">
                      {versionError}
                    </p>
                  ) : null}

                  {versionsBusy && versions.length === 0 ? (
                    <p className="mt-2 text-xs text-zinc-500">Đang tải...</p>
                  ) : null}

                  <ul className="mt-3 max-h-72 divide-y divide-zinc-100 overflow-y-auto dark:divide-zinc-800">
                    {versions.map((item) => (
                      <li key={item.version} className="py-2">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <span className="font-medium">v{item.version}</span>{" "}
                            <span className="text-zinc-500">
                              {item.title || "(không tiêu đề)"}
                            </span>
                            <span className="ml-2 block text-[11px] text-zinc-400 sm:inline">
                              {item.editorEmail ? `${item.editorEmail} · ` : ""}
                              {item.savedAt ? formatDate(item.savedAt) : ""} ·{" "}
                              {Math.max(1, Math.round(item.sizeBytes / 1024))} KB
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <button
                              type="button"
                              onClick={() => void peekVersion(item.version)}
                              className="text-zinc-500 underline dark:text-zinc-400"
                            >
                              {versionPeek?.version === item.version
                                ? "Ẩn"
                                : "Xem"}
                            </button>
                            {selected.role !== "viewer" ? (
                              <button
                                type="button"
                                onClick={() => void handleRestore(item.version)}
                                disabled={versionsBusy}
                                className="text-blue-600 underline disabled:opacity-50 dark:text-blue-400"
                              >
                                Khôi phục
                              </button>
                            ) : null}
                          </div>
                        </div>
                        {versionPeek?.version === item.version ? (
                          <div className="mt-2 max-h-40 overflow-y-auto rounded border border-zinc-200 bg-zinc-50 p-2 dark:border-zinc-800 dark:bg-zinc-900">
                            <p className="whitespace-pre-wrap text-[11px] leading-5 text-zinc-600 dark:text-zinc-300">
                              {stripHtml(versionPeek.content) || "(trống)"}
                            </p>
                          </div>
                        ) : null}
                      </li>
                    ))}
                    {!versionsBusy && versions.length === 0 ? (
                      <li className="py-2 text-xs text-zinc-500">
                        Chưa có bản nào được lưu.
                      </li>
                    ) : null}
                  </ul>
                </div>
              ) : null}

              {selected.role === "owner" && shareOpen ? (
                <div className="mx-4 mt-4 rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
                  <div className="flex flex-wrap items-end gap-3">
                    <label className="min-w-[220px] flex-1 text-xs text-zinc-500">
                      Email người được chia sẻ
                      <input
                        value={shareEmail}
                        onChange={(event) => setShareEmail(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") void handleShare();
                        }}
                        placeholder="bob@example.com"
                        className="mt-1 w-full rounded-md border border-zinc-200 bg-transparent px-3 py-1.5 text-sm text-zinc-900 outline-none focus:border-blue-500 dark:border-zinc-800 dark:text-zinc-100"
                      />
                    </label>
                    <label className="text-xs text-zinc-500">
                      Quyền
                      <select
                        value={shareRole}
                        onChange={(event) =>
                          setShareRole(
                            event.target.value === "editor" ? "editor" : "viewer"
                          )
                        }
                        className="mt-1 block rounded-md border border-zinc-200 bg-transparent px-3 py-1.5 text-sm text-zinc-900 dark:border-zinc-800 dark:text-zinc-100"
                      >
                        <option value="viewer">Chỉ xem</option>
                        <option value="editor">Sửa được</option>
                      </select>
                    </label>
                    <button
                      type="button"
                      onClick={() => void handleShare()}
                      disabled={shareBusy}
                      className="rounded-md bg-blue-600 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-blue-700 disabled:opacity-60"
                    >
                      Thêm
                    </button>
                  </div>

                  {shareError ? (
                    <p className="mt-2 text-xs text-red-600 dark:text-red-400">
                      {shareError}
                    </p>
                  ) : null}

                  {selected.members && selected.members.length > 0 ? (
                    <ul className="mt-3 divide-y divide-zinc-100 dark:divide-zinc-800">
                      {selected.members.map((member: Member) => (
                        <li
                          key={member.email}
                          className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
                        >
                          <span className="truncate">{member.email}</span>
                          <div className="flex items-center gap-2">
                            <select
                              value={member.role}
                              onChange={(event) =>
                                void handleRoleChange(
                                  member.email,
                                  event.target.value === "editor"
                                    ? "editor"
                                    : "viewer"
                                )
                              }
                              disabled={shareBusy}
                              className="rounded-md border border-zinc-200 bg-transparent px-2 py-1 text-xs text-zinc-900 dark:border-zinc-800 dark:text-zinc-100"
                            >
                              <option value="viewer">Chỉ xem</option>
                              <option value="editor">Sửa được</option>
                            </select>
                            <button
                              type="button"
                              onClick={() => void handleUnshare(member.email)}
                              disabled={shareBusy}
                              className="text-xs text-red-600 underline disabled:opacity-60 dark:text-red-400"
                            >
                              Thu hồi
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-3 text-xs text-zinc-500">
                      Chưa chia sẻ cho ai. Người được chia sẻ cần đăng nhập bằng
                      đúng email đó.
                    </p>
                  )}

                  <div className="mt-4 border-t border-zinc-200 pt-3 dark:border-zinc-800">
                    <p className="text-xs font-medium text-zinc-600 dark:text-zinc-300">
                      Chia sẻ cho cả nhóm
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <select
                        value={groupShareId}
                        onChange={(event) => setGroupShareId(event.target.value)}
                        className="min-w-0 flex-1 rounded-md border border-zinc-200 bg-transparent px-2 py-1.5 text-xs text-zinc-900 dark:border-zinc-800 dark:text-zinc-100"
                      >
                        <option value="">— chọn nhóm —</option>
                        {groups.map((group) => (
                          <option key={group.groupId} value={group.groupId}>
                            {group.name}
                          </option>
                        ))}
                      </select>
                      <select
                        value={groupShareRole}
                        onChange={(event) =>
                          setGroupShareRole(
                            event.target.value === "editor" ? "editor" : "viewer"
                          )
                        }
                        className="rounded-md border border-zinc-200 bg-transparent px-2 py-1.5 text-xs text-zinc-900 dark:border-zinc-800 dark:text-zinc-100"
                      >
                        <option value="viewer">Chỉ xem</option>
                        <option value="editor">Sửa được</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => void handleShareToGroup()}
                        disabled={!groupShareId || shareBusy}
                        className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-blue-700 disabled:opacity-60"
                      >
                        Chia sẻ
                      </button>
                    </div>
                    {groups.length === 0 ? (
                      <p className="mt-2 text-[11px] text-zinc-500">
                        Bạn chưa có nhóm. Mở &quot;Nhóm của tôi&quot; ở cột trái
                        để tạo nhóm trước.
                      </p>
                    ) : null}

                    {selected.groupShares && selected.groupShares.length > 0 ? (
                      <ul className="mt-2 space-y-1">
                        {selected.groupShares.map((share) => (
                          <li
                            key={share.groupId}
                            className="flex items-center justify-between gap-2 text-xs"
                          >
                            <span className="truncate">
                              {groups.find((g) => g.groupId === share.groupId)
                                ?.name ?? "nhóm khác"}
                              <span className="ml-1 text-[11px] text-zinc-400">
                                ({share.role === "editor"
                                  ? "sửa được"
                                  : "chỉ xem"})
                              </span>
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleUnshareGroup(share.groupId)}
                              disabled={shareBusy}
                              className="shrink-0 text-red-600 underline disabled:opacity-60 dark:text-red-400"
                            >
                              Bỏ
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <input
                value={title}
                onChange={(event) => handleTitleChange(event.target.value)}
                disabled={selected.role === "viewer"}
                placeholder="Tiêu đề ghi chú"
                className="mx-4 mt-4 rounded-lg border border-zinc-200 bg-transparent px-4 py-3 text-lg font-medium outline-none focus:border-blue-500 disabled:text-zinc-500 dark:border-zinc-800"
              />

              <div className="m-4 flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-zinc-200 dark:border-zinc-800">
                <RichEditor
                  docKey={`${selected.id}:${docKey}`}
                  initialContent={toEditorHtml(content)}
                  onChange={handleContentChange}
                  editable={selected.role !== "viewer"}
                  onImageUpload={handleImageUpload}
                />
              </div>

              <p className="px-4 pb-4 text-xs text-zinc-400">
                {selected.role === "viewer"
                  ? "Bạn chỉ có quyền xem ghi chú này. Chủ ghi chú có thể đổi quyền bất cứ lúc nào."
                  : "Tự động lưu sau 0,8 giây khi ngừng gõ. Ảnh chèn vào được tải lên ngay (tối đa 2 MB). Nếu mở cùng ghi chú ở hai tab, tab lưu sau sẽ nhận cảnh báo xung đột thay vì ghi đè — hoặc mở Lịch sử để khôi phục bản cũ."}
              </p>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
