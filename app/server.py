"""
server.py — Flask application.

Routes
------
GET  /                       redirect to /chat or /login
GET  /login                  login + signup page
POST /api/login              authenticate, set session
POST /api/signup             create user, set session
POST /api/logout             clear session
GET  /chat                   main chat UI (auth required)
GET  /admincontrols          admin panel (admin role required)
GET  /api/me                 current user record
POST /api/user/settings      user-side settings (bot name, persona, theme...)
POST /api/user/reset         reset chat history
GET  /api/user/history       fetch chat history
POST /api/chat/stream        SSE stream of an assistant reply

GET  /api/admin/config       full config (admin)
POST /api/admin/config       save full config (admin)
POST /api/admin/test         endpoint reachability test
GET  /api/admin/templates    list of preset template names
GET  /api/admin/users        user roster (admin)
POST /api/admin/user_role    change a user's role (admin)
"""
import json
import os
import secrets
import threading
import time
import uuid
from typing import Any, Dict, List, Optional

from flask import (
    Flask, Response, jsonify, redirect, render_template, request, session,
    stream_with_context, url_for, abort
)

from . import utils
from . import llm


_config_cache: Dict[str, Any] = {}
_config_cache_lock = threading.RLock()

# In-memory "last seen" map (username -> unix ts). Bumped on every authed
# request. Used by the admin dashboard to count live sessions.
_activity: Dict[str, float] = {}
_activity_lock = threading.Lock()
_ACTIVE_WINDOW_SEC = 120  # users active within this window count as "connected"


def _bump_activity(username: str) -> None:
    if not username:
        return
    with _activity_lock:
        _activity[username] = time.time()


def _active_users(window_sec: int = _ACTIVE_WINDOW_SEC) -> List[str]:
    cutoff = time.time() - window_sec
    with _activity_lock:
        return [u for u, t in _activity.items() if t >= cutoff]


def get_config() -> Dict[str, Any]:
    """Return a fresh-enough copy of config. Reads disk if cache empty."""
    with _config_cache_lock:
        if not _config_cache:
            _config_cache.update(utils.load_config())
        return json.loads(json.dumps(_config_cache))  # deep copy


def set_config(cfg: Dict[str, Any]) -> None:
    """Persist + update cache atomically. Applies live to all future requests."""
    with _config_cache_lock:
        utils.save_config(cfg)
        _config_cache.clear()
        _config_cache.update(cfg)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _require_user() -> Optional[Dict[str, Any]]:
    uname = session.get("username")
    if not uname:
        return None
    rec = utils.load_user(uname)
    if rec:
        _bump_activity(rec.get("username") or uname)
    return rec


def _require_admin() -> Optional[Dict[str, Any]]:
    rec = _require_user()
    if rec and rec.get("role") == "admin":
        return rec
    return None


def _json_error(msg: str, status: int = 400):
    return jsonify({"ok": False, "error": msg}), status


# ---------------------------------------------------------------------------
# App factory
# ---------------------------------------------------------------------------

def create_app(base_dir: str) -> Flask:
    template_dir = os.path.join(base_dir, "templates")
    static_dir = os.path.join(base_dir, "static")
    app = Flask(__name__, template_folder=template_dir, static_folder=static_dir)

    # Persistent session key so logins survive restarts.
    secret_path = os.path.join(utils.DATA_DIR, ".session_secret")
    if os.path.exists(secret_path):
        with open(secret_path, "rb") as f:
            app.secret_key = f.read()
    else:
        key = secrets.token_bytes(32)
        with open(secret_path, "wb") as f:
            f.write(key)
        app.secret_key = key

    # Warm config cache and bootstrap the first user as admin.
    with _config_cache_lock:
        _config_cache.clear()
        _config_cache.update(utils.load_config())

    # ----------------------- Pages ----------------------------------------

    @app.route("/")
    def root():
        if session.get("username"):
            return redirect(url_for("chat"))
        return redirect(url_for("login"))

    @app.route("/login")
    def login():
        if session.get("username"):
            return redirect(url_for("chat"))
        cfg = get_config()
        return render_template("login.html",
                               personas=cfg.get("personas", {}))

    @app.route("/chat")
    def chat():
        rec = _require_user()
        if not rec:
            return redirect(url_for("login"))
        cfg = get_config()
        admin_hide_meta = bool(cfg.get("llm", {}).get("hide_chat_meta", False))
        user_hide_meta = rec.get("hide_chat_meta")
        effective_hide_meta = admin_hide_meta if user_hide_meta is None else bool(user_hide_meta)
        return render_template(
            "chat.html",
            user=rec,
            personas=cfg.get("personas", {}),
            ui_defaults=cfg.get("ui_defaults", {}),
            thinking_enabled=cfg.get("llm", {}).get("thinking_enabled", True),
            thinking_hidden=cfg.get("llm", {}).get("thinking_hidden", False),
            thinking_compact_default=cfg.get("llm", {}).get("thinking_compact_default", True),
            thinking_indicator_fancy=cfg.get("llm", {}).get("thinking_indicator_fancy", True),
            stream_speed_ms=cfg.get("llm", {}).get("stream_speed_ms", 18),
            fade_in_ms=cfg.get("llm", {}).get("fade_in_ms", 220),
            max_message_length=int(cfg.get("llm", {}).get("max_message_length", 256) or 256),
            hide_chat_meta=effective_hide_meta,
            admin_hide_chat_meta=admin_hide_meta,
            sync_autoupdate=bool(cfg.get("llm", {}).get("sync_autoupdate", False)),
            config_version=int(cfg.get("last_saved", 0) or 0),
        )

    @app.route("/admincontrols")
    def admincontrols():
        rec = _require_user()
        if not rec:
            return redirect(url_for("login"))
        if rec.get("role") != "admin":
            return render_template("forbidden.html"), 403
        cfg = get_config()
        return render_template(
            "admin.html",
            user=rec,
            config=cfg,
            template_presets=list(utils.CHAT_TEMPLATES.keys()),
        )

    # ----------------------- Auth API -------------------------------------

    @app.post("/api/signup")
    def api_signup():
        d = request.get_json(silent=True) or {}
        username = (d.get("username") or "").strip()
        username2 = (d.get("username2") or "").strip()
        name = (d.get("name") or "").strip()
        email = (d.get("email") or "").strip()
        password = d.get("password") or ""
        password2 = d.get("password2") or ""
        zip_code = (d.get("zip_code") or "").strip()
        personality = (d.get("personality") or "").strip()
        persona = (d.get("persona") or "").strip().upper()
        bot_name = (d.get("bot_name") or "").strip()

        # All fields required. Bot name and persona are picked at signup
        # in the multi-step wizard (account → bot name → persona).
        if not all([username, username2, name, email, password, password2,
                    zip_code, personality, persona, bot_name]):
            return _json_error("All fields are required (including the bot's name and a persona).")
        if persona not in ("A", "B", "C", "D"):
            return _json_error("Please choose one of the four personas.")
        if len(bot_name) > 40:
            bot_name = bot_name[:40]
        if username != username2:
            return _json_error("Usernames do not match.")
        if password != password2:
            return _json_error("Passwords do not match.")
        if len(username) < 2 or len(username) > 32:
            return _json_error("Username must be 2–32 characters.")
        if utils.user_exists(username):
            return _json_error("That username is taken.")
        if utils.find_user_by_email(email):
            return _json_error("That email is already registered.")
        if "@" not in email or "." not in email:
            return _json_error("Email looks invalid.")

        # First account becomes admin automatically.
        role = "base"
        if not utils.list_users():
            role = "admin"

        rec = utils.default_user_record(
            username=username, name=name, email=email, password=password,
            zip_code=zip_code, personality=personality, persona=persona,
            role=role, bot_name=bot_name,
        )
        utils.save_user(rec)
        session["username"] = rec["username"]
        return jsonify({"ok": True, "user": _public_user(rec),
                        "first_admin": role == "admin"})

    @app.post("/api/login")
    def api_login():
        d = request.get_json(silent=True) or {}
        ident = (d.get("identifier") or "").strip()
        password = d.get("password") or ""
        if not ident or not password:
            return _json_error("Username/email and password are required.")

        username = ident
        if not utils.user_exists(username):
            # Try email lookup
            found = utils.find_user_by_email(ident)
            if found:
                username = found
            else:
                return _json_error("No account found.")

        rec = utils.load_user(username)
        if not rec:
            return _json_error("No account found.")
        if rec.get("password") != password:
            return _json_error("Incorrect password.")

        session["username"] = rec["username"]
        return jsonify({"ok": True, "user": _public_user(rec)})

    @app.post("/api/logout")
    def api_logout():
        session.clear()
        return jsonify({"ok": True})

    # ----------------------- User API -------------------------------------

    @app.get("/api/me")
    def api_me():
        rec = _require_user()
        if not rec:
            return _json_error("Not logged in.", 401)
        return jsonify({"ok": True, "user": _public_user(rec)})

    @app.get("/api/config_version")
    def api_config_version():
        # Public to logged-in users so the chat client can detect Apply
        # Settings broadcasts without admin privileges.
        if not _require_user():
            return _json_error("Not logged in.", 401)
        cfg = get_config()
        llm_cfg = cfg.get("llm", {})
        return jsonify({
            "ok": True,
            "version": int(cfg.get("last_saved", 0) or 0),
            "sync_autoupdate": bool(llm_cfg.get("sync_autoupdate", False)),
        })

    @app.post("/api/user/settings")
    def api_user_settings():
        rec = _require_user()
        if not rec:
            return _json_error("Not logged in.", 401)
        d = request.get_json(silent=True) or {}

        allowed_fields = ("bot_name", "persona", "zip_code")
        for f in allowed_fields:
            if f in d:
                val = (d[f] or "").strip() if isinstance(d[f], str) else d[f]
                if f == "persona" and val not in ("A", "B", "C", "D"):
                    continue
                if f == "bot_name" and val and len(val) > 40:
                    val = val[:40]
                rec[f] = val

        if "thinking_on" in d:
            rec["thinking_on"] = bool(d["thinking_on"])

        if "hide_chat_meta" in d:
            v = d["hide_chat_meta"]
            # None / null means "inherit admin default"; bool means override.
            rec["hide_chat_meta"] = None if v is None else bool(v)

        ui = d.get("ui") or {}
        if isinstance(ui, dict):
            allowed_ui = ("theme", "font_size", "bubble_shape")
            for k in allowed_ui:
                if k in ui:
                    rec.setdefault("ui", {})[k] = ui[k]

        utils.save_user(rec)
        return jsonify({"ok": True, "user": _public_user(rec)})

    @app.post("/api/user/reset")
    def api_user_reset():
        rec = _require_user()
        if not rec:
            return _json_error("Not logged in.", 401)
        # Rename the live chat log to chat_<N>_<timestamp>.json and bump the
        # counter. Per-user only — never touches other users' folders.
        archived = utils.archive_messages(rec["username"])
        return jsonify({"ok": True, "archived": archived})

    @app.get("/api/user/history")
    def api_user_history():
        rec = _require_user()
        if not rec:
            return _json_error("Not logged in.", 401)
        messages = utils.load_messages(rec["username"])
        return jsonify({"ok": True, "messages": messages})

    # ----------------------- Chat stream ----------------------------------

    @app.post("/api/chat/stream")
    def api_chat_stream():
        rec = _require_user()
        if not rec:
            return _json_error("Not logged in.", 401)
        d = request.get_json(silent=True) or {}
        user_msg = (d.get("message") or "").strip()
        if not user_msg:
            return _json_error("Message is empty.")

        cfg = get_config()
        llm_cfg = cfg.get("llm", {})

        # Hard cap on message length (admin-configurable).
        max_len = int(llm_cfg.get("max_message_length", 256) or 256)
        if max_len > 0 and len(user_msg) > max_len:
            user_msg = user_msg[:max_len]

        # Render the system message NOW, with this specific user's data.
        system_msg = utils.render_system_message(
            llm_cfg.get("system_message", ""),
            user_rec=rec, config=cfg,
        )

        # Append the user message to this user's history immediately.
        send_lock = llm._user_send_lock(rec["username"])
        message_id = uuid.uuid4().hex

        def gen():
            # Per-user serialization (one send at a time per user).
            with send_lock:
                # Refresh record under lock in case another request edited it.
                rec_l = utils.load_user(rec["username"]) or rec
                history = utils.load_messages(rec_l["username"])
                history.append({"role": "user", "content": user_msg,
                                "ts": int(time.time())})
                utils.save_messages(rec_l["username"], history)

                yield _sse({"type": "user_saved", "id": message_id,
                            "ts": history[-1]["ts"]})

                accumulated = ""
                meta_sent = False
                # Per-user toggle (defaults to admin's thinking_enabled flag
                # so existing users without the field behave as before).
                thinking_on = rec_l.get(
                    "thinking_on",
                    cfg.get("llm", {}).get("thinking_enabled", True),
                )
                try:
                    for ev in llm.run_completion(
                        config=cfg, user_rec=rec_l, history=history,
                        system_msg=system_msg,
                        thinking_on=thinking_on,
                    ):
                        t = ev.get("type")
                        if t == "meta":
                            meta_sent = True
                            yield _sse(ev)
                        elif t == "delta":
                            accumulated += ev.get("text", "")
                            yield _sse({"type": "delta", "text": ev.get("text", "")})
                        elif t == "done":
                            yield _sse(ev)
                            break
                        elif t == "error":
                            yield _sse(ev)
                            break
                except GeneratorExit:
                    # Client disconnected; persist whatever we have.
                    pass

                # Persist assistant reply (even partial) and clean think tags
                # out of the stored copy so they don't compound context.
                if accumulated:
                    history = utils.load_messages(rec_l["username"])
                    history.append({"role": "assistant",
                                    "content": accumulated,
                                    "ts": int(time.time())})
                    utils.save_messages(rec_l["username"], history)

                yield _sse({"type": "end"})

        return Response(stream_with_context(gen()),
                        mimetype="text/event-stream",
                        headers={"Cache-Control": "no-cache",
                                 "X-Accel-Buffering": "no"})

    # ----------------------- Admin API ------------------------------------

    @app.get("/api/admin/config")
    def api_admin_config():
        if not _require_admin():
            return _json_error("Admin only.", 403)
        cfg = get_config()
        # Don't ship the API key plaintext on every page render
        return jsonify({"ok": True, "config": cfg,
                        "template_presets": list(utils.CHAT_TEMPLATES.keys()),
                        "template_bodies": utils.CHAT_TEMPLATES})

    @app.post("/api/admin/config")
    def api_admin_config_save():
        if not _require_admin():
            return _json_error("Admin only.", 403)
        d = request.get_json(silent=True) or {}
        new_cfg = d.get("config") or {}

        # Sanity: clamp numeric values
        try:
            llm_cfg = new_cfg.setdefault("llm", {})
            llm_cfg["context_size"] = max(512, int(llm_cfg.get("context_size", 8196)))
            llm_cfg["compaction_threshold"] = min(0.99, max(0.1, float(
                llm_cfg.get("compaction_threshold", 0.8))))
            llm_cfg["stream_speed_ms"] = max(0, min(2000, int(llm_cfg.get("stream_speed_ms", 18))))
            llm_cfg["fade_in_ms"] = max(0, min(3000, int(llm_cfg.get("fade_in_ms", 220))))
            llm_cfg["max_message_length"] = max(16, min(8192, int(llm_cfg.get("max_message_length", 256))))

            s = new_cfg.setdefault("sampling", {})
            s["temperature"] = float(s.get("temperature", 0.85))
            s["top_p"] = float(s.get("top_p", 0.95))
            s["top_k"] = int(s.get("top_k", 40))
            s["min_p"] = float(s.get("min_p", 0.05))
            s["repeat_penalty"] = float(s.get("repeat_penalty", 1.08))
            s["frequency_penalty"] = float(s.get("frequency_penalty", 0.0))
            s["presence_penalty"] = float(s.get("presence_penalty", 0.0))
            s["max_tokens"] = int(s.get("max_tokens", 1024))

            srv = new_cfg.setdefault("server", {})
            srv["port"] = int(srv.get("port", 5005))
            srv["lan_visible"] = bool(srv.get("lan_visible", True))
        except (ValueError, TypeError) as exc:
            return _json_error(f"Invalid number: {exc}")

        set_config(new_cfg)
        return jsonify({"ok": True, "config": get_config()})

    @app.post("/api/admin/test")
    def api_admin_test():
        if not _require_admin():
            return _json_error("Admin only.", 403)
        d = request.get_json(silent=True) or {}
        endpoint = d.get("endpoint") or get_config().get("llm", {}).get("endpoint", "")
        api_key = d.get("api_key") or get_config().get("llm", {}).get("api_key", "")
        ok, msg, models = llm.test_endpoint(endpoint, api_key)
        return jsonify({"ok": ok, "message": msg, "models": models})

    @app.get("/api/admin/templates")
    def api_admin_templates():
        if not _require_admin():
            return _json_error("Admin only.", 403)
        return jsonify({"ok": True, "presets": utils.CHAT_TEMPLATES})

    @app.get("/api/admin/users")
    def api_admin_users():
        if not _require_admin():
            return _json_error("Admin only.", 403)
        out = []
        for u in utils.list_users():
            msgs = utils.load_messages(u.get("username") or "")
            out.append({
                "username": u.get("username"),
                "name": u.get("name"),
                "email": u.get("email"),
                "role": u.get("role", "base"),
                "created": u.get("created"),
                "messages": len(msgs),
            })
        return jsonify({"ok": True, "users": out})

    @app.get("/api/admin/stats")
    def api_admin_stats():
        if not _require_admin():
            return _json_error("Admin only.", 403)
        return jsonify({"ok": True, "stats": _gather_stats()})

    @app.post("/api/admin/user_role")
    def api_admin_user_role():
        admin = _require_admin()
        if not admin:
            return _json_error("Admin only.", 403)
        d = request.get_json(silent=True) or {}
        username = d.get("username")
        role = d.get("role")
        if role not in ("admin", "base"):
            return _json_error("Role must be 'admin' or 'base'.")
        rec = utils.load_user(username)
        if not rec:
            return _json_error("No such user.")
        # Prevent demoting the last admin
        if role == "base":
            admins = [u for u in utils.list_users() if u.get("role") == "admin"]
            if len(admins) <= 1 and rec.get("role") == "admin":
                return _json_error("Cannot demote the only admin.")
        rec["role"] = role
        utils.save_user(rec)
        return jsonify({"ok": True})

    return app


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _public_user(rec: Dict[str, Any]) -> Dict[str, Any]:
    """Strip password before sending to client."""
    safe = dict(rec)
    safe.pop("password", None)
    return safe


def _sse(payload: Dict[str, Any]) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


_STARTED_AT = time.time()


def _gather_stats() -> Dict[str, Any]:
    """Walk the users dir to compute live admin-dashboard metrics."""
    users = utils.list_users()
    total_users = len(users)
    admin_count = sum(1 for u in users if u.get("role") == "admin")

    total_messages = 0       # across every chat file (current + archives)
    current_messages = 0     # active chat_current.json files only
    current_chats = 0        # users with at least one message in active chat
    archived_chats = 0       # archived chat_NNN_*.json files
    longest = {"username": None, "name": None, "count": 0}
    per_user_current: List[Dict[str, Any]] = []
    personas_count = {"A": 0, "B": 0, "C": 0, "D": 0}

    # 24-bucket histogram of message activity over the last 24h, by ts.
    now_ts = time.time()
    histo_buckets = 24
    histo_window = 24 * 3600  # 24h
    histo = [0] * histo_buckets

    for u in users:
        uname = u.get("username") or ""
        if not uname:
            continue
        p = (u.get("persona") or "").strip().upper()
        if p in personas_count:
            personas_count[p] += 1
        d = utils.user_dir(uname)
        cur_count = 0
        if os.path.isdir(d):
            for fname in os.listdir(d):
                if not fname.startswith("chat_") or not fname.endswith(".json"):
                    continue
                full = os.path.join(d, fname)
                try:
                    with open(full, "r", encoding="utf-8") as fh:
                        data = json.load(fh)
                    msgs = data.get("messages") or []
                    n = len(msgs)
                except (OSError, json.JSONDecodeError):
                    msgs, n = [], 0
                total_messages += n
                # Bucket recent message timestamps into the activity histogram.
                for m in msgs:
                    ts = m.get("ts")
                    if not isinstance(ts, (int, float)):
                        continue
                    age = now_ts - float(ts)
                    if 0 <= age <= histo_window:
                        # Bucket 0 = oldest, bucket 23 = newest.
                        bucket = int((histo_window - age) / histo_window * histo_buckets)
                        bucket = max(0, min(histo_buckets - 1, bucket))
                        histo[bucket] += 1
                if fname == utils.CURRENT_CHAT_FILENAME:
                    cur_count = n
                    current_messages += n
                    if n > 0:
                        current_chats += 1
                else:
                    archived_chats += 1
        per_user_current.append({
            "username": uname,
            "name": u.get("name") or uname,
            "messages": cur_count,
        })
        if cur_count > longest["count"]:
            longest = {"username": uname,
                       "name": u.get("name") or uname,
                       "count": cur_count}

    per_user_current.sort(key=lambda r: r["messages"], reverse=True)

    active = _active_users()
    return {
        "ts": int(time.time()),
        "status": "online",
        "uptime_sec": int(time.time() - _STARTED_AT),
        "total_users": total_users,
        "admin_count": admin_count,
        "active_users": len(active),
        "active_window_sec": _ACTIVE_WINDOW_SEC,
        "active_usernames": active,
        "current_chats": current_chats,
        "archived_chats": archived_chats,
        "total_messages": total_messages,
        "current_messages": current_messages,
        "longest_chat": longest,
        "top_users": per_user_current[:8],
        "personas": personas_count,
        "histo": histo,
    }
