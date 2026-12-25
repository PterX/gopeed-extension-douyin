(function () {
  const shortHost = "v.douyin.com";
  const desktopHost = "www.douyin.com";
  const videoPath = /^\/(?:share\/)?video\/(\d{16,20})\/?$/;
  const desktopCollectionPath = /^\/collection\/(\d{16,20})(?:\/\d+)?\/?$/;
  const shareMixPath = /^\/share\/mix\/detail\/(\d{16,20})\/?$/;
  const videoIdPattern = /^\d{16,20}$/;
  const redirects = new Set([301, 302, 303, 307, 308]);

  function secureUrl(value, base) {
    try {
      const url = new URL(value, base);
      if (url.protocol === "https:" && !url.username && !url.password && !url.port) {
        return url;
      }
    } catch (_) {
      // Invalid URLs are handled with the same message as unsupported links.
    }
    return null;
  }

  function canonicalUrl(id) {
    return "https://" + desktopHost + "/video/" + id;
  }

  function canonicalCollectionUrl(mixId) {
    return "https://" + desktopHost + "/collection/" + mixId;
  }

  function parsePageLink(value, base) {
    const url = secureUrl(value, base);
    if (!url) return null;

    const host = url.hostname;
    if (host === shortHost && /^\/[A-Za-z0-9_-]{1,64}\/?$/.test(url.pathname)) {
      return { short: url.origin + url.pathname };
    }
    if (host !== desktopHost && host !== "douyin.com" &&
        host !== "www.iesdouyin.com" && host !== "iesdouyin.com") {
      return null;
    }

    const match = videoPath.exec(url.pathname);
    if (match) return { id: match[1] };

    const shareMixMatch = shareMixPath.exec(url.pathname);
    if (shareMixMatch) return { mixId: shareMixMatch[1] };

    if (host === desktopHost || host === "douyin.com") {
      const collectionMatch = desktopCollectionPath.exec(url.pathname);
      if (collectionMatch) return { mixId: collectionMatch[1] };
    }

    if (host !== desktopHost) return null;
    if (!/^\/(?:user\/[^/]+|jingxuan|discover)\/?$/.test(url.pathname)) return null;

    const modalId = url.searchParams.get("modal_id");
    return videoIdPattern.test(modalId || "") ? { id: modalId } : null;
  }

  async function resolveShortLink(start) {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 5500);
    let next = start;
    try {
      for (let hop = 0; hop < 4; hop++) {
        const response = await fetch(next, {
          redirect: "manual",
          credentials: "omit",
          signal: timeout.signal,
        });
        const location = redirects.has(response.status) && response.headers.get("location");
        if (!location) break;
        const target = parsePageLink(location, next);
        if (!target) break;
        if (target.id || target.mixId) return target;
        next = target.short;
      }
    } catch (_) {
      // Preserve a readable error and keep external URLs out of extension logs.
    } finally {
      clearTimeout(timer);
      timeout.abort();
    }
    throw new MessageError("抖音分享链接未能打开，请试试对应的作品页或合集页链接。");
  }

  // Runs inside the extension's own WebView when the public page loads.
  function observePlayback(initOptions, fetchMixPage) {
    if (location.origin !== "https://www.douyin.com") return;
    const videoMatch = /^\/video\/(\d{16,20})\/?$/.exec(location.pathname);
    const collectionMatch = /^\/collection\/(\d{16,20})(?:\/\d+)?\/?$/.exec(location.pathname);
    if (!videoMatch && !collectionMatch) return;
    const opts = initOptions && typeof initOptions === "object" ? initOptions : {};
    const autoPaginate = Boolean(opts.autoPaginate);
    const resolveCollection = opts.resolveCollection !== false;
    const id = videoMatch ? videoMatch[1] : null;
    const pageMixId = collectionMatch ? collectionMatch[1] : null;
    const detailPath = "/aweme/v1/web/aweme/detail";
    const mixPath = "/aweme/v1/web/mix/aweme";
    const seriesPath = "/aweme/v1/web/series/aweme";
    const mixStates = Object.create(null);
    let activeMixId = pageMixId;
    let readySignaled = false;
    let readySeq = 0;
    let mixCollectStarted = false;
    let mixWaitTimer = null;

    function signalReady() {
      if (!autoPaginate || readySignaled) return;
      readySignaled = true;
      if (mixWaitTimer && typeof clearTimeout === "function") {
        clearTimeout(mixWaitTimer);
        mixWaitTimer = null;
      }
      const emit = () => {
        try {
          location.hash = "gopeed_douyin_ready=" + (++readySeq);
        } catch (_) {}
      };
      emit();
      if (typeof setTimeout === "function") {
        setTimeout(emit, 300);
      }
    }

    async function collectMixInPage(mixId) {
      if (mixCollectStarted) return;
      mixCollectStarted = true;
      if (mixWaitTimer && typeof clearTimeout === "function") {
        clearTimeout(mixWaitTimer);
        mixWaitTimer = null;
      }
      try {
        const state = mixStates[mixId];
        if (!state || typeof fetchMixPage !== "function") {
          signalReady();
          return;
        }
        const needFromZero = !state.requestsSeen || state.minCursorRequested === null || state.minCursorRequested > 0;
        const needMoreTail = !needFromZero && state.hasMore && Number.isInteger(state.nextCursor);
        if (needFromZero || needMoreTail) {
          const seenCursors = new Set();
          let cursor = needFromZero ? 0 : state.nextCursor;
          const pageCount = Number.isInteger(state.pageCount) && state.pageCount > 0 ? state.pageCount : 20;
          const templateUrl = state.requestUrl || state.detailRequestUrl || "";
          const preferredTransport = state.transport || state.detailTransport || "xhr";
          let endpointPath = state.endpointPath || "";
          let idParam = state.idParam || "";
          const mixDeadline = Date.now() + 18000;

          for (let pageIndex = 0; pageIndex < 25 && Date.now() < mixDeadline; pageIndex++) {
            if (seenCursors.has(cursor)) break;
            seenCursors.add(cursor);
            let result;
            try {
              result = await fetchMixPage(
                state.mixId,
                cursor,
                pageCount,
                templateUrl,
                preferredTransport,
                endpointPath,
                idParam
              );
            } catch (_) {
              break;
            }
            if (!result || !result.ok || result.count === 0) break;
            if (!endpointPath && result.endpointPath) endpointPath = result.endpointPath;
            if (!idParam && result.idParam) idParam = result.idParam;
            if (!result.hasMore) break;
            if (result.nextCursor === null || result.nextCursor === cursor) break;
            cursor = result.nextCursor;
          }
        }
      } catch (_) {}
      signalReady();
    }

    function scheduleMixCollect(mixId) {
      if (!autoPaginate || mixCollectStarted || !mixId) return;
      const state = mixStates[mixId];
      if (!state) return;
      if (state.requestsSeen > 0) {
        collectMixInPage(mixId);
        return;
      }
      if (!mixWaitTimer && typeof setTimeout === "function") {
        mixWaitTimer = setTimeout(() => {
          mixWaitTimer = null;
          collectMixInPage(mixId);
        }, 3000);
      } else if (typeof setTimeout !== "function") {
        collectMixInPage(mixId);
      }
    }

    // Prevent headless WebView from attaching or decoding media streams in GStreamer,
    // which can crash WebKitWebProcess on some videos before collection pagination completes.
    try {
      if (typeof HTMLMediaElement !== "undefined" && HTMLMediaElement.prototype) {
        HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
        HTMLMediaElement.prototype.load = function () {};
        try {
          Object.defineProperty(HTMLMediaElement.prototype, "src", {
            configurable: true,
            get() { return ""; },
            set() {},
          });
        } catch (_) {}
        try {
          Object.defineProperty(HTMLMediaElement.prototype, "srcObject", {
            configurable: true,
            get() { return null; },
            set() {},
          });
        } catch (_) {}
      }
      if (typeof HTMLSourceElement !== "undefined" && HTMLSourceElement.prototype) {
        try {
          Object.defineProperty(HTMLSourceElement.prototype, "src", {
            configurable: true,
            get() { return ""; },
            set() {},
          });
        } catch (_) {}
      }
      if (typeof Element !== "undefined" && Element.prototype && typeof Element.prototype.setAttribute === "function") {
        const originalSetAttribute = Element.prototype.setAttribute;
        Element.prototype.setAttribute = function (name, value) {
          if (/^src$/i.test(String(name)) &&
              (this.tagName === "VIDEO" || this.tagName === "AUDIO" || this.tagName === "SOURCE")) {
            return;
          }
          return originalSetAttribute.apply(this, arguments);
        };
      }
      if (typeof SourceBuffer !== "undefined" && SourceBuffer.prototype) {
        SourceBuffer.prototype.appendBuffer = function () {};
      }
      if (typeof navigator !== "undefined" && navigator.mediaDevices) {
        try {
          navigator.mediaDevices.enumerateDevices = function () { return Promise.resolve([]); };
        } catch (_) {}
        try {
          Object.defineProperty(navigator.mediaDevices, "enumerateDevices", {
            configurable: true,
            value: function () { return Promise.resolve([]); },
          });
        } catch (_) {}
      }
      if (typeof MediaDevices !== "undefined" && MediaDevices.prototype) {
        try {
          MediaDevices.prototype.enumerateDevices = function () { return Promise.resolve([]); };
        } catch (_) {}
      }
    } catch (_) {}

    function isApiRequest(address, apiPath) {
      try {
        const target = new URL(address, location.href);
        return target.protocol === "https:" &&
          !target.username &&
          !target.password &&
          !target.port &&
          /(?:^|\.)douyin\.com$/i.test(target.hostname) &&
          (target.pathname === apiPath || target.pathname === apiPath + "/");
      } catch (_) {
        return false;
      }
    }

    function isCollectionRequest(address) {
      return isApiRequest(address, mixPath) || isApiRequest(address, seriesPath);
    }

    function readPlaybackAddresses(source) {
      const addresses = new Set();
      function append(source, depth = 0) {
        if (!source || depth > 4 || addresses.size >= 15) return;
        if (typeof source === "string") {
          try {
            const address = new URL(source, location.href);
            if (/^(?:https:)?\/\//i.test(source) && address.protocol === "https:") {
              addresses.add(address.href);
            }
          } catch (_) {}
        } else if (Array.isArray(source)) {
          for (const value of source.slice(0, 12)) append(value, depth + 1);
        } else if (typeof source === "object") {
          for (const field of ["url_list", "urlList", "url", "src"]) {
            append(source[field], depth + 1);
          }
        }
      }

      append(source);
      return [...addresses];
    }

    function extractVariants(video) {
      if (!video || typeof video !== "object") return [];
      const variants = [];
      function add(addr, rate, h264) {
        if (!addr) return;
        const urls = readPlaybackAddresses(addr);
        if (!urls.length) return;
        const width = Number(addr.width || rate.width || 0);
        const height = Number(addr.height || rate.height || 0);
        const gear = /(?:^|_)([0-9]{3,4})(?:p|_|$)/i.exec(rate.gear_name || rate.gearName || "");
        variants.push({
          urls, width, height, tier: gear ? Number(gear[1]) : Math.min(width, height),
          bitrate: Number(rate.bit_rate || rate.bitRate || 0), h264,
        });
      }
      const rates = video.bit_rate || video.bitRate;
      if (Array.isArray(rates)) {
        for (const rate of rates.slice(0, 64)) {
          if (!rate || rate.is_dash || rate.isDash || (rate.format && rate.format !== "mp4")) continue;
          add(rate.play_addr || rate.playAddr, rate,
            !(rate.is_h265 || rate.is_bytevc1 || rate.isH265 || rate.isBytevc1));
        }
      }
      add(video.play_addr_h264 || video.playAddrH264, {}, true);
      add(video.play_addr || video.playAddr, {}, false);
      return variants;
    }

    function readMixMeta(source) {
      const info = source && (source.mix_info || source.mixInfo || source.series_info || source.seriesInfo);
      if (!info || typeof info !== "object") return null;
      const mixId = String(info.mix_id || info.mixId || info.series_id || info.seriesId || "");
      if (!/^\d{10,24}$/.test(mixId)) return null;
      const stat = info.statis || info.stat || info.stats || {};
      const episode = Number(
        stat.current_episode || stat.currentEpisode ||
        info.current_episode || info.currentEpisode || 0
      );
      const total = Number(
        stat.updated_to_episode || stat.updatedToEpisode ||
        info.updated_to_episode || info.updatedToEpisode || 0
      );
      const rawName = info.mix_name || info.mixName || info.series_name || info.seriesName;
      return {
        mixId,
        mixName: typeof rawName === "string" ? rawName : "",
        episode: Number.isInteger(episode) && episode > 0 ? episode : 0,
        total: Number.isInteger(total) && total > 0 ? total : 0,
      };
    }

    function ensureMixState(mixId) {
      if (!mixStates[mixId]) {
        mixStates[mixId] = {
          mixId,
          mixName: "",
          total: 0,
          requestUrl: "",
          endpointPath: "",
          idParam: "",
          transport: "",
          detailRequestUrl: "",
          detailTransport: "",
          pageCount: 20,
          requestsSeen: 0,
          minCursorRequested: null,
          highestRequestCursor: -1,
          nextCursor: null,
          hasMore: false,
          nextOrder: 0,
          items: Object.create(null),
        };
      }
      return mixStates[mixId];
    }

    function upsertMixItem(state, itemId, title, episode, variants, fromDetail) {
      if (!/^\d{16,20}$/.test(itemId) || !variants.length) return;
      const existing = state.items[itemId];
      if (!existing) {
        state.items[itemId] = {
          id: itemId,
          title: typeof title === "string" ? title : "",
          episode: episode || 0,
          order: state.nextOrder++,
          variants,
          fromDetail: Boolean(fromDetail),
        };
        return;
      }
      if (episode > 0 && !existing.episode) existing.episode = episode;
      if (fromDetail) {
        existing.variants = variants;
        if (typeof title === "string" && title) existing.title = title;
        existing.fromDetail = true;
      } else {
        if (!existing.title && typeof title === "string") existing.title = title;
        if (!existing.fromDetail && variants.length > existing.variants.length) {
          existing.variants = variants;
        }
      }
    }

    function publishMix(state) {
      const items = Object.keys(state.items).map((key) => {
        const item = state.items[key];
        return {
          id: item.id,
          title: item.title,
          episode: item.episode,
          order: item.order,
          variants: item.variants,
        };
      });
      window.__gopeedDouyinMix = {
        mixId: state.mixId,
        mixName: state.mixName,
        total: state.total,
        requestUrl: state.requestUrl,
        endpointPath: state.endpointPath,
        idParam: state.idParam,
        transport: state.transport,
        detailRequestUrl: state.detailRequestUrl,
        detailTransport: state.detailTransport,
        pageCount: state.pageCount,
        requestsSeen: state.requestsSeen,
        minCursorRequested: state.minCursorRequested,
        nextCursor: state.nextCursor,
        hasMore: state.hasMore,
        items,
      };
    }

    function acceptDetail(body, reqUrl, transport) {
      if (!id) return;
      const detail = body && body.aweme_detail;
      if (!detail || String(detail.aweme_id) !== id || !detail.video) return;
      const variants = extractVariants(detail.video);
      if (variants.length) {
        // Keep only fields needed for this download. The response stays on the page.
        window.__gopeedDouyinPlayback = { id, title: detail.desc, variants };
      }
      const meta = readMixMeta(detail);
      if (meta) {
        activeMixId = meta.mixId;
        const state = ensureMixState(meta.mixId);
        if (meta.mixName && !state.mixName) state.mixName = meta.mixName;
        if (meta.total > state.total) state.total = meta.total;
        if (reqUrl) state.detailRequestUrl = reqUrl;
        if (transport) state.detailTransport = transport;
        if (variants.length) {
          upsertMixItem(state, id, detail.desc, meta.episode, variants, true);
        }
        publishMix(state);
        if (resolveCollection) {
          scheduleMixCollect(meta.mixId);
        } else if (variants.length) {
          signalReady();
        }
      } else if (variants.length) {
        signalReady();
      }
    }

    function acceptMix(body, reqUrl, transport) {
      if (!body || typeof body !== "object") return;
      if (body.status_code !== undefined && Number(body.status_code) !== 0) return;
      const list = Array.isArray(body.aweme_list) ? body.aweme_list
        : (Array.isArray(body.awemeList) ? body.awemeList : null);
      if (!list) return;

      let reqMixId = "";
      let reqCursor = null;
      let reqCount = 0;
      let endpointPath = "";
      let idParam = "";
      try {
        const parsed = new URL(reqUrl, location.href);
        if (parsed.pathname === seriesPath || parsed.pathname === seriesPath + "/") {
          endpointPath = seriesPath + "/";
          idParam = "series_id";
        } else if (parsed.pathname === mixPath || parsed.pathname === mixPath + "/") {
          endpointPath = mixPath + "/";
          idParam = "mix_id";
        }
        const paramMixId = parsed.searchParams.get("mix_id") || parsed.searchParams.get("series_id") || "";
        if (/^\d{10,24}$/.test(paramMixId)) reqMixId = paramMixId;
        const rawReqCursor = parsed.searchParams.get("cursor");
        if (rawReqCursor !== null && rawReqCursor !== "") {
          const num = Number(rawReqCursor);
          if (Number.isInteger(num) && num >= 0) reqCursor = num;
        }
        const numCount = Number(parsed.searchParams.get("count") || 0);
        if (Number.isInteger(numCount) && numCount > 0) reqCount = numCount;
      } catch (_) {}

      const topMeta = readMixMeta(body);
      let mixId = reqMixId || (topMeta && topMeta.mixId) || "";
      if (!mixId) {
        for (const item of list.slice(0, 10)) {
          const itemMeta = readMixMeta(item);
          if (itemMeta) {
            mixId = itemMeta.mixId;
            break;
          }
        }
      }
      if (!mixId) mixId = pageMixId || "";
      if (!mixId) return;
      if (activeMixId && mixId !== activeMixId) return;

      const state = ensureMixState(mixId);
      state.requestsSeen += 1;
      if (reqUrl) state.requestUrl = reqUrl;
      if (endpointPath) state.endpointPath = endpointPath;
      if (idParam) state.idParam = idParam;
      if (transport) state.transport = transport;
      if (reqCount > 0) state.pageCount = Math.min(20, Math.max(12, reqCount));
      if (reqCursor !== null) {
        state.minCursorRequested = state.minCursorRequested === null
          ? reqCursor : Math.min(state.minCursorRequested, reqCursor);
      }
      if (topMeta) {
        if (topMeta.mixName && !state.mixName) state.mixName = topMeta.mixName;
        if (topMeta.total > state.total) state.total = topMeta.total;
      }

      const rawNext = body.cursor !== undefined ? body.cursor : body.max_cursor;
      const nextCursor = rawNext !== undefined && rawNext !== null && rawNext !== ""
        ? Number(rawNext) : null;
      const hasMore = Boolean(body.has_more);
      const cursorKey = reqCursor !== null ? reqCursor : 0;
      if (cursorKey >= state.highestRequestCursor) {
        state.highestRequestCursor = cursorKey;
        state.nextCursor = Number.isFinite(nextCursor) && nextCursor >= 0 ? nextCursor : null;
        state.hasMore = hasMore;
      }

      for (const item of list.slice(0, 100)) {
        if (!item || Number(item.aweme_type) === 68 || (Array.isArray(item.images) && item.images.length > 0)) {
          continue;
        }
        const itemId = String((item.aweme_id || item.awemeId) || "");
        if (!/^\d{16,20}$/.test(itemId)) continue;
        const itemMeta = readMixMeta(item);
        if (itemMeta && itemMeta.mixId && itemMeta.mixId !== mixId) continue;
        if (itemMeta) {
          if (itemMeta.mixName && !state.mixName) state.mixName = itemMeta.mixName;
          if (itemMeta.total > state.total) state.total = itemMeta.total;
        }
        const variants = item && item.video ? extractVariants(item.video) : [];
        if (variants.length) {
          upsertMixItem(state, itemId, item.desc, itemMeta ? itemMeta.episode : 0, variants, false);
        }
      }

      if (activeMixId === mixId) {
        publishMix(state);
        if (pageMixId && state.requestsSeen > 0 && Object.keys(state.items).length > 0) {
          scheduleMixCollect(mixId);
        } else if (!pageMixId && resolveCollection && window.__gopeedDouyinPlayback) {
          scheduleMixCollect(mixId);
        }
      }
    }

    Object.defineProperty(window, "__gopeedDouyinAcceptMix", {
      value: acceptMix,
      configurable: true,
    });

    const originalFetch = window.fetch;
    window.fetch = function (...args) {
      return originalFetch.apply(this, args).then((response) => {
        if (response.ok) {
          if (isApiRequest(response.url, detailPath)) {
            response.clone().json().then((data) => acceptDetail(data, response.url, "fetch"), () => {}).catch(() => {});
          } else if (isCollectionRequest(response.url)) {
            response.clone().json().then((data) => acceptMix(data, response.url, "fetch"), () => {}).catch(() => {});
          }
        }
        return response;
      });
    };

    const requestUrls = new WeakMap();
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (...args) {
      requestUrls.set(this, args[1]);
      return originalOpen.apply(this, args);
    };
    XMLHttpRequest.prototype.send = function (...args) {
      const reqUrl = requestUrls.get(this);
      if (isApiRequest(reqUrl, detailPath) || isCollectionRequest(reqUrl)) {
        this.addEventListener("load", () => {
          if (this.status !== 200) return;
          const finalUrl = this.responseURL || reqUrl;
          const isDetail = isApiRequest(finalUrl, detailPath);
          const isMix = !isDetail && isCollectionRequest(finalUrl);
          if (!isDetail && !isMix) return;
          try {
            const data = this.responseType === "json" ? this.response : JSON.parse(this.responseText);
            if (isDetail) acceptDetail(data, finalUrl, "xhr");
            else acceptMix(data, finalUrl, "xhr");
          } catch (_) {}
        }, { once: true });
      }
      return originalSend.apply(this, args);
    };
  }

  // Runs inside the WebView after the page loads to fetch additional collection pages
  // through the page's own network stack.
  async function fetchMixPageInPage(mixId, cursor, count, templateUrl, preferredTransport, endpointPath, idParam) {
    const candidates = endpointPath && idParam
      ? [{ path: endpointPath, param: idParam }]
      : [
          { path: "/aweme/v1/web/series/aweme/", param: "series_id" },
          { path: "/aweme/v1/web/mix/aweme/", param: "mix_id" },
        ];

    function buildUrl(candidate, sameOrigin) {
      const base = new URL(templateUrl || candidate.path, location.href);
      const params = new URLSearchParams(base.search);
      for (const key of ["aweme_id", "mix_id", "series_id", "a_bogus", "X-Bogus", "x-bogus", "_signature"]) {
        params.delete(key);
      }
      if (!params.get("device_platform")) params.set("device_platform", "webapp");
      if (!params.get("aid")) params.set("aid", "6383");
      if (!params.get("channel")) params.set("channel", "channel_pc_web");
      if (candidate.param === "series_id") {
        params.set("pull_type", "2");
        if (!params.get("source")) params.set("source", "playlet_homepage_hot");
      }
      params.set(candidate.param, String(mixId));
      params.set("cursor", String(cursor));
      params.set("count", String(count));
      const pathAndQuery = candidate.path + "?" + params.toString();
      if (sameOrigin) return pathAndQuery;
      if (base.protocol === "https:" && !base.username && !base.password && !base.port &&
          /(?:^|\.)douyin\.com$/i.test(base.hostname) && base.origin !== location.origin) {
        return base.origin + pathAndQuery;
      }
      return null;
    }

    function requestViaXhr(url) {
      return new Promise((resolve) => {
        let settled = false;
        const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
        try {
          const xhr = new XMLHttpRequest();
          xhr.open("GET", url, true);
          xhr.withCredentials = true;
          xhr.timeout = 5000;
          xhr.setRequestHeader("Accept", "application/json, text/plain, */*");
          xhr.onload = () => {
            if (xhr.status !== 200) return finish(null);
            try {
              finish(xhr.responseType === "json" ? xhr.response : JSON.parse(xhr.responseText));
            } catch (_) {
              finish(null);
            }
          };
          xhr.onerror = () => finish(null);
          xhr.ontimeout = () => finish(null);
          xhr.send();
        } catch (_) {
          finish(null);
        }
      });
    }

    async function requestViaFetch(url) {
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
      try {
        const response = await window.fetch(url, {
          method: "GET",
          credentials: "include",
          headers: { Accept: "application/json, text/plain, */*" },
          signal: controller ? controller.signal : undefined,
        });
        if (!response.ok) return null;
        return await response.json();
      } catch (_) {
        return null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    const transports = preferredTransport === "fetch"
      ? [{ name: "fetch", run: requestViaFetch }, { name: "xhr", run: requestViaXhr }]
      : [{ name: "xhr", run: requestViaXhr }, { name: "fetch", run: requestViaFetch }];

    for (const candidate of candidates) {
      const urls = [buildUrl(candidate, true), buildUrl(candidate, false)].filter(Boolean);
      for (const url of urls) {
        for (const { name, run } of transports) {
          const data = await run(url);
          if (!data || typeof data !== "object") continue;
          if (data.status_code !== undefined && Number(data.status_code) !== 0) continue;
          const list = Array.isArray(data.aweme_list) ? data.aweme_list
            : (Array.isArray(data.awemeList) ? data.awemeList : null);
          if (!list) continue;
          if (typeof window.__gopeedDouyinAcceptMix === "function") {
            try {
              window.__gopeedDouyinAcceptMix(data, new URL(url, location.href).href, name);
            } catch (_) {}
          }
          // Let the initScript observer finish processing cloned fetch responses.
          await new Promise((resolve) => setTimeout(resolve, 0));
          const rawNext = data.cursor !== undefined ? data.cursor : data.max_cursor;
          const nextCursor = rawNext !== undefined && rawNext !== null && rawNext !== ""
            ? Number(rawNext) : null;
          return {
            ok: true,
            count: list.length,
            hasMore: Boolean(data.has_more),
            nextCursor: Number.isFinite(nextCursor) && nextCursor >= 0 ? nextCursor : null,
            endpointPath: candidate.path,
            idParam: candidate.param,
          };
        }
      }
    }
    return { ok: false };
  }

  async function collectAllMixPages(page, initialMix, deadline) {
    let mix = initialMix;
    if (!mix || !mix.mixId) return mix;

    // If the page hasn't finished its own initial collection request yet, wait briefly.
    if (!mix.requestsSeen) {
      const waitUntil = Math.min(deadline - 24000, Date.now() + 3150);
      for (let attempt = 0; attempt < 7 && Date.now() < waitUntil; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 450));
        const latest = await page.execute(() => window.__gopeedDouyinMix || null);
        if (latest && latest.mixId === mix.mixId) {
          mix = latest;
          if (mix.requestsSeen > 0) break;
        }
      }
    }

    const needFromZero = !mix.requestsSeen || mix.minCursorRequested === null || mix.minCursorRequested > 0;
    const needMoreTail = !needFromZero && mix.hasMore && Number.isInteger(mix.nextCursor);
    if (!needFromZero && !needMoreTail) return mix;

    const seenCursors = new Set();
    let cursor = needFromZero ? 0 : mix.nextCursor;
    const pageCount = Number.isInteger(mix.pageCount) && mix.pageCount > 0 ? mix.pageCount : 20;
    const templateUrl = mix.requestUrl || mix.detailRequestUrl || "";
    const preferredTransport = mix.transport || mix.detailTransport || "xhr";
    let endpointPath = mix.endpointPath || "";
    let idParam = mix.idParam || "";
    const mixDeadline = Math.min(deadline - 20000, Date.now() + 18000);

    for (let pageIndex = 0; pageIndex < 25 && Date.now() < mixDeadline; pageIndex++) {
      if (seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
      let result;
      try {
        result = await page.execute(
          fetchMixPageInPage,
          mix.mixId,
          cursor,
          pageCount,
          templateUrl,
          preferredTransport,
          endpointPath,
          idParam
        );
      } catch (_) {
        break;
      }
      if (!result || !result.ok || result.count === 0) break;
      if (!endpointPath && result.endpointPath) endpointPath = result.endpointPath;
      if (!idParam && result.idParam) idParam = result.idParam;
      if (!result.hasMore) break;
      if (result.nextCursor === null || result.nextCursor === cursor) break;
      cursor = result.nextCursor;
    }

    try {
      const latest = await page.execute(() => window.__gopeedDouyinMix || null);
      if (latest && latest.mixId === mix.mixId) mix = latest;
    } catch (_) {}
    return mix;
  }

  async function waitForReadySignal(page, timeoutMs) {
    let settled = false;
    let timer = null;
    let unsubscribe = null;
    let resolveReady;
    const readyPromise = new Promise((resolve) => { resolveReady = resolve; });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolveReady(value);
    };
    unsubscribe = await page.on("url-changed", (event) => {
      const eventUrl = event && typeof event.url === "string" ? event.url : "";
      if (eventUrl.includes("#gopeed_douyin_ready=")) {
        finish(true);
      }
    });
    return {
      wait: () => {
        if (!settled) {
          timer = setTimeout(() => finish(false), Math.max(1000, timeoutMs));
        }
        return readyPromise;
      },
      cleanup: () => {
        finish(false);
        if (typeof unsubscribe === "function") {
          try { unsubscribe(); } catch (_) {}
        }
      },
    };
  }

  async function readPageData(webview, target, resolveCollection, deadline) {
    let page;
    const isCollectionPage = Boolean(target.mixId && !target.id);
    const url = isCollectionPage ? canonicalCollectionUrl(target.mixId) : canonicalUrl(target.id);
    let signalWatcher = null;
    try {
      page = await webview.open({ headless: true, title: "抖音视频下载" });
      const useEventReady = typeof page.on === "function";
      const initOpts = {
        autoPaginate: useEventReady,
        resolveCollection: Boolean(resolveCollection),
      };
      await page.addInitScript(
        "(" + observePlayback.toString() + ")(" + JSON.stringify(initOpts) + ", " + fetchMixPageInPage.toString() + ")"
      );

      if (useEventReady) {
        // Avoid calling synchronous page.execute() while Douyin's __ac_nonce challenge page
        // may reload or while collection pagination is running; wait asynchronously via
        // url-changed hash signal, then perform a single fast in-memory read.
        const waitBudget = Math.min(30000, Math.max(5000, deadline - Date.now() - 8000));
        signalWatcher = await waitForReadySignal(page, waitBudget);
        await page.goto(url, { waitUntil: "domcontentloaded", timeoutMs: 15000 });
        const ready = await signalWatcher.wait();
        if (ready) {
          const view = await page.execute(() => ({
            origin: location.origin,
            path: location.pathname,
            playback: window.__gopeedDouyinPlayback || null,
            mix: window.__gopeedDouyinMix || null,
          }));
          if (view && view.origin === "https://" + desktopHost) {
            if (isCollectionPage) {
              const match = desktopCollectionPath.exec(view.path);
              if (match && match[1] === target.mixId &&
                  view.mix && view.mix.mixId === target.mixId &&
                  Array.isArray(view.mix.items) && view.mix.items.length > 0) {
                return { playback: null, mix: view.mix };
              }
            } else {
              const match = videoPath.exec(view.path);
              if (match && match[1] === target.id &&
                  view.playback && view.playback.id === target.id &&
                  Array.isArray(view.playback.variants)) {
                const fullMix = resolveCollection && view.mix && view.mix.mixId ? view.mix : null;
                return { playback: view.playback, mix: fullMix };
              }
            }
          }
        }
      } else {
        await page.goto(url, { waitUntil: "domcontentloaded", timeoutMs: 12000 });

        for (let attempt = 0; attempt < 18; attempt++) {
          let view;
          try {
            view = await page.execute(() => ({
              origin: location.origin,
              path: location.pathname,
              playback: window.__gopeedDouyinPlayback || null,
              mix: window.__gopeedDouyinMix || null,
            }));
          } catch (_) {
            if (attempt < 17) await new Promise((resolve) => setTimeout(resolve, 450));
            continue;
          }
          if (view.origin !== "https://" + desktopHost) break;

          if (isCollectionPage) {
            const match = desktopCollectionPath.exec(view.path);
            if (!match || match[1] !== target.mixId) break;
            if (view.mix && view.mix.mixId === target.mixId &&
                view.mix.requestsSeen > 0 && Array.isArray(view.mix.items) && view.mix.items.length > 0) {
              const fullMix = await collectAllMixPages(page, view.mix, deadline);
              return { playback: null, mix: fullMix };
            }
          } else {
            const match = videoPath.exec(view.path);
            if (!match || match[1] !== target.id) break;
            if (view.playback && view.playback.id === target.id && Array.isArray(view.playback.variants)) {
              let fullMix = null;
              if (resolveCollection && view.mix && view.mix.mixId) {
                fullMix = await collectAllMixPages(page, view.mix, deadline);
              }
              return { playback: view.playback, mix: fullMix };
            }
          }
          if (attempt < 17) await new Promise((resolve) => setTimeout(resolve, 450));
        }
      }
    } catch (_) {
      // A page that cannot load and a page with no public playback data both fail here.
    } finally {
      if (signalWatcher) signalWatcher.cleanup();
      if (page) {
        try { await page.close(); } catch (_) {}
      }
    }
    throw new MessageError(isCollectionPage
      ? "没有读到这个公开合集的视频。请确认链接有效，且退出抖音账号后也能访问。"
      : "没有读到这条公开作品的视频。请确认链接有效，且退出抖音账号后也能播放。");
  }

  function mediaLink(value, base) {
    const url = secureUrl(value, base);
    if (!url) return null;
    const cdn = /(?:^|\.)(?:douyinvod\.com|douyincdn\.com)$/i.test(url.hostname);
    const player = url.hostname === desktopHost && /^\/aweme\/v\d+\/play\/?$/.test(url.pathname);
    return (cdn || player) ? url.href : null;
  }

  async function mediaPrefixIsMp4(stream) {
    if (!stream || typeof stream.getReader !== "function") return false;
    const reader = stream.getReader();
    const prefix = [];
    try {
      while (prefix.length < 12) {
        const { value, done } = await reader.read();
        if (done) return false;
        for (const byte of value.subarray(0, 12 - prefix.length)) prefix.push(byte);
      }
      const boxSize = prefix[0] * 0x1000000 + prefix[1] * 0x10000 + prefix[2] * 0x100 + prefix[3];
      return boxSize >= 12 && String.fromCharCode(...prefix.slice(4, 8)) === "ftyp";
    } finally {
      try { await reader.cancel(); } catch (_) {}
    }
  }

  async function checkMedia(start, referer, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let url = start;
    try {
      for (let hop = 0; hop < 3; hop++) {
        const response = await fetch(url, {
          redirect: "manual",
          credentials: "omit",
          signal: controller.signal,
          headers: { Referer: referer, Range: "bytes=0-63" },
        });
        if (redirects.has(response.status)) {
          const location = response.headers.get("location");
          if (response.body) await response.body.cancel();
          url = location && mediaLink(location, url);
          if (!url) return null;
          continue;
        }
        if ((response.status !== 200 && response.status !== 206) ||
            !await mediaPrefixIsMp4(response.body)) return null;
        const totalLength = response.status === 206
          ? /\/(\d+)$/.exec(response.headers.get("content-range") || "")?.[1]
          : response.headers.get("content-length");
        const bytes = Number(totalLength);
        return { url, size: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0 };
      }
    } catch (_) {
      // Another official media address can still be tried.
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
    return null;
  }

  function fileTitle(value, maxLength = 70) {
    if (typeof value !== "string") return "抖音视频";
    const safe = value.replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
      .replace(/\s+/g, " ").replace(/^[ .]+|[ .]+$/g, "");
    return [...safe].slice(0, maxLength).join("").trim() || "抖音视频";
  }

  function qualityGroups(variants) {
    const groups = new Map();
    const seen = new Set();
    for (const v of variants) {
      const tier = Number.isInteger(v.tier) && v.tier > 0 && v.tier <= 9999 ? v.tier : 0;
      for (const raw of (v.urls || []).slice(0, 15)) {
        const url = mediaLink(raw);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        if (!groups.has(tier)) groups.set(tier, []);
        groups.get(tier).push({ ...v, url });
      }
    }
    for (const group of groups.values()) {
      group.sort((a, b) => Number(b.h264) - Number(a.h264) || b.bitrate - a.bitrate);
    }
    return groups;
  }

  function label(tier) {
    return tier ? tier + "P" : "原播放地址（档位未知）";
  }

  function buildFilename(title, id, variant, tier, downgraded, prefix = "", maxTitleLength = 70) {
    const dimensions = variant.width && variant.height ? " " + variant.width + "x" + variant.height : "";
    const suffix = tier || downgraded
      ? " [" + (downgraded ? "自动降档 " : "") + label(tier) + dimensions + "]" : "";
    return prefix + fileTitle(title, maxTitleLength) + " [" + id + "]" + suffix + ".mp4";
  }

  async function resolveSingleFile(item, quality, deadline, options = {}) {
    const referer = canonicalUrl(item.id);
    const groups = qualityGroups(item.variants || []);
    const tiers = [...groups.keys()].sort((a, b) => b - a);
    const auto = quality === "auto";
    const available = tiers.map(label).join("、") || "无";
    const selected = tiers.filter((t) => auto || (t && String(t) === quality));
    if (!auto && !selected.length) {
      return { ok: false, reason: "unavailable", tiers, available };
    }
    if (!selected.length) {
      return { ok: false, reason: "failed", tiers, available };
    }

    const maxUrlsPerTier = options.maxUrlsPerTier || 4;
    const perRequestCapMs = options.perRequestCapMs || 3500;
    const prefix = options.prefix || "";
    const maxTitleLength = options.maxTitleLength || 70;

    if (options.verifyDeadline && Date.now() >= options.verifyDeadline) {
      const topTier = selected[0];
      const topVariant = groups.get(topTier)[0];
      const filename = buildFilename(item.title, item.id, topVariant, topTier, false, prefix, maxTitleLength);
      return {
        ok: true,
        tiers,
        file: {
          name: filename,
          size: 0,
          req: { url: topVariant.url, extra: { header: { Referer: referer } } },
        },
      };
    }

    // Share the remaining event time across tiers, reserving time for lower ones.
    for (const [index, tier] of selected.entries()) {
      const limit = options.verifyDeadline ? Math.min(deadline, options.verifyDeadline) : deadline;
      const remaining = limit - Date.now();
      const until = Date.now() + Math.floor(remaining / (selected.length - index));
      for (const v of groups.get(tier).slice(0, maxUrlsPerTier)) {
        const timeoutMs = Math.min(perRequestCapMs, until - Date.now());
        if (timeoutMs < 1) break;
        const media = await checkMedia(v.url, referer, timeoutMs);
        if (!media) continue;
        const downgraded = auto && tier < tiers[0];
        const filename = buildFilename(item.title, item.id, v, tier, downgraded, prefix, maxTitleLength);
        return {
          ok: true,
          tiers,
          file: {
            name: filename,
            size: media.size,
            req: { url: media.url, extra: { header: { Referer: referer } } },
          },
        };
      }
    }
    return { ok: false, reason: "failed", tiers, available };
  }

  function sortCollectionItems(items, playback) {
    const byId = new Map();
    for (const item of items || []) {
      if (!item || !videoIdPattern.test(String(item.id || ""))) continue;
      if (!Array.isArray(item.variants) || !item.variants.length) continue;
      byId.set(String(item.id), {
        id: String(item.id),
        title: item.title,
        episode: Number.isInteger(item.episode) && item.episode > 0 ? item.episode : 0,
        order: Number.isInteger(item.order) ? item.order : byId.size,
        variants: item.variants,
      });
    }
    if (playback && videoIdPattern.test(String(playback.id || "")) &&
        Array.isArray(playback.variants) && playback.variants.length && !byId.has(String(playback.id))) {
      byId.set(String(playback.id), {
        id: String(playback.id),
        title: playback.title,
        episode: 0,
        order: byId.size,
        variants: playback.variants,
      });
    }
    return [...byId.values()].sort((a, b) => {
      if (a.episode && b.episode && a.episode !== b.episode) return a.episode - b.episode;
      if (a.episode && !b.episode) return -1;
      if (!a.episode && b.episode) return 1;
      return a.order - b.order;
    });
  }

  async function resolveCollectionFiles(items, quality, deadline) {
    const maxNumber = Math.max(items.length, ...items.map((item) => item.episode || 0));
    const padWidth = Math.max(2, String(maxNumber).length);
    const verifyDeadline = deadline - 3000;
    const concurrency = Math.min(8, items.length);
    const results = new Array(items.length);
    const allTiers = new Set();
    let hadUnavailable = false;
    let nextIndex = 0;

    async function worker() {
      while (nextIndex < items.length) {
        const index = nextIndex++;
        const item = items[index];
        const episodeNumber = item.episode || (index + 1);
        const prefix = String(episodeNumber).padStart(padWidth, "0") + " - ";
        const outcome = await resolveSingleFile(item, quality, deadline, {
          maxUrlsPerTier: 3,
          perRequestCapMs: 2500,
          verifyDeadline,
          prefix,
          maxTitleLength: 55,
        });
        for (const t of outcome.tiers || []) allTiers.add(t);
        if (outcome.ok) {
          results[index] = outcome.file;
        } else if (outcome.reason === "unavailable") {
          hadUnavailable = true;
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const files = results.filter(Boolean);
    const available = [...allTiers].sort((a, b) => b - a).map(label).join("、") || "无";
    return { files, available, hadUnavailable };
  }

  gopeed.events.onResolve(async (ctx) => {
    const deadline = Date.now() + 55000;
    const parsed = parsePageLink(ctx.req.url);
    if (!parsed) throw new MessageError("请粘贴一条国内抖音的 HTTPS 视频链接或合集链接。");
    const webview = gopeed.runtime && gopeed.runtime.webview;
    if (!webview || !webview.isAvailable()) {
      throw new MessageError("需要支持内置网页的 Gopeed 2.0 或更新版本。");
    }

    const target = parsed.short ? await resolveShortLink(parsed.short) : parsed;
    const resolveCollection = target.mixId ? true : gopeed.settings?.resolveCollection !== false;
    const { playback, mix } = await readPageData(webview, target, resolveCollection, deadline);
    const quality = gopeed.settings?.quality || "auto";
    const auto = quality === "auto";

    const collectionItems = mix && Array.isArray(mix.items)
      ? sortCollectionItems(mix.items, playback)
      : [];

    if (collectionItems.length > 1) {
      const { files, available, hadUnavailable } = await resolveCollectionFiles(
        collectionItems,
        quality,
        deadline
      );
      if (files.length > 1) {
        const folderName = fileTitle(
          mix.mixName || (playback && playback.title) || ("抖音合集 " + mix.mixId),
          70
        );
        ctx.res = { name: folderName, files };
        return;
      }
      if (files.length === 1) {
        ctx.res = { name: "", files };
        return;
      }
      if (!auto) {
        throw new MessageError(hadUnavailable
          ? "指定画质不可用。可选档位：" + available + "。请重新选择。"
          : "指定画质的地址检查失败。页面提供：" + available + "。请重新选择。");
      }
      throw new MessageError("所有可尝试的画质均失败，请稍后重试。");
    }

    const singleItem = playback || collectionItems[0];
    if (!singleItem) {
      throw new MessageError("没有读到这条公开作品的视频。请确认链接有效，且退出抖音账号后也能播放。");
    }

    const outcome = await resolveSingleFile(singleItem, quality, deadline);
    if (outcome.ok) {
      ctx.res = { name: "", files: [outcome.file] };
      return;
    }
    if (!auto) {
      throw new MessageError(outcome.reason === "unavailable"
        ? "指定画质不可用。可选档位：" + outcome.available + "。请重新选择。"
        : "指定画质的地址检查失败。页面提供：" + outcome.available + "。请重新选择。");
    }
    throw new MessageError("所有可尝试的画质均失败，请稍后重试。");
  });
})();
