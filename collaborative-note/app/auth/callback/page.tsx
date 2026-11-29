/* eslint-disable react-hooks/set-state-in-effect -- đọc query string và sessionStorage sau khi mount; static export không có server runtime */
"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { completeLogin } from "@/lib/auth";

/**
 * Cognito redirect về đây kèm ?code=...&state=...
 * Đổi code lấy token rồi chuyển sang /notes/.
 *
 * Đọc query bằng window.location thay vì useSearchParams: static export
 * không có server, và cách này không cần Suspense boundary.
 */
export default function AuthCallbackPage() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const state = params.get("state");
    const oauthError = params.get("error");
    const description = params.get("error_description");

    if (oauthError) {
      setError(description ?? oauthError);
      return;
    }
    if (!code || !state) {
      setError("Thiếu mã uỷ quyền trong URL. Hãy đăng nhập lại từ trang chủ.");
      return;
    }

    completeLogin(code, state)
      .then(() => router.replace("/notes/"))
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "Đăng nhập thất bại.");
      });
  }, [router]);

  return (
    <main className="flex min-h-screen items-center justify-center px-6">
      <div className="w-full max-w-md rounded-xl border border-zinc-200 p-8 text-center dark:border-zinc-800">
        {error ? (
          <>
            <h1 className="text-lg font-semibold">Không đăng nhập được</h1>
            <p className="mt-3 text-sm leading-6 text-red-600 dark:text-red-400">
              {error}
            </p>
            <Link
              href="/"
              className="mt-6 inline-block rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
            >
              Về trang chủ
            </Link>
          </>
        ) : (
          <>
            <h1 className="text-lg font-semibold">Đang đăng nhập...</h1>
            <p className="mt-3 text-sm text-zinc-500">
              Đang đổi mã uỷ quyền lấy token từ Cognito.
            </p>
          </>
        )}
      </div>
    </main>
  );
}
