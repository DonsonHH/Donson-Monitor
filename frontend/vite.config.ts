import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
    dedupe: ['react', 'react-dom'],
  },
  build: {
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'react',
              test: /node_modules[\\/](?:react|react-dom|scheduler|react-router|react-router-dom|@remix-run)[\\/]/,
              priority: 20,
            },
            {
              name: 'glass-engine',
              test: /liquid-glass[\\/](?:engine|dom-snapshot|glass-surface)\.(?:tsx?|js)$/,
              priority: 15,
            },
            { name: 'ui-sdk', test: /node_modules[\\/]@ui-sdk[\\/]/, priority: 10, minShareCount: 2 },
          ],
        },
      },
    },
  },
})
