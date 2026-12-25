import asyncio

import pytest
from fastapi.testclient import TestClient

from server.app import app, manager
from server.shared_library import SharedLibrary


@pytest.fixture(autouse=True)
def reset_manager(tmp_path, monkeypatch):
    monkeypatch.setattr("server.app.shared_library", SharedLibrary(tmp_path / "library.sqlite3"))
    asyncio.run(manager.reset())
    yield
    asyncio.run(manager.reset())


@pytest.fixture
def client():
    # All WebSocket clients in a scenario share the server's single event loop.
    with TestClient(app) as test_client:
        yield test_client


def test_health_endpoint_reports_ok(client):
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json()["ok"] is True


def test_duplicate_username_replaces_old_connection():
    class FakeWebSocket:
        def __init__(self):
            self.closed = False
            self.messages = []

        async def send_json(self, payload):
            self.messages.append(payload)

        async def close(self, code=1000, reason=None):
            self.closed = True
            self.close_code = code
            self.close_reason = reason

    async def scenario():
        first = FakeWebSocket()
        second = FakeWebSocket()
        await manager.login(first, "Alex")
        await manager.login(second, "Alex")
        await asyncio.sleep(0)
        assert first.closed is True
        assert first.close_code == 4002
        assert manager.clients["Alex"].websocket is second
        payload = await manager.users_payload()
        matching = [user for user in payload["users"] if user["username"] == "Alex"]
        assert len(matching) == 1

    asyncio.run(scenario())


def test_owner_share_join_fresh_state_and_stop_share(client):

    with client.websocket_connect("/ws") as alice, client.websocket_connect("/ws") as bob:
        login(alice, "alice")
        login(bob, "bob")

        bob.send_json({"type": "join_user", "targetUsername": "alice"})
        assert drain_until(bob, "error")["code"] == "target_not_sharing"

        alice.send_json({"type": "start_share", "state": video_state("Owner Demo", current_time=12, part="2")})
        alice_users = drain_until_user(alice, "alice", lambda user: user["sharing"] is True)
        alice_user = find_user(alice_users, "alice")
        assert alice_user["sharing"] is True
        assert alice_user["isOwner"] is True
        assert alice_user["joined"] is False
        drain_until(alice, "room_state")

        bob.send_json({"type": "join_user", "targetUsername": "alice"})
        bob_users = drain_until_user(bob, "bob", lambda user: user["joined"] is True)
        bob_user = find_user(bob_users, "bob")
        assert bob_user["joined"] is True
        assert bob_user["sharing"] is False

        bob_room = drain_until(bob, "room_state")
        assert bob_room["ownerUsername"] == "alice"
        assert bob_room["state"]["part"] == "2"
        assert bob_room["state"]["memberCount"] == 2

        bob.send_json({"type": "request_room_state"})
        fresh_state = drain_until(bob, "room_state")
        assert fresh_state["state"]["videoTitle"] == "Owner Demo"

        alice.send_json({"type": "stop_share"})
        after_stop = drain_until(bob, "users")
        bob_after_stop = find_user(after_stop, "bob")
        alice_after_stop = find_user(after_stop, "alice")
        assert bob_after_stop["joined"] is False
        assert bob_after_stop["roomId"] is None
        assert alice_after_stop["sharing"] is False


def test_joining_another_room_closes_own_share_and_non_owner_updates_are_ignored(client):

    with (
        client.websocket_connect("/ws") as alice,
        client.websocket_connect("/ws") as bob,
        client.websocket_connect("/ws") as carol,
    ):
        login(alice, "alice")
        login(bob, "bob")
        login(carol, "carol")

        alice.send_json({"type": "start_share", "state": video_state("Alice Room", current_time=20)})
        drain_until(alice, "room_state")
        bob.send_json({"type": "start_share", "state": video_state("Bob Room", current_time=40)})
        drain_until(bob, "room_state")

        carol.send_json({"type": "join_user", "targetUsername": "bob"})
        drain_until(carol, "room_state")

        bob.send_json({"type": "join_user", "targetUsername": "alice"})
        bob_users = drain_until_user(bob, "bob", lambda user: user["joined"] is True)
        bob_user = find_user(bob_users, "bob")
        carol_user = find_user(bob_users, "carol")
        assert bob_user["joined"] is True
        assert bob_user["sharing"] is False
        assert carol_user["joined"] is False
        assert carol_user["roomId"] is None
        drain_until(bob, "room_state")

        bob.send_json({"type": "state_update", "state": video_state("Bob Tried Control", current_time=99)})
        bob.send_json({"type": "request_room_state"})
        room_state = drain_until(bob, "room_state")
        assert room_state["ownerUsername"] == "alice"
        assert room_state["state"]["videoTitle"] == "Alice Room"
        assert room_state["state"]["currentTime"] < 30

        alice.send_json({"type": "state_update", "state": video_state("Alice Updated", current_time=55)})
        updated = drain_until(bob, "room_state")
        assert updated["state"]["videoTitle"] == "Alice Updated"
        assert updated["state"]["currentTime"] >= 55


def test_playing_owner_state_advances_for_late_request(client):

    with client.websocket_connect("/ws") as alice, client.websocket_connect("/ws") as bob:
        login(alice, "alice")
        login(bob, "bob")

        alice.send_json(
            {
                "type": "start_share",
                "state": video_state("Advancing", paused=False, current_time=10, duration=120),
            }
        )
        drain_until(alice, "room_state")
        bob.send_json({"type": "join_user", "targetUsername": "alice"})
        drain_until(bob, "room_state")

        bob.send_json({"type": "request_room_state"})
        fresh = drain_until(bob, "room_state")
        assert fresh["state"]["currentTime"] >= 10
        assert fresh["state"]["currentTime"] <= 120


def test_stale_owner_page_state_is_ignored_after_navigation(client):

    with client.websocket_connect("/ws") as alice:
        login(alice, "alice")

        alice.send_json({"type": "start_share", "state": video_state("Old Video", page_updated_at=100)})
        drain_until(alice, "room_state")

        alice.send_json({"type": "state_update", "state": live_state("Live Room", page_updated_at=200)})
        live_room = drain_until(alice, "room_state")
        assert live_room["state"]["pageKind"] == "live"
        assert live_room["state"]["videoTitle"] == "Live Room"

        alice.send_json({"type": "state_update", "state": video_state("Old Video Again", page_updated_at=100)})
        alice.send_json({"type": "request_room_state"})
        fresh = drain_until(alice, "room_state")
        assert fresh["state"]["pageKind"] == "live"
        assert fresh["state"]["videoTitle"] == "Live Room"


def login(websocket, username):
    websocket.send_json({"type": "login", "username": username})
    drain_until(websocket, "login_ok")


def video_state(
    title,
    paused=True,
    current_time=12,
    duration=120,
    playback_rate=1.25,
    part="1",
    page_updated_at=100,
):
    return {
        "pageKind": "video",
        "mediaId": "BVtestHarbor",
        "part": part,
        "targetUrl": f"https://www.bilibili.com/video/BVtestHarbor/{'?p=' + part if part != '1' else ''}",
        "videoTitle": title,
        "paused": paused,
        "currentTime": current_time,
        "duration": duration,
        "playbackRate": playback_rate,
        "pageUpdatedAt": page_updated_at,
    }


def live_state(title, page_updated_at=200):
    return {
        "pageKind": "live",
        "mediaId": "123456",
        "part": "",
        "targetUrl": "https://live.bilibili.com/123456",
        "videoTitle": title,
        "paused": True,
        "currentTime": 0,
        "duration": 0,
        "playbackRate": 1,
        "pageUpdatedAt": page_updated_at,
    }


def find_user(payload, username):
    return next(user for user in payload["users"] if user["username"] == username)


def drain_until_user(websocket, username, predicate):
    for _ in range(30):
        message = websocket.receive_json()
        if message["type"] != "users":
            continue
        user = find_user(message, username)
        if predicate(user):
            return message
    raise AssertionError(f"Did not receive users payload matching {username}")


def drain_until(websocket, message_type):
    for _ in range(20):
        message = websocket.receive_json()
        if message["type"] == message_type:
            return message
    raise AssertionError(f"Did not receive {message_type}")


def test_bangumi_episode_state_and_navigation(client):
    with client.websocket_connect("/ws") as owner, client.websocket_connect("/ws") as follower:
        login(owner, "Alex")
        login(follower, "Emma")
        episode = {
            **video_state("番剧第一集", playback_rate=3),
            "mediaId": "ep101",
            "targetUrl": "https://www.bilibili.com/bangumi/play/ep101",
            "episodeTitle": "第 1 集",
        }
        owner.send_json({"type": "start_share", "state": episode})
        drain_until(owner, "room_state")
        follower.send_json({"type": "join_user", "targetUsername": "Alex"})
        first = drain_until(follower, "room_state")["state"]
        assert first["mediaType"] == "bangumi"
        assert first["episodeTitle"] == "第 1 集"
        assert first["playbackRate"] == 3
        owner.send_json({"type": "state_update", "state": {
            **episode,
            "mediaId": "ep102",
            "targetUrl": "https://www.bilibili.com/bangumi/play/ep102",
            "episodeTitle": "第 2 集",
            "pageUpdatedAt": 200,
        }})
        second = drain_until(follower, "room_state")["state"]
        assert second["targetUrl"].endswith("ep102")
        assert second["episodeTitle"] == "第 2 集"


def test_list_room_preserves_playlist_and_switches_selected_video(client):
    with client.websocket_connect("/ws") as owner, client.websocket_connect("/ws") as follower:
        login(owner, "Alex")
        login(follower, "Emma")
        state = {**video_state("列表第一条"), "mediaId": "BVtestCoast",
                 "targetUrl": "https://www.bilibili.com/list/424242/?bvid=BVtestCoast&sid=99"}
        owner.send_json({"type": "start_share", "state": state})
        drain_until(owner, "room_state")
        follower.send_json({"type": "join_user", "targetUsername": "Alex"})
        first = drain_until(follower, "room_state")["state"]
        assert first["mediaType"] == "video" and first["targetUrl"] == state["targetUrl"]
        following = {**state, "mediaId": "BVnext", "pageUpdatedAt": 200,
                     "targetUrl": state["targetUrl"].replace("BVtestCoast", "BVnext")}
        owner.send_json({"type": "state_update", "state": following})
        assert drain_until(follower, "room_state")["state"]["targetUrl"] == following["targetUrl"]


def test_room_only_follows_valid_owner_targets_and_survives_late_messages(client):
    with client.websocket_connect("/ws") as owner, client.websocket_connect("/ws") as guest:
        login(owner, "Host")
        login(guest, "Friend")
        state = {**video_state("Trip"), "targetUrl": "https://www.bilibili.com/en/list/42/?bvid=BVtrip&sid=7&t=22"}
        owner.send_json({"type": "start_share", "state": state})
        room = drain_until(owner, "room_state")
        assert room["state"]["targetUrl"] == "https://www.bilibili.com/list/42/?bvid=BVtrip&sid=7"
        guest.send_json({"type": "join_user", "targetUsername": "Host"})
        assert drain_until(guest, "room_state")["state"]["mediaId"] == "BVtrip"
        guest.send_json({"type": "stop_share"})
        guest.send_json({"type": "ping"})
        drain_until(guest, "pong")
        assert manager.clients["Friend"].room_id == room["roomId"]
        owner.send_json({"type": "state_update", "state": {"targetUrl": "https://example.org/"}})
        owner.send_json({"type": "start_share", "state": []})
        assert drain_until(owner, "error")["code"] == "invalid_media"
        guest.send_json({"type": "request_room_state"})
        assert drain_until(guest, "room_state")["state"]["mediaId"] == "BVtrip"
