import concurrent.futures

import pytest
from fastapi.testclient import TestClient

from server.app import app
from server.shared_library import SharedLibrary, normalize_entry


def entry(**values):
    return {"targetUrl": "https://www.bilibili.com/video/BVcourse/?p=2", "title": "数学课程",
            "mediaIds": ["BVcourse"], "duration": 1200, **values}


def receive(ws, kind):
    for _ in range(30):
        message = ws.receive_json()
        if message["type"] == kind:
            return message
    raise AssertionError(f"Missing {kind}")


def test_shared_references_survive_restart_and_do_not_contain_private_progress(tmp_path):
    path = tmp_path / "shared.sqlite3"
    library = SharedLibrary(path)
    item_id = library.add(entry(currentTime=812, playbackRate=3, updatedAt=123, username="private"))
    result = SharedLibrary(path).snapshot()
    assert result["revision"] == 1
    item = result["entries"][0]
    assert item["id"] == item_id
    assert item["targetUrl"].endswith("?p=2")
    assert not {"currentTime", "playbackRate", "updatedAt", "username"} & item.keys()
    library.remove(item_id)
    assert SharedLibrary(path).snapshot()["entries"] == []
    assert library.add(entry()) != item_id  # Re-adding cannot resurrect a deleted personal record.


def test_concurrent_adds_and_collection_members_are_deduplicated(tmp_path):
    library = SharedLibrary(tmp_path / "shared.sqlite3")
    library.snapshot()
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        ids = list(pool.map(lambda _: library.add(entry(libraryKey="ugc:123", mediaIds=["BVcourse", "BVsecond"])), range(8)))
    assert len(set(ids)) == 1
    assert library.add(entry(targetUrl="https://www.bilibili.com/video/BVsecond/")) == ids[0]
    assert library.snapshot()["revision"] == 1


@pytest.mark.parametrize("url", ["https://example.com/video/BVcourse", "javascript:alert(1)",
                                "https://user:pass@www.bilibili.com/video/BVcourse/", "https://live.bilibili.com/123", "file:///tmp/test"])
def test_non_video_references_are_rejected(url):
    with pytest.raises(ValueError):
        normalize_entry(entry(targetUrl=url))


def test_two_clients_receive_add_remove_and_initial_snapshot(tmp_path, monkeypatch):
    monkeypatch.setattr("server.app.shared_library", SharedLibrary(tmp_path / "shared.sqlite3"))
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as alice, client.websocket_connect("/ws") as bob:
            alice.send_json({"type": "shared_add", "entry": entry()})
            assert receive(alice, "error")["code"] == "not_logged_in"
            for ws, username in ((alice, "Alice"), (bob, "Bob")):
                ws.send_json({"type": "login", "username": username})
                receive(ws, "login_ok")
                assert receive(ws, "shared_library")["entries"] == []
            alice.send_json({"type": "shared_add", "requestId": "add", "entry": entry()})
            first = receive(alice, "shared_library")
            assert receive(alice, "shared_result")["ok"]
            assert receive(bob, "shared_library") == first
            item_id = first["entries"][0]["id"]
            bob.send_json({"type": "shared_remove", "requestId": "remove", "id": item_id})
            assert receive(alice, "shared_library")["entries"] == []
            assert receive(bob, "shared_library")["entries"] == []
            assert receive(bob, "shared_result")["ok"]
            bob.send_json({"type": "shared_add", "requestId": "invalid", "entry": entry(targetUrl="https://evil.test/")})
            assert not receive(bob, "shared_result")["ok"]


def test_cover_metadata_is_shared_and_sanitized(tmp_path):
    from server.rooms import normalize_state
    from server.media import cover_url
    cover = "https://i0.hdslb.com/bfs/archive/course.jpg"
    library = SharedLibrary(tmp_path / "covers.sqlite3")
    library.add(entry(coverUrl=cover, currentTime=777))
    saved = SharedLibrary(library.path).snapshot()["entries"][0]
    assert saved["coverUrl"] == cover and "currentTime" not in saved
    assert normalize_state({"coverUrl": cover}, "Alex", "room", 1)["coverUrl"] == cover
    assert cover_url("//i0.hdslb.com/bfs/archive/course.jpg") == cover
    for invalid in ("https://hdslb.com.evil.test/a.jpg", "javascript:alert(1)", "https://user@i0.hdslb.com/a.jpg", "https://i0.hdslb.com:8000/a.jpg"):
        assert normalize_entry(entry(coverUrl=invalid))["coverUrl"] == ""
        assert normalize_state({"coverUrl": invalid}, "Alex", "room", 1)["coverUrl"] == ""


def test_list_references_keep_context_without_sharing_personal_progress(tmp_path):
    url = "https://www.bilibili.com/list/424242/?spm_id_from=fixture&sort_field=pubtime&tid=0&oid=27182&bvid=BVtestCoast&desc=0"
    library = SharedLibrary(tmp_path / "lists.sqlite3")
    item_id = library.add(entry(targetUrl=url, currentTime=123, playbackRate=3))
    saved = library.snapshot()["entries"][0]
    assert saved["targetUrl"] == "https://www.bilibili.com/list/424242/?bvid=BVtestCoast&oid=27182&sort_field=pubtime&desc=0"
    assert saved["libraryKey"] == "list:424242:0:0"
    assert saved["mediaType"] == "video" and saved["part"] == "1"
    assert not {"currentTime", "playbackRate"} & saved.keys()
    assert library.add(entry(targetUrl=url.replace("BVtestCoast", "BVnext"))) == item_id
    for other in (url + "&sid=99", url.replace("tid=0", "tid=20"), url.replace("/424242/", "/123/"), "https://www.bilibili.com/video/BVtestCoast/"):
        assert library.add(entry(targetUrl=other)) != item_id
    assert normalize_entry(entry(targetUrl="https://www.bilibili.com/list/123/?oid=456&p=2"))["targetUrl"] == "https://www.bilibili.com/list/123/?oid=456&p=2"
    for invalid in ("https://www.bilibili.com/list/123/", "https://www.bilibili.com/list/123/?bvid=bad", "https://www.bilibili.com/list/123/?oid=-1"):
        with pytest.raises(ValueError):
            normalize_entry(entry(targetUrl=invalid))


def test_shared_route_fixtures_match_room_and_library_targets():
    import json
    from pathlib import Path

    from server.media import describe_url
    from server.rooms import normalize_state

    cases = json.loads((Path(__file__).parent / "fixtures/media-routes.json").read_text(encoding="utf-8"))
    for case in cases:
        raw = case.pop("raw")
        route = describe_url(raw)
        state = normalize_state({"targetUrl": raw, "mediaId": "stale"}, "Owner", "room", 1)
        assert state["targetUrl"] == case.get("targetUrl", ""), raw
        if not case:
            assert route is None, raw
        else:
            assert all(route[key] == value for key, value in case.items()), raw
            assert state["mediaId"] == case["mediaId"]
            assert describe_url(route["targetUrl"]) == route
        if not route or route["pageKind"] == "live":
            with pytest.raises(ValueError):
                normalize_entry({"targetUrl": raw})
        else:
            saved = normalize_entry({"targetUrl": raw})
            assert all(saved[key] == value for key, value in case.items()), raw
