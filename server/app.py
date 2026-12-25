"""HTTP and WebSocket endpoints for the extension."""
from __future__ import annotations

import os
import sqlite3

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse

from server.rooms import SyncManager, clean_username, now_ts
from server.shared_library import SharedLibrary
from server.updates import router as updates_router


app = FastAPI(title="Bilibili Tools Sync", version="0.7.3")
if os.environ.get("UPDATES_DIR"):
    app.include_router(updates_router)
shared_library = SharedLibrary(os.environ.get("LIBRARY_DB", os.path.join(os.path.dirname(__file__), "data", "library.sqlite3")))
manager = SyncManager()


@app.get("/health")
async def health() -> JSONResponse:
    payload = await manager.users_payload()
    return JSONResponse(
        {
            "ok": True,
            "service": "bilibili-sync-watch",
            "onlineUsers": len(payload["users"]),
            "serverTime": now_ts(),
        }
    )


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket) -> None:
    await websocket.accept()
    username: str | None = None

    try:
        while True:
            message = await websocket.receive_json()
            if username and not manager.is_current(username, websocket):
                return
            if not isinstance(message, dict):
                await websocket.send_json({"type": "error", "code": "invalid_message", "message": "消息格式错误"})
                continue
            message_type = message.get("type")

            if message_type == "ping":
                if username:
                    await manager.touch(username)
                await websocket.send_json({"type": "pong", "serverTime": now_ts()})
                continue

            if message_type == "login":
                if username:
                    await websocket.send_json(
                        {"type": "error", "code": "already_logged_in", "message": "当前连接已登录"}
                    )
                    continue
                requested_username = clean_username(message.get("username"))
                ok, error = await manager.login(websocket, requested_username)
                if not ok:
                    await websocket.send_json(error)
                    await websocket.close(code=4001)
                    return
                username = requested_username
                await websocket.send_json({"type": "login_ok", "username": username, "serverTime": now_ts()})
                try:
                    await websocket.send_json(shared_library.snapshot())
                except (OSError, sqlite3.Error):
                    await websocket.send_json({"type": "shared_unavailable", "message": "共享列表暂不可用"})
                continue

            if not username:
                await websocket.send_json({"type": "error", "code": "not_logged_in", "message": "请先登录"})
                continue

            state = message.get("state")
            if not isinstance(state, dict):
                state = {}
            if message_type in ("shared_add", "shared_remove"):
                result = {"type": "shared_result", "requestId": message.get("requestId")}
                try:
                    if message_type == "shared_add":
                        result["entryId"] = shared_library.add(message.get("entry"))
                    else:
                        shared_library.remove(message.get("id"))
                    await manager.broadcast(shared_library.snapshot())
                    await websocket.send_json({**result, "ok": True})
                except ValueError as error:
                    await websocket.send_json({**result, "ok": False, "error": str(error)})
                except (OSError, sqlite3.Error):
                    await websocket.send_json({**result, "ok": False, "error": "无法保存共享列表，请稍后重试"})
            elif message_type == "start_share":
                error = await manager.start_share(username, state)
                if error:
                    await websocket.send_json(error)
            elif message_type == "stop_share":
                await manager.stop_share(username)
            elif message_type == "state_update":
                await manager.update_state(username, state)
            elif message_type == "request_room_state":
                await manager.send_current_room_state(username)
            elif message_type == "join_user":
                error = await manager.join_user(username, message.get("targetUsername") or "")
                if error:
                    await websocket.send_json(error)
            elif message_type == "leave_room":
                await manager.leave_room(username)
            else:
                await websocket.send_json(
                    {"type": "error", "code": "unknown_message", "message": f"未知消息类型: {message_type}"}
                )
    except WebSocketDisconnect:
        pass
    finally:
        await manager.disconnect(username, websocket)


def main() -> None:
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    uvicorn.run("server.app:app", host=host, port=port, reload=False)


if __name__ == "__main__":
    main()
