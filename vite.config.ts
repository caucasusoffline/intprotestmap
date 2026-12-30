import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => {
  return {
    base: process.env.VITE_BASE_PATH?.trim() || (mode === 'production' ? './' : '/'),
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      rollupOptions: {
        output: {
          entryFileNames: `assets/[name]-[hash].js`,
          chunkFileNames: `assets/[name]-[hash].js`,
          assetFileNames: `assets/[name]-[hash].[ext]`,
          manualChunks(id) {
            const normalized = id.replace(/\\/g, '/');
            if (!normalized.includes('/node_modules/')) return;
            // Match exact package segments to avoid circular vendor <-> react chunks
            if (/\/node_modules\/(react|react-dom|scheduler)\//.test(normalized)) {
              return 'react';
            }
            if (/\/node_modules\/(leaflet|react-leaflet|@react-leaflet)\//.test(normalized)) {
              return 'leaflet';
            }
            if (
              /\/node_modules\/(recharts|d3-[^/]+|@reduxjs|redux|reselect|immer|victory-vendor|react-redux|use-sync-external-store|es-toolkit|tiny-invariant|decimal\.js-light|clsx|eventemitter3|fast-equals)\//.test(
                normalized
              )
            ) {
              return 'recharts';
            }
            return 'vendor';
          },
        },
      },
    },
    server: {
      port: 3000,
      host: "0.0.0.0",
      allowedHosts: true,
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
    preview: {
      port: 3000,
      host: "0.0.0.0",
      allowedHosts: true,
    },
  };
});
