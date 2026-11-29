import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // M2: xuat ra HTML/CSS/JS tinh, up len S3 + CloudFront.
  output: "export",
  // Moi route thanh <route>/index.html -> S3 phuc vu duoc khong can rewrite.
  trailingSlash: true,
  // Static export khong co server toi uu anh.
  images: { unoptimized: true },
  experimental: {
    // Cho phep Next.js tu xu ly cac ban va bao mat (security patch) sau nay.
    agentUpgrade: "security",
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
