/* eslint-disable react-hooks/set-state-in-effect -- đọc sessionStorage sau khi mount; static export không có server runtime để đọc lúc render */
"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { getTokens, login } from "@/lib/auth";

const FEATURES = [
  {
    title: "Đăng nhập thật",
    body: "Cognito Hosted UI, authorization code + PKCE. Mỗi người chỉ thấy ghi chú của mình.",
  },
  {
    title: "Không ghi đè",
    body: "Mỗi ghi chú có version. Lưu khi đã có bản mới sẽ nhận 409 thay vì âm thầm ghi đè.",
  },
  {
    title: "Serverless thật",
    body: "API Gateway + Lambda + DynamoDB, tất cả định nghĩa trong SAM. Một lệnh là dựng lại được.",
  },
];

export default function Home() {
  const [checking, setChecking] = useState(true);
  const [signedIn, setSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const tokens = getTokens();
    setSignedIn(Boolean(tokens && tokens.expiresAt > Date.now()));
    setChecking(false);
  }, []);

  async function handleLogin() {
    setBusy(true);
    setError(null);
    try {
      await login();
    } catch {
      setError("Không mở được trang đăng nhập. Kiểm tra kết nối rồi thử lại.");
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b border-zinc-200 dark:border-zinc-800">
        <div className="mx-auto flex w-full max-w-5xl items-center justify-between px-6 py-4">
          <span className="text-lg font-semibold tracking-tight">
            Note<span className="text-blue-600">Collab</span>
          </span>
          <span className="text-xs text-zinc-500">AWS First Cloud Journey</span>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col justify-center px-6 py-16">
        <p className="mb-3 text-sm font-medium uppercase tracking-widest text-blue-600">
          Serverless collaborative notes
        </p>
        <h1 className="max-w-2xl text-4xl font-semibold leading-tight tracking-tight sm:text-5xl">
          Ghi chú nhóm, không ghi đè lên nhau.
        </h1>
        <p className="mt-5 max-w-2xl text-lg leading-8 text-zinc-600 dark:text-zinc-400">
          NoteCollab là một ứng dụng ghi chú nhiều người dùng chạy hoàn toàn trên
          AWS serverless. Đăng nhập bằng Cognito, dữ liệu trong DynamoDB, giao
          diện tĩnh trên S3 + CloudFront.
        </p>

        <div className="mt-8 flex flex-wrap items-center gap-3">
          {checking ? (
            <span className="text-sm text-zinc-500">Đang kiểm tra phiên...</span>
          ) : signedIn ? (
            <Link
              href="/notes/"
              className="rounded-lg bg-blue-600 px-5 py-3 text-sm font-medium text-white transition hover:bg-blue-700"
            >
              Mở ghi chú của tôi
            </Link>
          ) : (
            <button
              type="button"
              onClick={handleLogin}
              disabled={busy}
              className="rounded-lg bg-blue-600 px-5 py-3 text-sm font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {busy ? "Đang chuyển hướng..." : "Đăng nhập bằng Cognito"}
            </button>
          )}
          <span className="text-sm text-zinc-500">
            Tài khoản demo: alice@example.com / TestPass123
          </span>
        </div>

        {error ? (
          <p className="mt-4 max-w-xl rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {error}
          </p>
        ) : null}

        <dl className="mt-16 grid gap-6 sm:grid-cols-3">
          {FEATURES.map((feature) => (
            <div
              key={feature.title}
              className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900"
            >
              <dt className="font-medium">{feature.title}</dt>
              <dd className="mt-2 text-sm leading-6 text-zinc-600 dark:text-zinc-400">
                {feature.body}
              </dd>
            </div>
          ))}
        </dl>
      </main>

      <footer className="border-t border-zinc-200 py-6 text-center text-xs text-zinc-500 dark:border-zinc-800">
        NoteCollab — đồ án thực tập AWS First Cloud Journey
      </footer>
    </div>
  );
}
