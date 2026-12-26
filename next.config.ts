import type { NextConfig } from "next";
import { withWorkflow } from "workflow/next";

const nextConfig: NextConfig = {
  // Keep type checking enabled using the installed TypeScript 5 compiler API.
  // Next 16.3's subprocess --showConfig returns empty output in this environment.
  experimental: { useTypeScriptCli: false },
  async headers() {
    return ['/openapi.json', '/llms.txt'].map(source => ({
      source,
      headers: [{ key: 'Cache-Control', value: 'public, max-age=300, stale-while-revalidate=3600' }],
    }))
  },
  async redirects() {
    return [
      {
        source: '/:path*',
        has: [{ type: 'host', value: 'www.mahshar.xyz' }],
        destination: 'https://mahshar.xyz/:path*',
        permanent: true,
      },
      {
        source: '/:path*',
        has: [{ type: 'host', value: 'mahshar.vercel.app' }],
        destination: 'https://mahshar.xyz/:path*',
        permanent: true,
      },
    ]
  },
};

export default withWorkflow(nextConfig);
