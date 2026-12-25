/* On-demand resources. Requests run in the video page with its existing login. */
(function (root) {
  function assetUrl(raw, cover = false) {
    try {
      const url = new URL(String(raw).replace(/^\/\//, "https://"));
      const domains = cover
        ? ["hdslb.com", "bilibili.com"]
        : ["bilivideo.com", "bilivideo.cn", "akamaized.net"];
      if (
        !/^https?:$/.test(url.protocol) ||
        url.username ||
        url.password ||
        !domains.some(
          (domain) =>
            url.hostname === domain || url.hostname.endsWith(`.${domain}`),
        )
      )
        return "";
      url.protocol = "https:";
      if (cover) url.pathname = url.pathname.split("@")[0];
      return url.href;
    } catch {
      return "";
    }
  }
  function parsePlayback(data, combined) {
    if (!data || data.is_drm || data.drm_tech_type)
      throw new Error("当前视频未提供可用的下载链接");
    const tracks = [];
    const add = (item, kind, label) => {
      if (item.drm || item.is_drm || item.contentProtection || item.content_protection)
        return;
      const candidates = [
        item.baseUrl, item.base_url, item.url,
        ...(Array.isArray(item.backupUrl) ? item.backupUrl : []),
        ...(Array.isArray(item.backup_url) ? item.backup_url : []),
      ];
      const [url, ...backups] = new Set(
        candidates.filter(Boolean).map((raw) => assetUrl(raw)).filter(Boolean),
      );
      if (url && !tracks.some((track) => track.url === url))
        tracks.push({ url, backups, kind, label });
    };
    const progressive = combined?.durl?.length && !combined.is_drm && !combined.drm_tech_type
      ? combined : data;
    const quality = progressive.support_formats?.find(
      (f) => Number(f.quality) === Number(progressive.quality),
    )?.new_description;
    for (const [index, item] of (progressive.durl || []).entries()) {
      add(
        item,
        "combined",
        [quality, "音画合一", progressive.durl.length > 1 && `分段 ${index + 1}`].filter(Boolean).join(" · "),
      );
    }
    for (const item of data.dash?.video || []) {
      const format = data.support_formats?.find(
        (f) => Number(f.quality) === Number(item.id),
      );
      const quality =
        format?.new_description ||
        format?.display_desc ||
        `${Number(item.height) || ""}P`;
      const codec = { 7: "AVC", 12: "HEVC", 13: "AV1" }[item.codecid] || "视频";
      add(
        item,
        "video",
        `${quality} · ${codec} · 仅画面`,
      );
    }
    for (const item of data.dash?.audio || []) {
      add(
        item,
        "audio",
        `音频 · ${Math.round((Number(item.bandwidth) || 0) / 1000)} kbps`,
      );
    }
    if (!tracks.length) throw new Error("未获取到链接，请先播放视频后重试");
    return tracks.slice(0, 60);
  }
  function filename(page, track) {
    const safe = (text, limit) => Array.from(String(text)
      .replace(/[<>:"/\\|?*\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, " ")
      .replace(/^[.\s]+/, "").replace(/\s+/g, " ").trim())
      .slice(0, limit).join("");
    const title = safe(page.videoTitle || "", 36) || "Bilibili";
    const part = Number(page.part) > 1 ? " P" + Number(page.part) : "";
    const ext = track.kind === "audio" ? ".m4a"
      : track.kind === "combined" && /\.flv$/i.test(new URL(track.url).pathname) ? ".flv" : ".mp4";
    return title + part + " - " + safe(track.label, 18) + ext;
  }
  // Pass data across worlds. MAIN must not depend on extension globals.
  function pageRequest(href, expected) {
    return { href, route: BiliMedia.describe(href), requested: BiliMedia.describe(expected) };
  }
  async function readPage(request, kind, includeCombined = false) {
    try {
      const originalHref = location.href;
      const { href, route, requested } = request;
      const initial = window.__INITIAL_STATE__ || {};
      if (href !== originalHref || route?.pageKind !== "video" || requested?.mediaType !== route.mediaType ||
          (route.mediaType === "video" && route.targetUrl !== requested.targetUrl))
        throw new Error("视频已切换，请重新打开面板");
      const signal = AbortSignal.timeout(6000);
      async function api(path, params) {
        const response = await fetch(
          `https://api.bilibili.com${path}?${new URLSearchParams(params)}`,
          { credentials: "include", signal },
        );
        if (!response.ok) throw new Error("获取失败，请稍后重试");
        const body = await response.json();
        if (body.code !== 0)
          throw new Error("当前视频无法获取链接，请确认已登录并可正常播放");
        return body.data || body.result;
      }
      let video = initial.videoData || {},
        cid,
        avid,
        epId,
        cover;
      if (route.mediaType === "video") {
        const id = route.mediaId;
        if (video.bvid !== id && `av${video.aid}` !== id)
          video = await api(
            "/x/web-interface/view",
            /^av/i.test(id) ? { aid: id.slice(2) } : { bvid: id },
          );
        cid = video.pages?.find((p) => Number(p.page) === Number(route.part))?.cid;
        avid = video.aid;
        cover = video.pic;
      } else {
        const ep = initial.epInfo || {};
        const ids = [`ep${ep.id}`, `ss${initial.mediaInfo?.season_id}`];
        if (!ids.includes(route.mediaId) || !ids.includes(requested.mediaId))
          throw new Error("等待当前剧集加载后重试");
        cid = ep.cid;
        avid = ep.aid;
        epId = ep.id;
        cover = ep.cover || initial.mediaInfo?.cover;
      }
      let playback, combined;
      if (kind === "download") {
        if (!cid || !avid) throw new Error("等待视频加载后重试");
        const quality = Number(window.__playinfo__?.data?.quality) || 80;
        const params = {
          avid,
          cid,
          qn: Math.min(127, Math.max(1, quality)),
          fnver: 0,
          fnval: 4048,
          fourk: 1,
        };
        if (epId) params.ep_id = epId;
        playback = await api(
          epId ? "/pgc/player/web/playurl" : "/x/player/playurl",
          params,
        );
        // Ordinary videos may also offer a separate progressive MP4 rendition.
        if (includeCombined && !epId && playback?.dash && !playback.is_drm &&
            !playback.drm_tech_type && !playback.durl?.length && location.href === originalHref) {
          combined = await api("/x/player/playurl", { ...params, fnval: 1 }).catch(() => null);
        }
      }
      if (location.href !== originalHref) throw new Error("视频已切换，请重试");
      return { cover: typeof cover === "string" ? cover : "", playback, combined, href: originalHref };
    } catch (error) {
      return {
        error:
          error.name === "TimeoutError"
            ? "获取超时，请重试"
            : error.name === "TypeError"
              ? "网络请求失败，请稍后重试"
              : error.message,
      };
    }
  }
  root.BiliResources = { assetUrl, parsePlayback, pageRequest, readPage, filename };
})(globalThis);
