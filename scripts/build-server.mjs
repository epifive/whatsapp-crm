/**
 * Compiles the custom server, the worker and the command-line scripts to plain JavaScript in
 * dist/ (npm run build:server), for hosts that start a .js file and shouldn't run TypeScript at
 * runtime: cPanel "Setup Node.js App" / Passenger (startup file app.cjs), Plesk, some PM2 setups.
 *   node dist/server.mjs        web app + realtime (what `npm start` runs through tsx)
 *   node dist/worker.mjs        background worker
 *   node dist/demo-reset.mjs    live demo reset (DEMO_MODE=true)
 *   node dist/create-admin.mjs  create or promote a platform admin
 * Packages stay in node_modules; only the app's own TypeScript is bundled.
 */
import { build } from "esbuild";

await build({
  entryPoints: {
    server: "server.ts",
    worker: "src/server/worker.ts",
    "demo-reset": "scripts/demo-reset.ts",
    "create-admin": "scripts/create-admin.ts",
  },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  packages: "external",
  // Bundled CommonJS-style code may still call require()
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: "warning",
});
console.log("Built dist/server.mjs, dist/worker.mjs, dist/demo-reset.mjs and dist/create-admin.mjs");
