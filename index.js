// DevsArun Outreach (AI calling agent): start file for Bot-Hosting.net (Pterodactyl Node.js).
// The panel runs `npm install` and then `node index.js`. This file loads .env, checks the Node.js
// version and runs the TypeScript server in server/src directly (no build step needed).
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(dirname(fileURLToPath(import.meta.url)));

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`Node.js ${process.versions.node} is too old. Choose Node.js 22 (22.13 or newer) or 24 in the panel (Startup → Docker image).`);
  process.exit(1);
}

for (const file of [".env", "server/.env"]) {
  if (existsSync(file)) {
    process.loadEnvFile(file);
    console.log(`Loaded settings from ${file}`);
  }
}

// node:sqlite prints an "experimental" warning on every start; hide only that one.
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name !== "ExperimentalWarning") console.warn(warning.stack ?? String(warning));
});

if (!existsSync("node_modules/tsx")) {
  console.error("Packages are missing. Run `npm install` in this folder (the panel does it on start when package.json is here).");
  process.exit(1);
}

const { register } = await import("tsx/esm/api");
register();
await import("./server/src/index.ts");
