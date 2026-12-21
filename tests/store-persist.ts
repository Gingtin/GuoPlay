import assert from "node:assert/strict";
import type { SourceProfileState } from "../src/api";

// Provide minimal browser globals when running under Node / Vite SSR runner.
const storageMap = new Map<string, string>();
const g = globalThis as Record<string, unknown>;

if (!g.localStorage) {
  g.localStorage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
    removeItem: (k: string) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); },
  };
}
if (!g.navigator) {
  g.navigator = { userAgent: "NodeTest", platform: "Win32", maxTouchPoints: 0 };
}
if (!g.document) {
  g.document = {
    documentElement: {
      classList: { toggle: () => {}, add: () => {}, remove: () => {} },
      style: { colorScheme: "dark" },
    },
  };
}
if (!g.window) {
  g.window = g;
}

const { loadPersist, resolveInitialMuted, useStore } = await import("../src/store");
const { api } = await import("../src/api");
const { queryKeys } = await import("../src/queries");

const LS_KEY = (spaceId = "default") => `guoplay_space_${spaceId}_state`;
const results: string[] = [];

function check(name: string, fn: () => void) {
  fn();
  results.push(name);
}

// 1. Mute persistence must not be overwritten by savePersist / addHistory when muteOnStartup is true
check("muteOnStartup decoupled from persisted muted across addHistory", () => {
  localStorage.clear();
  useStore.setState({
    likes: [],
    favs: [],
    history: [],
    follows: [],
    searchHist: [],
    muteOnStartup: true,
    muted: true,
  });

  // Persist initial defaults with muteOnStartup=true
  useStore.getState().setMuteOnStartup(true);
  // User unmutes during playback
  useStore.getState().setMuted(false);
  assert.equal(useStore.getState().muted, false);
  assert.equal(loadPersist().muted, false, "unmute should persist as false");

  // Simulate 5s progress save via addHistory (calls savePersist)
  useStore.getState().addHistory(101, 1, 15, 60);
  useStore.getState().addHistory(101, 1, 20, 60);

  const persisted = JSON.parse(localStorage.getItem(LS_KEY()) || "{}");
  assert.equal(persisted.muteOnStartup, true);
  assert.equal(persisted.muted, false, "addHistory must not overwrite persisted muted back to true");
  assert.equal(loadPersist().muted, false, "loadPersist must preserve saved muted=false");
  assert.equal(resolveInitialMuted(loadPersist()), true, "startup muteOnStartup=true still starts muted");

  // When user disables muteOnStartup, next startup follows persisted muted=false
  useStore.getState().setMuteOnStartup(false);
  assert.equal(resolveInitialMuted(loadPersist()), false, "startup with muteOnStartup=false respects muted=false");
});

// 2. exportUserData & importUserData edge cases and searchHist merge + sort + cap(80)
check("importUserData handles empty/invalid JSON and merges searchHist, favs, follows, history accurately", () => {
  localStorage.clear();
  useStore.setState({
    favs: [10],
    follows: [20],
    searchHist: ["existing", "keep"],
    history: [
      { id: 100, ep: 2, t: 30, dur: 90, at: 2000 },
      { id: 200, ep: 1, t: 10, dur: 60, at: 1500 },
    ],
  });

  assert.deepEqual(useStore.getState().importUserData("{}"), { ok: true, count: 0 });
  assert.deepEqual(useStore.getState().importUserData("not-json"), { ok: false, count: 0 });
  assert.deepEqual(useStore.getState().importUserData("[]"), { ok: false, count: 0 });

  const exported = JSON.parse(useStore.getState().exportUserData());
  assert.deepEqual(exported.favs, [10]);
  assert.deepEqual(exported.follows, [20]);
  assert.deepEqual(exported.searchHist, ["existing", "keep"]);
  assert.equal(exported.history.length, 2);

  const backup = {
    version: 1,
    favs: [10, 11, 12], // 2 new
    follows: [20, 21], // 1 new
    searchHist: ["  newTag ", "existing", ""], // 1 new
    history: [
      { id: 100, ep: 1, t: 5, dur: 90, at: 1000 }, // older than 2000 -> must NOT overwrite or count
      { id: 200, ep: 3, t: 45, dur: 60, at: 3000 }, // newer than 1500 -> updates and counts
      { id: 300, ep: 1, t: 12, dur: 50, at: 2500 }, // new -> counts
    ],
  };

  const res = useStore.getState().importUserData(JSON.stringify(backup));
  assert.deepEqual(res, { ok: true, count: 6 });

  const state = useStore.getState();
  assert.deepEqual(state.favs, [11, 12, 10]);
  assert.deepEqual(state.follows, [21, 20]);
  assert.deepEqual(state.searchHist, ["newTag", "existing", "keep"]);
  assert.deepEqual(
    state.history.map((h) => [h.id, h.ep, h.at]),
    [
      [200, 3, 3000],
      [300, 1, 2500],
      [100, 2, 2000],
    ],
  );

  // Re-importing same backup is idempotent with count: 0
  assert.deepEqual(useStore.getState().importUserData(JSON.stringify(backup)), { ok: true, count: 0 });
});

// 3. History truncation limit matches addHistory (80)
check("importUserData caps merged history at 80 sorted by newest timestamp", () => {
  localStorage.clear();
  useStore.setState({ favs: [], follows: [], searchHist: [], history: [] });
  const incoming = Array.from({ length: 95 }, (_, i) => ({
    id: i + 1,
    ep: 1,
    t: 5,
    dur: 60,
    at: 1000 + i,
  }));
  const res = useStore.getState().importUserData({ history: incoming });
  assert.equal(res.ok, true);
  assert.equal(res.count, 80);
  const hist = useStore.getState().history;
  assert.equal(hist.length, 80);
  assert.equal(hist[0].id, 95);
  assert.equal(hist[79].id, 16);
});

// 4. Space-local persistence keeps private collections and progress invisible in default space.
check("space switching isolates favorites, history, search history and skip rules", () => {
  localStorage.clear();
  const profile: SourceProfileState = {
    configured: true,
    activeSpaceId: "default",
    spaces: [
      { id: "default", name: "默认片库", uiMode: "hall", theme: "dark", locked: false, pinSet: false, providerType: "standard-content", lineCount: 1 },
      { id: "private", name: "隐私空间", uiMode: "feed", theme: "amoled", locked: true, pinSet: true, providerType: "standard-content", lineCount: 1 },
    ],
  };
  useStore.getState().applySourceProfile(profile);
  useStore.setState({ likes: [], favs: [], history: [], follows: [], searchHist: [], skipRules: {} });
  useStore.getState().toggleFavLocal(101);
  useStore.getState().addHistory(101, 2, 42, 90);
  useStore.getState().addSearch("默认搜索");
  useStore.getState().setSkipRule(101, { head: 12, tail: 20 });

  const defaultBackup = JSON.parse(useStore.getState().exportUserData());
  assert.equal(defaultBackup.spaceId, "default");
  assert.deepEqual(defaultBackup.favs, [101]);

  useStore.getState().applySourceProfile({ ...profile, activeSpaceId: "private" }, { force: true });
  assert.equal(useStore.getState().activeSpaceId, "private");
  assert.equal(useStore.getState().theme, "amoled");
  assert.equal(useStore.getState().homeMode, "feed");
  assert.deepEqual(useStore.getState().favs, []);
  assert.deepEqual(useStore.getState().history, []);
  assert.deepEqual(useStore.getState().searchHist, []);
  assert.deepEqual(useStore.getState().skipRules, {});

  useStore.getState().toggleFavLocal(202);
  useStore.getState().addHistory(202, 1, 8, 60);
  useStore.getState().addSearch("隐私搜索");
  useStore.getState().setSkipRule(202, { tail: 15 });
  const privateBackup = JSON.parse(useStore.getState().exportUserData());
  assert.equal(privateBackup.spaceId, "private");
  assert.deepEqual(privateBackup.favs, [202]);
  assert.equal(privateBackup.history[0].id, 202);

  useStore.getState().applySourceProfile(profile, { force: true });
  assert.equal(useStore.getState().activeSpaceId, "default");
  assert.equal(useStore.getState().theme, "dark");
  assert.equal(useStore.getState().homeMode, "hall");
  assert.deepEqual(useStore.getState().favs, [101]);
  assert.equal(useStore.getState().history[0].id, 101);
  assert.deepEqual(useStore.getState().searchHist, ["默认搜索"]);
  assert.deepEqual(useStore.getState().skipRules[101], { head: 12, tail: 20, at: useStore.getState().skipRules[101].at });
  assert.equal(useStore.getState().isFav(202), false);
  assert.equal(useStore.getState().getProgress(202), undefined);
  assert.ok(localStorage.getItem(LS_KEY("default")));
  assert.ok(localStorage.getItem(LS_KEY("private")));
});

// 5. Cross-space backup import rejection and truncated count accuracy
check("importUserData rejects mismatched spaceId and counts only retained items after 2000-cap slice", () => {
  localStorage.clear();
  const profile: SourceProfileState = {
    configured: true,
    activeSpaceId: "default",
    spaces: [
      { id: "default", name: "默认片库", uiMode: "hall", theme: "dark", locked: false, pinSet: false, providerType: "standard-content", lineCount: 1 },
      { id: "private", name: "隐私空间", uiMode: "feed", theme: "amoled", locked: true, pinSet: true, providerType: "standard-content", lineCount: 1 },
    ],
  };
  useStore.getState().applySourceProfile(profile, { force: true });
  useStore.setState({ favs: [1], follows: [2], history: [], searchHist: [], skipRules: {} });

  const mismatch = useStore.getState().importUserData(JSON.stringify({
    version: 1,
    spaceId: "private",
    favs: [999],
    follows: [888],
  }));
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.count, 0);
  assert.ok(typeof mismatch.error === "string" && mismatch.error.includes("private"));
  assert.deepEqual(useStore.getState().favs, [1]);
  assert.deepEqual(useStore.getState().follows, [2]);

  const sameSpace = useStore.getState().importUserData(JSON.stringify({
    version: 1,
    spaceId: "default",
    favs: [10],
  }));
  assert.deepEqual(sameSpace, { ok: true, count: 1 });
  assert.deepEqual(useStore.getState().favs, [10, 1]);

  useStore.setState({ favs: [9999], follows: [] });
  const largeFavs = Array.from({ length: 2005 }, (_, i) => i + 1);
  const largeFollows = Array.from({ length: 2003 }, (_, i) => i + 1);
  const capRes = useStore.getState().importUserData({ favs: largeFavs, follows: largeFollows });
  assert.equal(capRes.ok, true);
  assert.equal(useStore.getState().favs.length, 2000);
  assert.equal(useStore.getState().follows.length, 2000);
  assert.equal(capRes.count, 4000);
});

// 6. switchSpace advances spaceId/sourceEpoch/lineBase synchronously and ignores stale lineState responses
const origSpaceSwitch = api.spaceSwitch;
const origLineState = api.lineState;
try {
  const spaces: SourceProfileState["spaces"] = [
    { id: "default", name: "默认片库", uiMode: "hall", theme: "dark", locked: false, pinSet: false, providerType: "standard-content", baseUrl: "https://def.example", lineCount: 1 },
    { id: "private", name: "隐私空间", uiMode: "feed", theme: "amoled", locked: true, pinSet: true, providerType: "standard-content", baseUrl: "https://priv.example", lineCount: 1 },
  ];
  useStore.getState().applySourceProfile({ configured: true, activeSpaceId: "default", spaces }, { force: true, lineBase: "https://def.example" });
  const epochBefore = useStore.getState().sourceEpoch;

  let resolveLinePrivate!: (v: { base: string; default: string; fixed: [] }) => void;
  let lineCall = 0;
  api.spaceSwitch = async (id: string) => ({ configured: true, activeSpaceId: id, spaces });
  api.lineState = () => {
    lineCall += 1;
    if (lineCall === 1) {
      return new Promise((resolve) => { resolveLinePrivate = resolve; });
    }
    return Promise.resolve({ base: "https://def-fresh.example", default: "https://def-fresh.example", fixed: [] });
  };

  const p1 = useStore.getState().switchSpace("private", "2468");
  // v1.6.1 defers applySourceProfile until api.lineState resolves (avoids double cache-clear flicker).
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(useStore.getState().activeSpaceId, "default");
  assert.equal(useStore.getState().sourceEpoch, epochBefore);

  // Switch back to default before private's slow lineState resolves
  await useStore.getState().switchSpace("default");
  assert.equal(useStore.getState().activeSpaceId, "default");
  assert.equal(useStore.getState().lineBase, "https://def-fresh.example");
  assert.ok(useStore.getState().sourceEpoch > epochBefore);
  const defEpoch = useStore.getState().sourceEpoch;
  const defKey = queryKeys.feed(1, 20);
  assert.equal(defKey[1], "default");
  assert.equal(defKey[2], defEpoch);

  // Resolving stale private lineState must NOT overwrite current default space's lineBase or epoch
  resolveLinePrivate({ base: "https://stale-priv.example", default: "https://stale-priv.example", fixed: [] });
  await p1;
  assert.equal(useStore.getState().activeSpaceId, "default");
  assert.equal(useStore.getState().lineBase, "https://def-fresh.example");
  assert.equal(useStore.getState().sourceEpoch, defEpoch);
  results.push("switchSpace defers applySourceProfile until lineState settles and drops stale lineState");
} finally {
  api.spaceSwitch = origSpaceSwitch;
  api.lineState = origLineState;
}

// 7. loadPersist validates malformed fields, dedupes/caps history, cleans legacy key, and syncActiveLine bumps sourceEpoch
check("loadPersist sanitizes malformed storage, removes legacy key after save, and syncActiveLine bumps epoch", () => {
  localStorage.clear();
  localStorage.setItem("hghub_app_v1", JSON.stringify({
    likes: [1, 1, -2, "bad", 3],
    favs: "not-an-array",
    follows: [5, null, 5],
    searchHist: ["  a  ", "", "a", 123, "b"],
    volume: Infinity,
    screenDim: 99,
    history: [
      { id: 10, ep: 1, t: 5, dur: 60, at: 100 },
      { id: 10, ep: 2, t: 20, dur: 60, at: 200 },
      ...Array.from({ length: 85 }, (_, i) => ({ id: i + 100, ep: 1, t: 0, dur: 10, at: 1000 + i })),
    ],
  }));
  const migrated = loadPersist("default");
  assert.deepEqual(migrated.likes, [1, 3]);
  assert.deepEqual(migrated.favs, []);
  assert.deepEqual(migrated.follows, [5]);
  assert.deepEqual(migrated.searchHist, ["a", "b"]);
  assert.equal(migrated.volume, 0.7);
  assert.equal(migrated.screenDim, 0.75);
  assert.equal(migrated.history.length, 80);
  assert.equal(migrated.history[0].id, 184);

  useStore.getState().applySourceProfile({ configured: false, activeSpaceId: "default", spaces: [] }, { force: true });
  useStore.getState().addSearch("new");
  assert.equal(localStorage.getItem("hghub_app_v1"), null, "legacy key must be removed after migrating write");

  localStorage.setItem(LS_KEY("default"), "[]");
  assert.deepEqual(loadPersist("default").likes, []);

  const beforeEpoch = useStore.getState().sourceEpoch;
  useStore.getState().syncActiveLine("https://line-a.example", { clearCaches: true });
  assert.equal(useStore.getState().sourceEpoch, beforeEpoch + 1);
  useStore.getState().syncActiveLine("https://line-a.example", { clearCaches: false });
  assert.equal(useStore.getState().sourceEpoch, beforeEpoch + 1, "same line must not bump sourceEpoch");
});

// 8. addHistory clears stale duration when switching episodes without explicit dur
check("addHistory resets stale t and dur when episode changes", () => {
  localStorage.clear();
  useStore.setState({ history: [] });
  useStore.getState().addHistory(777, 1, 175, 180);
  assert.equal(useStore.getState().getProgress(777)?.dur, 180);
  useStore.getState().addHistory(777, 2);
  const ep2 = useStore.getState().getProgress(777);
  assert.equal(ep2?.ep, 2);
  assert.equal(ep2?.t, 0);
  assert.equal(ep2?.dur, 0, "episode change without explicit dur must not inherit previous episode duration");
});

// 9. applySourceProfile clears navigator.mediaSession metadata on space switch / resetRuntime
check("applySourceProfile clears mediaSession metadata and playbackState on resetRuntime", () => {
  const nav = g.navigator as Record<string, unknown>;
  const prevMs = nav.mediaSession;
  const fakeMs = { metadata: { title: "private-title" } as unknown, playbackState: "playing" };
  nav.mediaSession = fakeMs;
  try {
    useStore.getState().applySourceProfile({ configured: false, activeSpaceId: "default", spaces: [] }, { force: true });
    assert.equal(fakeMs.metadata, null);
    assert.equal(fakeMs.playbackState, "none");
  } finally {
    if (prevMs === undefined) delete nav.mediaSession;
    else nav.mediaSession = prevMs;
  }
});

console.log(JSON.stringify({ passed: results.length, failed: 0, checks: results }));
