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
    playback: { id, title: "示例作品", addresses: [cdn] },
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
  const item = (await resolve(canonical)).files[0];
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
    { playback: { id: "7000000000000000002", addresses: [cdn] } },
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
        addresses: [
          "https://douyinvod.com.example.test/movie.mp4",
          "https://viewer:pass@douyinvod.com/movie.mp4",
          "https://video-test.douyinvod.com:8443/movie.mp4",
          "https://127.0.0.1/example.mp4",
          cdn,
        ],
      },
    },
  });
  await resolve(canonical);
  assert.deepEqual(calls.requests.map(({ url }) => url), [cdn]);
});

test("rejects wrong content and unofficial media redirects before trying an alternate", async () => {
  const third = "https://third-test.douyinvod.com/public/mock.mp4";
  const { calls, resolve } = setup({
    view: { playback: { id, title: "../A:B\u202e", addresses: [cdn, alternate, third] } },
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
      video: { play_addr: { url_list: [cdn] } },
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
  await new Promise(setImmediate);
  assert.equal(page.__gopeedDouyinPlayback, undefined);
  await page.fetch(endpoint);
  await new Promise(setImmediate);
  assert.deepEqual(JSON.parse(JSON.stringify(page.__gopeedDouyinPlayback)), {
    id,
    title: "示例作品",
    addresses: [cdn],
  });
});
