# NIGHTWAVE//NET — сервер v5.0 FINAL
# Харднинг: PBKDF2-600k, хэшированные токены, rate-limit и блокировка перебора,
# CSRF-метки + проверка Origin, CSP и заголовки безопасности, магические байты,
# квоты, потоковая загрузка, Range-отдача (перемотка), маскировка ошибок,
# миграция баз v3/v4 без потери аккаунтов.

import hashlib
import hmac
import logging
import mimetypes
import os
import re
import secrets
import sqlite3
import threading
import time
import uuid
from collections import defaultdict, deque
from pathlib import Path
from urllib.parse import quote

from fastapi import FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
TRACKS = DATA / "tracks"
STATIC = ROOT / "static"
TRACKS.mkdir(parents=True, exist_ok=True)
STATIC.mkdir(parents=True, exist_ok=True)
AUDIO_EXT = {".mp3", ".ogg", ".wav", ".flac", ".m4a"}

MAX_TRACK_BYTES = 50 * 1024 * 1024      # лимит одного трека
MAX_TRACKS = 300                        # лимит треков на контейнер
MAX_TOTAL_BYTES = 500 * 1024 * 1024     # лимит хранилища
SESSION_TTL = 60 * 60 * 24 * 30         # срок жизни сессии: 30 дней
MAX_SESSIONS = 10                       # максимум активных сессий
ITER_NEW = 600_000                      # раунды PBKDF2 для новых хэшей
LOGIN_RATE, LOGIN_WIN = 10, 60          # входов в минуту с одного IP
REG_RATE, REG_WIN = 5, 3600             # регистраций в час с одного IP
FAIL_LIMIT, FAIL_WIN, LOCK_SEC = 5, 900, 900  # перебор: 5 ошибок -> блок 15 мин
CHUNK = 512 * 1024

SECURE_COOKIE = os.environ.get("NW_SECURE_COOKIE") == "1"
TRUST_PROXY = os.environ.get("NW_TRUST_PROXY") == "1"

log = logging.getLogger("nightwave")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nick TEXT NOT NULL,
    nick_lc TEXT,
    salt TEXT NOT NULL,
    hash TEXT NOT NULL,
    iter INTEGER NOT NULL DEFAULT 100000);
CREATE TABLE IF NOT EXISTS tokens(
    thash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created REAL NOT NULL,
    expires REAL NOT NULL);
CREATE TABLE IF NOT EXISTS friends(a INTEGER NOT NULL, b INTEGER NOT NULL, UNIQUE(a,b));
CREATE TABLE IF NOT EXISTS blocks(a INTEGER NOT NULL, b INTEGER NOT NULL, UNIQUE(a,b));
CREATE TABLE IF NOT EXISTS tracks(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner INTEGER NOT NULL, name TEXT NOT NULL,
    fname TEXT NOT NULL, size INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS shares(
    track_id INTEGER NOT NULL, to_user INTEGER NOT NULL, UNIQUE(track_id, to_user));
CREATE INDEX IF NOT EXISTS idx_tok_user ON tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_tok_exp ON tokens(expires);
CREATE INDEX IF NOT EXISTS idx_fr_b ON friends(b);
CREATE INDEX IF NOT EXISTS idx_bl_b ON blocks(b);
CREATE INDEX IF NOT EXISTS idx_tr_owner ON tracks(owner);
CREATE INDEX IF NOT EXISTS idx_sh_to ON shares(to_user);
"""

NICK_RE = re.compile(r"[A-Za-z0-9_.-]{3,20}")

# ---------------- база: запуск и миграция ----------------

def _init_db():
    DATA.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DATA / "nightwave.db", timeout=5)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA synchronous=NORMAL")
    # старые токены хранились в сыром виде — переносить их нельзя, только инвалидировать
    tcols = {r[1] for r in con.execute("PRAGMA table_info(tokens)")}
    if tcols and ("thash" not in tcols or "expires" not in tcols):
        con.execute("ALTER TABLE tokens RENAME TO tokens_old")
        con.execute("DROP TABLE tokens_old")
    row = con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").fetchone()
    if row:
        cols = {r[1] for r in con.execute("PRAGMA table_info(users)")}
        if "nick_lc" not in cols:
            con.execute("ALTER TABLE users ADD COLUMN nick_lc TEXT")
            con.execute("UPDATE users SET nick_lc = lower(nick)")
            seen = set()
            for uid, lc in con.execute("SELECT id, nick_lc FROM users ORDER BY id").fetchall():
                if lc in seen:
                    con.execute("UPDATE users SET nick_lc=? WHERE id=?", (lc + "_" + str(uid), uid))
                else:
                    seen.add(lc)
            con.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_nick ON users(nick_lc)")
        if "iter" not in cols:
            con.execute("ALTER TABLE users ADD COLUMN iter INTEGER NOT NULL DEFAULT 100000")
    con.executescript(SCHEMA)
    con.commit()
    con.close()

_init_db()


def db():
    con = sqlite3.connect(DATA / "nightwave.db", timeout=5)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA busy_timeout=5000")
    return con

# ---------------- rate-limit и блокировка перебора ----------------

_rl_lock = threading.Lock()
_hits = defaultdict(deque)   # ключ -> времена запросов
_fails = defaultdict(deque)  # ключ -> времена ошибок входа
_locks = {}                  # ключ -> момент разблокировки


def _rate(key: str, limit: int, window: int) -> bool:
    now = time.time()
    with _rl_lock:
        dq = _hits[key]
        while dq and dq[0] < now - window:
            dq.popleft()
        if len(dq) >= limit:
            return False
        dq.append(now)
        return True


def _fail(key: str):
    now = time.time()
    with _rl_lock:
        dq = _fails[key]
        while dq and dq[0] < now - FAIL_WIN:
            dq.popleft()
        dq.append(now)
        if len(dq) >= FAIL_LIMIT:
            _locks[key] = now + LOCK_SEC
            dq.clear()


def _unfail(key: str):
    with _rl_lock:
        _fails.pop(key, None)
        _locks.pop(key, None)


def _locked_for(key: str) -> int:
    until = _locks.get(key, 0)
    return max(0, int(until - time.time()))


def _ip(request: Request) -> str:
    if TRUST_PROXY:
        xf = request.headers.get("x-forwarded-for", "")
        if xf:
            return xf.split(",")[0].strip()[:64]
    return request.client.host if request.client else "?"


def _janitor():
    while True:
        time.sleep(3600)
        try:
            now = time.time()
            con = db()
            with con:
                con.execute("DELETE FROM tokens WHERE expires<=?", (now,))
            con.close()
            with _rl_lock:
                for k in [k for k, v in _hits.items() if not v or v[-1] < now - 2 * FAIL_WIN]:
                    _hits.pop(k, None)
                for k in [k for k, v in _locks.items() if v < now]:
                    _locks.pop(k, None)
        except Exception:
            log.exception("Джиник: ошибка фоновой очистки")


threading.Thread(target=_janitor, daemon=True, name="nightwave-janitor").start()

# ---------------- сессии и защита запросов ----------------

DUMMY_SALT = secrets.token_hex(16)


def _phash(pw: str, salt_hex: str, iters: int) -> str:
    return hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), bytes.fromhex(salt_hex), iters).hex()


def start_session(response: Response, uid: int):
    tok = secrets.token_urlsafe(48)
    th = hashlib.sha256(tok.encode()).hexdigest()
    now = time.time()
    con = db()
    with con:
        con.execute("INSERT INTO tokens(thash,user_id,created,expires) VALUES(?,?,?,?)",
                    (th, uid, now, now + SESSION_TTL))
        con.execute("DELETE FROM tokens WHERE expires<=?", (now,))
        keep = [r[0] for r in con.execute(
            "SELECT thash FROM tokens WHERE user_id=? ORDER BY created DESC LIMIT ?",
            (uid, MAX_SESSIONS))]
        if len(keep) == MAX_SESSIONS:
            con.execute("DELETE FROM tokens WHERE user_id=? AND thash NOT IN (%s)"
                        % ",".join("?" * len(keep)), (uid, *keep))
    con.close()
    response.set_cookie("nw_token", tok, httponly=True, samesite="lax",
                        secure=SECURE_COOKIE, max_age=SESSION_TTL, path="/")


def me(request: Request):
    tok = request.cookies.get("nw_token", "")
    if not tok or len(tok) > 128:
        return None
    th = hashlib.sha256(tok.encode()).hexdigest()
    con = db()
    row = con.execute(
        "SELECT u.id AS id, u.nick AS nick FROM tokens t JOIN users u ON u.id=t.user_id "
        "WHERE t.thash=? AND t.expires>?", (th, time.time())).fetchone()
    con.close()
    return dict(row) if row else None


def need(request: Request):
    u = me(request)
    if not u:
        raise HTTPException(401, "СЕССИЯ НЕ НАЙДЕНА — ВОЙДИ В СЕТЬ")
    return u


def guard(request: Request):
    # CSRF: для мутаций нужна защитная метка; чужой сайт подставить её не может.
    if request.headers.get("x-nw-request") != "1":
        raise HTTPException(403, "ЗАПРОС БЕЗ ЗАЩИТНОЙ МЕТКИ")
    origin = request.headers.get("origin")
    if origin:
        if origin == "null":
            raise HTTPException(403, "ЧУЖОЙ ИСТОЧНИК ЗАПРОСА")
        if origin.split("://", 1)[-1].lower() != request.headers.get("host", "").lower():
            raise HTTPException(403, "ЧУЖОЙ ИСТОЧНИК ЗАПРОСА")


def need_wg(request: Request):
    guard(request)
    return need(request)


def is_friend(con, a, b):
    return con.execute("SELECT 1 FROM friends WHERE a=? AND b=?", (a, b)).fetchone()


def is_blocked(con, a, b):
    return con.execute("SELECT 1 FROM blocks WHERE a=? AND b=?", (a, b)).fetchone()


def _revoke(con, owner_id, other_id):
    con.execute("DELETE FROM shares WHERE to_user=? AND track_id IN (SELECT id FROM tracks WHERE owner=?)",
                (other_id, owner_id))

# ---------------- заголовки безопасности и маскировка ошибок ----------------


@app.middleware("http")
async def _sec_headers(request, call_next):
    resp = await call_next(request)
    h = resp.headers
    h.setdefault("X-Content-Type-Options", "nosniff")
    h.setdefault("X-Frame-Options", "DENY")
    h.setdefault("Referrer-Policy", "no-referrer")
    h.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    h.setdefault("Content-Security-Policy",
                 "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                 "img-src 'self' data:; object-src 'none'; base-uri 'none'; "
                 "form-action 'self'; frame-ancestors 'none'")
    if request.url.path.startswith("/api"):
        h["Cache-Control"] = "no-store"
    return resp


@app.exception_handler(Exception)
async def _mask_all(request, exc):
    log.exception("Внутренняя ошибка на %s", request.url.path)
    return JSONResponse({"detail": "ВНУТРЕННЯЯ ОШИБКА СЕТИ"}, status_code=500)

# ---------------- вход / регистрация ----------------


class Creds(BaseModel):
    nick: str
    password: str


def _password_ok(pw: str) -> bool:
    return (8 <= len(pw) <= 128
            and re.search(r"[A-Za-zА-Яа-яЁё]", pw) is not None
            and re.search(r"\d", pw) is not None)


@app.post("/api/register")
def register(c: Creds, request: Request, response: Response):
    guard(request)
    ip = _ip(request)
    if not _rate("reg|" + ip, REG_RATE, REG_WIN):
        raise HTTPException(429, "СЛИШКОМ МНОГО РЕГИСТРАЦИЙ — ПОПРОБУЙ ПОЗЖЕ")
    nick = c.nick.strip()
    if not NICK_RE.fullmatch(nick):
        raise HTTPException(400, "НИК: 3-20 СИМВОЛОВ, ЛАТИНИЦА/ЦИФРЫ/._-")
    if not _password_ok(c.password):
        raise HTTPException(400, "ПАРОЛЬ: 8-128 СИМВОЛОВ, МИНИМУМ ОДНА БУКВА И ОДНА ЦИФРА")
    salt = secrets.token_hex(16)
    h = _phash(c.password, salt, ITER_NEW)
    con = db()
    try:
        with con:
            con.execute("INSERT INTO users(nick,nick_lc,salt,hash,iter) VALUES(?,?,?,?,?)",
                        (nick, nick.lower(), salt, h, ITER_NEW))
    except sqlite3.IntegrityError:
        con.close()
        raise HTTPException(400, "ЭТОТ НИК УЖЕ В СЕТИ")
    uid = con.execute("SELECT id FROM users WHERE nick_lc=?", (nick.lower(),)).fetchone()["id"]
    con.close()
    start_session(response, uid)
    return {"ok": True, "nick": nick}


@app.post("/api/login")
def login(c: Creds, request: Request, response: Response):
    guard(request)
    ip = _ip(request)
    if not _rate("login|" + ip, LOGIN_RATE, LOGIN_WIN):
        raise HTTPException(429, "СЛИШКОМ МНОГО ПОПЫТОК ВХОДА — ПОДОЖДИ МИНУТУ")
    nick = c.nick.strip()
    lock_key = ip + "|" + nick.lower()
    left = _locked_for(lock_key)
    if left > 0:
        raise HTTPException(429, "ПОПЫТОК СЛИШКОМ МНОГО — ПОДОЖДИ %d МИН" % (left // 60 + 1))
    con = db()
    row = con.execute("SELECT * FROM users WHERE nick_lc=?", (nick.lower(),)).fetchone()
    uid, iters, nick_real = None, ITER_NEW, nick
    if row:
        h = _phash(c.password, row["salt"], row["iter"])
        ok = hmac.compare_digest(h, row["hash"])
        uid, iters, nick_real = row["id"], row["iter"], row["nick"]
    else:
        _phash(c.password, DUMMY_SALT, ITER_NEW)  # выравниваем время ответа
        ok = False
    con.close()
    if not ok:
        _fail(lock_key)
        raise HTTPException(401, "НЕВЕРНЫЙ НИК ИЛИ ПАРОЛЬ")
    _unfail(lock_key)
    if uid is not None and iters < ITER_NEW:
        # бесшовный апгрейд старых хэшей до 600k раундов
        salt = secrets.token_hex(16)
        h2 = _phash(c.password, salt, ITER_NEW)
        con = db()
        with con:
            con.execute("UPDATE users SET salt=?, hash=?, iter=? WHERE id=?", (salt, h2, ITER_NEW, uid))
        con.close()
    start_session(response, uid)
    return {"ok": True, "nick": nick_real}


@app.post("/api/logout")
def logout(request: Request, response: Response):
    tok = request.cookies.get("nw_token", "")
    if tok:
        th = hashlib.sha256(tok.encode()).hexdigest()
        con = db()
        with con:
            con.execute("DELETE FROM tokens WHERE thash=?", (th,))
        con.close()
    response.delete_cookie("nw_token", path="/")
    return {"ok": True}


@app.get("/api/me")
def get_me(request: Request):
    u = need(request)
    con = db()
    t = con.execute("SELECT COUNT(*) c, COALESCE(SUM(size),0) s FROM tracks WHERE owner=?",
                    (u["id"],)).fetchone()
    f = con.execute("SELECT COUNT(*) c FROM friends WHERE a=?", (u["id"],)).fetchone()
    con.close()
    return {"id": u["id"], "nick": u["nick"],
            "tracks": t["c"], "mb": round(t["s"] / 1048576, 1), "friends": f["c"]}

# ---------------- пользователи / друзья / блокировки ----------------


@app.get("/api/users")
def search_users(request: Request, q: str = ""):
    u = need(request)
    q = (q or "").strip()[:50]
    esc = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    con = db()
    rows = con.execute(
        "SELECT id, nick FROM users WHERE id!=? AND nick LIKE ? ESCAPE '\\' ORDER BY nick LIMIT 20",
        (u["id"], "%" + esc + "%")).fetchall()
    out = []
    for r in rows:
        rel = "none"
        if is_friend(con, u["id"], r["id"]):
            rel = "friend"
        elif is_blocked(con, u["id"], r["id"]):
            rel = "blocked_by_me"
        elif is_blocked(con, r["id"], u["id"]):
            rel = "blocked_me"
        out.append({"id": r["id"], "nick": r["nick"], "rel": rel})
    con.close()
    return out


@app.get("/api/contacts")
def contacts(request: Request):
    u = need(request)
    con = db()
    friends = [dict(r) for r in con.execute("""
        SELECT u.id, u.nick,
          (SELECT COUNT(*) FROM tracks t WHERE t.owner=u.id) AS tracks
        FROM friends f JOIN users u ON u.id=f.b
        WHERE f.a=? ORDER BY u.nick""", (u["id"],))]
    blocked = [dict(r) for r in con.execute("""
        SELECT u.id, u.nick FROM blocks b JOIN users u ON u.id=b.b
        WHERE b.a=? ORDER BY u.nick""", (u["id"],))]
    con.close()
    return {"friends": friends, "blocked": blocked}


@app.post("/api/friends/{uid}")
def add_friend(uid: int, request: Request):
    u = need_wg(request)
    if uid == u["id"]:
        raise HTTPException(400, "ЭТО ТЫ САМ")
    con = db()
    if not con.execute("SELECT 1 FROM users WHERE id=?", (uid,)).fetchone():
        con.close()
        raise HTTPException(404, "ПОЛЬЗОВАТЕЛЬ НЕ НАЙДЕН")
    if is_blocked(con, u["id"], uid) or is_blocked(con, uid, u["id"]):
        con.close()
        raise HTTPException(403, "БЛОКИРОВКА АКТИВНА — СНАЧАЛА РАЗБЛОКИРУЙ")
    with con:
        con.execute("INSERT OR IGNORE INTO friends VALUES(?,?)", (u["id"], uid))
        con.execute("INSERT OR IGNORE INTO friends VALUES(?,?)", (uid, u["id"]))
    con.close()
    return {"ok": True}


@app.post("/api/unfriend/{uid}")
def unfriend(uid: int, request: Request):
    u = need_wg(request)
    con = db()
    with con:
        con.execute("DELETE FROM friends WHERE (a=? AND b=?) OR (a=? AND b=?)",
                    (u["id"], uid, uid, u["id"]))
        _revoke(con, u["id"], uid)
        _revoke(con, uid, u["id"])
    con.close()
    return {"ok": True}


@app.post("/api/block/{uid}")
def block(uid: int, request: Request):
    u = need_wg(request)
    if uid == u["id"]:
        raise HTTPException(400, "СЕБЯ БЛОКИРОВАТЬ НЕЛЬЗЯ")
    con = db()
    if not con.execute("SELECT 1 FROM users WHERE id=?", (uid,)).fetchone():
        con.close()
        raise HTTPException(404, "ПОЛЬЗОВАТЕЛЬ НЕ НАЙДЕН")
    with con:
        con.execute("INSERT OR IGNORE INTO blocks VALUES(?,?)", (u["id"], uid))
        con.execute("DELETE FROM friends WHERE (a=? AND b=?) OR (a=? AND b=?)",
                    (u["id"], uid, uid, u["id"]))
        _revoke(con, u["id"], uid)
        _revoke(con, uid, u["id"])
    con.close()
    return {"ok": True}


@app.post("/api/unblock/{uid}")
def unblock(uid: int, request: Request):
    u = need_wg(request)
    con = db()
    with con:
        con.execute("DELETE FROM blocks WHERE a=? AND b=?", (u["id"], uid))
    con.close()
    return {"ok": True}

# ---------------- хранилище треков ----------------


def _sanitize_name(raw: str) -> str:
    name = str(raw).replace("\\", "/").split("/")[-1]
    name = "".join(ch for ch in name if ord(ch) >= 32 and ch != "\x7f")
    return name.strip()[:200]


def _check_magic(head: bytes) -> bool:
    if head[:3] == b"ID3":
        return True
    if len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0:
        return True  # MPEG-синхронизация (mp3 без тегов)
    if head[:4] == b"OggS" or head[:4] == b"fLaC":
        return True
    if head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return True
    if head[4:8] == b"ftyp":
        return True  # m4a/mp4
    return False


@app.post("/api/tracks")
async def upload(request: Request, file: UploadFile = File(...)):
    u = need_wg(request)
    name = _sanitize_name(file.filename or "")
    ext = Path(name).suffix.lower()
    if ext not in AUDIO_EXT or not Path(name).stem:
        raise HTTPException(400, "ТОЛЬКО mp3 / ogg / wav / flac / m4a")
    con = db()
    stats = con.execute("SELECT COUNT(*) c, COALESCE(SUM(size),0) s FROM tracks WHERE owner=?",
                        (u["id"],)).fetchone()
    con.close()
    if stats["c"] >= MAX_TRACKS:
        raise HTTPException(400, "ЛИМИТ ХРАНИЛИЩА: 300 ТРЕКОВ")
    folder = TRACKS / str(u["id"])
    folder.mkdir(exist_ok=True)
    tmp = folder / (uuid.uuid4().hex + ".part")
    size, head, saved = 0, b"", False
    try:
        with open(tmp, "wb") as out:
            while True:
                chunk = await file.read(CHUNK)
                if not chunk:
                    break
                if not head:
                    head = chunk[:16]
                size += len(chunk)
                if size > MAX_TRACK_BYTES:
                    raise HTTPException(400, "ТРЕК ТЯЖЕЛЕЕ 50 МБ")
                out.write(chunk)
        if size == 0:
            raise HTTPException(400, "ПУСТОЙ ФАЙЛ")
        if not _check_magic(head):
            raise HTTPException(400, "ФАЙЛ НЕ ПОХОЖ НА АУДИО — ОТКЛОНЁН")
        if stats["s"] + size > MAX_TOTAL_BYTES:
            raise HTTPException(400, "ХРАНИЛИЩЕ ПЕРЕПОЛНЕНО — ЛИМИТ 500 МБ")
        fname = uuid.uuid4().hex + ext
        tmp.replace(folder / fname)
        saved = True
    finally:
        if not saved and tmp.exists():
            tmp.unlink()
    con = db()
    with con:
        con.execute("INSERT INTO tracks(owner,name,fname,size) VALUES(?,?,?,?)",
                    (u["id"], name, fname, size))
    con.close()
    return {"ok": True, "name": name}


@app.get("/api/tracks")
def my_tracks(request: Request):
    u = need(request)
    con = db()
    rows = [dict(r) for r in con.execute(
        "SELECT id, name, size FROM tracks WHERE owner=? ORDER BY id DESC", (u["id"],))]
    con.close()
    return rows


@app.get("/api/shared")
def shared_with_me(request: Request):
    u = need(request)
    con = db()
    rows = [dict(r) for r in con.execute("""
        SELECT s.track_id AS id, t.name, t.size, o.nick AS ownerNick
        FROM shares s
        JOIN tracks t ON t.id = s.track_id
        JOIN users o ON o.id = t.owner
        WHERE s.to_user=? ORDER BY t.id DESC""", (u["id"],))]
    con.close()
    return rows


def _ascii_name(name: str) -> str:
    a = name.encode("ascii", "ignore").decode("ascii").strip()
    return (a or "track").replace('"', "")


def _file_chunks(path: Path, start: int, length: int):
    remaining = length
    with open(path, "rb") as f:
        f.seek(start)
        while remaining > 0:
            chunk = f.read(min(CHUNK, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


def _parse_range(rng: str, size: int):
    m = re.fullmatch(r"bytes=(\d*)-(\d*)", rng.strip())
    if not m:
        return None
    a, b = m.group(1), m.group(2)
    if a == "" and b == "":
        return None
    if a == "":
        n = int(b)
        if n == 0:
            return "invalid"
        start = max(0, size - n)
        return (start, size - start)
    start = int(a)
    if start >= size:
        return "invalid"
    length = size - start if b == "" else min(size, int(b) + 1) - start
    if length <= 0:
        return "invalid"
    return (start, length)


@app.get("/api/track/{tid}/raw")
def track_raw(tid: int, request: Request):
    u = need(request)
    con = db()
    t = con.execute("SELECT * FROM tracks WHERE id=?", (tid,)).fetchone()
    if not t:
        con.close()
        raise HTTPException(404, "ТРЕК НЕ НАЙДЕН")
    allowed = t["owner"] == u["id"]
    if not allowed:
        if is_blocked(con, t["owner"], u["id"]) or is_blocked(con, u["id"], t["owner"]):
            allowed = False
        elif con.execute("SELECT 1 FROM shares WHERE track_id=? AND to_user=?",
                         (tid, u["id"])).fetchone():
            allowed = True
        elif is_friend(con, t["owner"], u["id"]):
            allowed = True
    con.close()
    if not allowed:
        raise HTTPException(403, "ДОСТУП К ЧУЖОМУ КОНТЕЙНЕРУ ЗАПРЕЩЁН")
    folder = (TRACKS / str(t["owner"])).resolve()
    path = (folder / t["fname"]).resolve()
    if not path.exists() or path.parent != folder:
        raise HTTPException(404, "ФАЙЛ ПОТЕРЯН")
    mime = mimetypes.guess_type(t["name"])[0] or "application/octet-stream"
    disp = "inline; filename=\"%s\"; filename*=UTF-8''%s" % (_ascii_name(t["name"]), quote(t["name"]))
    base = {"Accept-Ranges": "bytes", "Content-Disposition": disp}
    rng = request.headers.get("range")
    if rng:
        r = _parse_range(rng, path.stat().st_size)
        if r == "invalid":
            raise HTTPException(416, "НЕВЕРНЫЙ ДИАПАЗОН ЗАПРОСА")
        if r:
            start, length = r
            return StreamingResponse(_file_chunks(path, start, length), status_code=206,
                                     media_type=mime,
                                     headers={**base,
                                              "Content-Range": "bytes %d-%d/%d"
                                              % (start, start + length - 1, path.stat().st_size)})
    return FileResponse(path, media_type=mime, headers=base)


class ShareReq(BaseModel):
    track_id: int
    to_user: int


@app.post("/api/share")
def share(req: ShareReq, request: Request):
    u = need_wg(request)
    con = db()
    t = con.execute("SELECT * FROM tracks WHERE id=?", (req.track_id,)).fetchone()
    if not t or t["owner"] != u["id"]:
        con.close()
        raise HTTPException(403, "ОТПРАВЛЯТЬ МОЖНО ТОЛЬКО СВОИ ТРЕКИ")
    if not con.execute("SELECT 1 FROM users WHERE id=?", (req.to_user,)).fetchone():
        con.close()
        raise HTTPException(404, "ПОЛУЧАТЕЛЬ НЕ НАЙДЕН")
    if is_blocked(con, u["id"], req.to_user) or is_blocked(con, req.to_user, u["id"]):
        con.close()
        raise HTTPException(403, "БЛОКИРОВКА АКТИВНА")
    if not is_friend(con, u["id"], req.to_user):
        con.close()
        raise HTTPException(403, "ОТПРАВЛЯТЬ МОЖНО ТОЛЬКО ДРУЗЬЯМ")
    with con:
        con.execute("INSERT OR IGNORE INTO shares VALUES(?,?)", (req.track_id, req.to_user))
    con.close()
    return {"ok": True}


@app.delete("/api/share/{tid}")
def unshare(tid: int, request: Request):
    u = need_wg(request)
    con = db()
    with con:
        con.execute("DELETE FROM shares WHERE track_id=? AND to_user=?", (tid, u["id"]))
    con.close()
    return {"ok": True}


@app.delete("/api/track/{tid}")
def del_track(tid: int, request: Request):
    u = need_wg(request)
    con = db()
    t = con.execute("SELECT * FROM tracks WHERE id=?", (tid,)).fetchone()
    if not t or t["owner"] != u["id"]:
        con.close()
        raise HTTPException(403, "НЕ ТВОЙ ТРЕК")
    with con:
        con.execute("DELETE FROM tracks WHERE id=?", (tid,))
        con.execute("DELETE FROM shares WHERE track_id=?", (tid,))
    con.close()
    folder = (TRACKS / str(u["id"])).resolve()
    p = (folder / t["fname"]).resolve()
    if p.parent == folder and p.exists():
        p.unlink()
    return {"ok": True}

# ---------------- фронтенд ----------------

app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")
