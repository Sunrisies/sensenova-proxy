import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // 项目未使用 next/image 组件, 关闭图片优化以免 standalone 打包 sharp
  images: { unoptimized: true },
};

export default nextConfig;
