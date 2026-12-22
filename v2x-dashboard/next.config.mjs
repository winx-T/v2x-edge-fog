// Tableau de bord V2X : export statique servant par l'API FastAPI (ou nginx).
const isExport = process.env.NEXT_EXPORT === "1";
const nextConfig = {
  reactStrictMode: true,
  ...(isExport ? { output: "export", images: { unoptimized: true }, trailingSlash: true } : {}),
  async rewrites() {
    // mode `next dev` : l'API et le WebSocket sont proxifies vers le backend FastAPI
    return isExport
      ? []
      : [
          { source: "/api/:path*", destination: "http://127.0.0.1:8000/api/:path*" },
          { source: "/ws", destination: "http://127.0.0.1:8000/ws" },
        ];
  },
};
export default nextConfig;
