/* Shared URL and library rules. No network access or page-owned code execution. */
(function (root) {
  function number(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  function coverUrl(raw) {
    if (typeof raw !== "string" || raw.length > 2048) return "";
    try {
      const url = new URL(raw.replace(/^\/\//, "https://"));
      if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port ||
          !["hdslb.com", "biliimg.com"].some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) return "";
      url.protocol = "https:";
      url.hash = "";
      return url.href;
    } catch { return ""; }
  }
  function frameRate(raw) {
    const parts = String(raw ?? "").split("/");
    const rate =
      parts.length === 2 ? Number(parts[0]) / Number(parts[1]) : Number(raw);
    return Number.isFinite(rate) && rate >= 1 && rate <= 240 ? rate : 0;
  }
  const { describe } = root.BiliToolsRoutes;
  function canonical(raw) {
    return describe(raw)?.targetUrl || "";
  }
  function findEntry(entries, page) {
    return entries.find(
      (entry) =>
        (entry.libraryKey || entry.id) === page.libraryKey ||
        (!page.libraryKey?.startsWith("list:") &&
          !(entry.libraryKey || entry.id)?.startsWith("list:") && entry.mediaIds?.includes(page.mediaId)),
    );
  }
  function watchEntry(page, previous, updatedAt = Date.now()) {
    const media = describe(page.targetUrl);
    if (!media || media.pageKind !== "video")
      throw new Error("请先打开视频或番剧");
    const id = previous?.id || page.libraryKey || media.libraryKey;
    return {
      id,
      title: String(
        page.collectionTitle ||
          previous?.title ||
          page.videoTitle ||
          "Bilibili 视频",
      ).slice(0, 200),
      mediaIds: [
        ...new Set([
          ...(previous?.mediaIds || []),
          ...(page.memberIds || []),
          page.mediaId,
        ]),
      ]
        .filter(Boolean)
        .slice(0, 3000),
      videoTitle: String(page.videoTitle || "").slice(0, 200),
      coverUrl: coverUrl(page.coverUrl) || (previous?.mediaId === media.mediaId ? coverUrl(previous.coverUrl) : ""),
      episodeTitle: String(page.episodeTitle || "").slice(0, 120),
      mediaId: media.mediaId,
      mediaType: media.mediaType,
      part: media.part,
      targetUrl: media.targetUrl,
      currentTime: Math.max(0, number(page.currentTime)),
      duration: Math.max(0, number(page.duration)),
      playbackRate: Math.min(16, Math.max(0.1, number(page.playbackRate, 1))),
      updatedAt,
      addedAt: previous?.addedAt || Date.now(),
    };
  }
  function pageMetadata(data) {
    return {
      coverUrl: coverUrl(data.coverUrl),
      videoTitle:
        typeof data.videoTitle === "string"
          ? data.videoTitle.slice(0, 200)
          : "",
      frameRate: frameRate(data.frameRate),
      episodeTitle:
        typeof data.episodeTitle === "string"
          ? data.episodeTitle.slice(0, 120)
          : "",
      collectionTitle:
        typeof data.collectionTitle === "string"
          ? data.collectionTitle.slice(0, 200)
          : "",
      libraryKey: /^(ugc|season):\d+$/.test(data.libraryKey)
        ? data.libraryKey
        : "",
      episodeId: /^ep\d+$/.test(data.episodeId) ? data.episodeId : "",
      memberIds: Array.isArray(data.memberIds)
        ? data.memberIds
            .filter(
              (x) => typeof x === "string" && /^(BV\w+|av\d+|ep\d+)$/.test(x),
            )
            .slice(0, 3000)
        : [],
    };
  }
  function findVideo() {
    const roots = [document];
    const candidates = [];
    for (let i = 0; i < roots.length; i++) {
      candidates.push(...roots[i].querySelectorAll("video, bwp-video"));
      for (const node of roots[i].querySelectorAll("*"))
        if (node.shadowRoot) roots.push(node.shadowRoot);
    }
    return (
      candidates
        .filter((v) => typeof v.play === "function")
        .sort((a, b) => {
          const score = (v) =>
            v.getBoundingClientRect().width * v.getBoundingClientRect().height +
            (v.readyState > 0 ? 1e7 : 0);
          return score(b) - score(a);
        })[0] || null
    );
  }
  root.BiliMedia = {
    coverUrl,
    frameRate,
    describe,
    canonical,
    number,
    findEntry,
    watchEntry,
    pageMetadata,
    findVideo,
  };
})(globalThis);
