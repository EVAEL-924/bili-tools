"""Small shared validation rules for public media metadata."""
import re
from urllib.parse import parse_qs, urlencode, urlsplit, urlunsplit


def cover_url(raw):
    if not isinstance(raw, str) or len(raw) > 2048:
        return ""
    try:
        url = urlsplit("https:" + raw if raw.startswith("//") else raw)
        if (url.scheme not in {"http", "https"} or url.username or url.password
                or url.port not in {None, 80 if url.scheme == "http" else 443}
                or not any(url.hostname == host or (url.hostname or "").endswith("." + host)
                           for host in ("hdslb.com", "biliimg.com"))):
            return ""
        return urlunsplit(("https", url.hostname, url.path or "/", url.query, ""))
    except ValueError:
        return ""


def describe_url(raw: str) -> dict[str, str] | None:
    """Canonical playback target. Keep in sync with extension/routes.js via media-routes.json."""
    if not isinstance(raw, str):
        return None
    try:
        url = urlsplit(raw)
        if url.scheme != "https" or url.username or url.password or url.port not in {None, 443}:
            return None
    except ValueError:
        return None
    path = re.sub(r"^/(?:zh-Hans|zh-Hant|en)(?=/)", "", url.path, flags=re.I)
    if url.hostname == "live.bilibili.com":
        live = re.match(r"/([0-9]+)(?:/|$)", path)
        if not live:
            return None
        return {
            "pageKind": "live", "mediaType": "live", "mediaId": live[1], "part": "", "libraryKey": "",
            "targetUrl": f"https://live.bilibili.com/{live[1]}",
        }
    if url.hostname not in {"www.bilibili.com", "bilibili.com", "m.bilibili.com"}:
        return None

    site = "https://www.bilibili.com"
    episode = re.fullmatch(r"/bangumi/play/(ep\d+|ss\d+)/?", path, re.ASCII)
    if episode:
        return {
            "pageKind": "video", "mediaType": "bangumi", "mediaId": episode[1], "part": "",
            "libraryKey": f"bangumi:{episode[1]}", "targetUrl": f"{site}/bangumi/play/{episode[1]}",
        }
    video = re.fullmatch(r"/video/(BV\w+|av\d+)/?", path, re.ASCII | re.I)
    playlist = re.fullmatch(r"/list/([1-9]\d*)/?", path, re.ASCII)
    if not (video or playlist):
        return None

    query = {key: values[0] for key, values in parse_qs(url.query, keep_blank_values=True).items()}
    value = query.get("p", "")
    # Clamp before int conversion so even an oversized query stays bounded.
    digits = value.lstrip("0") if re.fullmatch("[0-9]+", value) else ""
    part = str(min(100000, int(digits[:7] or "1")))
    params = {}
    if playlist:
        for name, pattern in (("bvid", r"BV\w+"), ("oid", r"[1-9]\d*"), ("sid", r"[1-9]\d*"),
                              ("tid", r"[1-9]\d*"), ("sort_field", r"[a-z_]{1,32}"), ("desc", "[01]")):
            if re.fullmatch(pattern, query.get(name, ""), re.ASCII):
                params[name] = query[name]
        if "bvid" not in params and "oid" not in params:
            return None
        media_id = params.get("bvid") or f"av{params['oid']}"
        key = f"list:{playlist[1]}:{params.get('sid', '0')}:{params.get('tid', '0')}"
        target = f"{site}/list/{playlist[1]}/"
    else:
        prefix = "BV" if video[1][:2].lower() == "bv" else "av"
        media_id = prefix + video[1][2:]
        key = f"video:{media_id}"
        target = f"{site}/video/{media_id}/"
    if part != "1":
        params["p"] = part
    if params:
        target += "?" + urlencode(params)
    return {
        "pageKind": "video", "mediaType": "video", "mediaId": media_id, "part": part,
        "libraryKey": key, "targetUrl": target,
    }
