import { handleArticleBodyClick, handleArticleClick, isHtml, sanitizeHtml, setStrictSecurity } from "../src/html";
import { setMediaProxy } from "../src/api";
import DOMPurify from "dompurify";

const TEST_PROXY_ORIGIN = "http://127.0.0.1:18080";
const TEST_PROXY_BASE = `${TEST_PROXY_ORIGIN}/test-token-fixture`;
setMediaProxy({ mode: "http", origin: TEST_PROXY_ORIGIN, base: TEST_PROXY_BASE });

const fixture = document.querySelector<HTMLDivElement>("#fixture")!;
const results: { name: string; passed: boolean; error?: string }[] = [];
const assert = (value: unknown, message: string) => { if (!value) throw new Error(message); };
const marker = "window.__guoplayAudit = 1;void(0)";
setStrictSecurity(true);

async function test(name: string, run: () => void | Promise<void>) {
  try { await run(); results.push({ name, passed: true }); }
  catch (e) { results.push({ name, passed: false, error: String(e) }); }
}

// 每个攻击样本同时检查清洗后的 DOM 和点击后的行为，不只匹配序列化字符串。
const attacks = [
  `<p>正文</p><svg><a xlink:href="javascript:${marker}"><text>click</text></a></svg>`,
  `<a href="java&#x09;script:${marker}">click</a>`,
  `<a href="javascript:${marker}">click</a>`,
  `<a href="data:text/html,<script>${marker}</script>">click</a>`,
  `<img src="broken" onerror="${marker}">`,
  `<svg><animate attributeName="href" values="javascript:${marker}"/></svg>`,
  `<math><mtext><table><mglyph><style><!--</style><img title="--><img src=broken onerror='${marker}'>">`,
  `<iframe srcdoc="<script>${marker}</script>"></iframe>`,
  `<form id="location"><input name="href" value="javascript:${marker}"></form>`,
  `<p style="position:fixed;inset:0" onclick="${marker}">click</p>`,
  `<img data-src="javascript:${marker}" src="data:image/gif;base64,AAAA">`,
];

for (const [i, attack] of attacks.entries()) {
  await test(`attack ${i + 1}`, async () => {
    (window as unknown as { __guoplayAudit: number }).__guoplayAudit = 0;
    fixture.innerHTML = sanitizeHtml(attack);
    assert(!fixture.querySelector("svg,math,script,style,iframe,object,embed,form,input"), "active tag survived");
    for (const el of fixture.querySelectorAll("*")) {
      for (const attr of el.attributes) {
        assert(!/^(on|xlink:|style$|id$|name$)/i.test(attr.name), `unsafe attribute: ${attr.name}`);
      }
    }
    for (const a of fixture.querySelectorAll("a")) {
      a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    }
    await new Promise(resolve => setTimeout(resolve, 30));
    assert((window as unknown as { __guoplayAudit: number }).__guoplayAudit === 0, "script executed");
  });
}

await test("formatting and lazy image survive", () => {
  fixture.innerHTML = sanitizeHtml('<p><strong>正文</strong><img data-src="https://cdn.example/cover.jpg" src="data:image/gif;base64,AAAA" alt="封面"></p>');
  assert(fixture.querySelector("strong")?.textContent === "正文", "formatting lost");
  const img = fixture.querySelector("img");
  assert(img?.getAttribute("src")?.includes("/img?u="), "image not proxied");
  assert(decodeURIComponent(img!.getAttribute("src")!).endsWith("https://cdn.example/cover.jpg"), "wrong image URL");
  assert(img?.alt === "封面" && !img.hasAttribute("data-src"), "image attributes incorrect");
});

await test("relative URLs are rejected without a configured base", () => {
  fixture.innerHTML = sanitizeHtml('<a href="/video/123">link</a><img src="/cover.jpg">');
  assert(!fixture.querySelector("a[href],img"), "relative URL survived without a configured base");
});

await test("reserved IPv4 literal links are rejected before opening", () => {
  for (const host of ["192.0.0.1", "192.0.2.1", "192.88.99.1", "198.51.100.1", "203.0.113.1"]) {
    fixture.innerHTML = sanitizeHtml(`<a href="https://${host}/">link</a>`);
    assert(!fixture.querySelector("a[href]"), `reserved literal survived: ${host}`);
  }
});

await test("ordered list starting number survives both sanitizer passes", () => {
  fixture.innerHTML = sanitizeHtml('<ol start="5"><li>fifth item</li></ol>');
  assert(fixture.querySelector("ol")?.start === 5, "ordered list numbering lost");
});

await test("safe links cannot retain opener", () => {
  fixture.innerHTML = sanitizeHtml('<a href="https://site.example/video/123" target="_self" rel="opener">link</a>');
  const a = fixture.querySelector("a")!;
  assert(a.href === "https://site.example/video/123", "absolute link broken");
  assert(a.target === "_blank" && a.rel === "noopener noreferrer", "unsafe link navigation");
});

await test("URL credentials are rejected", () => {
  fixture.innerHTML = sanitizeHtml('<a href="https://user:secret@example.com">link</a><img src="https://user:secret@example.com/image.jpg">');
  assert(!fixture.querySelector("a[href],img"), "URL credentials survived");
});

await test("internal and private links or spoofed proxy images are rejected in strict mode", () => {
  setStrictSecurity(true);
  fixture.innerHTML = sanitizeHtml(
    '<a href="http://tauri.localhost/tests/html-security.html">t</a>' +
    '<a href="http://guoplay.localhost/img?u=https://site.example/a.jpg">h</a>' +
    '<a href="http://127.0.0.1:1420/">l</a>' +
    `<a href="${TEST_PROXY_BASE}/hls?u=https://site.example/a.m3u8">self</a>` +
    '<img src="http://guoplay.localhost/img?u=http%3A%2F%2F127.0.0.1%2Fsecret.jpg">' +
    `<img src="${TEST_PROXY_BASE}/img?u=http%3A%2F%2F127.0.0.1%2Fsecret.jpg">`
  );
  assert(!fixture.querySelector("a[href],img"), "internal or private URL survived in strict mode");
});

await test("links pointing to self local media proxy are blocked even in relaxed mode", () => {
  try {
    setStrictSecurity(false);
    fixture.innerHTML = sanitizeHtml(
      `<a href="${TEST_PROXY_BASE}/seg?u=https://site.example/a.ts">self</a>` +
      `<img src="${TEST_PROXY_ORIGIN}/other-token/img?u=https://site.example/a.jpg">`
    );
    assert(!fixture.querySelector("a[href],img"), "self media proxy URL survived in relaxed mode");
  } finally {
    setStrictSecurity(true);
  }
});

await test("sanitizeHtml is idempotent and intercepts link clicks", () => {
  const once = sanitizeHtml('<p><a href="https://site.example/video/123">link</a><img src="https://cdn.example/cover.jpg" alt="封面"></p>');
  const twice = sanitizeHtml(once);
  assert(once === twice, "sanitizeHtml is not idempotent");
  fixture.innerHTML = twice;
  let opened = "";
  fixture.addEventListener("click", (e) => handleArticleClick(e, (u) => { opened = u; }), { once: true });
  const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
  fixture.querySelector("a")!.dispatchEvent(ev);
  assert(ev.defaultPrevented && opened === "https://site.example/video/123", "link click not intercepted safely");
});

await test("relaxed mode fallback keeps XSS protection, forbids form/style, and relaxes strict host rules", () => {
  try {
    setStrictSecurity(false);
    const out = sanitizeHtml(
      '<p style="color:red"><a href="http://nas.local/item">local</a>' +
      '<form action="https://evil.example"><input name="x"><button>go</button></form>' +
      '<map><area href="https://evil.example"></map>' +
      '<script>window.__guoplayAudit=1</script><img src=x onerror="window.__guoplayAudit=1"></p>',
    );
    fixture.innerHTML = out;
    assert(!fixture.querySelector("script,form,area,input,button"), "forbidden tag survived in relaxed mode");
    assert(!fixture.querySelector("p")?.hasAttribute("style"), "inline style survived in relaxed mode");
    assert(fixture.querySelector("a")?.getAttribute("href") === "http://nas.local/item", "local host blocked in relaxed mode");
  } finally {
    setStrictSecurity(true);
  }
});

await test("relaxed mode proxies video/audio/source media and strips unsafe or self-proxy targets", () => {
  try {
    setStrictSecurity(false);
    const input =
      '<video src="https://cdn.example/clip.mp4" poster="https://cdn.example/poster.jpg">' +
      '<source src="https://cdn.example/stream.m3u8" srcset="https://cdn.example/bad.mp4">' +
      `<source src="${TEST_PROXY_ORIGIN}/other-token/seg?u=https://cdn.example/spoof.mp4">` +
      '<source src="http://guoplay.localhost/seg?u=https://cdn.example/spoof.mp4">' +
      `<source src="${TEST_PROXY_BASE}/seg?u=http%3A%2F%2Ftauri.localhost%2Fsecret.mp4">` +
      '</video>' +
      '<audio src="javascript:alert(1)"></audio>';
    const once = sanitizeHtml(input);
    const twice = sanitizeHtml(once);
    assert(once === twice, "media proxy rewrite is not idempotent");
    fixture.innerHTML = twice;
    const video = fixture.querySelector("video")!;
    assert(video.getAttribute("src") === `${TEST_PROXY_BASE}/seg?u=${encodeURIComponent("https://cdn.example/clip.mp4")}`, "video src not proxied");
    assert(video.getAttribute("poster") === `${TEST_PROXY_BASE}/img?u=${encodeURIComponent("https://cdn.example/poster.jpg")}`, "video poster not proxied");
    const sources = fixture.querySelectorAll("source");
    assert(sources.length === 1, "unsafe source not removed");
    assert(sources[0].getAttribute("src") === `${TEST_PROXY_BASE}/hls?u=${encodeURIComponent("https://cdn.example/stream.m3u8")}`, "m3u8 source not proxied via /hls");
    assert(!sources[0].hasAttribute("srcset"), "source srcset survived");
    assert(!fixture.querySelector("audio")?.hasAttribute("src"), "unsafe audio src survived");
  } finally {
    setStrictSecurity(true);
  }
});

await test("auxclick middle-button is intercepted and isHtml matches strict/compatible modes", () => {
  assert(isHtml("<p>hello</p>", true), "p tag should be detected as HTML");
  assert(!isHtml("plain text < 5", true), "plain text should not be detected as HTML");
  assert(!isHtml('<video src="https://cdn.example/a.mp4"></video>', true), "video is not strict HTML");
  assert(isHtml('<video src="https://cdn.example/a.mp4"></video>', false), "video is compatible HTML");

  fixture.innerHTML = sanitizeHtml('<p><a href="https://site.example/video/456">middle</a></p>');
  let opened = "";
  const listener = (e: MouseEvent) => handleArticleBodyClick(e, undefined, (u) => { opened = u; });
  fixture.addEventListener("auxclick", listener);
  try {
    const rightEv = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 });
    fixture.querySelector("a")!.dispatchEvent(rightEv);
    assert(!rightEv.defaultPrevented && opened === "", "right-click should not trigger link open");

    const midEv = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    fixture.querySelector("a")!.dispatchEvent(midEv);
    assert(midEv.defaultPrevented && opened === "https://site.example/video/456", "middle-click not intercepted");
  } finally {
    fixture.removeEventListener("auxclick", listener);
  }
});

await test("unsupported WebViews fail closed", () => {
  const supported = DOMPurify.isSupported;
  try {
    DOMPurify.isSupported = false;
    assert(sanitizeHtml('<img src="broken" onerror="alert(1)">') === "", "unsupported sanitizer returned raw HTML");
  } finally { DOMPurify.isSupported = supported; }
});

for (const [i, attack] of attacks.entries()) {
  await test(`relaxed attack ${i + 1}`, async () => {
    setStrictSecurity(false);
    try {
      (window as unknown as { __guoplayAudit: number }).__guoplayAudit = 0;
      fixture.innerHTML = sanitizeHtml(attack);
      assert(!fixture.querySelector("svg,math,script,iframe,object,embed,style,form,input"), "active tag survived");
      for (const el of fixture.querySelectorAll("*")) {
        for (const attr of el.attributes) {
          assert(!/^(on|xlink:)/i.test(attr.name), `unsafe attribute: ${attr.name}`);
        }
      }
      for (const a of fixture.querySelectorAll("a")) a.click();
      await new Promise(resolve => setTimeout(resolve, 30));
      assert((window as unknown as { __guoplayAudit: number }).__guoplayAudit === 0, "script executed");
    } finally { setStrictSecurity(true); }
  });
}

fixture.replaceChildren();
const report = { passed: results.filter(r => r.passed).length, failed: results.filter(r => !r.passed).length, results };
document.querySelector("#results")!.textContent = JSON.stringify(report, null, 2);
(window as unknown as { securityResults: typeof report }).securityResults = report;
