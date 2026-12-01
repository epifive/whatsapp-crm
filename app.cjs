/**
 * Startup file for hosts that start a Node.js file directly: cPanel "Setup Node.js App"
 * (Phusion Passenger), Plesk. Build first: npm run build && npm run build:server
 * It runs the compiled custom server (Next.js + Socket.IO), the same as `npm start`.
 */
process.chdir(__dirname);
process.env.NODE_ENV = process.env.NODE_ENV || "production";

import("./dist/server.mjs").catch((err) => {
  console.error("Failed to start:", err);
  process.exit(1);
});
