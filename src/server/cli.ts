import path from "node:path";
import { fileURLToPath } from "node:url";
import { FingerprintWorkbenchStore } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const defaultDbPath = path.join(repoRoot, "data", "fingerprint-workbench.sqlite3");
const dbPath = process.env.FP_WORKBENCH_DB || defaultDbPath;

const command = process.argv[2] || "seed";
const store = new FingerprintWorkbenchStore(dbPath);

try {
  if (command === "reset") {
    store.resetDemo();
    console.log(`Reset SQLite WAL database cleanly: ${dbPath}`);
  } else if (command === "seed") {
    store.seedIfEmpty();
    console.log(`Verified seeded SQLite WAL database: ${dbPath}`);
  } else {
    console.error(`Unknown command: ${command}. Use "seed" or "reset".`);
    process.exitCode = 1;
  }
  console.log("DB counts:", JSON.stringify(store.getDbVerificationCounts()));
} finally {
  store.close();
}
