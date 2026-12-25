/* Read a small allowlist of course metadata from Bilibili's page world. */
(() => {
  function read(route) {
    const initial = window.__INITIAL_STATE__ || {};
    const video = initial.videoData || {};
    const season = video.ugc_season;
    const ep = initial.epInfo || {};
    const media = initial.mediaInfo || {};
    const data = { href: location.href };
    const bvid = route?.mediaType === "video" && route.mediaId;
    if (bvid && (video.bvid === bvid || `av${video.aid}` === bvid)) {
      data.videoTitle = video.title;
      data.coverUrl = video.pic;
      data.episodeTitle = video.pages?.length > 1 ? `P${route.part}` : "";
      if (String(route.libraryKey).startsWith("list:")) {
        data.collectionTitle = initial.mediaListInfo?.title;
        data.memberIds = (initial.resourceList || []).map((item) => item.bvid).filter(Boolean);
      } else if (season?.id) {
        data.libraryKey = `ugc:${season.id}`;
        data.collectionTitle = season.title;
        data.memberIds = (season.sections || [])
          .flatMap((section) => section.episodes || [])
          .map((item) => item.bvid || item.arc?.bvid)
          .filter(Boolean);
      }
    }
    if (route?.mediaType === "bangumi" &&
        (route.mediaId === `ep${ep.id}` || route.mediaId === `ss${media.season_id}`)) {
      data.episodeId = ep.id ? `ep${ep.id}` : "";
      data.coverUrl = ep.cover || media.cover;
      data.libraryKey = media.season_id ? `season:${media.season_id}` : "";
      data.collectionTitle = media.title;
      data.videoTitle = [media.title, ep.long_title || ep.title]
        .filter(Boolean)
        .join(" · ");
      data.episodeTitle = ep.title ? `第 ${ep.title} 集` : "";
      data.memberIds = (initial.epList || []).map((item) => `ep${item.id}`);
    }
    const playback = window.__playinfo__?.data;
    const player = document.querySelector("video, bwp-video");
    // A live player's poster is useful too; do not reuse stale page metadata after SPA navigation.
    if (route?.pageKind === "live") {
      data.coverUrl = player?.getAttribute("poster") || document.querySelector('meta[property="og:image"]')?.content;
    }
    const tracks = playback?.dash?.video || [];
    // 1080p, for instance, may be available at both 30 and 60 fps.
    const quality = item => Number(item.id) === Number(playback?.quality);
    const size = item => player?.videoWidth && item.width === player.videoWidth &&
      item.height === player.videoHeight;
    const track = tracks.find(item => size(item) && quality(item)) ||
      tracks.find(size) || tracks.find(quality);
    if (data.videoTitle && track)
      data.frameRate = track.frameRate || track.frame_rate;
    // Explicit fields only: never expose account data, cookies or arbitrary page state.
    window.postMessage(
      { source: "bili-tools-metadata", data: JSON.parse(JSON.stringify(data)) },
      location.origin,
    );
  }
  window.addEventListener("message", (event) => {
    if (
      event.source === window &&
      event.origin === location.origin &&
      event.data?.source === "bili-tools-read-metadata" && event.data.href === location.href
    )
      read(event.data.route);
  });
})();
