"""Unit tests for send_to_claude_host.py (stdlib unittest, temp HOME).

Run: python3 -m unittest discover -s native -p 'test_*.py'
"""

import base64
import io
import json
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import send_to_claude_host as H  # noqa: E402

DAY = 86400.0
MB = H.MB


class TempHome(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = self.tmp.name
        self.env = mock.patch.dict(os.environ, {"HOME": self.home, "XDG_CONFIG_HOME": os.path.join(self.home, ".config")})
        self.env.start()
        self.inbox = os.path.join(self.home, "claude-inbox")

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()

    def save(self, rel, text="hello", kind="markdown", now=1000.0, **extra):
        msg = {"op": "save", "relPath": rel, "text": text, "kind": kind}
        msg.update(extra)
        return H.handle(msg, now)

    def index(self):
        with open(os.path.join(self.inbox, H.INDEX_NAME)) as fh:
            return json.load(fh)


class Protocol(unittest.TestCase):
    def test_round_trip(self):
        msg = {"op": "ping", "text": "äö €"}
        data = json.dumps(msg).encode("utf-8")
        stream = io.BytesIO(struct.pack("=I", len(data)) + data)
        self.assertEqual(H.read_message(stream), msg)
        self.assertIsNone(H.read_message(stream))

    def test_encode_has_native_length_prefix(self):
        out = H.encode_message({"ok": True})
        (n,) = struct.unpack("=I", out[:4])
        self.assertEqual(n, len(out) - 4)
        self.assertEqual(json.loads(out[4:]), {"ok": True})

    def test_truncated_input_is_an_error(self):
        with self.assertRaises(H.HostError):
            H.read_message(io.BytesIO(struct.pack("=I", 10) + b"{}"))

    def test_oversized_reply_becomes_an_error(self):
        out = H.encode_message({"ok": True, "x": "a" * (H.MAX_REPLY + 10)})
        self.assertEqual(json.loads(out[4:])["ok"], False)

    def test_unknown_op(self):
        self.assertFalse(H.handle({"op": "rm -rf"})["ok"])


class Subprocess(TempHome):
    """The real program over pipes, as Firefox runs it."""

    def run_host(self, messages, args=()):
        payload = b""
        for m in messages:
            d = json.dumps(m).encode()
            payload += struct.pack("=I", len(d)) + d
        env = dict(os.environ)
        p = subprocess.run([sys.executable, os.path.join(HERE, "send_to_claude_host.py")] + list(args),
                           input=payload, capture_output=True, env=env, timeout=30)
        out, replies = p.stdout, []
        while out:
            (n,) = struct.unpack("=I", out[:4])
            replies.append(json.loads(out[4:4 + n]))
            out = out[4 + n:]
        return p.returncode, replies

    def test_several_messages_then_eof(self):
        code, replies = self.run_host([
            {"op": "ping"},
            {"op": "save", "relPath": "a.md", "text": "# A", "kind": "markdown"},
            {"op": "list"},
        ])
        self.assertEqual(code, 0)
        self.assertEqual(replies[0]["version"], H.VERSION)
        self.assertEqual(replies[1]["relPath"], "a.md")
        self.assertEqual(replies[2]["count"], 1)
        with open(os.path.join(self.inbox, "a.md")) as fh:
            self.assertEqual(fh.read(), "# A")

    def test_refuses_other_extension_ids(self):
        code, replies = self.run_host([{"op": "ping"}], ["/x/manifest.json", "evil@example.com"])
        self.assertEqual(code, 1)
        self.assertEqual(replies, [])
        code, replies = self.run_host([{"op": "ping"}], ["/x/manifest.json", H.EXTENSION_ID])
        self.assertEqual(replies[0]["ok"], True)


class Save(TempHome):
    def test_text_and_base64(self):
        r = self.save("2026-10-15-1200-page.md", "# Hi\n")
        self.assertTrue(r["ok"], r)
        png = bytes(range(256))
        r2 = H.handle({"op": "save", "relPath": "shot.png", "base64": base64.b64encode(png).decode(), "kind": "screenshot"}, 1000)
        self.assertTrue(r2["ok"], r2)
        with open(os.path.join(self.inbox, "shot.png"), "rb") as fh:
            self.assertEqual(fh.read(), png)
        self.assertEqual(oct(os.stat(os.path.join(self.inbox, "shot.png")).st_mode & 0o777), "0o600")

    def test_never_overwrites_uniquifies_like_firefox(self):
        self.save("x.md", "one")
        r = self.save("x.md", "two")
        self.assertEqual(r["relPath"], "x(1).md")
        r = self.save("x.md", "three")
        self.assertEqual(r["relPath"], "x(2).md")
        with open(os.path.join(self.inbox, "x.md")) as fh:
            self.assertEqual(fh.read(), "one")

    def test_no_temp_files_left(self):
        self.save("a.md")
        self.assertEqual(sorted(n for n in os.listdir(self.inbox) if n.startswith(".stc-tmp")), [])

    def test_temp_file_removed_when_writing_fails(self):
        H.ensure_inbox()
        def boom(fh):
            fh.write(b"partial")
            raise OSError(5, "disk on fire")
        with self.assertRaises(OSError):
            H.atomic_create(self.inbox, "a.md", boom)
        self.assertEqual([n for n in os.listdir(self.inbox) if n != H.LOCK_NAME], [])

    def test_names_are_sanitised(self):
        r = self.save("my page: «draft» ?.md")
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["relPath"], "my-page-draft.md")
        r = self.save(".index.json", "{}")
        self.assertEqual(r["relPath"], "index.json")  # leading dot stripped, the index is safe

    def test_subfolder(self):
        r = self.save("tabs/2026-10-15-1200-index.md")
        self.assertEqual(r["relPath"], "tabs/2026-10-15-1200-index.md")

    def test_size_cap(self):
        H.handle({"op": "config-set", "config": {"max_file_mb": 1}}, 1)
        r = H.handle({"op": "save", "relPath": "big.bin", "base64": base64.b64encode(b"x" * (MB + 1)).decode(), "kind": "file"}, 1)
        self.assertFalse(r["ok"])
        self.assertIn("too large", r["error"])

    def test_bad_input(self):
        self.assertFalse(self.save("a.md", kind="virus")["ok"])
        self.assertFalse(H.handle({"op": "save", "relPath": "a.md", "base64": "@@notbase64@@"}, 1)["ok"])
        self.assertFalse(H.handle({"op": "save", "relPath": "a.md"}, 1)["ok"])


class Traversal(TempHome):
    def test_refused_paths(self):
        for bad in ["/etc/passwd", "../x.md", "a/../../x.md", "a/./b.md", "~/x.md", "C:\\x.md",
                    "..\\x.md", "a//b.md", "a\x00b.md", "", "a/b/c/d/e.md"]:
            r = self.save(bad)
            self.assertFalse(r["ok"], bad)
        self.assertFalse(os.path.exists(os.path.join(self.home, "x.md")))

    def test_symlink_folder_escaping_the_inbox_is_refused(self):
        H.ensure_inbox()
        outside = os.path.join(self.home, "outside")
        os.mkdir(outside)
        os.symlink(outside, os.path.join(self.inbox, "link"))
        r = self.save("link/x.md")
        self.assertFalse(r["ok"])
        self.assertIn("symlink", r["error"])
        self.assertEqual(os.listdir(outside), [])

    def test_symlink_at_target_name_is_not_followed(self):
        H.ensure_inbox()
        victim = os.path.join(self.home, "victim.txt")
        with open(victim, "w") as fh:
            fh.write("keep me")
        os.symlink(victim, os.path.join(self.inbox, "a.md"))
        r = self.save("a.md", "new")
        self.assertEqual(r["relPath"], "a(1).md")
        with open(victim) as fh:
            self.assertEqual(fh.read(), "keep me")


class Import(TempHome):
    def staged(self, name="paper.pdf", data=b"%PDF-1.7"):
        d = os.path.join(self.home, "Downloads", "claude-inbox")
        os.makedirs(d, exist_ok=True)
        p = os.path.join(d, name)
        with open(p, "wb") as fh:
            fh.write(data)
        return p

    def test_moves_a_staged_download(self):
        src = self.staged()
        r = H.handle({"op": "import", "srcPath": src, "relPath": "2026-paper.pdf", "kind": "file"}, 5)
        self.assertTrue(r["ok"], r)
        self.assertFalse(os.path.exists(src))
        self.assertEqual(self.index()["files"]["2026-paper.pdf"]["kind"], "file")

    def test_refuses_files_outside_the_staging_folder(self):
        other = os.path.join(self.home, "secret.txt")
        with open(other, "w") as fh:
            fh.write("x")
        r = H.handle({"op": "import", "srcPath": other, "relPath": "s.txt", "kind": "file"}, 5)
        self.assertFalse(r["ok"])
        self.assertTrue(os.path.exists(other))
        src = self.staged()
        trick = os.path.join(os.path.dirname(src), "..", "..", "secret.txt")
        self.assertFalse(H.handle({"op": "import", "srcPath": trick, "relPath": "s.txt", "kind": "file"}, 5)["ok"])
        link = os.path.join(os.path.dirname(src), "link.txt")
        os.symlink(other, link)
        self.assertFalse(H.handle({"op": "import", "srcPath": link, "relPath": "s.txt", "kind": "file"}, 5)["ok"])
        self.assertTrue(os.path.exists(other))

    def test_xdg_download_dir(self):
        os.makedirs(os.path.join(self.home, ".config"))
        with open(os.path.join(self.home, ".config", "user-dirs.dirs"), "w") as fh:
            fh.write('XDG_DOWNLOAD_DIR="$HOME/Hämtningar"\n')
        d = os.path.join(self.home, "Hämtningar", "claude-inbox")
        os.makedirs(d)
        src = os.path.join(d, "a.pdf")
        with open(src, "wb") as fh:
            fh.write(b"x")
        self.assertTrue(H.handle({"op": "import", "srcPath": src, "relPath": "a.pdf", "kind": "file"}, 5)["ok"])


class Index(TempHome):
    def test_index_records_only_our_files(self):
        self.save("a.md", "aaa", now=100)
        H.ensure_inbox()
        with open(os.path.join(self.inbox, "mine.txt"), "w") as fh:
            fh.write("user file")
        files = self.index()["files"]
        self.assertEqual(list(files), ["a.md"])
        self.assertEqual(files["a.md"]["bytes"], 3)
        self.assertEqual(files["a.md"]["created"], 100)
        self.assertFalse(files["a.md"]["pinned"])

    def test_list_newest_first_and_skips_missing(self):
        self.save("old.md", now=100)
        self.save("new.md", now=200, group="g1")
        self.save("gone.md", now=300)
        os.unlink(os.path.join(self.inbox, "gone.md"))
        r = H.handle({"op": "list"}, 400)
        self.assertEqual([f["relPath"] for f in r["files"]], ["new.md", "old.md"])
        self.assertEqual(r["files"][0]["group"], "g1")

    def test_corrupt_index_is_set_aside(self):
        self.save("a.md")
        with open(os.path.join(self.inbox, H.INDEX_NAME), "w") as fh:
            fh.write("{broken")
        self.save("b.md")
        self.assertEqual(list(self.index()["files"]), ["b.md"])
        self.assertTrue(any(n.startswith(".index.json.corrupt-") for n in os.listdir(self.inbox)))

    def test_config_get_set_and_validation(self):
        r = H.handle({"op": "config-set", "config": {"max_total_mb": 500, "expire_days": {"screenshot": 7}}}, 1)
        self.assertTrue(r["ok"], r)
        c = H.handle({"op": "config-get"}, 1)["config"]
        self.assertEqual(c["max_total_mb"], 500)
        self.assertEqual(c["expire_days"]["screenshot"], 7)
        self.assertEqual(c["expire_days"]["markdown"], 90)
        for bad in [{"max_total_mb": -1}, {"nope": 1}, {"expire_days": {"virus": 1}}, {"auto_gc": "yes"}, {"max_file_mb": 9999}]:
            self.assertFalse(H.handle({"op": "config-set", "config": bad}, 1)["ok"], bad)


def f(rel, kind, size, created, pinned=False, state="ok"):
    return {"relPath": rel, "kind": kind, "bytes": size, "created": created, "pinned": pinned, "state": state}


CFG = H.merge_config(H.DEFAULT_CONFIG, {})


class GcPolicy(unittest.TestCase):
    NOW = 1000 * DAY

    def test_expiry_per_kind(self):
        files = [
            f("shot.png", "screenshot", 10, self.NOW - 15 * DAY),
            f("snap.html", "snapshot", 10, self.NOW - 13 * DAY),
            f("page.md", "markdown", 10, self.NOW - 89 * DAY),
            f("old.md", "markdown", 10, self.NOW - 91 * DAY),
        ]
        plan = H.plan_gc(files, CFG, self.NOW)
        self.assertEqual(sorted(d["relPath"] for d in plan["delete"]), ["old.md", "shot.png"])
        self.assertIn("expired", plan["delete"][0]["reason"])

    def test_cap_deletes_oldest_heavy_first(self):
        cfg = H.merge_config(CFG, {"max_total_mb": 10})
        files = [
            f("old-note.md", "markdown", 1 * MB, self.NOW - 50 * DAY),
            f("a.png", "screenshot", 4 * MB, self.NOW - 3 * DAY),
            f("b.html", "snapshot", 4 * MB, self.NOW - 2 * DAY),
            f("c.png", "screenshot", 4 * MB, self.NOW - 1 * DAY),
        ]
        plan = H.plan_gc(files, cfg, self.NOW)
        self.assertEqual([d["relPath"] for d in plan["delete"]], ["a.png"])
        self.assertLessEqual(plan["total_after"], 10 * MB)

    def test_cap_falls_back_to_markdown_when_heavy_is_not_enough(self):
        cfg = H.merge_config(CFG, {"max_total_mb": 1})
        files = [f("a.md", "markdown", MB, self.NOW - 5 * DAY), f("b.md", "markdown", MB, self.NOW - 4 * DAY),
                 f("c.png", "screenshot", MB // 2, self.NOW)]
        plan = H.plan_gc(files, cfg, self.NOW)
        self.assertEqual([d["relPath"] for d in plan["delete"]], ["c.png", "a.md"])

    def test_pinned_changed_and_unsafe_files_are_never_deleted(self):
        cfg = H.merge_config(CFG, {"max_total_mb": 0.001})
        files = [
            f("pinned.png", "screenshot", MB, 0, pinned=True),
            f("edited.md", "markdown", MB, 0, state="changed"),
            f("odd", "file", MB, 0, state="unsafe"),
        ]
        plan = H.plan_gc(files, cfg, self.NOW)
        self.assertEqual(plan["delete"], [])
        self.assertEqual(sorted(k["relPath"] for k in plan["kept"]), ["edited.md", "odd"])

    def test_null_expiry_means_never(self):
        cfg = H.merge_config(CFG, {"expire_days": {"markdown": None}})
        plan = H.plan_gc([f("a.md", "markdown", 1, 0)], cfg, self.NOW)
        self.assertEqual(plan["delete"], [])


class GcOnDisk(TempHome):
    def test_preview_then_run_only_what_was_confirmed(self):
        self.save("a.png", "x", kind="screenshot", now=0)
        self.save("b.png", "y", kind="screenshot", now=0)
        self.save("c.md", "z", kind="markdown", now=0)
        H.ensure_inbox()
        with open(os.path.join(self.inbox, "unindexed.png"), "w") as fh:
            fh.write("not ours")
        now = 20 * DAY
        prev = H.handle({"op": "gc-preview"}, now)
        self.assertEqual(sorted(d["relPath"] for d in prev["delete"]), ["a.png", "b.png"])
        self.assertTrue(os.path.exists(os.path.join(self.inbox, "a.png")), "preview deletes nothing")
        run = H.handle({"op": "gc-run", "only": ["a.png"]}, now)
        self.assertEqual([d["relPath"] for d in run["deleted"]], ["a.png"])
        self.assertFalse(os.path.exists(os.path.join(self.inbox, "a.png")))
        self.assertTrue(os.path.exists(os.path.join(self.inbox, "b.png")))
        self.assertTrue(os.path.exists(os.path.join(self.inbox, "unindexed.png")))
        self.assertTrue(os.path.exists(os.path.join(self.inbox, "c.md")))

    def test_keep_and_unkeep(self):
        self.save("a.png", "x", kind="screenshot", now=0)
        r = H.handle({"op": "keep", "relPaths": ["a.png", "nope.png"]}, 1)
        self.assertEqual(r["changed"], ["a.png"])
        self.assertEqual(r["unknown"], ["nope.png"])
        self.assertEqual(H.handle({"op": "gc-run"}, 100 * DAY)["deleted"], [])
        self.assertTrue(os.path.exists(os.path.join(self.inbox, "a.png")))
        H.handle({"op": "unkeep", "relPaths": ["a.png"]}, 1)
        self.assertEqual(len(H.handle({"op": "gc-run"}, 100 * DAY)["deleted"]), 1)

    def test_edited_file_is_left_alone(self):
        self.save("a.md", "x", now=0)
        with open(os.path.join(self.inbox, "a.md"), "a") as fh:
            fh.write(" edited by me")
        self.assertEqual(H.handle({"op": "gc-run"}, 1000 * DAY)["deleted"], [])
        self.assertTrue(os.path.exists(os.path.join(self.inbox, "a.md")))

    def test_auto_gc_runs_at_most_daily_on_save(self):
        self.save("old.png", "x", kind="screenshot", now=0)  # first save: GC runs (nothing old yet)
        r = self.save("new.md", now=20 * DAY)
        self.assertEqual(r["gc"]["deleted"], 1)
        self.assertFalse(os.path.exists(os.path.join(self.inbox, "old.png")))
        self.assertIsNone(self.save("n2.md", now=20 * DAY + 60)["gc"], "not again within a day")
        H.handle({"op": "config-set", "config": {"auto_gc": False}}, 1)
        self.assertIsNone(self.save("n3.md", now=40 * DAY)["gc"])


if __name__ == "__main__":
    unittest.main()
