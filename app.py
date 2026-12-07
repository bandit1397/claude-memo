"""
현장 메모장 서버
- 내 PC에 메모(SQLite)와 첨부파일(PDF·사진)을 저장
- 같은 Wi-Fi 또는 Tailscale로 휴대폰에서 접속
"""
import argparse
import io
import json
import mimetypes
import os
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import webbrowser
import zipfile
from datetime import datetime, timedelta
from functools import wraps

from flask import (Flask, Response, abort, g, jsonify, request, send_file,
                   send_from_directory, session)
from werkzeug.security import check_password_hash, generate_password_hash

import crypto_store as cs

# Windows 레지스트리 설정에 따라 .js가 text/plain으로 나가는 문제 방지
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("image/svg+xml", ".svg")

BASE = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(BASE, "static")
DATA = os.environ.get("MEMO_DATA") or os.path.join(BASE, "data")
FILES = os.path.join(DATA, "files")
BACKUPS = os.path.join(DATA, "backups")
DB = os.path.join(DATA, "memo.db")
CONFIG = os.path.join(DATA, "config.json")

DEFAULT_CONFIG = {"port": 5000, "lan_access": True, "auto_backup_keep": 7}
DEFAULT_CATEGORIES = ["업무", "현장", "개인"]
STORED_RE = re.compile(r"^[0-9a-f]{32}(\.[A-Za-z0-9]{1,10})?$")
INLINE_MIME = ("application/pdf", "image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif",
               "audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-m4a", "audio/aac")

for d in (DATA, FILES, BACKUPS):
    os.makedirs(d, exist_ok=True)


def log(*a):
    msg = " ".join(str(x) for x in a)
    try:
        if sys.stdout:
            print(msg, flush=True)
    except Exception:
        pass
    try:
        with open(os.path.join(DATA, "server.log"), "a", encoding="utf-8") as f:
            f.write(f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {msg}\n")
    except Exception:
        pass


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    if os.path.exists(CONFIG):
        try:
            with open(CONFIG, encoding="utf-8") as f:
                cfg.update(json.load(f))
        except Exception as e:
            log("config.json 읽기 오류:", e)
    else:
        with open(CONFIG, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
    return cfg


def secret_key():
    p = os.path.join(DATA, "secret.key")
    if not os.path.exists(p):
        with open(p, "w") as f:
            f.write(secrets.token_hex(32))
    with open(p) as f:
        return f.read().strip()


app = Flask(__name__, static_folder=None)
app.config.update(
    SECRET_KEY=secret_key(),
    MAX_CONTENT_LENGTH=500 * 1024 * 1024,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_HTTPONLY=True,
    PERMANENT_SESSION_LIFETIME=timedelta(days=90),
)


def now():
    return datetime.now().isoformat(timespec="seconds")


# ---------------------------------------------------------------- DB
SCHEMA = """
CREATE TABLE IF NOT EXISTS memos(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0,
  offline INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS attachments(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memo_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  stored TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  text TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_att_memo ON attachments(memo_id);
CREATE TABLE IF NOT EXISTS categories(name TEXT PRIMARY KEY, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
"""


def connect():
    c = sqlite3.connect(DB, timeout=15)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA secure_delete=ON")  # 지운 내용을 0으로 덮어씀
    return c


def init_db():
    c = connect()
    c.execute("PRAGMA journal_mode=WAL")
    c.executescript(SCHEMA)
    if not c.execute("SELECT 1 FROM settings WHERE key='inited'").fetchone():
        for i, n in enumerate(DEFAULT_CATEGORIES):
            c.execute("INSERT OR IGNORE INTO categories(name, sort) VALUES(?,?)", (n, i))
        c.execute("INSERT INTO settings VALUES('inited','1')")
        c.execute("INSERT OR IGNORE INTO settings VALUES('rev','1')")
    # 30일 지난 휴지통 메모 영구 삭제
    limit = (datetime.now() - timedelta(days=30)).isoformat(timespec="seconds")
    for r in c.execute("SELECT id FROM memos WHERE deleted_at IS NOT NULL AND deleted_at < ?", (limit,)).fetchall():
        purge_memo(c, r["id"])
    c.commit()
    cleanup_orphans(c)
    c.close()


def db():
    if "db" not in g:
        g.db = connect()
    return g.db


@app.teardown_appcontext
def close_db(_):
    c = g.pop("db", None)
    if c:
        c.close()


def setting(key, default=None):
    r = db().execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return r["value"] if r else default


def set_setting(key, value):
    db().execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                 (key, value))


def bump(c=None):
    c = c or db()
    c.execute("INSERT INTO settings(key,value) VALUES('rev','1') "
              "ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1")


# ---------------------------------------------------------------- 암호화
CIPHER = None          # 잠금 해제되면 메모리에만 존재 (디스크에 저장 안 함)
ENC_LOCK = threading.RLock()
MIN_ENC_PIN = 6


def enc_on(c=None):
    c = c or db()
    r = c.execute("SELECT value FROM settings WHERE key='enc_on'").fetchone()
    return bool(r and r["value"] == "1")


def E(s):
    return CIPHER.enc(s) if CIPHER else s


def D(s):
    if CIPHER:
        return CIPHER.dec(s)
    return "" if isinstance(s, str) and s.startswith(cs.FIELD_PREFIX) else s


def unlock_with(secret, salt_key, wrap_key, c=None):
    """비밀번호(또는 복구 코드)로 데이터 열쇠를 풀어 CIPHER 설정. 성공하면 열쇠 반환."""
    global CIPHER
    c = c or db()
    vals = {r["key"]: r["value"] for r in c.execute(
        "SELECT key, value FROM settings WHERE key IN (?,?)", (salt_key, wrap_key))}
    dk = cs.unwrap(cs.derive(secret, vals[salt_key]), vals[wrap_key])
    CIPHER = cs.Cipher(dk)
    return dk


def store_wrap(secret, salt_key, wrap_key, dk, c=None):
    c = c or db()
    salt = cs.new_salt()
    for k, v in ((salt_key, salt), (wrap_key, cs.wrap(cs.derive(secret, salt), dk))):
        c.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                  (k, v))


def purge_memo(c, memo_id):
    for a in c.execute("SELECT stored FROM attachments WHERE memo_id=?", (memo_id,)).fetchall():
        remove_file(a["stored"])
    c.execute("DELETE FROM attachments WHERE memo_id=?", (memo_id,))
    c.execute("DELETE FROM memos WHERE id=?", (memo_id,))


def remove_file(stored):
    if STORED_RE.match(stored or ""):
        try:
            os.remove(os.path.join(FILES, stored))
        except FileNotFoundError:
            pass
        except OSError as e:  # 다른 기기가 내려받는 중 등 → 다음 실행 때 정리
            log("파일 삭제 보류:", stored, e)


def cleanup_orphans(c):
    used = {r["stored"] for r in c.execute("SELECT stored FROM attachments")}
    for f in os.listdir(FILES):
        if STORED_RE.match(f) and f not in used:
            remove_file(f)


def att_dict(a):
    return {"id": a["id"], "memo_id": a["memo_id"], "filename": D(a["filename"]), "mime": a["mime"],
            "size": a["size"], "created_at": a["created_at"], "url": f"/files/{a['id']}"}


def memo_dict(r, atts):
    return {"id": r["id"], "title": D(r["title"]), "content": D(r["content"]), "category": r["category"],
            "pinned": bool(r["pinned"]), "offline": bool(r["offline"]), "created_at": r["created_at"],
            "updated_at": r["updated_at"], "deleted_at": r["deleted_at"], "version": r["version"],
            "attachments": atts}


def load_memos(where, args=()):
    rows = db().execute(f"SELECT * FROM memos WHERE {where} ORDER BY pinned DESC, updated_at DESC", args).fetchall()
    ids = [r["id"] for r in rows]
    atts = {}
    if ids:
        q = ",".join("?" * len(ids))
        for a in db().execute(f"SELECT * FROM attachments WHERE memo_id IN ({q}) ORDER BY id", ids):
            atts.setdefault(a["memo_id"], []).append(att_dict(a))
    return [memo_dict(r, atts.get(r["id"], [])) for r in rows]


def get_memo(memo_id):
    m = load_memos("id=?", (memo_id,))
    return m[0] if m else None


# ---------------------------------------------------------------- 보안
FAILS = {}  # ip -> [횟수, 잠금해제시각]


def client_ip():
    ip = request.remote_addr or ""
    if ip in ("127.0.0.1", "::1"):
        ip = (request.headers.get("X-Forwarded-For") or ip).split(",")[0].strip()
    return ip


def is_local_direct():
    """PC 본인이 localhost로 직접 접속했는지 (Tailscale serve 경유 제외)"""
    host = (request.host or "").split(":")[0]
    return (request.remote_addr in ("127.0.0.1", "::1") and host in ("localhost", "127.0.0.1")
            and not request.headers.get("X-Forwarded-For")
            and not any(k.lower().startswith("tailscale-") for k in request.headers.keys()))


def login_required(f):
    @wraps(f)
    def w(*a, **kw):
        if not session.get("auth") or session.get("pin_ver") != setting("pin_ver"):
            return jsonify(error="로그인이 필요합니다"), 401
        if CIPHER is None and enc_on():
            return jsonify(error="PC가 다시 시작되어 잠겨 있습니다. 비밀번호를 입력하세요", locked=True), 423
        return f(*a, **kw)
    return w


@app.before_request
def csrf_guard():
    if request.method not in ("GET", "HEAD", "OPTIONS") and request.headers.get("X-Memo") != "1":
        return jsonify(error="잘못된 요청"), 403


@app.after_request
def access_log(res):
    # 진단용: 변경 요청과 오류만 기록 (내용은 기록하지 않음)
    if request.method not in ("GET", "HEAD") or res.status_code >= 400:
        size = request.content_length or 0
        log(f"{request.method} {request.path} → {res.status_code} ({size:,}바이트, {client_ip()}, 앱 {request.headers.get('X-App-Ver', '구버전')})")
    return res


@app.errorhandler(Exception)
def server_error(e):
    from werkzeug.exceptions import HTTPException
    if isinstance(e, HTTPException):
        return e
    import traceback
    log("서버 오류:", request.method, request.path, "\n" + traceback.format_exc())
    return jsonify(error="서버 오류가 발생했습니다"), 500


@app.after_request
def headers(res):
    res.headers.setdefault("X-Content-Type-Options", "nosniff")
    res.headers.setdefault("Referrer-Policy", "no-referrer")
    if request.path.startswith("/api/"):
        res.headers["Cache-Control"] = "no-store"
    return res


# ---------------------------------------------------------------- 인증 API
@app.get("/api/status")
def status():
    on = enc_on()
    return jsonify(setup_needed=not setting("pin_hash"), encrypted=on, locked=on and CIPHER is None,
                   logged_in=bool(session.get("auth")) and session.get("pin_ver") == setting("pin_ver"))


def valid_pin(p):
    return isinstance(p, str) and 4 <= len(p) <= 64


@app.post("/api/setup")
def setup():
    if setting("pin_hash"):
        return jsonify(error="이미 비밀번호가 설정되어 있습니다"), 400
    pin = (request.get_json(silent=True) or {}).get("pin")
    if not valid_pin(pin):
        return jsonify(error="비밀번호는 4자 이상이어야 합니다"), 400
    set_setting("pin_hash", generate_password_hash(pin))
    ver = secrets.token_hex(8)
    set_setting("pin_ver", ver)
    db().commit()
    session.permanent = True
    session["auth"], session["pin_ver"] = True, ver
    return jsonify(ok=True)


@app.post("/api/login")
def login():
    ip = client_ip()
    cnt, until = FAILS.get(ip, [0, 0])
    if until > time.time():
        return jsonify(error=f"잠시 후 다시 시도하세요 ({int(until - time.time())}초)"), 429
    pin = (request.get_json(silent=True) or {}).get("pin") or ""
    h = setting("pin_hash")
    if h and check_password_hash(h, pin):
        FAILS.pop(ip, None)
        if enc_on() and CIPHER is None:
            try:
                with ENC_LOCK:
                    unlock_with(pin, "enc_salt", "enc_wrap")
                log("암호화 잠금 해제")
            except Exception as e:
                log("잠금 해제 실패:", repr(e))
                return jsonify(error="암호를 풀지 못했습니다. 복구 코드를 사용하세요"), 500
        session.permanent = True
        session["auth"], session["pin_ver"] = True, setting("pin_ver")
        return jsonify(ok=True)
    cnt += 1
    FAILS[ip] = [cnt, time.time() + 300 if cnt >= 5 else 0]
    if cnt >= 5:
        FAILS[ip] = [0, time.time() + 300]
        log(f"로그인 5회 실패 - 5분 잠금 ({ip})")
        return jsonify(error="5회 실패하여 5분간 잠겼습니다"), 429
    return jsonify(error=f"비밀번호가 틀렸습니다 ({cnt}/5)"), 401


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify(ok=True)


@app.post("/api/pin")
@login_required
def change_pin():
    d = request.get_json(silent=True) or {}
    if not check_password_hash(setting("pin_hash"), d.get("old") or ""):
        return jsonify(error="현재 비밀번호가 틀렸습니다"), 400
    if not valid_pin(d.get("new")):
        return jsonify(error="새 비밀번호는 4자 이상이어야 합니다"), 400
    if enc_on():
        if len(d["new"]) < MIN_ENC_PIN:
            return jsonify(error=f"암호화 사용 중에는 비밀번호가 {MIN_ENC_PIN}자 이상이어야 합니다"), 400
        store_wrap(d["new"], "enc_salt", "enc_wrap", CIPHER.key)
    set_setting("pin_hash", generate_password_hash(d["new"]))
    ver = secrets.token_hex(8)  # 다른 기기 로그인은 모두 해제
    set_setting("pin_ver", ver)
    db().commit()
    session["pin_ver"] = ver
    return jsonify(ok=True)


# ---------------------------------------------------------------- 메모 API
@app.get("/api/rev")
@login_required
def rev():
    return jsonify(rev=setting("rev", "1"))


@app.get("/api/memos")
@login_required
def list_memos():
    cats = [r["name"] for r in db().execute("SELECT name FROM categories ORDER BY sort, name")]
    return jsonify(rev=setting("rev", "1"), memos=load_memos("deleted_at IS NULL"), categories=cats,
                   encrypted=enc_on())


@app.get("/api/trash")
@login_required
def trash():
    return jsonify(memos=load_memos("deleted_at IS NOT NULL"))


@app.get("/api/search")
@login_required
def search():
    q = (request.args.get("q") or "").strip()
    if not q:
        return jsonify(ids=[])
    if enc_on():
        ql = q.lower()
        ids = set()
        for a in db().execute("SELECT a.memo_id, a.text, a.filename FROM attachments a JOIN memos m "
                              "ON m.id=a.memo_id WHERE m.deleted_at IS NULL"):
            if ql in (D(a["text"]) or "").lower() or ql in (D(a["filename"]) or "").lower():
                ids.add(a["memo_id"])
        return jsonify(ids=sorted(ids))
    like = f"%{q}%"
    rows = db().execute(
        "SELECT DISTINCT a.memo_id FROM attachments a JOIN memos m ON m.id=a.memo_id "
        "WHERE m.deleted_at IS NULL AND (a.text LIKE ? OR a.filename LIKE ?)", (like, like)).fetchall()
    return jsonify(ids=[r["memo_id"] for r in rows])


def clean_fields(d):
    out = {}
    for k in ("title", "content", "category"):
        if k in d:
            out[k] = str(d[k] or "")[: 2_000_000 if k == "content" else 500]
            if k != "category":
                out[k] = E(out[k])
    for k in ("pinned", "offline"):
        if k in d:
            out[k] = 1 if d[k] else 0
    return out


@app.post("/api/memos")
@login_required
def create_memo():
    f = clean_fields(request.get_json(silent=True) or {})
    t = now()
    cur = db().execute(
        "INSERT INTO memos(title,content,category,pinned,offline,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
        (f.get("title", ""), f.get("content", ""), f.get("category", ""), f.get("pinned", 0), f.get("offline", 0), t, t))
    bump()
    db().commit()
    return jsonify(get_memo(cur.lastrowid)), 201


@app.put("/api/memos/<int:memo_id>")
@login_required
def update_memo(memo_id):
    d = request.get_json(silent=True) or {}
    cur = get_memo(memo_id)
    if not cur:
        return jsonify(error="메모가 없습니다 (다른 기기에서 삭제됨)"), 404
    if not d.get("force") and d.get("version") != cur["version"]:
        return jsonify(error="conflict", current=cur), 409
    f = clean_fields(d)
    if not f:
        return jsonify(cur)
    sets = ", ".join(f"{k}=?" for k in f)
    db().execute(f"UPDATE memos SET {sets}, updated_at=?, version=version+1 WHERE id=?",
                 (*f.values(), now(), memo_id))
    bump()
    db().commit()
    return jsonify(get_memo(memo_id))


@app.delete("/api/memos/<int:memo_id>")
@login_required
def delete_memo(memo_id):
    if request.args.get("permanent") == "1":
        purge_memo(db(), memo_id)
    else:
        db().execute("UPDATE memos SET deleted_at=? WHERE id=?", (now(), memo_id))
    bump()
    db().commit()
    return jsonify(ok=True)


@app.post("/api/memos/<int:memo_id>/restore")
@login_required
def restore_memo(memo_id):
    db().execute("UPDATE memos SET deleted_at=NULL, updated_at=?, version=version+1 WHERE id=?", (now(), memo_id))
    bump()
    db().commit()
    return jsonify(get_memo(memo_id))


@app.delete("/api/trash")
@login_required
def empty_trash():
    for r in db().execute("SELECT id FROM memos WHERE deleted_at IS NOT NULL").fetchall():
        purge_memo(db(), r["id"])
    bump()
    db().commit()
    return jsonify(ok=True)


# ---------------------------------------------------------------- 카테고리
@app.post("/api/categories")
@login_required
def add_category():
    name = str((request.get_json(silent=True) or {}).get("name") or "").strip()[:30]
    if not name:
        return jsonify(error="이름을 입력하세요"), 400
    mx = db().execute("SELECT COALESCE(MAX(sort),0)+1 FROM categories").fetchone()[0]
    db().execute("INSERT OR IGNORE INTO categories(name,sort) VALUES(?,?)", (name, mx))
    bump()
    db().commit()
    return jsonify(ok=True)


@app.put("/api/categories")
@login_required
def rename_category():
    d = request.get_json(silent=True) or {}
    old, new = str(d.get("old") or ""), str(d.get("new") or "").strip()[:30]
    if not new:
        return jsonify(error="이름을 입력하세요"), 400
    if db().execute("SELECT 1 FROM categories WHERE name=?", (new,)).fetchone():
        return jsonify(error="같은 이름이 이미 있습니다"), 400
    db().execute("UPDATE categories SET name=? WHERE name=?", (new, old))
    db().execute("UPDATE memos SET category=? WHERE category=?", (new, old))
    bump()
    db().commit()
    return jsonify(ok=True)


@app.delete("/api/categories")
@login_required
def delete_category():
    name = request.args.get("name") or ""
    db().execute("DELETE FROM categories WHERE name=?", (name,))
    db().execute("UPDATE memos SET category='' WHERE category=?", (name,))
    bump()
    db().commit()
    return jsonify(ok=True)


# ---------------------------------------------------------------- 첨부파일
def extract_pdf_text(att_id, path):
    """path: 파일 경로 또는 BytesIO(암호화 전 원본)"""
    try:
        from pypdf import PdfReader
        r = PdfReader(path)
        parts = []
        for i, p in enumerate(r.pages):
            if i >= 300:
                break
            parts.append(p.extract_text() or "")
        text = "\n".join(parts)[:1_000_000]
        c = connect()
        c.execute("UPDATE attachments SET text=? WHERE id=?", (E(text), att_id))
        c.commit()
        c.close()
    except Exception as e:
        log("PDF 글자 추출 실패:", att_id, e)


@app.post("/api/memos/<int:memo_id>/files")
@login_required
def upload(memo_id):
    if not get_memo(memo_id):
        return jsonify(error="메모가 없습니다"), 404
    files = [fs for fs in request.files.getlist("file") if fs and fs.filename]
    if not files:
        log(f"업로드 진단: Content-Type={request.content_type!r}, 길이={request.content_length}, "
            f"파일칸={[(k, v.filename) for k, v in request.files.items(multi=True)]}, 일반칸={list(request.form.keys())}")
        return jsonify(error="받은 파일이 없습니다. 다시 첨부해 주세요"), 400
    saved = []
    for fs in files:
        name = os.path.basename((fs.filename or "file").replace("\\", "/"))[:200] or "file"
        ext = os.path.splitext(name)[1].lower()
        if not re.match(r"^\.[a-z0-9]{1,10}$", ext):
            ext = ""
        mime = fs.mimetype or mimetypes.guess_type(name)[0] or "application/octet-stream"
        if ext == ".pdf":
            mime = "application/pdf"
        pdf_src = None
        if CIPHER:
            stored = uuid.uuid4().hex + ".bin"   # 암호화 파일은 확장자도 숨김
            path = os.path.join(FILES, stored)
            src = fs.stream
            if mime == "application/pdf":       # 글자 추출용 원본은 메모리에만
                pdf_src = io.BytesIO(fs.read())
                src = io.BytesIO(pdf_src.getvalue())
            size = CIPHER.encrypt_file(src, path)
        else:
            stored = uuid.uuid4().hex + ext
            path = os.path.join(FILES, stored)
            fs.save(path)
            size = os.path.getsize(path)
            pdf_src = path
        if size == 0:
            os.remove(path)
            continue
        cur = db().execute("INSERT INTO attachments(memo_id,filename,stored,mime,size,created_at) VALUES(?,?,?,?,?,?)",
                           (memo_id, E(name), stored, mime, size, now()))
        saved.append(cur.lastrowid)
        if mime == "application/pdf":
            threading.Thread(target=extract_pdf_text, args=(cur.lastrowid, pdf_src), daemon=True).start()
    db().execute("UPDATE memos SET updated_at=?, version=version+1 WHERE id=?", (now(), memo_id))
    bump()
    db().commit()
    return jsonify(get_memo(memo_id))


@app.delete("/api/files/<int:att_id>")
@login_required
def delete_file(att_id):
    a = db().execute("SELECT * FROM attachments WHERE id=?", (att_id,)).fetchone()
    if not a:
        return jsonify(error="파일이 없습니다"), 404
    remove_file(a["stored"])
    db().execute("DELETE FROM attachments WHERE id=?", (att_id,))
    db().execute("UPDATE memos SET updated_at=?, version=version+1 WHERE id=?", (now(), a["memo_id"]))
    bump()
    db().commit()
    return jsonify(get_memo(a["memo_id"]))


@app.get("/files/<int:att_id>")
@login_required
def get_file(att_id):
    a = db().execute("SELECT * FROM attachments WHERE id=?", (att_id,)).fetchone()
    if not a or not STORED_RE.match(a["stored"]):
        abort(404)
    path = os.path.join(FILES, a["stored"])
    if not os.path.exists(path):
        abort(404)
    inline = a["mime"] in INLINE_MIME and request.args.get("download") != "1"
    if cs.is_encrypted_file(path):
        from urllib.parse import quote
        name = D(a["filename"]) or "file"
        res = Response(CIPHER.decrypt_iter(path), mimetype=a["mime"] if inline else "application/octet-stream")
        res.headers["Content-Length"] = str(a["size"])
        res.headers["Content-Disposition"] = f"{'inline' if inline else 'attachment'}; filename*=UTF-8''{quote(name)}"
        res.headers["Cache-Control"] = "private, max-age=31536000, immutable"
        return res
    res = send_file(path, mimetype=a["mime"] if inline else "application/octet-stream",
                    as_attachment=not inline, download_name=D(a["filename"]), conditional=True)
    res.headers["Cache-Control"] = "private, max-age=31536000, immutable"
    return res


# ---------------------------------------------------------------- 백업/복원
def make_backup(path):
    tmpdb = path + ".db.tmp"
    src, dst = sqlite3.connect(DB), sqlite3.connect(tmpdb)
    src.backup(dst)
    dst.close()
    src.close()
    with zipfile.ZipFile(path + ".tmp", "w") as z:
        z.write(tmpdb, "memo.db", compress_type=zipfile.ZIP_DEFLATED)
        for f in sorted(os.listdir(FILES)):
            if STORED_RE.match(f):
                z.write(os.path.join(FILES, f), "files/" + f, compress_type=zipfile.ZIP_STORED)
    os.remove(tmpdb)
    os.replace(path + ".tmp", path)


def auto_backup():
    keep = load_config().get("auto_backup_keep", 7)
    path = os.path.join(BACKUPS, f"auto-{datetime.now():%Y%m%d}.zip")
    if not os.path.exists(path):
        try:
            make_backup(path)
            log("자동 백업 완료:", path)
        except Exception as e:
            log("자동 백업 실패:", e)
    autos = sorted(f for f in os.listdir(BACKUPS) if f.startswith("auto-") and f.endswith(".zip"))
    for f in autos[:-keep] if keep > 0 else []:
        os.remove(os.path.join(BACKUPS, f))


def backup_loop():
    while True:
        auto_backup()
        time.sleep(3600)


@app.get("/api/backup")
@login_required
def download_backup():
    path = os.path.join(BACKUPS, "download.zip")
    make_backup(path)
    return send_file(path, as_attachment=True, download_name=f"메모백업-{datetime.now():%Y%m%d-%H%M}.zip",
                     mimetype="application/zip", max_age=0)


@app.post("/api/restore")
@login_required
def restore():
    fs = request.files.get("file")
    if not fs:
        return jsonify(error="파일이 없습니다"), 400
    tmpdir = tempfile.mkdtemp(dir=DATA)
    try:
        zpath = os.path.join(tmpdir, "up.zip")
        fs.save(zpath)
        try:
            z = zipfile.ZipFile(zpath)
        except zipfile.BadZipFile:
            return jsonify(error="백업 ZIP 파일이 아닙니다"), 400
        with z:
            if "memo.db" not in z.namelist():
                return jsonify(error="백업 파일에 memo.db가 없습니다"), 400
            newdb = os.path.join(tmpdir, "memo.db")
            with z.open("memo.db") as s, open(newdb, "wb") as o:
                shutil.copyfileobj(s, o)
            try:
                t = sqlite3.connect(newdb)
                names = {r[0] for r in t.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                n = t.execute("SELECT COUNT(*) FROM memos").fetchone()[0]
            except sqlite3.DatabaseError:
                return jsonify(error="손상된 백업 파일입니다"), 400
            if not {"memos", "attachments", "categories", "settings"} <= names:
                t.close()
                return jsonify(error="이 메모장의 백업 파일이 아닙니다"), 400
            # 복원 전에 현재 상태를 백업
            make_backup(os.path.join(BACKUPS, f"before-restore-{datetime.now():%Y%m%d-%H%M%S}.zip"))
            for name in z.namelist():
                if name.startswith("files/") and STORED_RE.match(name[6:]):
                    with z.open(name) as s, open(os.path.join(FILES, name[6:]), "wb") as o:
                        shutil.copyfileobj(s, o)
            global CIPHER
            backup_enc = bool(t.execute("SELECT 1 FROM settings WHERE key='enc_on' AND value='1'").fetchone())
            was_enc = enc_on()
            keep = {k: setting(k) for k in ("pin_hash", "pin_ver")}
            live = connect()
            t.backup(live)
            t.close()
            if not backup_enc:  # 암호화 안 된 백업: 현재 비밀번호 유지, 암호화 꺼짐
                for k, v in keep.items():
                    live.execute("INSERT INTO settings(key,value) VALUES(?,?) "
                                 "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (k, v))
            with ENC_LOCK:
                CIPHER = None  # 암호화 백업이면 백업 당시 비밀번호로 다시 로그인
            bump(live)
            live.commit()
            live.close()
            log("백업 복원:", "암호화 백업" if backup_enc else "일반 백업")
        return jsonify(ok=True, count=n, relogin=backup_enc, enc_off=was_enc and not backup_enc)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


# ---------------------------------------------------------------- 암호화 켜기 / 복구
def migrate_encrypt(c, cipher):
    """기존 평문 메모·첨부파일을 암호화. 파일은 새 이름으로 만든 뒤 DB를 바꾸고 마지막에 원본 삭제."""
    for r in c.execute("SELECT id, title, content FROM memos").fetchall():
        c.execute("UPDATE memos SET title=?, content=? WHERE id=?", (cipher.enc(r["title"]), cipher.enc(r["content"]), r["id"]))
    old_files, new_files = [], []
    try:
        for a in c.execute("SELECT * FROM attachments").fetchall():
            src = os.path.join(FILES, a["stored"])
            if not os.path.exists(src) or cs.is_encrypted_file(src):
                continue
            stored = uuid.uuid4().hex + ".bin"
            dst = os.path.join(FILES, stored)
            with open(src, "rb") as f:
                cipher.encrypt_file(f, dst)
            new_files.append(dst)
            old_files.append(a["stored"])
            c.execute("UPDATE attachments SET filename=?, stored=?, text=? WHERE id=?",
                      (cipher.enc(a["filename"]), stored, cipher.enc(a["text"]), a["id"]))
    except BaseException:
        for f in new_files:
            try:
                os.remove(f)
            except OSError:
                pass
        raise
    return old_files


@app.post("/api/encryption")
@login_required
def enable_encryption():
    global CIPHER
    d = request.get_json(silent=True) or {}
    if enc_on():
        return jsonify(error="이미 암호화되어 있습니다"), 400
    if not check_password_hash(setting("pin_hash"), d.get("pin") or ""):
        return jsonify(error="현재 비밀번호가 틀렸습니다"), 400
    new_pin = d.get("new_pin") or ""
    secret = new_pin or d["pin"]
    if not valid_pin(secret) or len(secret) < MIN_ENC_PIN:
        return jsonify(error=f"암호화하려면 비밀번호가 {MIN_ENC_PIN}자 이상이어야 합니다. 새 비밀번호를 정해 주세요",
                       need_new_pin=True), 400
    with ENC_LOCK:
        dk = cs.new_key()
        cipher = cs.Cipher(dk)
        code = cs.new_recovery_code()
        c = connect()
        try:
            c.execute("BEGIN IMMEDIATE")
            old_files = migrate_encrypt(c, cipher)
            store_wrap(secret, "enc_salt", "enc_wrap", dk, c)
            store_wrap(cs.normalize_code(code), "enc_rsalt", "enc_rwrap", dk, c)
            c.execute("INSERT INTO settings(key,value) VALUES('enc_on','1') ON CONFLICT(key) DO UPDATE SET value='1'")
            ver = None
            if new_pin:
                ver = secrets.token_hex(8)
                for k, v in (("pin_hash", generate_password_hash(new_pin)), ("pin_ver", ver)):
                    c.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                              (k, v))
            bump(c)
            c.commit()
        except Exception:
            c.rollback()
            c.close()
            raise
        CIPHER = cipher
        for f in old_files:
            remove_file(f)
        # 평문이 남아 있던 흔적 정리: DB 압축, 예전(평문) 백업 삭제 후 새 암호화 백업
        c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        c.execute("VACUUM")
        c.close()
        removed = 0
        for f in os.listdir(BACKUPS):
            if f.endswith(".zip"):
                try:
                    os.remove(os.path.join(BACKUPS, f))
                    removed += 1
                except OSError:
                    pass
        try:
            make_backup(os.path.join(BACKUPS, f"auto-{datetime.now():%Y%m%d}.zip"))
        except Exception as e:
            log("암호화 후 백업 실패:", e)
    if ver:
        session["pin_ver"] = ver
    log(f"암호화 켬 (예전 평문 백업 {removed}개 삭제)")
    return jsonify(ok=True, recovery_code=code)


@app.post("/api/recover")
def recover():
    global CIPHER
    ip = client_ip()
    cnt, until = FAILS.get(ip, [0, 0])
    if until > time.time():
        return jsonify(error=f"잠시 후 다시 시도하세요 ({int(until - time.time())}초)"), 429
    if not enc_on():
        return jsonify(error="암호화를 사용하지 않습니다"), 400
    d = request.get_json(silent=True) or {}
    new_pin = d.get("new_pin") or ""
    if not valid_pin(new_pin) or len(new_pin) < MIN_ENC_PIN:
        return jsonify(error=f"새 비밀번호는 {MIN_ENC_PIN}자 이상이어야 합니다"), 400
    try:
        with ENC_LOCK:
            dk = unlock_with(cs.normalize_code(d.get("code")), "enc_rsalt", "enc_rwrap")
    except Exception:
        cnt += 1
        FAILS[ip] = [0, time.time() + 300] if cnt >= 5 else [cnt, 0]
        return jsonify(error=f"복구 코드가 틀렸습니다 ({cnt}/5)"), 400
    FAILS.pop(ip, None)
    store_wrap(new_pin, "enc_salt", "enc_wrap", dk)
    set_setting("pin_hash", generate_password_hash(new_pin))
    ver = secrets.token_hex(8)
    set_setting("pin_ver", ver)
    db().commit()
    session.permanent = True
    session["auth"], session["pin_ver"] = True, ver
    log("복구 코드로 비밀번호 재설정")
    return jsonify(ok=True)


# ---------------------------------------------------------------- 접속 주소
def tailscale_exe():
    p = shutil.which("tailscale")
    if p:
        return p
    for c in (r"C:\Program Files\Tailscale\tailscale.exe", r"C:\Program Files (x86)\Tailscale\tailscale.exe"):
        if os.path.exists(c):
            return c
    return None


def run_quiet(args):
    kw = {"capture_output": True, "text": True, "timeout": 6, "encoding": "utf-8", "errors": "replace"}
    if os.name == "nt":
        kw["creationflags"] = 0x08000000  # CREATE_NO_WINDOW
    return subprocess.run(args, **kw)


def tailscale_info(port):
    exe = tailscale_exe()
    info = {"installed": bool(exe), "running": False, "dns": "", "ip": "", "https": ""}
    if not exe:
        return info
    try:
        st = json.loads(run_quiet([exe, "status", "--json"]).stdout or "{}")
        me = st.get("Self") or {}
        info["running"] = st.get("BackendState") == "Running"
        info["dns"] = (me.get("DNSName") or "").rstrip(".")
        info["ip"] = next((i for i in me.get("TailscaleIPs") or [] if "." in i), "")
        sv = run_quiet([exe, "serve", "status", "--json"]).stdout or ""
        if info["dns"] and (f"127.0.0.1:{port}" in sv or f"localhost:{port}" in sv):
            info["https"] = f"https://{info['dns']}"
    except Exception as e:
        info["error"] = str(e)
    return info


def lan_ips():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))  # 실제 전송 없음
        ips.add(s.getsockname()[0])
        s.close()
    except Exception:
        pass
    try:
        for ip in socket.gethostbyname_ex(socket.gethostname())[2]:
            ips.add(ip)
    except Exception:
        pass
    return sorted(ip for ip in ips if re.match(r"^(192\.168|10\.|172\.(1[6-9]|2\d|3[01])\.)", ip))


def addresses():
    cfg = load_config()
    port = cfg["port"]
    ts = tailscale_info(port)
    lan = [f"http://{ip}:{port}" for ip in lan_ips()] if cfg.get("lan_access") else []
    best = ts["https"] or (f"http://{ts['ip']}:{port}" if ts["ip"] and cfg.get("lan_access") else "") \
        or (lan[0] if lan else f"http://localhost:{port}")
    return {"tailscale": ts, "lan": lan, "best": best, "port": port, "lan_access": cfg.get("lan_access")}


def qr_svg(text):
    import qrcode
    import qrcode.image.svg
    img = qrcode.make(text, image_factory=qrcode.image.svg.SvgPathImage, box_size=10, border=2)
    return img.to_string(encoding="unicode")


@app.get("/api/addresses")
def api_addresses():
    if not is_local_direct() and not (session.get("auth") and session.get("pin_ver") == setting("pin_ver")):
        return jsonify(error="로그인이 필요합니다"), 401
    a = addresses()
    a["qr"] = qr_svg(a["best"])
    return jsonify(a)


@app.get("/connect")
def connect_page():
    return send_from_directory(STATIC, "connect.html")


# ---------------------------------------------------------------- 정적 파일
@app.get("/")
def index():
    res = send_from_directory(STATIC, "index.html")
    res.headers["Cache-Control"] = "no-cache"
    return res


@app.get("/sw.js")
def sw():
    res = send_from_directory(STATIC, "sw.js", mimetype="text/javascript")
    res.headers["Cache-Control"] = "no-cache"
    return res


@app.get("/manifest.webmanifest")
def manifest():
    return send_from_directory(STATIC, "manifest.webmanifest", mimetype="application/manifest+json")


@app.get("/static/<path:p>")
def static_files(p):
    res = send_from_directory(STATIC, p)
    res.headers["Cache-Control"] = "no-cache"
    return res


@app.errorhandler(413)
def too_large(_):
    return jsonify(error="파일이 너무 큽니다 (최대 500MB)"), 413


# ---------------------------------------------------------------- 실행
def print_banner(port):
    a = addresses()
    ts = a["tailscale"]
    log("=" * 60)
    log(" 현장 메모장 실행 중  (이 창을 닫으면 메모장이 꺼집니다)")
    log("=" * 60)
    log(f" PC에서:            http://localhost:{port}")
    for u in a["lan"]:
        log(f" 같은 Wi-Fi 휴대폰: {u}")
    if ts["https"]:
        log(f" 어디서나(추천):    {ts['https']}")
    elif ts["running"]:
        log(f" Tailscale:         http://{ts['ip']}:{port}")
        log("   → HTTPS 주소를 만들려면 '3_Tailscale_HTTPS설정.bat'을 한 번 실행하세요")
    elif ts["installed"]:
        log(" Tailscale이 설치되어 있지만 로그인/연결되지 않았습니다")
    else:
        log(" Tailscale 미설치 → 밖에서 접속하려면 README의 Tailscale 설치 안내를 따르세요")
    log("-" * 60)
    log(" 휴대폰 카메라로 아래 QR을 찍으면 바로 접속됩니다:", a["best"])
    try:
        import qrcode
        q = qrcode.QRCode(border=1)
        q.add_data(a["best"])
        if sys.stdout:
            q.print_ascii(out=sys.stdout, invert=True)
    except Exception:
        pass
    log(f" QR 화면: http://localhost:{port}/connect")
    log("=" * 60)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--open", action="store_true", help="실행 후 PC 브라우저로 접속 화면 열기")
    args = ap.parse_args()
    if sys.stdout:
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass
    cfg = load_config()
    port = int(cfg["port"])
    host = "0.0.0.0" if cfg.get("lan_access") else "127.0.0.1"
    # 이미 실행 중인지 확인
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            log(f"메모장이 이미 실행 중입니다 → http://localhost:{port}")
            if args.open:
                webbrowser.open(f"http://localhost:{port}/connect")
            return
    except OSError:
        pass
    init_db()
    threading.Thread(target=backup_loop, daemon=True).start()
    print_banner(port)
    if args.open:
        threading.Timer(1.5, lambda: webbrowser.open(f"http://localhost:{port}/connect")).start()
    from waitress import serve
    serve(app, host=host, port=port, threads=8, channel_timeout=300, max_request_body_size=500 * 1024 * 1024,
          _quiet=True)


if __name__ == "__main__":
    main()
