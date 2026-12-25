"""Room ownership, membership and playback state for the current connections."""
from __future__ import annotations

import asyncio
import math
import time
from dataclasses import dataclass, field
from typing import Any
from uuid import uuid4

from fastapi import WebSocket, WebSocketDisconnect

from server.media import cover_url, describe_url


def now_ts() -> float:
    return time.time()


def clean_username(value: Any) -> str:
    username = str(value or "").strip()
    username = " ".join(username.split())
    return username[:32]


def finite_float(value: Any, default: float = 0.0) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(number):
        return default
    return number


def normalize_state(raw: dict[str, Any], username: str, room_id: str, member_count: int) -> dict[str, Any]:
    route = describe_url(raw.get("targetUrl")) or {}
    playback_rate = finite_float(raw.get("playbackRate"), 1.0)
    if playback_rate <= 0:
        playback_rate = 1.0

    duration = finite_float(raw.get("duration"), 0.0)
    current_time = finite_float(raw.get("currentTime"), 0.0)
    if duration > 0:
        current_time = min(current_time, duration)

    return {
        "username": username,
        "roomId": room_id,
        "ownerUsername": username,
        "sharing": True,
        "pageKind": route.get("pageKind", "video"),
        "mediaId": route.get("mediaId", ""),
        "mediaType": route.get("mediaType", "video"),
        "episodeTitle": str(raw.get("episodeTitle") or ""),
        "part": route.get("part", ""),
        "targetUrl": route.get("targetUrl", ""),
        "videoTitle": str(raw.get("videoTitle") or ""),
        "coverUrl": cover_url(raw.get("coverUrl")),
        "paused": bool(raw.get("paused", True)),
        "currentTime": max(0.0, current_time),
        "duration": max(0.0, duration),
        "playbackRate": playback_rate,
        "pageSessionId": str(raw.get("pageSessionId") or ""),
        "pageUpdatedAt": finite_float(raw.get("pageUpdatedAt"), 0.0),
        "updatedAt": now_ts(),
        "memberCount": member_count,
    }


def corrected_state(state: dict[str, Any] | None, member_count: int | None = None) -> dict[str, Any] | None:
    if not state:
        return None

    corrected = dict(state)
    duration = finite_float(corrected.get("duration"), 0.0)
    current_time = finite_float(corrected.get("currentTime"), 0.0)
    playback_rate = finite_float(corrected.get("playbackRate"), 1.0)

    if corrected.get("pageKind") != "live" and not corrected.get("paused", True):
        elapsed = max(0.0, now_ts() - finite_float(corrected.get("updatedAt"), now_ts()))
        current_time += elapsed * playback_rate
        if duration > 0:
            current_time = min(current_time, duration)
        corrected["currentTime"] = max(0.0, current_time)
        corrected["updatedAt"] = now_ts()

    if member_count is not None:
        corrected["memberCount"] = member_count

    return corrected


async def close_websocket_safely(websocket: WebSocket, code: int, reason: str) -> None:
    try:
        await websocket.close(code=code, reason=reason)
    except RuntimeError:
        pass


@dataclass
class Client:
    username: str
    websocket: WebSocket
    room_id: str | None = None
    connected_at: float = field(default_factory=now_ts)
    last_seen: float = field(default_factory=now_ts)


@dataclass
class Room:
    id: str
    owner_username: str
    members: set[str] = field(default_factory=set)
    state: dict[str, Any] | None = None
    created_at: float = field(default_factory=now_ts)


class SyncManager:
    def __init__(self) -> None:
        self.clients: dict[str, Client] = {}
        self.rooms: dict[str, Room] = {}
        self._lock = asyncio.Lock()

    def _new_room_id(self, username: str) -> str:
        return f"room:{username}:{uuid4().hex[:8]}"

    async def reset(self) -> None:
        async with self._lock:
            self.clients.clear()
            self.rooms.clear()

    async def login(self, websocket: WebSocket, username: str) -> tuple[bool, dict[str, Any] | None]:
        username = clean_username(username)
        if not username:
            return False, {"type": "error", "code": "invalid_username", "message": "用户名不能为空"}

        old_websocket: WebSocket | None = None
        async with self._lock:
            old_client = self.clients.get(username)
            if old_client:
                old_websocket = old_client.websocket
                self._remove_client_from_room_locked(username)

            self.clients[username] = Client(username=username, websocket=websocket)

        if old_websocket is not None:
            asyncio.create_task(close_websocket_safely(old_websocket, 4002, "username_replaced"))

        await self.broadcast_users()
        return True, None

    async def disconnect(self, username: str | None, websocket: WebSocket | None = None) -> None:
        if not username:
            return

        async with self._lock:
            client = self.clients.get(username)
            if client is None:
                return
            if websocket is not None and client.websocket is not websocket:
                return
            self._remove_client_from_room_locked(username)
            self.clients.pop(username, None)

        await self.broadcast_users()

    def is_current(self, username: str, websocket: WebSocket) -> bool:
        client = self.clients.get(username)
        return bool(client and client.websocket is websocket)

    async def touch(self, username: str) -> None:
        async with self._lock:
            client = self.clients.get(username)
            if client:
                client.last_seen = now_ts()

    async def start_share(self, username: str, raw_state: dict[str, Any]) -> dict[str, Any] | None:
        async with self._lock:
            client = self.clients.get(username)
            if not client:
                return {"type": "error", "code": "not_logged_in", "message": "请先登录"}

            if client.room_id:
                room = self.rooms.get(client.room_id)
                if room and room.owner_username != username:
                    return {"type": "error", "code": "joined_room", "message": "已在别人的房间中，不能开始共享"}

            room_id = self._new_room_id(username)
            state = normalize_state(raw_state, username, room_id, 1)
            if not state["targetUrl"]:
                return {"type": "error", "code": "invalid_media", "message": "请先打开视频、番剧或直播"}

            self._close_owned_room_locked(username)
            room = Room(id=room_id, owner_username=username, members={username})
            room.state = state
            self.rooms[room_id] = room
            client.room_id = room_id
            client.last_seen = now_ts()

        await self.broadcast_users()
        await self.broadcast_room_state(room_id, source_username=username)
        return None

    async def stop_share(self, username: str) -> None:
        async with self._lock:
            client = self.clients.get(username)
            room = self.rooms.get(client.room_id) if client else None
            if not room or room.owner_username != username:
                return
            self._close_owned_room_locked(username)
            client.last_seen = now_ts()

        await self.broadcast_users()

    async def update_state(self, username: str, raw_state: dict[str, Any]) -> None:
        async with self._lock:
            client = self.clients.get(username)
            if not client or not client.room_id:
                return
            room = self.rooms.get(client.room_id)
            if not room or room.owner_username != username:
                return

            incoming_page_updated_at = finite_float(raw_state.get("pageUpdatedAt"), 0.0)
            current_page_updated_at = finite_float((room.state or {}).get("pageUpdatedAt"), 0.0)
            if incoming_page_updated_at and current_page_updated_at and incoming_page_updated_at < current_page_updated_at:
                return

            state = normalize_state(raw_state, username, room.id, len(room.members))
            if not state["targetUrl"]:
                return
            room.state = state
            client.last_seen = now_ts()
            room_id = room.id

        await self.broadcast_room_state(room_id, source_username=username)
        await self.broadcast_users()

    async def join_user(self, username: str, target_username: str) -> dict[str, Any] | None:
        target_username = clean_username(target_username)
        async with self._lock:
            client = self.clients.get(username)
            target = self.clients.get(target_username)
            if not client:
                return {"type": "error", "code": "not_logged_in", "message": "请先登录"}
            if not target:
                return {"type": "error", "code": "target_not_online", "message": "目标用户不在线"}
            if not target.room_id:
                return {"type": "error", "code": "target_not_sharing", "message": "目标用户未共享"}

            target_room = self.rooms.get(target.room_id)
            if not target_room or not target_room.state:
                return {"type": "error", "code": "target_not_sharing", "message": "目标用户未共享"}
            if username == target_username:
                return {"type": "error", "code": "self_join", "message": "不能加入自己的房间"}

            new_room_id = target_room.id
            if client.room_id == new_room_id:
                client.last_seen = now_ts()
            else:
                self._remove_client_from_room_locked(username)
                target_room.members.add(username)
                client.room_id = new_room_id
                client.last_seen = now_ts()

        await self.broadcast_users()
        await self.broadcast_room_state(new_room_id, source_username=target_room.owner_username)
        return None

    async def leave_room(self, username: str) -> None:
        async with self._lock:
            client = self.clients.get(username)
            if not client:
                return
            if client.room_id:
                room = self.rooms.get(client.room_id)
                if room and room.owner_username == username:
                    self._close_owned_room_locked(username)
                else:
                    self._remove_client_from_room_locked(username)
            client.room_id = None
            client.last_seen = now_ts()

        await self.broadcast_users()

    async def send_current_room_state(self, username: str) -> None:
        async with self._lock:
            client = self.clients.get(username)
            if not client or not client.room_id:
                return
            websocket = client.websocket
            room_id = client.room_id

        payload = await self.room_state_payload(room_id)
        if payload:
            try:
                await websocket.send_json(payload)
            except (RuntimeError, WebSocketDisconnect):
                await self.disconnect(username, websocket)

    def _remove_client_from_room_locked(self, username: str) -> None:
        client = self.clients.get(username)
        room_id = client.room_id if client else None
        if not room_id:
            return
        room = self.rooms.get(room_id)
        if room:
            room.members.discard(username)
            if room.owner_username == username:
                self._close_owned_room_locked(username)
            elif not room.members:
                self.rooms.pop(room_id, None)
        if client:
            client.room_id = None

    def _close_owned_room_locked(self, owner_username: str) -> None:
        owned_room_ids = [
            room_id for room_id, room in self.rooms.items() if room.owner_username == owner_username
        ]
        for room_id in owned_room_ids:
            room = self.rooms.pop(room_id, None)
            if not room:
                continue
            for member_username in list(room.members):
                member = self.clients.get(member_username)
                if member and member.room_id == room_id:
                    member.room_id = None

    async def users_payload(self) -> dict[str, Any]:
        async with self._lock:
            users: list[dict[str, Any]] = []
            for username, client in sorted(self.clients.items()):
                room = self.rooms.get(client.room_id or "")
                state = corrected_state(room.state if room else None, len(room.members) if room else 0)
                is_owner = bool(room and room.owner_username == username)
                users.append(
                    {
                        "username": username,
                        "roomId": client.room_id,
                        "ownerUsername": room.owner_username if room else None,
                        "isOwner": is_owner,
                        "joined": bool(room and not is_owner),
                        "sharing": bool(room and is_owner),
                        "connectedAt": client.connected_at,
                        "lastSeen": client.last_seen,
                        "memberCount": len(room.members) if room else 0,
                        "state": state,
                    }
                )
            return {"type": "users", "users": users, "serverTime": now_ts()}

    async def room_state_payload(self, room_id: str, source_username: str | None = None) -> dict[str, Any] | None:
        async with self._lock:
            room = self.rooms.get(room_id)
            if not room or not room.state:
                return None
            state = corrected_state(room.state, len(room.members))
            return {
                "type": "room_state",
                "roomId": room_id,
                "ownerUsername": room.owner_username,
                "sourceUsername": source_username,
                "state": state,
                "serverTime": now_ts(),
            }

    async def broadcast_users(self) -> None:
        await self.broadcast(await self.users_payload())

    async def broadcast(self, payload: dict[str, Any]) -> None:
        await self._send_to_usernames(list(self.clients), payload)

    async def broadcast_room_state(self, room_id: str, source_username: str | None = None) -> None:
        payload = await self.room_state_payload(room_id, source_username)
        if not payload:
            return
        async with self._lock:
            room = self.rooms.get(room_id)
            usernames = list(room.members) if room else []
        await self._send_to_usernames(usernames, payload)

    async def _send_to_usernames(self, usernames: list[str], payload: dict[str, Any]) -> None:
        stale: list[tuple[str, WebSocket]] = []
        for username in usernames:
            client = self.clients.get(username)
            if not client:
                continue
            try:
                await client.websocket.send_json(payload)
            except (RuntimeError, WebSocketDisconnect):
                stale.append((username, client.websocket))
        for username, websocket in stale:
            await self.disconnect(username, websocket)
