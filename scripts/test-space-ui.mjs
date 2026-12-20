import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { createServer } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values: args } = parseArgs({ options: { "browser-executable": { type: "string" }, help: { type: "boolean" } } });
if (args.help) {
  console.log("pnpm test:space-ui [--browser-executable PATH]");
  process.exit(0);
}
const output = await mkdtemp(join(tmpdir(), "guoplay-space-ui-"));
const checks = [];
let vite, browser, deadline;
const diagErrors = [], diagConsole = [], diagHttp = [];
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
try {
  const runPromise = (async () => {
  vite = await createServer({ root, server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false }, logLevel: "error" });
  await vite.listen();
  const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true, executablePath: args["browser-executable"] });
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36",
    isMobile: true,
    hasTouch: true,
  });
  page.setDefaultTimeout(15000);
  const external = [], errors = [];
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    external.push(url.href);
    return route.abort("blockedbyclient");
  });
  page.on("pageerror", error => { errors.push(error.message); diagErrors.push(error.message); });
  page.on("console", msg => {
    if (msg.type() === "error" || msg.type() === "warning") diagConsole.push(`${msg.type()}: ${msg.text()}`);
  });
  page.on("response", res => {
    if (res.status() >= 400) diagHttp.push(`${res.status()} ${res.url()}`);
  });

  await page.goto(origin);
  await page.getByText("尚未导入数据源", { exact: true }).waitFor();
  assert.equal(external.length, 0);
  checks.push("unconfigured startup makes no external requests");
  await page.screenshot({ path: join(output, "unconfigured.png"), fullPage: true });

  await page.evaluate(async () => {
    const { api } = await import("/src/api.ts");
    const { useStore } = await import("/src/store.tsx");
    const { queryClient } = await import("/src/queryClient.ts");
    window.__store = useStore;
    window.__queryClient = queryClient;
    const spaces = [
      { id: "default", name: "默认片库", uiMode: "hall", theme: "dark", locked: false, pinSet: false, providerType: "standard-content", lineCount: 1 },
      { id: "private", name: "隐私空间", uiMode: "feed", theme: "amoled", locked: true, pinSet: true, providerType: "rest-pool", lineCount: 2 },
      { id: "guest", name: "访客空间", uiMode: "hall", theme: "light", locked: true, pinSet: false, providerType: "standard-content", lineCount: 1 },
    ];
    window.__spaceFixture = { spaces, pins: { private: "2468" }, calls: [], mediaClears: 0, remoteCollects: 0, rankCalls: 0, importedText: "" };
    const fixture = window.__spaceFixture;
    const state = (activeSpaceId = "default") => ({ configured: true, activeSpaceId, spaces: structuredClone(fixture.spaces) });
    api.sourceProfileImport = async text => { fixture.importedText = text; return state(); };
    api.sourceProfileExport = async () => JSON.stringify({ schemaVersion: 1, spaces: [] });
    api.lineState = async () => ({
      base: fixture.spaces.find(space => space.id === window.__store.getState().activeSpaceId)?.providerType === "rest-pool"
        ? "https://line-two.example.com"
        : "http://127.0.0.1:8787",
    });
    api.spaceSwitch = async (id, pin) => {
      fixture.calls.push(`switch:${id}:${pin || ""}`);
      const space = fixture.spaces.find(item => item.id === id);
      if (space?.locked && space.pinSet && pin !== fixture.pins[id]) throw new Error("PIN 不正确");
      fixture.mediaClears++;
      return state(id);
    };
    api.spaceSetPin = async (id, pin) => {
      fixture.calls.push(`setPin:${id}:${pin}`);
      fixture.pins[id] = pin;
      fixture.spaces.find(space => space.id === id).pinSet = true;
      return state(window.__store.getState().activeSpaceId);
    };
    api.me = async () => null;
    api.collect = async () => { fixture.remoteCollects++; };
    api.postCollect = async () => { fixture.remoteCollects++; };
    api.follow = async () => { fixture.remoteCollects++; };
    const empty = { items: [], pagination: { page: 1, pages: 0, size: 20, total: 0 } };
    api.feed = async () => empty;
    api.category = async () => empty;
    api.rank = async () => { fixture.rankCalls++; return []; };
    api.posts = async () => empty;
    api.video = async id => ({
      id,
      title: "标准测试剧集",
      description: "本地标准内容",
      cover: "",
      tags: [],
      score: 0,
      episode_count: 1,
      total_episodes: 1,
      episodes: [{ ep_num: 1, title: "第 1 集", duration: 60, status: 1 }],
      counts: { collect: 0, comment: 0, hot: 0, like: 0 },
      author: { id: 7, name: "标准作者" },
      is_finished: true,
      is_original: 0,
    });
    api.play = async id => ({ id, ep_num: 1, duration: 60, title: "第 1 集", video_url: "" });
  });

  await page.evaluate(() => window.__store.getState().push({ kind: "ranks" }));
  await page.getByText("导入外部配置后即可查看排行榜", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__spaceFixture.rankCalls), 0);
  await page.evaluate(() => window.__store.getState().pop());
  checks.push("direct rank entry stays offline until configured");

  await page.getByRole("button", { name: "我的", exact: true }).click();
  await page.getByRole("button", { name: "去导入", exact: true }).first().click();
  await page.getByRole("button", { name: "导入配置", exact: true }).click();
  const profileText = JSON.stringify({ schemaVersion: 1, spaces: [{ id: "fixture", baseUrl: "http://127.0.0.1:8787" }] });
  await page.locator("input[type=file]").setInputFiles({ name: "source-profile.json", mimeType: "application/json", buffer: Buffer.from(profileText) });
  await page.screenshot({ path: join(output, "import-modal.png"), fullPage: true });
  await page.getByRole("button", { name: "确定导入", exact: true }).click();
  await page.waitForFunction(() => window.__store.getState().sourceProfile?.configured === true);
  assert.equal(await page.evaluate(() => window.__spaceFixture.importedText), profileText);
  checks.push("external profile file import");

  await page.evaluate(() => {
    const store = window.__store.getState();
    store.toggleFavLocal(101);
    store.addHistory(101, 2, 42, 90);
    store.addSearch("默认搜索");
    store.setSkipRule(101, { head: 12, tail: 20 });
    window.__queryClient.setQueryData(["probe", "default"], { secret: "default-only" });
  });
  await page.getByRole("button", { name: "我的", exact: true }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.screenshot({ path: join(output, "settings-configured.png"), fullPage: true });

  await page.getByRole("button", { name: /隐私空间/ }).click();
  await page.getByPlaceholder("输入 PIN").fill("0000");
  await page.getByRole("button", { name: "解锁进入", exact: true }).click();
  const pinError = page.getByRole("alert").filter({ hasText: "PIN 不正确" });
  await pinError.waitFor();
  assert.match(await pinError.innerText(), /PIN 不正确/);
  assert.equal(await page.evaluate(() => window.__store.getState().activeSpaceId), "default");
  checks.push("wrong PIN keeps the active space");
  await page.getByPlaceholder("输入 PIN").fill("2468");
  await page.getByRole("button", { name: "解锁进入", exact: true }).click();
  await page.waitForFunction(() => window.__store.getState().activeSpaceId === "private");
  const privateState = await page.evaluate(() => {
    const store = window.__store.getState();
    return {
      favs: store.favs,
      history: store.history,
      searchHist: store.searchHist,
      skipRules: store.skipRules,
      theme: store.theme,
      homeMode: store.homeMode,
      restPool: store.restPoolAvailable,
      htmlClass: document.documentElement.className,
      defaultKeys: window.__queryClient.getQueryCache().getAll().filter(query => query.queryKey[1] === "default" || query.queryKey[0] === "probe").length,
      stored: !!localStorage.getItem("guoplay_space_default_state"),
    };
  });
  assert.deepEqual(privateState.favs, []);
  assert.deepEqual(privateState.history, []);
  assert.deepEqual(privateState.searchHist, []);
  assert.deepEqual(privateState.skipRules, {});
  assert.equal(privateState.theme, "amoled");
  assert.equal(privateState.homeMode, "feed");
  assert.equal(privateState.restPool, true);
  assert.match(privateState.htmlClass, /theme-amoled/);
  assert.equal(privateState.defaultKeys, 0);
  assert.equal(privateState.stored, true);
  checks.push("private data, theme, UI mode and query cache isolation");
  await page.evaluate(() => {
    const store = window.__store.getState();
    store.toggleFavLocal(202);
    store.addHistory(202, 1, 8, 60);
    store.addSearch("隐私搜索");
    window.__queryClient.setQueryData(["probe", "private"], { secret: "private-only" });
  });
  await page.screenshot({ path: join(output, "private-space.png"), fullPage: true });

  await page.getByRole("button", { name: "我的", exact: true }).click();
  await page.getByRole("button", { name: "空间", exact: true }).click();
  await page.getByRole("button", { name: /默认片库/ }).click();
  await page.waitForFunction(() => window.__store.getState().activeSpaceId === "default");
  const defaultState = await page.evaluate(() => {
    const store = window.__store.getState();
    return {
      favs: store.favs,
      history: store.history.map(item => item.id),
      searchHist: store.searchHist,
      hasSkip: !!store.skipRules[101],
      invisible: !store.isFav(202) && !store.getProgress(202),
      theme: store.theme,
      homeMode: store.homeMode,
      privateKeys: window.__queryClient.getQueryCache().getAll().filter(query => query.queryKey[1] === "private").length,
      mediaClears: window.__spaceFixture.mediaClears,
    };
  });
  assert.deepEqual(defaultState.favs, [101]);
  assert.deepEqual(defaultState.history, [101]);
  assert.deepEqual(defaultState.searchHist, ["默认搜索"]);
  assert.equal(defaultState.hasSkip, true);
  assert.equal(defaultState.invisible, true);
  assert.equal(defaultState.theme, "dark");
  assert.equal(defaultState.homeMode, "hall");
  assert.equal(defaultState.privateKeys, 0);
  assert.equal(defaultState.mediaClears, 2);
  checks.push("returning to default restores only default data");

  await page.getByRole("button", { name: "我的", exact: true }).click();
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: /访客空间/ }).click();
  await page.getByPlaceholder("设置 PIN").fill("1357");
  await page.getByPlaceholder("再次输入 PIN").fill("1357");
  await page.getByRole("button", { name: "设置并进入", exact: true }).click();
  await page.waitForFunction(() => window.__store.getState().activeSpaceId === "guest");
  const guest = await page.evaluate(() => ({
    theme: window.__store.getState().theme,
    homeMode: window.__store.getState().homeMode,
    calls: window.__spaceFixture.calls,
    pinSet: window.__spaceFixture.spaces.find(space => space.id === "guest").pinSet,
    htmlClass: document.documentElement.className,
  }));
  assert.equal(guest.theme, "light");
  assert.equal(guest.homeMode, "hall");
  assert.equal(guest.pinSet, true);
  assert.ok(guest.calls.includes("setPin:guest:1357"));
  assert.ok(guest.calls.includes("switch:guest:1357"));
  assert.match(guest.htmlClass, /theme-light/);
  checks.push("initial PIN setup and light theme");

  await page.getByRole("button", { name: "我的", exact: true }).click();
  await page.getByRole("button", { name: "空间", exact: true }).click();
  await page.getByRole("button", { name: /默认片库/ }).click();
  await page.waitForFunction(() => window.__store.getState().activeSpaceId === "default");
  await page.evaluate(() => window.__store.getState().push({ kind: "feed", videoIds: [101], index: 0, title: "标准片库", feedKind: "video" }));
  await page.getByText("标准测试剧集", { exact: true }).first().waitFor();
  await page.keyboard.press("c");
  assert.equal(await page.getByText("评论", { exact: true }).count(), 0);
  assert.equal(await page.getByText("+ 关注", { exact: true }).count(), 0);
  await page.keyboard.press("s");
  assert.equal(await page.evaluate(() => window.__spaceFixture.remoteCollects), 0);
  await page.keyboard.press("e");
  await page.locator("#ep-btn-1").waitFor();
  await page.screenshot({ path: join(output, "standard-player.png"), fullPage: true });
  checks.push("standard content hides unsupported interactions but keeps episodes and local favorites");

  const upstream = external.filter(url => new URL(url).hostname !== "guoplay.localhost");
  assert.deepEqual(upstream, []);
  assert.deepEqual(errors, []);
  await writeFile(join(output, "report.json"), JSON.stringify({ passed: checks.length, failed: 0, checks, external: upstream, localFallbackRequests: external.length - upstream.length, pageErrors: errors }, null, 2) + "\n");
  console.log(`Space UI checks: ${checks.length} passed, 0 failed. Artifacts: ${output}`);
  })();
  runPromise.catch(() => {});
  await Promise.race([
    runPromise,
    new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("Space UI checks timed out after 120000ms")), 120000); }),
  ]);
} catch (error) {
  const details = [
    String(error?.stack || error),
    diagErrors.length ? `pageErrors:\n${diagErrors.join("\n")}` : "",
    diagHttp.length ? `httpErrors:\n${diagHttp.join("\n")}` : "",
    diagConsole.length ? `console:\n${diagConsole.join("\n")}` : "",
  ].filter(Boolean).join("\n\n") + "\n";
  await writeFile(join(output, "failure.txt"), details).catch(() => {});
  console.error(details);
  console.error(`Artifacts: ${output}`);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  if (browser) await withTimeout(browser.close(), 5000, "browser.close").catch(() => {});
  if (vite) await withTimeout(vite.close(), 5000, "vite.close").catch(() => {});
}
