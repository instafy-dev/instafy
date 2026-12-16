"""Exercise the hosted tool cache without network access or external binaries."""
import asyncio
from contextlib import asynccontextmanager, redirect_stdout, suppress
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch

import cache


KEY = "demo 1.0 linux-x64"
PROGRAM = b"demo executable"
DATA = b"read-only data"


def bundle(*extra):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz", format=tarfile.USTAR_FORMAT) as tar:
        for name, body, mode in (("tool/bin/demo", PROGRAM, 0o6755), ("tool/data", DATA, 0o666)):
            info = tarfile.TarInfo(name)
            info.size, info.mode = len(body), mode
            tar.addfile(info, io.BytesIO(body))
        for info in extra:
            tar.addfile(info)
    return stream.getvalue()


def catalog(*tools):
    return cache.catalog({"schema": 1, "tools": list(tools)})


class CacheTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        # Keep Unix socket paths short even on macOS, where /tmp is a symlink.
        base = Path(self.enterContext(tempfile.TemporaryDirectory(dir="/tmp"))).resolve()
        self.root = base / "store"
        self.objects = self.root / "objects"
        self.objects.mkdir(parents=True)
        self.enterContext(patch.object(cache, "MIRROR", base))
        self.enterContext(redirect_stdout(io.StringIO()))
        self.addCleanup(os.umask, os.umask(0o022))
        self.archive = bundle()
        self.tool = self.mirror(self.archive)
        self.final = self.objects / self.tool["sha256"]

    def mirror(self, content):
        digest = hashlib.sha256(content).hexdigest()
        (cache.MIRROR / (digest + ".tar.gz")).write_bytes(content)
        return {
            "name": "demo", "version": "1.0", "platform": "linux-x64",
            "entry": "bin/demo", "sha256": digest, "bytes": len(content),
            "unpackedBytes": len(PROGRAM) + len(DATA),
        }

    def assert_rejected(self, tool):
        with self.assertRaises(ValueError):
            cache.install(tool, self.root)
        self.assertEqual(list(self.objects.iterdir()), [])
        self.assertEqual(list(self.root.glob(".partial-*")), [])

    def test_catalog_rejects_bad_keys_origins_limits_and_entries(self):
        self.assertEqual(catalog(self.tool), {KEY: self.tool})
        with self.assertRaises(ValueError):
            cache.catalog({"schema": 2, "tools": [self.tool]})
        with self.assertRaises(ValueError):
            cache.catalog({"schema": True, "tools": [self.tool]})
        with self.assertRaises(ValueError):
            catalog(dict(self.tool, command="install"))
        for tools in [(), (self.tool, self.tool), tuple(dict(self.tool, name=f"a{i}") for i in range(65))]:
            with self.assertRaises(ValueError):
                catalog(*tools)
        for field, values in {
            "name": ("Demo", "a" * 64, "a b"),
            "version": ("v2", "1/2", "1" * 65),
            "platform": ("linux-i386", "linux-x64\n"),
            "entry": ("", "/bin/demo", "a/../demo", "bin//demo", "./bin", "bin\\demo", "a" * 241),
            "url": ("http://example.org", "https:///empty", "https://a@b", "https://a/?q", "https://a/#f"),
            "sha256": ("0" * 63, "0" * 65, "z" * 64),
            "bytes": (0, True, 1.5, cache.MAX_BYTES + 1),
            "unpackedBytes": (-1, False, cache.MAX_BYTES + 1),
            "warm": ("false", 1),
        }.items():
            for value in values:
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    catalog({**self.tool, field: value})

    def test_digest_and_exact_compressed_and_unpacked_sizes(self):
        for field in ("bytes", "unpackedBytes"):
            for delta in (-1, 1):
                with self.subTest(field=field, delta=delta):
                    self.assert_rejected({**self.tool, field: self.tool[field] + delta})
        mirror = cache.MIRROR / (self.tool["sha256"] + ".tar.gz")
        mirror.write_bytes(bytes(len(self.archive)))
        self.assert_rejected(self.tool)

    def test_rejects_traversal_links_devices_overrides_and_duplicate_members(self):
        for name in ("tool/../escaped", "other/file", str(self.root / "escape"), "tool/a\\b", "tool/data", "tool/./x"):
            with self.subTest(name=name):
                self.assert_rejected(self.mirror(bundle(tarfile.TarInfo(name))))
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.CHRTYPE, tarfile.FIFOTYPE, tarfile.XHDTYPE):
            with self.subTest(kind=kind):
                member = tarfile.TarInfo("tool/alias")
                member.type, member.linkname = kind, "tool/bin/demo"
                self.assert_rejected(self.mirror(bundle(member)))
        with patch.object(cache, "MAX_FILES", 1):
            self.assert_rejected(self.tool)

    def test_incomplete_or_excessive_tar_padding_is_rejected(self):
        body = gzip.decompress(self.archive).rstrip(b"\0")
        for tail in (b"", bytes(65536) + b"x", bytes(70000)):
            self.assert_rejected(self.mirror(gzip.compress(body + tail)))

    def test_disk_reserve_checked_before_fetch(self):
        with patch.object(cache.shutil, "disk_usage") as usage, patch.object(cache, "fetch") as fetch:
            usage.return_value.free = self.tool["bytes"] + self.tool["unpackedBytes"]
            self.assert_rejected(self.tool)
            fetch.assert_not_called()

    def test_missing_or_nonexecutable_entry_is_never_published(self):
        for entry in ("missing", "data", "bin"):
            with self.subTest(entry=entry):
                self.assert_rejected(dict(self.tool, entry=entry))

    @patch("cache.http.client.HTTPSConnection")
    def test_https_uses_operator_path_and_refuses_redirects(self, connect):
        tool = dict(self.tool, url="https://mirror.invalid:8443/bundle.tar.gz")
        connection = connect.return_value
        for status in (302, 200):
            response = io.BytesIO(self.archive)
            response.status = status
            connection.getresponse.return_value = response
            if status == 302:
                self.assert_rejected(tool)
            else:
                self.assertEqual(cache.install(tool, self.root), "miss")
            connect.assert_called_with("mirror.invalid", 8443, timeout=15)
            connection.request.assert_called_with("GET", "/bundle.tar.gz")
            connection.close.assert_called()

    async def test_concurrent_requests_share_one_install_and_publish_read_only_files(self):
        store = cache.Store(catalog(self.tool), self.root)
        with patch.object(cache, "install", wraps=cache.install) as install:
            first, second = await asyncio.gather(store.request(KEY), store.request(KEY))
            install.assert_called_once()
        expected = {"sha256": self.tool["sha256"], "entry": "bin/demo"}
        self.assertEqual(first, dict(expected, cache="miss"))
        self.assertEqual(second, dict(expected, cache="joined"))
        for name, content, mode in [("bin/demo", PROGRAM, 0o555), ("data", DATA, 0o444)]:
            file = self.final / name
            self.assertEqual(file.read_bytes(), content)
            self.assertEqual(file.stat().st_mode & 0o7777, mode)

    async def test_cached_reads_do_not_queue_behind_downloads(self):
        store = cache.Store(catalog(self.tool), self.root)
        await store.request(KEY)
        async with store.writer:
            reply = await asyncio.wait_for(store.request(KEY), 1)
        self.assertEqual(reply["cache"], "hit")

    async def test_cancelled_waiter_does_not_cancel_shared_install(self):
        store = cache.Store(catalog(self.tool), self.root)
        load = store.load
        started, resume = asyncio.Event(), asyncio.Event()

        async def paused(tool):
            started.set()
            await resume.wait()
            return await load(tool)

        with patch.object(store, "load", paused):
            first = asyncio.create_task(store.request(KEY))
            await asyncio.wait_for(started.wait(), 2)
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            resume.set()
            self.assertEqual((await store.request(KEY))["cache"], "joined")

    async def test_failure_does_not_poison_retry_and_bad_hits_are_not_repaired_in_place(self):
        store = cache.Store(catalog(self.tool), self.root)
        with patch.object(cache, "fetch", side_effect=TimeoutError) as fetch:
            self.assertEqual(await store.request(KEY), {"error": "failed"})
            self.assertEqual(await store.request(KEY), {"error": "failed"})
            fetch.assert_called_once()
        self.assertEqual(list(self.root.glob(".partial-*")), [])
        store.retry_after[self.tool["sha256"]] = 0
        self.assertEqual((await store.request(KEY))["cache"], "miss")
        program = self.final / "bin/demo"
        program.unlink()
        external = self.root / "external"
        external.write_bytes(PROGRAM)
        external.chmod(0o755)
        program.symlink_to(external)
        with patch.object(cache, "fetch") as fetch:
            self.assertEqual(await store.request(KEY), {"error": "failed"})
            fetch.assert_not_called()
        self.assertTrue(program.is_symlink())

    @asynccontextmanager
    async def running(self, **overrides):
        task = asyncio.create_task(cache.serve(catalog({**self.tool, **overrides}), self.root))
        try:
            async with asyncio.timeout(5):
                while True:
                    await asyncio.sleep(0.01)
                    if task.done():
                        await task
                    if (self.root / "request.sock").is_socket():
                        break
                yield
        finally:
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task

    async def exchange(self, line):
        reader, writer = await asyncio.open_unix_connection(self.root / "request.sock")
        try:
            writer.write(line)
            writer.write_eof()
            return await reader.read()
        finally:
            writer.close()
            await writer.wait_closed()

    async def test_warm_before_serving_and_offline_hit_after_restart(self):
        stale = self.root / ".partial-abandoned"
        stale.mkdir()
        async with self.running(warm=True):
            self.assertFalse(stale.exists())
            self.assertTrue((self.final / "bin/demo").exists())
            with self.assertRaises(BlockingIOError):
                await cache.serve(catalog(self.tool), self.root)
        (cache.MIRROR / (self.tool["sha256"] + ".tar.gz")).unlink()
        async with self.running():
            result = await self.exchange((KEY + "\n").encode())
            self.assertTrue(result.endswith(b"\n"))
            self.assertEqual(json.loads(result), {
                "entry": "bin/demo", "sha256": self.tool["sha256"], "cache": "hit",
            })

    async def test_failed_warm_refuses_startup(self):
        with self.assertRaisesRegex(RuntimeError, "Pre-warm failed"):
            async with self.running(warm=True, entry="missing"):
                self.fail("service started without a required tool")

    async def test_at_capacity_replies_busy_without_waiting_for_a_request(self):
        store = cache.Store(catalog(self.tool), self.root)
        store.clients = 32
        writer = Mock(drain=AsyncMock())
        await store.client(None, writer)
        self.assertEqual(json.loads(writer.write.call_args.args[0]), {"error": "busy"})
        writer.close.assert_called_once()
        self.assertEqual(store.clients, 32)

    async def test_socket_rejects_malformed_and_unknown_requests_without_installing(self):
        async with self.running():
            for line in (b"bad\n", b"../demo 1 linux-x64\n", b"demo 1 linux-x64 https://host\n"):
                self.assertEqual(json.loads(await self.exchange(line)), {"error": "invalid"})
            self.assertEqual(json.loads(await self.exchange(b"demo 2 linux-x64\n")), {"error": "unavailable"})
            for line in (b"\xff\n", b"x" * 170 + b"\n", KEY.encode()):
                self.assertEqual(await self.exchange(line), b"")
            self.assertEqual(list(self.objects.iterdir()), [])
