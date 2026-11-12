import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // React + react-query in their own chunk: they change
        // only on a dependency bump, so browsers keep them cached across deploys.
        manualChunks: { vendor: ["react", "react-dom", "@tanstack/react-query"] },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 3010,
    proxy: {
      // Development only (production serves the SPA from the API itself). The
      // string shorthand implies changeOrigin: true, which rewrites Host to :4010
      // while the browser's Origin stays :3010, and the API's CSRF Origin/Host
      // check then answers every login "cross-origin request blocked". Keeping
      // the browser's Host lets the same-origin check hold through the proxy.
      "/api": { target: "http://127.0.0.1:4010", changeOrigin: false },
    },
  },
});
