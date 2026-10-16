#!/usr/bin/env python3
"""Send to Claude - native messaging host.

Firefox starts this program when the extension calls
runtime.sendNativeMessage("send_to_claude", ...). It reads length-prefixed
JSON messages on stdin and answers on stdout (the WebExtensions native
messaging protocol: a 4-byte length in native byte order, then UTF-8 JSON).

It writes captures into ~/claude-inbox/ and keeps an index of the files it
wrote (~/claude-inbox/.index.json). Garbage collection only ever deletes
files from that index that are not pinned and have not been changed since
they were written. Python 3 standard library only; no network.

Operations (field "op"):
  ping                         -> version, inbox, config
  save    {relPath, text|base64, kind, group}
  import  {srcPath, relPath, kind, group}   move a browser download in
  list    {limit}
  gc-preview
  gc-run  {only: [relPath, ...]}            delete (only what was previewed)
  keep    {relPaths: [...]} / unkeep {relPaths: [...]}
  config-get / config-set {config: {...}}
"""

import base64
import binascii
import contextlib
import fcntl
import json
import os
import re
import shutil
import struct
import sys
import tempfile
import time
import unicodedata

VERSION = "1.2.0"
EXTENSION_ID = "send-to-claude@42pixelstudios.com"

INDEX_NAME = ".index.json"
CONFIG_NAME = ".config.json"
LOCK_NAME = ".lock"

KINDS = ("markdown", "screenshot", "snapshot", "file")
MB = 1024 * 1024
HARD_MAX_FILE = 200 * MB  # no config value can raise a file above this
MAX_MESSAGE = 300 * MB  # incoming JSON (base64 of a 200 MB file fits)
MAX_REPLY = 1000 * 1000  # Firefox refuses host replies over 1 MB
MAX_DEPTH = 3  # sub-folders in a relPath
MAX_NAME = 150
AUTO_GC_EVERY = 24 * 3600

DEFAULT_CONFIG = {
    "max_total_mb": 1024,
    "expire_days": {"screenshot": 14, "snapshot": 14, "file": 30, "markdown": 90},
    "heavy_kinds": ["screenshot", "snapshot", "file"],
    "max_file_mb": 100,
    "auto_gc": True,
    "downloads_dir": "",
}


class HostError(Exception):
    """An error reported back to the extension as {ok: false, error}."""


# ---------------------------------------------------------------- protocol


def read_message(stream):
    """One message, or None at end of input."""
    head = stream.read(4)
    if not head:
        return None
    if len(head) < 4:
        raise HostError("truncated length prefix")
    (length,) = struct.unpack("=I", head)
    if length > MAX_MESSAGE:
        raise HostError("message too large: %d bytes" % length)
    body = stream.read(length)
    if len(body) < length:
        raise HostError("truncated message")
    return json.loads(body.decode("utf-8"))


def encode_message(obj):
    data = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(data) > MAX_REPLY:
        data = json.dumps({"ok": False, "error": "reply too large"}).encode("utf-8")
    return struct.pack("=I", len(data)) + data


def write_message(stream, obj):
    stream.write(encode_message(obj))
    stream.flush()


# ---------------------------------------------------------------- paths


def inbox_dir():
    return os.path.join(os.path.expanduser("~"), "claude-inbox")


def ensure_inbox():
    path = inbox_dir()
    if os.path.islink(path) and not os.path.isdir(path):
        raise HostError("~/claude-inbox is a dangling symlink")
    os.makedirs(path, mode=0o700, exist_ok=True)
    if not os.path.isdir(path):
        raise HostError("~/claude-inbox is not a directory")
    return os.path.realpath(path)


def sanitize_component(name):
    """A safe file or folder name: letters, digits, . _ - ( ) +, no leading dot."""
    name = unicodedata.normalize("NFKC", str(name))
    name = re.sub(r"[^A-Za-z0-9._()+-]+", "-", name)
    name = re.sub(r"-{2,}", "-", name)
    name = re.sub(r"-+\.", ".", name)
    name = name.lstrip(".-").rstrip(". -")
    if len(name) > MAX_NAME:
        stem, dot, ext = name.rpartition(".")
        if dot and 0 < len(ext) <= 10 and stem:
            name = stem[: MAX_NAME - len(ext) - 1].rstrip(".-") + "." + ext
        else:
            name = name[:MAX_NAME].rstrip(".-")
    if not name:
        raise HostError("empty file name")
    return name


def split_rel_path(rel):
    """Validate a relative path and return its sanitised components.

    Refuses absolute paths, "..", ".", empty parts, NUL bytes and paths
    deeper than MAX_DEPTH folders.
    """
    if not isinstance(rel, str) or not rel:
        raise HostError("relPath missing")
    if "\x00" in rel:
        raise HostError("relPath contains NUL")
    if rel.startswith(("/", "\\", "~")) or re.match(r"^[A-Za-z]:", rel):
        raise HostError("absolute paths are refused")
    parts = re.split(r"[\\/]", rel)
    for p in parts:
        if p in ("", ".", ".."):
            raise HostError("path traversal refused: %r" % rel)
    if len(parts) > MAX_DEPTH + 1:
        raise HostError("too many sub-folders")
    return [sanitize_component(p) for p in parts]


def inside(path, root):
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def prepare_dir(root, folders):
    """Create sub-folders under root; refuses symlinks anywhere on the way."""
    cur = root
    for f in folders:
        cur = os.path.join(cur, f)
        if os.path.islink(cur):
            raise HostError("symlink in path refused: %s" % f)
        if not os.path.exists(cur):
            os.mkdir(cur, 0o700)
        elif not os.path.isdir(cur):
            raise HostError("not a folder: %s" % f)
    if not inside(os.path.realpath(cur), root):
        raise HostError("path escapes the inbox")
    return cur


def candidate_names(name):
    """name, name(1), name(2), ... like Firefox's own uniquify."""
    stem, dot, ext = name.rpartition(".")
    if not dot or not stem:
        stem, ext = name, ""
    yield name
    for i in range(1, 1000):
        yield "%s(%d)%s" % (stem, i, "." + ext if ext else "")


def fsync_dir(path):
    with contextlib.suppress(OSError):
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def atomic_create(dirpath, name, writer):
    """Write a new file atomically and never overwrite an existing one.

    writer(fileobj) writes the content into a temp file in the same folder,
    which is fsynced, then hard-linked to the first free name (link() fails
    if the name exists) and removed. Returns the final name.
    """
    fd, tmp = tempfile.mkstemp(prefix=".stc-tmp-", dir=dirpath)
    try:
        with os.fdopen(fd, "wb") as fh:
            writer(fh)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, 0o600)
        for cand in candidate_names(name):
            target = os.path.join(dirpath, cand)
            try:
                os.link(tmp, target)
                break
            except FileExistsError:
                continue
            except OSError:
                # File systems without hard links: rename, still atomic. We
                # hold the inbox lock, so the existence check is not racy
                # against other host processes.
                if os.path.lexists(target):
                    continue
                os.rename(tmp, target)
                break
        else:
            raise HostError("no free file name for %s" % name)
        fsync_dir(dirpath)
        return cand
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)


def atomic_replace(path, data):
    """Replace a small file (index, config) atomically."""
    dirpath = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(prefix=".stc-tmp-", dir=dirpath)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
        fsync_dir(dirpath)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(tmp)


@contextlib.contextmanager
def locked(root):
    """Serialise index changes between concurrent host processes."""
    fd = os.open(os.path.join(root, LOCK_NAME), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


# ---------------------------------------------------------------- config


def merge_config(base, patch):
    """Validated merge; unknown keys and wrong types are refused."""
    out = json.loads(json.dumps(base))
    for key, value in (patch or {}).items():
        if key not in DEFAULT_CONFIG:
            raise HostError("unknown config key: %s" % key)
        if key in ("max_total_mb", "max_file_mb"):
            if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
                raise HostError("%s must be a positive number" % key)
            if key == "max_file_mb" and value * MB > HARD_MAX_FILE:
                raise HostError("max_file_mb is at most %d" % (HARD_MAX_FILE // MB))
            out[key] = value
        elif key == "expire_days":
            if not isinstance(value, dict):
                raise HostError("expire_days must be an object")
            for kind, days in value.items():
                if kind not in KINDS:
                    raise HostError("unknown kind: %s" % kind)
                if days is not None and (isinstance(days, bool) or not isinstance(days, (int, float)) or days <= 0):
                    raise HostError("expire_days.%s must be a positive number or null (never)" % kind)
                out["expire_days"][kind] = days
        elif key == "heavy_kinds":
            if not isinstance(value, list) or any(k not in KINDS for k in value):
                raise HostError("heavy_kinds must be a list of kinds")
            out[key] = list(value)
        elif key == "auto_gc":
            if not isinstance(value, bool):
                raise HostError("auto_gc must be true or false")
            out[key] = value
        elif key == "downloads_dir":
            if not isinstance(value, str):
                raise HostError("downloads_dir must be a string")
            out[key] = value
    return out


def load_config(root):
    path = os.path.join(root, CONFIG_NAME)
    try:
        with open(path, "rb") as fh:
            saved = json.loads(fh.read().decode("utf-8"))
        return merge_config(DEFAULT_CONFIG, saved)
    except (FileNotFoundError, ValueError, HostError):
        return json.loads(json.dumps(DEFAULT_CONFIG))


def save_config(root, config):
    atomic_replace(os.path.join(root, CONFIG_NAME), json.dumps(config, indent=2).encode("utf-8"))


# ---------------------------------------------------------------- index


def load_index(root):
    path = os.path.join(root, INDEX_NAME)
    try:
        with open(path, "rb") as fh:
            index = json.loads(fh.read().decode("utf-8"))
        if not isinstance(index, dict) or not isinstance(index.get("files"), dict):
            raise ValueError("bad index")
        return index
    except FileNotFoundError:
        return {"version": 1, "files": {}}
    except ValueError:
        # Keep the broken file for inspection; a fresh index only means GC
        # forgets files (it never deletes what it does not know).
        with contextlib.suppress(OSError):
            os.replace(path, path + ".corrupt-%d" % int(time.time()))
        return {"version": 1, "files": {}}


def save_index(root, index):
    atomic_replace(os.path.join(root, INDEX_NAME), json.dumps(index, indent=1).encode("utf-8"))


def file_state(root, rel, meta):
    """ok | missing | changed (size or mtime differ from what we wrote) | unsafe."""
    path = os.path.join(root, rel)
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return "missing"
    if not os.path.isfile(path) or os.path.islink(path):
        return "unsafe"
    if not inside(os.path.realpath(path), root):
        return "unsafe"
    if st.st_size != meta.get("bytes") or st.st_mtime_ns != meta.get("mtime_ns"):
        return "changed"
    return "ok"


def record(index, root, rel, kind, group, now):
    st = os.stat(os.path.join(root, rel))
    index["files"][rel] = {
        "kind": kind,
        "bytes": st.st_size,
        "mtime_ns": st.st_mtime_ns,
        "created": now,
        "pinned": False,
        "group": group or "",
    }


# ---------------------------------------------------------------- GC


def plan_gc(files, config, now):
    """Decide what to delete. Pure: no file system access.

    files: [{relPath, kind, bytes, created, pinned, state}] with state one of
    ok / missing / changed / unsafe. Only "ok", unpinned files are ever
    planned. Steps:
      1. expired: older than expire_days[kind] (null = never)
      2. over the total cap: oldest heavy kinds first, then the rest, oldest
         first, until the total is under max_total_mb.
    Returns {delete: [{relPath, bytes, reason}], total_before, total_after,
             kept: [{relPath, reason}]}.
    """
    expire = config.get("expire_days", {})
    heavy = set(config.get("heavy_kinds", []))
    cap = float(config.get("max_total_mb", 1024)) * MB
    present = [f for f in files if f.get("state") != "missing"]
    total = sum(int(f.get("bytes") or 0) for f in present)
    delete = []
    kept = []
    gone = set()

    def deletable(f):
        if f.get("pinned"):
            return False
        return f.get("state") == "ok"

    for f in present:
        if f.get("pinned"):
            continue
        if f.get("state") != "ok":
            kept.append({"relPath": f["relPath"], "reason": "changed since saved" if f.get("state") == "changed" else "not a plain file"})
    for f in sorted(present, key=lambda f: f.get("created", 0)):
        days = expire.get(f.get("kind"))
        if days is None or not deletable(f):
            continue
        if now - float(f.get("created", now)) > float(days) * 86400:
            delete.append({"relPath": f["relPath"], "bytes": int(f.get("bytes") or 0),
                           "reason": "expired (%s older than %g days)" % (f.get("kind"), days)})
            gone.add(f["relPath"])
    after = total - sum(d["bytes"] for d in delete)
    if after > cap:
        rest = [f for f in present if deletable(f) and f["relPath"] not in gone]
        rest.sort(key=lambda f: (0 if f.get("kind") in heavy else 1, f.get("created", 0)))
        for f in rest:
            if after <= cap:
                break
            b = int(f.get("bytes") or 0)
            delete.append({"relPath": f["relPath"], "bytes": b,
                           "reason": "over the %g MB total cap" % (cap / MB)})
            after -= b
    return {"delete": delete, "total_before": total, "total_after": after, "kept": kept}


def gc_files(root, index):
    out = []
    for rel, meta in index["files"].items():
        out.append({
            "relPath": rel,
            "kind": meta.get("kind"),
            "bytes": meta.get("bytes", 0),
            "created": meta.get("created", 0),
            "pinned": bool(meta.get("pinned")),
            "state": file_state(root, rel, meta),
        })
    return out


def run_gc(root, index, config, now, only=None):
    """Delete the planned files (intersected with `only` when given)."""
    files = gc_files(root, index)
    for f in files:
        if f["state"] == "missing":
            del index["files"][f["relPath"]]
    plan = plan_gc(files, config, now)
    allowed = set(only) if only is not None else None
    deleted = []
    for item in plan["delete"]:
        rel = item["relPath"]
        if allowed is not None and rel not in allowed:
            continue
        meta = index["files"].get(rel)
        # Re-check right before deleting: still ours, unchanged, unpinned.
        if not meta or meta.get("pinned") or file_state(root, rel, meta) != "ok":
            continue
        with contextlib.suppress(FileNotFoundError):
            os.unlink(os.path.join(root, rel))
        del index["files"][rel]
        deleted.append(item)
    index["last_gc"] = {"at": now, "deleted": len(deleted),
                        "bytes": sum(d["bytes"] for d in deleted)}
    return {"deleted": deleted, "plan": plan}


def maybe_auto_gc(root, index, config, now):
    if not config.get("auto_gc"):
        return None
    last = (index.get("last_gc") or {}).get("at", 0)
    if now - last < AUTO_GC_EVERY:
        return None
    res = run_gc(root, index, config, now)
    return {"deleted": len(res["deleted"]), "bytes": sum(d["bytes"] for d in res["deleted"])}


# ---------------------------------------------------------------- operations


def kind_of(msg):
    kind = msg.get("kind") or "markdown"
    if kind not in KINDS:
        raise HostError("unknown kind: %s" % kind)
    return kind


def max_file_bytes(config):
    return min(int(float(config.get("max_file_mb", 100)) * MB), HARD_MAX_FILE)


def op_save(msg, now):
    root = ensure_inbox()
    kind = kind_of(msg)
    parts = split_rel_path(msg.get("relPath"))
    if "text" in msg and msg["text"] is not None:
        if not isinstance(msg["text"], str):
            raise HostError("text must be a string")
        data = msg["text"].encode("utf-8")
    elif "base64" in msg and msg["base64"] is not None:
        try:
            data = base64.b64decode(msg["base64"], validate=True)
        except (binascii.Error, ValueError, TypeError):
            raise HostError("invalid base64")
    else:
        raise HostError("nothing to save (text or base64 required)")
    with locked(root):
        config = load_config(root)
        if len(data) > max_file_bytes(config):
            raise HostError("file too large: %d bytes (cap %d MB)" % (len(data), max_file_bytes(config) // MB))
        dirpath = prepare_dir(root, parts[:-1])
        name = atomic_create(dirpath, parts[-1], lambda fh: fh.write(data))
        rel = "/".join(parts[:-1] + [name])
        index = load_index(root)
        record(index, root, rel, kind, msg.get("group"), now)
        gc = maybe_auto_gc(root, index, config, now)
        save_index(root, index)
    return {"ok": True, "relPath": rel, "path": os.path.join(root, rel), "bytes": len(data), "gc": gc}


def xdg_download_dir():
    home = os.path.expanduser("~")
    cfg = os.environ.get("XDG_CONFIG_HOME") or os.path.join(home, ".config")
    try:
        with open(os.path.join(cfg, "user-dirs.dirs"), encoding="utf-8") as fh:
            for line in fh:
                m = re.match(r'\s*XDG_DOWNLOAD_DIR\s*=\s*"(.*)"\s*$', line)
                if m:
                    return m.group(1).replace("$HOME", home)
    except OSError:
        pass
    return None


def staging_roots(config):
    """Folders a browser download may be imported from: <downloads>/claude-inbox."""
    home = os.path.expanduser("~")
    roots = []
    for d in (config.get("downloads_dir"), xdg_download_dir(), os.path.join(home, "Downloads")):
        if d:
            r = os.path.realpath(os.path.join(os.path.expanduser(d), "claude-inbox"))
            if r not in roots:
                roots.append(r)
    return roots


def op_import(msg, now):
    """Move a file the browser downloaded (into <Downloads>/claude-inbox/)
    into the inbox. Only files inside that staging folder are accepted."""
    root = ensure_inbox()
    kind = kind_of(msg)
    parts = split_rel_path(msg.get("relPath"))
    src = msg.get("srcPath")
    if not isinstance(src, str) or not os.path.isabs(src) or "\x00" in src:
        raise HostError("srcPath must be an absolute path")
    with locked(root):
        config = load_config(root)
        real = os.path.realpath(src)
        if os.path.islink(src) or not os.path.isfile(real):
            raise HostError("source is not a plain file")
        if not any(inside(real, r) and real != r for r in staging_roots(config)):
            raise HostError("source is not in a Downloads/claude-inbox folder")
        if inside(real, root):
            raise HostError("source is already in the inbox")
        size = os.path.getsize(real)
        if size > max_file_bytes(config):
            raise HostError("file too large: %d bytes (cap %d MB)" % (size, max_file_bytes(config) // MB))
        dirpath = prepare_dir(root, parts[:-1])

        def copy(fh):
            with open(real, "rb") as src_fh:
                shutil.copyfileobj(src_fh, fh, 1024 * 1024)

        name = atomic_create(dirpath, parts[-1], copy)
        os.unlink(real)
        rel = "/".join(parts[:-1] + [name])
        index = load_index(root)
        record(index, root, rel, kind, msg.get("group"), now)
        gc = maybe_auto_gc(root, index, config, now)
        save_index(root, index)
    return {"ok": True, "relPath": rel, "path": os.path.join(root, rel), "bytes": size, "gc": gc}


def op_list(msg, now):
    root = ensure_inbox()
    limit = msg.get("limit") or 300
    with locked(root):
        index = load_index(root)
        config = load_config(root)
        files = []
        for f in gc_files(root, index):
            if f["state"] == "missing":
                continue
            meta = index["files"][f["relPath"]]
            f["group"] = meta.get("group", "")
            files.append(f)
    files.sort(key=lambda f: f["created"], reverse=True)
    total = sum(f["bytes"] for f in files)
    reply = {"ok": True, "inbox": root, "count": len(files), "total_bytes": total,
             "files": files[: int(limit)], "config": config, "last_gc": index.get("last_gc")}
    # Stay under Firefox's 1 MB reply limit.
    while len(encode_message(reply)) > MAX_REPLY and reply["files"]:
        reply["files"] = reply["files"][: len(reply["files"]) // 2]
        reply["truncated"] = True
    return reply


def op_gc_preview(msg, now):
    root = ensure_inbox()
    with locked(root):
        index = load_index(root)
        plan = plan_gc(gc_files(root, index), load_config(root), now)
    return {"ok": True, **plan}


def op_gc_run(msg, now):
    root = ensure_inbox()
    only = msg.get("only")
    if only is not None and not isinstance(only, list):
        raise HostError("only must be a list")
    with locked(root):
        index = load_index(root)
        res = run_gc(root, index, load_config(root), now, only)
        save_index(root, index)
    return {"ok": True, "deleted": res["deleted"],
            "bytes": sum(d["bytes"] for d in res["deleted"])}


def op_pin(msg, now, pinned):
    root = ensure_inbox()
    rels = msg.get("relPaths")
    if not isinstance(rels, list) or not rels:
        raise HostError("relPaths must be a non-empty list")
    changed, unknown = [], []
    with locked(root):
        index = load_index(root)
        for rel in rels:
            meta = index["files"].get(rel) if isinstance(rel, str) else None
            if not meta:
                unknown.append(rel)
                continue
            meta["pinned"] = pinned
            changed.append(rel)
        save_index(root, index)
    return {"ok": True, "changed": changed, "unknown": unknown}


def op_config_get(msg, now):
    root = ensure_inbox()
    return {"ok": True, "config": load_config(root), "defaults": DEFAULT_CONFIG}


def op_config_set(msg, now):
    root = ensure_inbox()
    with locked(root):
        config = merge_config(load_config(root), msg.get("config"))
        save_config(root, config)
    return {"ok": True, "config": config}


def op_ping(msg, now):
    root = ensure_inbox()
    return {"ok": True, "version": VERSION, "inbox": root, "config": load_config(root)}


OPS = {
    "ping": op_ping,
    "save": op_save,
    "import": op_import,
    "list": op_list,
    "gc-preview": op_gc_preview,
    "gc-run": op_gc_run,
    "keep": lambda m, n: op_pin(m, n, True),
    "unkeep": lambda m, n: op_pin(m, n, False),
    "config-get": op_config_get,
    "config-set": op_config_set,
}


def handle(msg, now=None):
    now = time.time() if now is None else now
    if not isinstance(msg, dict):
        return {"ok": False, "error": "message must be an object"}
    fn = OPS.get(msg.get("op"))
    if not fn:
        return {"ok": False, "error": "unknown op: %r" % msg.get("op")}
    try:
        return fn(msg, now)
    except HostError as e:
        return {"ok": False, "error": str(e)}
    except OSError as e:
        return {"ok": False, "error": "%s: %s" % (type(e).__name__, e.strerror or e)}


def main(argv):
    # Firefox passes the manifest path and the calling extension's id.
    if len(argv) > 2 and argv[2] != EXTENSION_ID:
        sys.stderr.write("send_to_claude: refusing caller %s\n" % argv[2])
        return 1
    stdin, stdout = sys.stdin.buffer, sys.stdout.buffer
    while True:
        try:
            msg = read_message(stdin)
        except (HostError, ValueError) as e:
            write_message(stdout, {"ok": False, "error": str(e)})
            return 1
        if msg is None:
            return 0
        write_message(stdout, handle(msg))


if __name__ == "__main__":
    sys.exit(main(sys.argv))
