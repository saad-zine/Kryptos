import { defineConfig } from "vitest/config";

// Component tests run in jsdom. The existing pure-logic tests stay on
// `node --test` (see package.json); new Vitest specs use the `.test.tsx` suffix.
export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    include: ["src/**/*.test.tsx"],
    environment: "jsdom",
    globals: false,
  },
});
