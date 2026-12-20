// Local-only browser fixture runner for the 5 standalone regression HTML pages.
// Zero upstream network access; Vite + Playwright run in-process with strict timeouts.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values: args } = parseArgs({
  options: {
    "browser-executable": { type: "string" },
    output: { type: "string" },
    fixtures: { type: "string" },
    help: { type: "boolean" },
  },
});

const ALL_FIXTURES = [
  "entry1-stability",
  "entry2-features",
  "html-security",
  "line-circuit-breaker",
  "security-settings",
];

if (args.help) {
  console.log(`pnpm test:fixtures [--browser-executable PATH] [--fixtures ${ALL_FIXTURES.join(",")}] [--output DIR]`);
  process.exit(0);
}

const fixtures = args.fixtures ? args.fixtures.split(",").filter(Boolean) : ALL_FIXTURES;
assert(fixtures.length && fixtures.every((name) => ALL_FIXTURES.includes(name)), "Unknown fixture name");

const output = resolve(args.output || join(root, "test-results", "fixtures", new Date().toISOString().replace(/[:.]/g, "-")));
await mkdir(output, { recursive: true });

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

const report = { started: new Date().toISOString(), cases: [] };
let vite, browser;
try {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false }, logLevel: "error" });
  await vite.listen();
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true, executablePath: args["browser-executable"] || process.env.BROWSER_EXECUTABLE || undefined });

  for (const name of fixtures) {
    const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const pageErrors = [];
    const consoleErrors = [];
    const external = [];
    const localMockProxy = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      if (url.origin === "http://127.0.0.1:18080") {
        localMockProxy.push(url.href);
        return route.abort("blockedbyclient");
      }
      external.push(url.href);
      return route.abort("blockedbyclient");
    });

    const entry = { name, status: "running" };
    report.cases.push(entry);
    try {
      await withTimeout(
        (async () => {
          await page.goto(`${origin}/tests/${name}.html`);
          await page.waitForFunction(() => {
            const t = document.querySelector("#results")?.textContent?.trim();
            return Boolean(t && t.startsWith("{"));
          });
          const raw = await page.locator("#results").textContent();
          const parsed = JSON.parse(raw || "{}");
          entry.result = parsed;
          entry.localMockProxyRequests = localMockProxy.length;
          assert.equal(parsed.failed, 0, parsed.error || `${name} reported ${parsed.failed} failure(s)`);
          assert(Number(parsed.passed) > 0, `${name} reported 0 passed checks`);
          assert.deepEqual(pageErrors, [], `Browser script errors in ${name}`);
          assert.deepEqual(external, [], `Unexpected external requests in ${name}`);
        })(),
        30000,
        `Fixture ${name}`,
      );
      entry.status = "passed";
      console.log(`PASS ${name}: ${entry.result.passed} passed`);
    } catch (error) {
      entry.status = "failed";
      entry.error = error.message;
      entry.pageErrors = pageErrors;
      entry.consoleErrors = consoleErrors;
      console.error(`FAIL ${name}: ${error.message}`);
      if (pageErrors.length) console.error(`  pageErrors: ${pageErrors.join(" | ")}`);
      if (consoleErrors.length) console.error(`  consoleErrors: ${consoleErrors.join(" | ")}`);
    } finally {
      await withTimeout(context.close(), 5000, "context.close").catch(() => {});
    }
  }
} catch (error) {
  report.setup_error = error.message;
  console.error(error.message);
} finally {
  if (browser) await withTimeout(browser.close(), 5000, "browser.close").catch(() => {});
  if (vite) await withTimeout(vite.close(), 5000, "vite.close").catch(() => {});
  report.finished = new Date().toISOString();
  report.passed = report.cases.filter((c) => c.status === "passed").length;
  report.failed = report.cases.filter((c) => c.status !== "passed").length + (report.setup_error ? 1 : 0);
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n").catch(() => {});
  console.log(`Fixture checks: ${report.passed} passed, ${report.failed} failed. Artifacts: ${output}`);
  process.exitCode = report.failed ? 1 : 0;
}
