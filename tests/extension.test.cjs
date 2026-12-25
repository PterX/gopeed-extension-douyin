const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const manifest = require("../manifest.json");
const source = readFileSync(require.resolve("../" + manifest.scripts[0].entry), "utf8");
const id = "7000000000000000001";
const canonical = "https://www.douyin.com/video/" + id;
const cdn = "https://video-test.douyinvod.com/public/mock.mp4";
const alternate = "https://backup-test.douyinvod.com/public/mock.mp4";
const sampleHeader = Uint8Array.of(0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109);

function mediaResponse() {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(sampleHeader.slice(0, 3));
      controller.enqueue(sampleHeader.slice(3));
      controller.close();
    },
  }), { status: 206, headers: { "Content-Range": "bytes 0-63/256" } });
}

function setup(overrides = {}) {
  const calls = { requests: [], navigation: [], closed: 0 };
  const view = {
    origin: "https://www.douyin.com",
    path: "/video/" + id,
    playback: { id, title: "示例作品", variants: [{ urls: [cdn] }] },
    ...overrides.view,
  };
  const page = {
    addInitScript: async (script) => { calls.init = script; },
    goto: async (target) => { calls.navigation.push(target); },
    execute: async () => view,
    close: async () => { calls.closed++; },
    ...overrides.page,
  };
  let resolve;
  const globals = {
    URL,
    AbortController,
    MessageError: Error,
    fetch: async (url, opts) => {
      calls.requests.push({ url, opts });
      return overrides.fetch ? overrides.fetch(url, opts) : mediaResponse();
    },
    // Animation waits can finish instantly. The mock network never needs timeouts.
    setTimeout: (callback, milliseconds) => {
      if (milliseconds === 450) queueMicrotask(callback);
    },
    clearTimeout: () => {},
    gopeed: {
      settings: {
        quality: overrides.quality,
        ...(overrides.resolveCollection !== undefined
          ? { resolveCollection: overrides.resolveCollection }
          : {}),
      },
      events: { onResolve: (handler) => { resolve = handler; } },
      runtime: { webview: { isAvailable: () => !overrides.unavailable, open: async () => page } },
    },
  };
  runInNewContext(source, globals);
  return {
    calls,
    resolve: async (url) => {
      const ctx = { req: { url } };
      await resolve(ctx);
      return ctx.res;
    },
  };
}

test("manifest loads the dependency-free Gopeed entry", () => {
  assert.equal(manifest.scripts[0].event, "onResolve");
  assert.equal(manifest.scripts[0].entry, "index.js");
  assert.ok(manifest.scripts[0].match.urls.every((url) => url.startsWith("https://")));
});

test("resolves a public video into a Gopeed HTTP file with only the public Referer", async () => {
  const { calls, resolve } = setup();
  const res = await resolve(canonical);
  const item = res.files[0];
  assert.equal(res.name, "");
  assert.equal(item.name, "示例作品 [" + id + "].mp4");
  assert.equal(item.size, 256);
  assert.equal(item.req.url, cdn);
  assert.deepEqual(Object.keys(item.req.extra.header), ["Referer"]);
  assert.equal(item.req.extra.header.Referer, canonical);
  assert.equal(calls.requests[0].opts.credentials, "omit");
  assert.equal(calls.requests[0].opts.headers.Range, "bytes=0-63");
  assert.equal(calls.closed, 1);
});

test("turns a browser overlay or mobile sharing URL into a clean public video URL", async () => {
  const { calls, resolve } = setup();
  await resolve("https://www.douyin.com/user/self?modal_id=" + id + "&tracking=fixture");
  await resolve("https://www.iesdouyin.com/share/video/" + id + "/?tracking=fixture");
  await resolve("https://www.douyin.com/jingxuan?modal_id=" + id);
  assert.deepEqual(calls.navigation, [canonical, canonical, canonical]);
});

test("aborts unsupported links before making requests or opening a page", async () => {
  const { calls, resolve } = setup();
  for (const link of [
    "https://www.douyin.com/user/self",
    "https://douyin.com.example.test/video/" + id,
    "https://user:pass@www.douyin.com/video/" + id,
    "https://www.douyin.com:8443/video/" + id,
    "https://www.douyin.com/note/" + id,
    "https://www.douyin.com/video/" + id + "/extra",
    "分享文字 https://v.douyin.com/Example-1/",
  ]) {
    await assert.rejects(resolve(link), /HTTPS 视频链接/);
  }
  assert.deepEqual(calls.navigation, []);
  assert.deepEqual(calls.requests, []);
});

test("resolves a share URL with manual redirects and drops sharing query fields", async () => {
  const short = "https://v.douyin.com/Example-1/";
  const { calls, resolve } = setup({
    fetch: (url) => url === short
      ? new Response(null, {
          status: 302,
          headers: { Location: "https://www.iesdouyin.com/share/video/" + id + "?tracking=fixture" },
        })
      : mediaResponse(),
  });
  await resolve(short + "?tracking=fixture");
  assert.equal(calls.requests[0].url, short);
  assert.equal(calls.requests[0].opts.redirect, "manual");
  assert.deepEqual(calls.navigation, [canonical]);
});

test("blocks a share redirect to a domain outside the official list", async () => {
  const { calls, resolve } = setup({
    fetch: () => new Response(null, { status: 302, headers: { Location: "https://example.test/video/" + id } }),
  });
  await assert.rejects(resolve("https://v.douyin.com/Example-1/"), /分享链接未能打开/);
  assert.equal(calls.requests.length, 1);
  assert.deepEqual(calls.navigation, []);
});

test("does not fetch media for the wrong video or a mismatched page origin", async () => {
  for (const view of [
    { playback: { id: "7000000000000000002", variants: [{ urls: [cdn] }] } },
    { origin: "https://example.test" },
  ]) {
    const { calls, resolve } = setup({ view });
    await assert.rejects(resolve(canonical), /没有读到/);
    assert.deepEqual(calls.requests, []);
    assert.equal(calls.closed, 1);
  }
});

test("filters unofficial or credential-bearing media URLs before requests", async () => {
  const { calls, resolve } = setup({
    view: {
      playback: {
        id,
        variants: [{ urls: [
          "https://douyinvod.com.example.test/movie.mp4",
          "https://viewer:pass@douyinvod.com/movie.mp4",
          "https://video-test.douyinvod.com:8443/movie.mp4",
          "https://127.0.0.1/example.mp4",
          cdn,
        ] }],
      },
    },
  });
  await resolve(canonical);
  assert.deepEqual(calls.requests.map(({ url }) => url), [cdn]);
});

test("rejects wrong content and unofficial media redirects before trying an alternate", async () => {
  const third = "https://third-test.douyinvod.com/public/mock.mp4";
  const { calls, resolve } = setup({
    view: { playback: { id, title: "../A:B\u202e", variants: [{ urls: [cdn, alternate, third] }] } },
    fetch: (url) => {
      if (url === cdn) {
        return new Response("<html>not a video</html>", { headers: { "Content-Type": "video/mp4" } });
      }
      if (url === alternate) {
        return new Response(null, { status: 302, headers: { Location: "https://example.test/video.mp4" } });
      }
      return mediaResponse();
    },
  });
  const item = (await resolve(canonical)).files[0];
  assert.equal(item.req.url, third);
  assert.equal(item.name, "A B [" + id + "].mp4");
  assert.deepEqual(calls.requests.map(({ url }) => url), [cdn, alternate, third]);
});

test("passes the checked final URL after an official media redirect", async () => {
  const { calls, resolve } = setup({
    fetch: (url) => url === cdn
      ? new Response(null, { status: 302, headers: { Location: alternate } })
      : mediaResponse(),
  });
  const item = (await resolve(canonical)).files[0];
  assert.equal(item.req.url, alternate);
  assert.ok(calls.requests.every(({ opts }) => opts.redirect === "manual"));
});

test("reports an unavailable WebView without any network request", async () => {
  const { calls, resolve } = setup({ unavailable: true });
  await assert.rejects(resolve("https://v.douyin.com/Example-1/"), /Gopeed 2\.0/);
  assert.deepEqual(calls.requests, []);
});

test("the page observer keeps only title and playback addresses for the current video", async () => {
  const { calls, resolve } = setup();
  await resolve(canonical);
  const endpoint = "https://www.douyin.com/aweme/v1/web/aweme/detail/";
  const fakeDetail = {
    aweme_detail: {
      aweme_id: id,
      desc: "示例作品",
      author: { name: "TEST_DISCARDED_FIELD" },
      video: { play_addr: { url_list: [cdn] }, bit_rate: [
        { gear_name: "normal_540_0", play_addr: { url_list: [alternate], width: 576, height: 768 } },
        { is_dash: 1, play_addr: { url_list: [cdn] } },
      ] },
    },
  };
  const page = {
    URL,
    location: new URL(canonical),
    XMLHttpRequest: class {},
    fetch: async (url) => ({
      ok: true,
      url,
      clone: () => ({ json: async () => fakeDetail }),
    }),
  };
  page.window = page;
  runInNewContext(calls.init, page);
  await page.fetch("https://example.test/aweme/v1/web/aweme/detail/");
  await page.fetch("https://douyin.com.example.test/aweme/v1/web/aweme/detail/");
  await page.fetch("https://user:pass@www-hj.douyin.com/aweme/v1/web/aweme/detail/");
  await page.fetch("https://www-hj.douyin.com:8443/aweme/v1/web/aweme/detail/");
  await new Promise(setImmediate);
  assert.equal(page.__gopeedDouyinPlayback, undefined);
  await page.fetch(endpoint);
  await new Promise(setImmediate);
  const expected = {
    id,
    title: "示例作品",
    variants: [
      { urls: [alternate], width: 576, height: 768, tier: 540, bitrate: 0, h264: true },
      { urls: [cdn], width: 0, height: 0, tier: 0, bitrate: 0, h264: false },
    ],
  };
  assert.deepEqual(JSON.parse(JSON.stringify(page.__gopeedDouyinPlayback)), expected);

  // Douyin TNC routing may dispatch detail requests to regional *.douyin.com subdomains.
  page.__gopeedDouyinPlayback = undefined;
  await page.fetch("https://www-hj.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=" + id);
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(JSON.stringify(page.__gopeedDouyinPlayback)), expected);
});

const low = "https://low-test.douyinvod.com/mock.mp4";
const variants = [
  { tier: 540, width: 576, height: 768, urls: [low] },
  { tier: 1080, width: 1080, height: 1440, urls: [cdn] },
  { tier: 720, width: 720, height: 960, urls: [alternate] },
];
const view = { playback: { id, variants } };

test("auto tries higher tiers first and reports the actual lower variant", async () => {
  assert.equal(manifest.settings[0].value, "auto");
  const { resolve, calls } = setup({ view, fetch: url => url === low ? mediaResponse() : new Response("bad") });
  const file = (await resolve(canonical)).files[0];
  assert.deepEqual(calls.requests.map(r => r.url), [cdn, alternate, low]);
  assert.match(file.name, /自动降档 540P 576x768/);
});

test("single tier and manual choice never silently change quality", async () => {
  const single = { playback: { id, variants: [variants[2]] } };
  const { resolve, calls } = setup({ view: single, quality: "1080" });
  await assert.rejects(resolve(canonical), /可选档位：720P/);
  assert.equal(calls.requests.length, 0);
  const result = await setup({ view: single }).resolve(canonical);
  assert.equal(result.name, "");
  assert.match(result.files[0].name, /720P 720x960/);
  assert.doesNotMatch(result.files[0].name, /降档/);
  const manual = setup({ view, quality: "720", fetch: () => new Response("invalid") });
  await assert.rejects(manual.resolve(canonical), /1080P、720P、540P/);
  assert.deepEqual(manual.calls.requests.map(r => r.url), [alternate]);
  await assert.rejects(setup({ view, fetch: () => new Response("bad") }).resolve(canonical), /所有可尝试/);
});


const mixId = "7600000000000000001";
const id2 = "7000000000000000002";
const id3 = "7000000000000000003";
const id4 = "7000000000000000004";
const cdn2 = "https://video-test.douyinvod.com/public/mock-2.mp4";
const cdn3 = "https://video-test.douyinvod.com/public/mock-3.mp4";
const cdn4 = "https://video-test.douyinvod.com/public/mock-4.mp4";

test("manifest includes collection match patterns and default resolveCollection setting", () => {
  const urls = manifest.scripts[0].match.urls;
  assert.ok(urls.includes("https://www.douyin.com/collection/*"));
  assert.ok(urls.includes("https://www.iesdouyin.com/share/mix/detail/*"));
  assert.equal(manifest.settings[1].name, "resolveCollection");
  assert.equal(manifest.settings[1].type, "boolean");
  assert.equal(manifest.settings[1].value, true);
});

test("page observer captures mix_info and mix/aweme across fetch, XHR, regional subdomains, and out-of-order responses", async () => {
  const { calls, resolve } = setup();
  await resolve(canonical);

  const fakeDetail = {
    aweme_detail: {
      aweme_id: id,
      desc: "第一集",
      mix_info: {
        mix_id: mixId,
        mix_name: "儿童英语启蒙",
        statis: { current_episode: 1, updated_to_episode: 3 },
      },
      video: {
        bit_rate: [
          { gear_name: "normal_1080_0", play_addr: { url_list: [cdn], width: 1080, height: 1920 } },
        ],
      },
    },
  };
  const fakeMix = {
    status_code: 0,
    cursor: 3,
    has_more: 0,
    aweme_list: [
      {
        aweme_id: id,
        desc: "第一集（列表简版）",
        mix_info: { mix_id: mixId, mix_name: "儿童英语启蒙", statis: { current_episode: 1 } },
        video: { play_addr: { url_list: [low] } },
      },
      {
        aweme_id: id2,
        desc: "第二集",
        mix_info: { mix_id: mixId, mix_name: "儿童英语启蒙", statis: { current_episode: 2 } },
        video: { play_addr: { url_list: [cdn2], width: 720, height: 1280 } },
      },
      {
        aweme_id: id3,
        desc: "图文条目应跳过",
        aweme_type: 68,
        images: [{ url_list: ["https://p1.douyinpic.com/a.jpg"] }],
        mix_info: { mix_id: mixId, mix_name: "儿童英语启蒙", statis: { current_episode: 3 } },
        video: { play_addr: { url_list: [cdn3] } },
      },
    ],
  };

  const xhrResponses = new Map([
    [
      "https://www-hj.douyin.com/aweme/v1/web/mix/aweme/?mix_id=" + mixId + "&cursor=0&count=20",
      fakeMix,
    ],
    [
      "https://www.douyin.com/aweme/v1/web/mix/aweme/?mix_id=7699999999999999999&cursor=0&count=20",
      {
        status_code: 0,
        cursor: 1,
        has_more: 0,
        aweme_list: [{ aweme_id: id4, desc: "无关合集", video: { play_addr: { url_list: [cdn4] } } }],
      },
    ],
  ]);

  class MockXHR {
    open(method, url) { this._url = url; this._listeners = []; }
    addEventListener(type, fn) { if (type === "load") this._listeners.push(fn); }
    send() {
      const payload = xhrResponses.get(this._url);
      this.status = payload ? 200 : 404;
      this.responseURL = this._url;
      this.responseText = payload ? JSON.stringify(payload) : "";
      for (const fn of this._listeners) fn.call(this);
    }
  }

  const page = {
    URL,
    URLSearchParams,
    location: new URL(canonical),
    XMLHttpRequest: MockXHR,
    fetch: async (url) => ({
      ok: true,
      url,
      clone: () => ({ json: async () => fakeDetail }),
    }),
  };
  page.window = page;
  runInNewContext(calls.init, page);

  // Reject unofficial mix hosts.
  await page.fetch("https://example.test/aweme/v1/web/mix/aweme/?mix_id=" + mixId);
  await page.fetch("https://douyin.com.example.test/aweme/v1/web/mix/aweme/?mix_id=" + mixId);
  await new Promise(setImmediate);
  assert.equal(page.__gopeedDouyinMix, undefined);

  // Mix arrives BEFORE aweme/detail (out-of-order network timing).
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", "https://www-hj.douyin.com/aweme/v1/web/mix/aweme/?mix_id=" + mixId + "&cursor=0&count=20", true);
  xhr.send();
  assert.equal(page.__gopeedDouyinMix, undefined);

  // Unrelated mix should never pollute active mix.
  const otherXhr = new page.XMLHttpRequest();
  otherXhr.open("GET", "https://www.douyin.com/aweme/v1/web/mix/aweme/?mix_id=7699999999999999999&cursor=0&count=20", true);
  otherXhr.send();

  // Detail arrives and activates mixId, merging detail variants with already-buffered mix items.
  await page.fetch("https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=" + id);
  await new Promise(setImmediate);

  const mix = JSON.parse(JSON.stringify(page.__gopeedDouyinMix));
  assert.equal(mix.mixId, mixId);
  assert.equal(mix.mixName, "儿童英语启蒙");
  assert.equal(mix.total, 3);
  assert.equal(mix.requestsSeen, 1);
  assert.equal(mix.minCursorRequested, 0);
  assert.equal(mix.hasMore, false);
  assert.equal(mix.transport, "xhr");
  assert.equal(mix.items.length, 2);
  const first = mix.items.find((item) => item.id === id);
  assert.equal(first.title, "第一集");
  assert.equal(first.variants[0].tier, 1080);
  const second = mix.items.find((item) => item.id === id2);
  assert.equal(second.episode, 2);
  assert.equal(second.variants[0].urls[0], cdn2);
});

test("resolves all videos in a collection from a video page link into a Gopeed group", async () => {
  const { calls, resolve } = setup({
    view: {
      playback: { id, title: "第一集", variants: [{ tier: 1080, width: 1080, height: 1920, urls: [cdn] }] },
      mix: {
        mixId,
        mixName: "Safety First: 英语启蒙",
        requestsSeen: 1,
        minCursorRequested: 0,
        hasMore: false,
        nextCursor: 3,
        items: [
          { id: id3, title: "第三集", episode: 3, order: 0, variants: [{ tier: 1080, width: 1080, height: 1920, urls: [cdn3] }] },
          { id, title: "第一集", episode: 1, order: 1, variants: [{ tier: 1080, width: 1080, height: 1920, urls: [cdn] }] },
          { id: id2, title: "第二集", episode: 2, order: 2, variants: [{ tier: 720, width: 720, height: 1280, urls: [cdn2] }] },
        ],
      },
    },
  });

  const res = await resolve(canonical);
  assert.equal(res.name, "Safety First 英语启蒙");
  assert.equal(res.files.length, 3);
  assert.equal(res.files[0].name, "01 - 第一集 [" + id + "] [1080P 1080x1920].mp4");
  assert.equal(res.files[0].req.url, cdn);
  assert.equal(res.files[0].req.extra.header.Referer, canonical);
  assert.equal(res.files[1].name, "02 - 第二集 [" + id2 + "] [720P 720x1280].mp4");
  assert.equal(res.files[1].req.url, cdn2);
  assert.equal(res.files[1].req.extra.header.Referer, "https://www.douyin.com/video/" + id2);
  assert.equal(res.files[2].name, "03 - 第三集 [" + id3 + "] [1080P 1080x1920].mp4");
  assert.equal(res.files[2].req.url, cdn3);
  assert.equal(res.files[2].req.extra.header.Referer, "https://www.douyin.com/video/" + id3);
  assert.equal(calls.closed, 1);
});

test("paginates remaining mix pages in the WebView and backfills from cursor=0 when opened mid-collection", async () => {
  const executedUrls = [];
  const pagesByCursor = {
    0: {
      status_code: 0,
      cursor: 2,
      has_more: 1,
      aweme_list: [
        { aweme_id: id, desc: "第1集", mix_info: { mix_id: mixId, mix_name: "全集", statis: { current_episode: 1 } }, video: { play_addr: { url_list: [cdn] } } },
        { aweme_id: id2, desc: "第2集", mix_info: { mix_id: mixId, mix_name: "全集", statis: { current_episode: 2 } }, video: { play_addr: { url_list: [cdn2] } } },
      ],
    },
    2: {
      status_code: 0,
      cursor: 4,
      has_more: 0,
      aweme_list: [
        { aweme_id: id3, desc: "第3集", mix_info: { mix_id: mixId, mix_name: "全集", statis: { current_episode: 3 } }, video: { play_addr: { url_list: [cdn3] } } },
        { aweme_id: id4, desc: "第4集", mix_info: { mix_id: mixId, mix_name: "全集", statis: { current_episode: 4 } }, video: { play_addr: { url_list: [cdn4] } } },
      ],
    },
  };

  let sandbox;
  let initialized = false;
  class SandboxXHR {
    open(method, url) { this._url = url; this._listeners = []; }
    setRequestHeader() {}
    addEventListener(type, fn) { if (type === "load") this._listeners.push(fn); }
    send() {
      const parsed = new URL(this._url, sandbox.location.href);
      if (initialized) {
        executedUrls.push(parsed.pathname + parsed.search);
        // Verify old signature parameters were stripped before bdms signs the new request.
        assert.equal(parsed.searchParams.has("a_bogus"), false);
        assert.equal(parsed.searchParams.has("aweme_id"), false);
      }
      const cursor = Number(parsed.searchParams.get("cursor"));
      const payload = pagesByCursor[cursor];
      this.status = payload ? 200 : 404;
      this.responseURL = parsed.href;
      this.responseText = payload ? JSON.stringify(payload) : "";
      for (const fn of this._listeners) fn.call(this);
      if (typeof this.onload === "function") this.onload();
    }
  }

  const pageMock = {
    addInitScript: async (script) => {
      sandbox = {
        URL,
        URLSearchParams,
        setTimeout,
        clearTimeout,
        location: new URL("https://www.douyin.com/video/" + id3),
        XMLHttpRequest: SandboxXHR,
        fetch: async (url) => ({
          ok: true,
          url,
          clone: () => ({ json: async () => ({
            aweme_detail: {
              aweme_id: id3,
              desc: "第3集",
              mix_info: { mix_id: mixId, mix_name: "全集", statis: { current_episode: 3, updated_to_episode: 4 } },
              video: { play_addr: { url_list: [cdn3] } },
            },
          }) }),
        }),
      };
      sandbox.window = sandbox;
      runInNewContext(script, sandbox);
      // Simulate page opening at episode 3: detail + initial mix page starting at cursor=2.
      await sandbox.fetch("https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=" + id3 + "&a_bogus=OLD&device_platform=webapp&aid=6383");
      await new Promise(setImmediate);
      const initXhr = new sandbox.XMLHttpRequest();
      initXhr.open("GET", "https://www.douyin.com/aweme/v1/web/mix/aweme/?mix_id=" + mixId + "&cursor=2&count=2&a_bogus=OLD&msToken=tok", true);
      initXhr.send();
      initialized = true;
    },
    goto: async () => {},
    execute: async (fn, ...args) => {
      const compiled = runInNewContext("(" + fn.toString() + ")", sandbox);
      return await compiled(...args);
    },
    close: async () => {},
  };

  const { resolve } = setup({ page: pageMock });
  const res = await resolve("https://www.douyin.com/video/" + id3);
  assert.equal(res.name, "全集");
  assert.deepEqual(
    Array.from(res.files, (f) => f.req.url),
    [cdn, cdn2, cdn3, cdn4]
  );
  assert.deepEqual(
    Array.from(res.files, (f) => f.name),
    [
      "01 - 第1集 [" + id + "].mp4",
      "02 - 第2集 [" + id2 + "].mp4",
      "03 - 第3集 [" + id3 + "].mp4",
      "04 - 第4集 [" + id4 + "].mp4",
    ]
  );
  assert.equal(executedUrls.length, 2);
  assert.match(executedUrls[0], /cursor=0/);
  assert.match(executedUrls[1], /cursor=2/);
});

test("resolves direct /collection/ URLs and short links redirecting to /share/mix/detail/", async () => {
  const shortMix = "https://v.douyin.com/MixShort1/";
  const collectionUrl = "https://www.douyin.com/collection/" + mixId;
  const { calls, resolve } = setup({
    resolveCollection: false,
    view: {
      origin: "https://www.douyin.com",
      path: "/collection/" + mixId,
      playback: null,
      mix: {
        mixId,
        mixName: "直接合集",
        requestsSeen: 1,
        minCursorRequested: 0,
        hasMore: false,
        nextCursor: 2,
        items: [
          { id, title: "第一集", episode: 1, order: 0, variants: [{ urls: [cdn] }] },
          { id: id2, title: "第二集", episode: 2, order: 1, variants: [{ urls: [cdn2] }] },
        ],
      },
    },
    fetch: (url) => url === shortMix
      ? new Response(null, {
          status: 302,
          headers: { Location: "https://www.iesdouyin.com/share/mix/detail/" + mixId + "/?from=share" },
        })
      : mediaResponse(),
  });

  const res1 = await resolve(collectionUrl + "/1?tracking=1");
  const res2 = await resolve(shortMix);
  assert.equal(res1.name, "直接合集");
  assert.equal(res1.files.length, 2);
  assert.equal(res2.files.length, 2);
  assert.deepEqual(calls.navigation, [collectionUrl, collectionUrl]);
});

test("respects resolveCollection=false on video links and resolves only the current video", async () => {
  const { calls, resolve } = setup({
    resolveCollection: false,
    view: {
      playback: { id, title: "单集作品", variants: [{ urls: [cdn] }] },
      mix: {
        mixId,
        mixName: "不应展开的合集",
        requestsSeen: 1,
        minCursorRequested: 0,
        hasMore: false,
        items: [
          { id, title: "单集作品", episode: 1, order: 0, variants: [{ urls: [cdn] }] },
          { id: id2, title: "第二集", episode: 2, order: 1, variants: [{ urls: [cdn2] }] },
        ],
      },
    },
  });

  const res = await resolve(canonical);
  assert.equal(res.files.length, 1);
  assert.equal(res.name, "");
  assert.equal(res.files[0].name, "单集作品 [" + id + "].mp4");
  assert.deepEqual(calls.requests.map((r) => r.url), [cdn]);
});

test("skips failed items in a collection, downgrades per item in auto mode, and enforces manual quality", async () => {
  const mixView = {
    playback: { id, title: "第一集", variants },
    mix: {
      mixId,
      mixName: "混合画质合集",
      requestsSeen: 1,
      minCursorRequested: 0,
      hasMore: false,
      items: [
        { id, title: "第一集", episode: 1, order: 0, variants },
        { id: id2, title: "第二集", episode: 2, order: 1, variants: [{ tier: 720, width: 720, height: 960, urls: [cdn2] }] },
        { id: id3, title: "失效视频", episode: 3, order: 2, variants: [{ tier: 720, width: 720, height: 960, urls: [cdn3] }] },
      ],
    },
  };

  // Auto mode: item 1 downgrades 1080 -> 720 (alternate), item 2 succeeds at 720, item 3 fails and is skipped.
  const autoRun = setup({
    view: mixView,
    fetch: (url) => (url === alternate || url === cdn2) ? mediaResponse() : new Response("bad"),
  });
  const autoRes = await autoRun.resolve(canonical);
  assert.equal(autoRes.name, "混合画质合集");
  assert.equal(autoRes.files.length, 2);
  assert.match(autoRes.files[0].name, /^01 - 第一集 .*\[自动降档 720P 720x960\]\.mp4$/);
  assert.match(autoRes.files[1].name, /^02 - 第二集 .*\[720P 720x960\]\.mp4$/);

  // Manual quality unavailable across the entire collection throws with available tiers.
  const manualRun = setup({ view: mixView, quality: "2160" });
  await assert.rejects(manualRun.resolve(canonical), /可选档位：1080P、720P、540P/);
});

test("falls back to single video when mix/aweme yields no additional items", async () => {
  const { resolve } = setup({
    view: {
      playback: { id, title: "兜底单集", variants: [{ urls: [cdn] }] },
      mix: {
        mixId,
        mixName: "仅单条",
        requestsSeen: 1,
        minCursorRequested: 0,
        hasMore: false,
        items: [{ id, title: "兜底单集", episode: 1, order: 0, variants: [{ urls: [cdn] }] }],
      },
    },
  });

  const res = await resolve(canonical);
  assert.equal(res.files.length, 1);
  assert.equal(res.name, "");
  assert.equal(res.files[0].name, "兜底单集 [" + id + "].mp4");
});

test("observer and pagination support /aweme/v1/web/series/aweme/ with series_id, pull_type=2, and max_cursor", async () => {
  const executedUrls = [];
  const pagesByCursor = {
    0: {
      status_code: 0,
      max_cursor: 2,
      has_more: 1,
      aweme_list: [
        { aweme_id: id, desc: "系列第1集", mix_info: { mix_id: mixId, mix_name: "嘟嘟动画", statis: { current_episode: 1, updated_to_episode: 3 } }, video: { play_addr: { url_list: [cdn] } } },
        { aweme_id: id2, desc: "系列第2集", mix_info: { mix_id: mixId, mix_name: "嘟嘟动画", statis: { current_episode: 2, updated_to_episode: 3 } }, video: { play_addr: { url_list: [cdn2] } } },
      ],
    },
    2: {
      status_code: 0,
      max_cursor: 3,
      has_more: 0,
      aweme_list: [
        { aweme_id: id3, desc: "系列第3集", mix_info: { mix_id: mixId, mix_name: "嘟嘟动画", statis: { current_episode: 3, updated_to_episode: 3 } }, video: { play_addr: { url_list: [cdn3] } } },
      ],
    },
  };

  let sandbox;
  let initialized = false;
  class SeriesXHR {
    open(method, url) { this._url = url; this._listeners = []; }
    setRequestHeader() {}
    addEventListener(type, fn) { if (type === "load") this._listeners.push(fn); }
    send() {
      const parsed = new URL(this._url, sandbox.location.href);
      if (initialized) {
        executedUrls.push(parsed.pathname + parsed.search);
        assert.equal(parsed.pathname, "/aweme/v1/web/series/aweme/");
        assert.equal(parsed.searchParams.get("series_id"), mixId);
        assert.equal(parsed.searchParams.get("pull_type"), "2");
        assert.equal(parsed.searchParams.has("a_bogus"), false);
      }
      const cursor = Number(parsed.searchParams.get("cursor"));
      const payload = pagesByCursor[cursor];
      this.status = payload ? 200 : 404;
      this.responseURL = parsed.href;
      this.responseText = payload ? JSON.stringify(payload) : "";
      for (const fn of this._listeners) fn.call(this);
      if (typeof this.onload === "function") this.onload();
    }
  }

  const pageMock = {
    addInitScript: async (script) => {
      sandbox = {
        URL,
        URLSearchParams,
        setTimeout,
        clearTimeout,
        location: new URL(canonical),
        XMLHttpRequest: SeriesXHR,
        fetch: async (url) => ({
          ok: true,
          url,
          clone: () => ({ json: async () => ({
            aweme_detail: {
              aweme_id: id,
              desc: "系列第1集",
              mix_info: { mix_id: mixId, mix_name: "嘟嘟动画", statis: { current_episode: 1, updated_to_episode: 3 } },
              video: { play_addr: { url_list: [cdn] } },
            },
          }) }),
        }),
      };
      sandbox.window = sandbox;
      runInNewContext(script, sandbox);
      await sandbox.fetch("https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=" + id);
      await new Promise(setImmediate);
      const initXhr = new sandbox.XMLHttpRequest();
      initXhr.open("GET", "https://www.douyin.com/aweme/v1/web/series/aweme/?series_id=" + mixId + "&pull_type=2&cursor=0&count=2&a_bogus=OLD", true);
      initXhr.send();
      initialized = true;
    },
    goto: async () => {},
    execute: async (fn, ...args) => {
      const compiled = runInNewContext("(" + fn.toString() + ")", sandbox);
      return await compiled(...args);
    },
    close: async () => {},
  };

  const { resolve } = setup({ page: pageMock });
  const res = await resolve(canonical);
  assert.equal(res.name, "嘟嘟动画");
  assert.deepEqual(Array.from(res.files, (f) => f.req.url), [cdn, cdn2, cdn3]);
  assert.equal(executedUrls.length, 1);
  assert.match(executedUrls[0], /cursor=2/);
});

test("page observer stubs media playback and device enumeration to prevent headless WebKit crashes", async () => {
  const { calls, resolve } = setup();
  await resolve(canonical);

  let nativePlayCalled = false;
  let nativeLoadCalled = false;
  let nativeSrcSet = false;
  let nativeAppendCalled = false;
  let nativeEnumerateCalled = false;
  const setAttrCalls = [];

  class HTMLMediaElement {
    play() { nativePlayCalled = true; }
    load() { nativeLoadCalled = true; }
    set src(_) { nativeSrcSet = true; }
    get src() { return "native"; }
  }
  class HTMLSourceElement {
    set src(_) { nativeSrcSet = true; }
    get src() { return "native"; }
  }
  class Element {
    constructor(tagName) { this.tagName = tagName; }
    setAttribute(name, value) { setAttrCalls.push([this.tagName, name, value]); }
  }
  class SourceBuffer {
    appendBuffer() { nativeAppendCalled = true; }
  }
  class MediaDevices {
    async enumerateDevices() { nativeEnumerateCalled = true; return [{ kind: "audioinput" }]; }
  }
  const mediaDevices = new MediaDevices();
  class FakeXHR { open() {} send() {} }
  const sandbox = {
    URL,
    URLSearchParams,
    location: new URL(canonical),
    fetch: async () => ({ ok: false }),
    XMLHttpRequest: FakeXHR,
    HTMLMediaElement,
    HTMLSourceElement,
    Element,
    SourceBuffer,
    MediaDevices,
    navigator: { mediaDevices },
  };
  sandbox.window = sandbox;
  runInNewContext(calls.init, sandbox);

  const video = new HTMLMediaElement();
  await video.play();
  video.load();
  video.src = "https://example.test/video.mp4";
  const source = new HTMLSourceElement();
  source.src = "https://example.test/video.mp4";
  new Element("VIDEO").setAttribute("src", "https://example.test/video.mp4");
  new Element("IMG").setAttribute("src", "https://example.test/cover.jpg");
  new SourceBuffer().appendBuffer(new Uint8Array([1]));
  const devices = await mediaDevices.enumerateDevices();

  assert.equal(nativePlayCalled, false);
  assert.equal(nativeLoadCalled, false);
  assert.equal(nativeSrcSet, false);
  assert.equal(nativeAppendCalled, false);
  assert.equal(nativeEnumerateCalled, false);
  assert.deepEqual(Array.from(devices), []);
  assert.deepEqual(setAttrCalls, [["IMG", "src", "https://example.test/cover.jpg"]]);
});

test("event-driven mode waits for ready hash signal, paginates in-page, and calls execute only once", async () => {
  const pagesByCursor = {
    0: {
      status_code: 0,
      cursor: 2,
      has_more: 1,
      aweme_list: [
        { aweme_id: id, desc: "第1集", mix_info: { mix_id: mixId, mix_name: "事件合集", statis: { current_episode: 1 } }, video: { play_addr: { url_list: [cdn] } } },
        { aweme_id: id2, desc: "第2集", mix_info: { mix_id: mixId, mix_name: "事件合集", statis: { current_episode: 2 } }, video: { play_addr: { url_list: [cdn2] } } },
      ],
    },
    2: {
      status_code: 0,
      cursor: 3,
      has_more: 0,
      aweme_list: [
        { aweme_id: id3, desc: "第3集", mix_info: { mix_id: mixId, mix_name: "事件合集", statis: { current_episode: 3 } }, video: { play_addr: { url_list: [cdn3] } } },
      ],
    },
  };

  let sandbox;
  let initScript = "";
  let executeCalls = 0;
  let unsubscribed = 0;
  const listeners = new Map();

  class EventXHR {
    open(method, url) { this._url = url; this._listeners = []; }
    setRequestHeader() {}
    addEventListener(type, fn) { if (type === "load") this._listeners.push(fn); }
    send() {
      const parsed = new URL(this._url, sandbox.location.href);
      const cursor = Number(parsed.searchParams.get("cursor"));
      const payload = pagesByCursor[cursor];
      this.status = payload ? 200 : 404;
      this.responseURL = parsed.href;
      this.responseText = payload ? JSON.stringify(payload) : "";
      for (const fn of this._listeners) fn.call(this);
      if (typeof this.onload === "function") this.onload();
    }
  }

  const pageMock = {
    on: async (event, handler) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(handler);
      return () => {
        unsubscribed++;
        listeners.get(event).delete(handler);
      };
    },
    addInitScript: async (script) => { initScript = script; },
    goto: async () => {
      const loc = new URL(canonical);
      const locationProxy = {
        get origin() { return loc.origin; },
        get pathname() { return loc.pathname; },
        get href() { return loc.href; },
        get hash() { return loc.hash; },
        set hash(val) {
          loc.hash = val;
          for (const fn of (listeners.get("url-changed") || [])) {
            fn({ url: loc.href, sameDocument: true });
          }
        },
      };
      sandbox = {
        URL,
        URLSearchParams,
        setTimeout,
        clearTimeout,
        location: locationProxy,
        XMLHttpRequest: EventXHR,
        fetch: async (url) => ({
          ok: true,
          url,
          clone: () => ({ json: async () => ({
            aweme_detail: {
              aweme_id: id,
              desc: "第1集",
              mix_info: { mix_id: mixId, mix_name: "事件合集", statis: { current_episode: 1, updated_to_episode: 3 } },
              video: { play_addr: { url_list: [cdn] } },
            },
          }) }),
        }),
      };
      sandbox.window = sandbox;
      runInNewContext(initScript, sandbox);
      // Simulate page loading detail & first mix page asynchronously after goto returns.
      setImmediate(async () => {
        await sandbox.fetch("https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=" + id);
        const initXhr = new sandbox.XMLHttpRequest();
        initXhr.open("GET", "https://www.douyin.com/aweme/v1/web/mix/aweme/?mix_id=" + mixId + "&cursor=0&count=2", true);
        initXhr.send();
      });
    },
    execute: async (fn, ...args) => {
      executeCalls++;
      const compiled = runInNewContext("(" + fn.toString() + ")", sandbox);
      return await compiled(...args);
    },
    close: async () => {},
  };

  const { resolve } = setup({ page: pageMock });
  const res = await resolve(canonical);
  assert.equal(res.name, "事件合集");
  assert.deepEqual(Array.from(res.files, (f) => f.req.url), [cdn, cdn2, cdn3]);
  assert.equal(executeCalls, 1);
  assert.equal(unsubscribed, 1);
});

test("event-driven mode times out cleanly without calling page.execute", async () => {
  let executeCalls = 0;
  let closed = 0;
  const pageMock = {
    on: async () => () => {},
    addInitScript: async () => {},
    goto: async () => {},
    execute: async () => { executeCalls++; return null; },
    close: async () => { closed++; },
  };
  const calls = { requests: [], navigation: [], closed: 0 };
  let resolve;
  const globals = {
    URL,
    AbortController,
    MessageError: Error,
    fetch: async () => mediaResponse(),
    setTimeout: (callback) => { queueMicrotask(callback); return 1; },
    clearTimeout: () => {},
    gopeed: {
      settings: { quality: "auto", resolveCollection: true },
      events: { onResolve: (handler) => { resolve = handler; } },
      runtime: { webview: { isAvailable: () => true, open: async () => pageMock } },
    },
  };
  runInNewContext(source, globals);
  await assert.rejects(async () => {
    const ctx = { req: { url: canonical } };
    await resolve(ctx);
  }, /没有读到/);
  assert.equal(executeCalls, 0);
  assert.equal(closed, 1);
});
