import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  build: { chunkSizeWarningLimit: 900 },
  server: {
    port: 5180,
    strictPort: true,
    // The MCP endpoint and its OAuth routes live on the API server too.
    proxy: Object.fromEntries(
      ['/api', '/mcp', '/.well-known', '/authorize', '/token', '/register', '/revoke'].map((p) => [p, `http://127.0.0.1:${process.env.API_PORT ?? 4848}`]),
    ),
  },
});
