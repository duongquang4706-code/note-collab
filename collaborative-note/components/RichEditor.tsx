"use client";

import { useEffect, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import Image from "@tiptap/extension-image";

type Props = {
  /** Doi khi mo note khac (hoac khi nap lai ban moi nhat). */
  docKey: string;
  initialContent: string;
  onChange: (html: string) => void;
  /** Viewer (M5) chi doc duoc: an toolbar, editor khong cho sua. */
  editable?: boolean;
  /**
   * M8: upload anh va tra ve URL hien thi. Khong truyen thi an nut chen anh
   * (vd: dang mo note chi doc).
   */
  onImageUpload?: (file: File) => Promise<string | null>;
};

type ToolButtonProps = {
  label: string;
  title: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
};

function ToolButton({ label, title, active, disabled, onClick }: ToolButtonProps) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={`rounded px-2 py-1 text-xs font-medium transition ${
        active
          ? "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300"
          : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
      } disabled:cursor-not-allowed disabled:opacity-40`}
    >
      {label}
    </button>
  );
}

export default function RichEditor({
  docKey,
  initialContent,
  onChange,
  editable = true,
  onImageUpload,
}: Props) {
  const loadedKey = useRef<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);

  const editor = useEditor({
    // Static export: khong render ngay tren server de tranh lech hydration.
    immediatelyRender: false,
    // Toolbar can cap nhat trang thai active theo tung transaction.
    shouldRerenderOnTransaction: true,
    editable,
    extensions: [
      StarterKit.configure({ heading: { levels: [1, 2, 3] } }),
      Placeholder.configure({ placeholder: "Bắt đầu viết..." }),
      // Anh do nguoi dung tai len di qua API (S3 private), khong nhan base64
      // trong HTML de noi dung note khong phinh to.
      Image.configure({ allowBase64: false }),
    ],
    content: initialContent,
    editorProps: {
      attributes: {
        class:
          "note-editor-content min-h-[320px] px-4 py-3 text-sm leading-7 outline-none",
      },
    },
    onUpdate: ({ editor }) => onChange(editor.getHTML()),
  });

  // Chi nap lai noi dung khi doi note hoac bam "tai ban moi nhat".
  // Khong nap lai sau moi lan autosave, neu khong con tro se nhay ve dau.
  useEffect(() => {
    if (!editor) return;
    if (loadedKey.current === docKey) return;
    loadedKey.current = docKey;
    editor.commands.setContent(initialContent, { emitUpdate: false });
  }, [editor, docKey, initialContent]);

  // Doi quyen (vd: chu note vua ha minh xuong viewer) thi doi luon che do sua.
  useEffect(() => {
    if (editor) editor.setEditable(editable);
  }, [editor, editable]);

  if (!editor) {
    return (
      <div className="m-4 min-h-[320px] animate-pulse rounded-lg bg-zinc-100 dark:bg-zinc-900" />
    );
  }

  const chain = () => editor.chain().focus();

  async function handlePickImage(file: File | undefined) {
    if (!file || !editor || !onImageUpload) return;
    setUploading(true);
    try {
      const src = await onImageUpload(file);
      if (src) {
        editor.chain().focus().setImage({ src, alt: file.name }).run();
      }
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {editable ? (
        <div className="flex flex-wrap items-center gap-1 border-b border-zinc-200 px-3 py-2 dark:border-zinc-800">
        <ToolButton
          label="B"
          title="Đậm (Ctrl+B)"
          active={editor.isActive("bold")}
          onClick={() => chain().toggleBold().run()}
        />
        <ToolButton
          label="I"
          title="Nghiêng (Ctrl+I)"
          active={editor.isActive("italic")}
          onClick={() => chain().toggleItalic().run()}
        />
        <ToolButton
          label="U"
          title="Gạch chân (Ctrl+U)"
          active={editor.isActive("underline")}
          onClick={() => chain().toggleUnderline().run()}
        />
        <ToolButton
          label="S"
          title="Gạch ngang"
          active={editor.isActive("strike")}
          onClick={() => chain().toggleStrike().run()}
        />
        <span className="mx-1 h-4 w-px bg-zinc-200 dark:bg-zinc-700" />
        <ToolButton
          label="H2"
          title="Tiêu đề mục"
          active={editor.isActive("heading", { level: 2 })}
          onClick={() => chain().toggleHeading({ level: 2 }).run()}
        />
        <ToolButton
          label="H3"
          title="Tiêu đề nhỏ"
          active={editor.isActive("heading", { level: 3 })}
          onClick={() => chain().toggleHeading({ level: 3 }).run()}
        />
        <ToolButton
          label="•"
          title="Danh sách"
          active={editor.isActive("bulletList")}
          onClick={() => chain().toggleBulletList().run()}
        />
        <ToolButton
          label="1."
          title="Danh sách đánh số"
          active={editor.isActive("orderedList")}
          onClick={() => chain().toggleOrderedList().run()}
        />
        <ToolButton
          label="❝"
          title="Trích dẫn"
          active={editor.isActive("blockquote")}
          onClick={() => chain().toggleBlockquote().run()}
        />
        <ToolButton
          label="</>"
          title="Khối mã"
          active={editor.isActive("codeBlock")}
          onClick={() => chain().toggleCodeBlock().run()}
        />
        {onImageUpload ? (
          <ToolButton
            label={uploading ? "…" : "🖼"}
            title="Chèn ảnh (PNG/JPEG/WEBP/GIF, tối đa 2 MB)"
            disabled={uploading}
            onClick={() => fileInput.current?.click()}
          />
        ) : null}
        <input
          ref={fileInput}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Xoa value de chon lai cung mot file van kich hoat onChange.
            event.target.value = "";
            void handlePickImage(file);
          }}
        />
        <span className="mx-1 h-4 w-px bg-zinc-200 dark:bg-zinc-700" />
        <ToolButton
          label="↶"
          title="Hoàn tác (Ctrl+Z)"
          disabled={!editor.can().undo()}
          onClick={() => chain().undo().run()}
        />
        <ToolButton
          label="↷"
          title="Làm lại (Ctrl+Shift+Z)"
          disabled={!editor.can().redo()}
          onClick={() => chain().redo().run()}
        />
        </div>
      ) : (
        <div className="border-b border-zinc-200 px-3 py-2 text-xs text-zinc-500 dark:border-zinc-800">
          Chế độ chỉ đọc — bạn không có quyền sửa ghi chú này.
        </div>
      )}

      <EditorContent editor={editor} className="flex min-h-0 flex-1 flex-col" />
    </div>
  );
}
