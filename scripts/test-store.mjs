// Runs tests/store-persist.ts in Node via Vite SSR with a strict timeout and clean teardown.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function withTimeout(promise, ms, label) {
  let timer;
  const target = Promise.resolve(promise);
  target.catch(() => {});
  try {
    return await Promise.race([
      target,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let server;
try {
  await withTimeout(
    (async () => {
      server = await createServer({
        root,
        optimizeDeps: { noDiscovery: true },
        server: { middlewareMode: true, hmr: false },
        logLevel: "error",
      });
      await server.ssrLoadModule("/tests/store-persist.ts");
    })(),
    30000,
    "store-persist",
  );
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  if (server) await withTimeout(server.close(), 5000, "vite.close").catch(() => {});
}
