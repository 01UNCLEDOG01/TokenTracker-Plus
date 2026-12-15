import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { copyRegistryPlugin } from "./scripts/copy-registry-plugin.mjs";

const DASHBOARD_DIR = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [copyRegistryPlugin(), react()],
  root: DASHBOARD_DIR,
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setupTests.ts"],
    include: ["src/**/*.test.{js,jsx,ts,tsx}"],
    globals: true,
  },
});
