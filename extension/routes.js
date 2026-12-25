/* Pure URL rules used in the isolated content script, toolbar and worker. */
(function (root) {
  const site = "https://www.bilibili.com";
  const positiveId = /^[1-9]\d*$/;

  function partOf(query) {
    const value = query.get("p") || "";
    return /^\d+$/.test(value) ? String(Math.max(1, Math.min(100000, Number(value)))) : "1";
  }

  function playlist(id, query) {
    const url = new URL(`${site}/list/${id}/`);
    const params = url.searchParams;
    const copy = (key, pattern) => {
      const value = query.get(key) || "";
      if (pattern.test(value)) params.set(key, value);
    };
    copy("bvid", /^BV\w+$/);
    copy("oid", positiveId);
    if (!params.has("bvid") && !params.has("oid")) return null;
    copy("sid", positiveId);
    copy("tid", positiveId);
    copy("sort_field", /^[a-z_]{1,32}$/);
    copy("desc", /^[01]$/);
    const part = partOf(query);
    if (part !== "1") params.set("p", part);
    return {
      pageKind: "video", mediaType: "video",
      mediaId: params.get("bvid") || `av${params.get("oid")}`,
      libraryKey: `list:${id}:${params.get("sid") || "0"}:${params.get("tid") || "0"}`,
      targetUrl: url.href, part,
    };
  }

  function describe(raw, title = "") {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const path = url.pathname.replace(/^\/(?:zh-Hans|zh-Hant|en)(?=\/)/i, "");
    if (url.hostname === "live.bilibili.com") {
      const live = path.match(/^\/(\d+)(?:\/|$)/);
      return live && {
        pageKind: "live", mediaId: live[1], part: "", libraryKey: "", title,
        targetUrl: `https://live.bilibili.com/${live[1]}`,
      };
    }
    if (!["bilibili.com", "www.bilibili.com", "m.bilibili.com"].includes(url.hostname)) return null;
    const list = path.match(/^\/list\/([1-9]\d*)\/?$/);
    if (list) {
      const found = playlist(list[1], url.searchParams);
      return found && { ...found, title };
    }
    const video = path.match(/^\/video\/(BV\w+|av\d+)\/?$/i);
    if (video) {
      const mediaId = video[1].replace(/^bv/i, "BV").replace(/^av/i, "av");
      const part = partOf(url.searchParams);
      return {
        pageKind: "video", mediaType: "video", mediaId, part, title,
        targetUrl: `${site}/video/${mediaId}/` + (part === "1" ? "" : `?p=${part}`),
        libraryKey: `video:${mediaId}`,
      };
    }
    const episode = path.match(/^\/bangumi\/play\/(ep\d+|ss\d+)\/?$/);
    return episode && {
      pageKind: "video", mediaType: "bangumi", mediaId: episode[1], part: "", title,
      targetUrl: `${site}/bangumi/play/${episode[1]}`,
      libraryKey: `bangumi:${episode[1]}`,
    };
  }

  root.BiliToolsRoutes = Object.freeze({ describe });
})(globalThis);
