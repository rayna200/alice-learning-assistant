import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const agentPort = process.env.AGENT_PORT ?? '8787';
const vitePort = Number(process.env.VITE_PORT ?? 5173);

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: vitePort,
    proxy: {
      '/api': `http://127.0.0.1:${agentPort}`,
    },
  },
});
