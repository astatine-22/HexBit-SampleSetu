import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const apiProxy = { '/api': 'http://127.0.0.1:8787' };

export default defineConfig(({ mode }) => {
  const courier = mode === 'courier';
  return {
    plugins: [react()],
    root: courier ? 'courier' : undefined,
    build: courier
      ? { outDir: '../dist-courier', emptyOutDir: true }
      : { outDir: 'dist', emptyOutDir: true },
    server: { proxy: apiProxy },
    preview: { proxy: apiProxy },
  };
});
