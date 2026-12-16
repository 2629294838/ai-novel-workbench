import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "react", test: /[\\/]node_modules[\\/](react|react-dom|react-router|scheduler)[\\/]/ },
            { name: "storage", test: /[\\/]node_modules[\\/](dexie|zod)[\\/]/ },
          ],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1", port: Number(process.env.PORT || 5173), strictPort: true,
    proxy: { "/v1": { target: "http://127.0.0.1:" + (process.env.WORKBENCH_SERVICE_PORT || 4317), changeOrigin: false } },
  },
})
