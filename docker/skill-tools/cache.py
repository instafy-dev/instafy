"""Single writer for a hosted node's read-only skill tool volume (Python 3.11+)."""
import asyncio
import fcntl
import gzip
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile
import tempfile
import time
from urllib.parse import urlsplit

ROOT = Path("/store")
MIRROR = Path("/bundles")
CHUNK = 512 * 1024
MAX_FILES = 32_768
MAX_BYTES = 4 * 1024**3
KEY = re.compile(r"[a-z][a-z0-9-]{0,62} [0-9][A-Za-z0-9._+-]{0,63} linux-(arm64|x64)")


def require(ok):
    if not ok:
        raise ValueError("Invalid tool catalog or bundle")


def catalog(config):
    require(set(config) == {"schema", "tools"} and type(config["schema"]) is int and config["schema"] == 1)
    require(isinstance(config["tools"], list) and 1 <= len(config["tools"]) <= 64)
    result = {}
    for tool in config["tools"]:
        fields = {"name", "version", "platform", "entry", "sha256", "bytes", "unpackedBytes"}
        require(isinstance(tool, dict) and fields <= tool.keys() <= fields | {"warm", "url"})
        require(all(isinstance(tool[field], str) for field in fields - {"bytes", "unpackedBytes"}))
        key = " ".join(tool[field] for field in ("name", "version", "platform"))
        require(KEY.fullmatch(key) and key not in result)
        require(re.fullmatch(r"[a-f0-9]{64}", tool["sha256"]))
        entry = tool["entry"]
        require(len(entry) <= 240 and all(
            re.fullmatch(r"[A-Za-z0-9._+-]+", part) and part not in (".", "..")
            for part in entry.split("/")
        ))
        for field in ("bytes", "unpackedBytes"):
            size = tool[field]
            require(type(size) is int and 0 < size <= MAX_BYTES)
        if "url" in tool:
            require(isinstance(tool["url"], str) and re.fullmatch(r"[!-~]+", tool["url"]))
            url = urlsplit(tool["url"])
            require(url.scheme == "https" and url.hostname and url.port != 0
                    and "@" not in url.netloc and not url.query and not url.fragment)
        require(type(tool.get("warm", False)) is bool)
        result[key] = tool
    return result


def copy_bytes(source, dest, length, deadline):
    while length:
        if time.monotonic() > deadline:
            raise TimeoutError()
        data = source.read1(min(length, CHUNK))
        require(data)
        dest.write(data)
        length -= len(data)


def fetch(tool, path, deadline):
    # The catalog belongs to the operator. A request never supplies a URL or path.
    def save(source):
        with path.open("xb") as out:
            copy_bytes(source, out, tool["bytes"], deadline)
            require(not source.read(1))

    if "url" in tool:
        uri = urlsplit(tool["url"])
        conn = http.client.HTTPSConnection(uri.hostname, uri.port, timeout=15)
        try:
            conn.request("GET", uri.path or "/")
            with conn.getresponse() as response:
                require(response.status == 200)  # No redirects or ambient proxy settings.
                save(response)
        finally:
            conn.close()
    else:
        with (MIRROR / (tool["sha256"] + ".tar.gz")).open("rb") as source:
            save(source)
    with path.open("rb") as source:
        require(hashlib.file_digest(source, "sha256").hexdigest() == tool["sha256"])


def unpack(path, dest, limit, deadline):
    # Read only plain ustar records. No links, devices, pax overrides or package scripts.
    total = 0
    seen = set()
    with gzip.open(path, "rb") as data:
        for _ in range(MAX_FILES + 1):
            if time.monotonic() > deadline:
                raise TimeoutError()
            block = data.read(512)
            if block == bytes(512):
                tail = data.read(65537)
                require(512 <= len(tail) <= 65536 and not any(tail) and total == limit)
                return
            require(block[257:263] == b"ustar\0")
            member = tarfile.TarInfo.frombuf(block, "utf-8", "strict")
            require(member.type in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE))
            parts = member.name.split("/")
            require(parts[0] == "tool" and len(parts) <= 32 and
                    all(p not in ("", ".", "..") and "\\" not in p for p in parts))
            target = dest.joinpath(*parts[1:])
            require(target not in seen and len(seen) < MAX_FILES)
            seen.add(target)
            if member.isdir():
                require(member.size == 0)
                target.mkdir(parents=True, exist_ok=True)
                continue
            require(len(parts) > 1 and 0 <= member.size <= limit - total)
            total += member.size
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as out:
                copy_bytes(data, out, member.size, deadline)
            target.chmod(0o555 if member.mode & 0o111 else 0o444)
            require(data.read(-member.size % 512) == bytes(-member.size % 512))
    raise ValueError("Incomplete bundle")


def executable(directory, tool):
    path = directory / tool["entry"]
    return (path.resolve() == path and path.is_file() and path.stat().st_size
            and os.access(path, os.X_OK))


def install(tool, root):
    objects = root / "objects"
    final = objects / tool["sha256"]
    # Only this process can write objects. Never repair files in place under a running user.
    if final.exists():
        require(executable(final, tool))
        return "hit"
    require(shutil.disk_usage(root).free >= tool["bytes"] + tool["unpackedBytes"] + 64 * 1024**2)
    deadline = time.monotonic() + 145
    with tempfile.TemporaryDirectory(dir=root, prefix=".partial-") as work:
        archive = Path(work) / "download"
        fetch(tool, archive, deadline)
        tree = Path(work) / "files"
        tree.mkdir(mode=0o755)
        unpack(archive, tree, tool["unpackedBytes"], deadline)
        require(executable(tree, tool))
        tree.rename(final)
    return "miss"


class Store:
    def __init__(self, tools, root):
        self.tools = tools
        self.root = root
        self.pending = {}
        self.retry_after = {}
        self.clients = 0
        self.writer = asyncio.Lock()

    async def load(self, tool):
        # Hits skip the download queue. Serialize misses so disk checks include prior installs.
        if (self.root / "objects" / tool["sha256"]).exists():
            return "hit"
        async with self.writer:
            return await asyncio.to_thread(install, tool, self.root)

    def finished(self, digest, task):
        self.pending.pop(digest, None)
        if not task.cancelled() and task.exception() is not None:
            # A broken mirror must not trigger a new large transfer on every command.
            self.retry_after[digest] = time.monotonic() + 60

    async def request(self, key):
        if not KEY.fullmatch(key):
            return {"error": "invalid"}
        if key not in self.tools:
            return {"error": "unavailable"}
        tool = self.tools[key]
        digest = tool["sha256"]
        if self.retry_after.get(digest, 0) > time.monotonic():
            return {"error": "failed"}
        task = self.pending.get(digest)
        joined = task is not None
        if not joined:
            task = asyncio.create_task(self.load(tool))
            self.pending[digest] = task
            task.add_done_callback(lambda t: self.finished(digest, t))
        try:
            status = await asyncio.shield(task)
            require(executable(self.root / "objects" / digest, tool))
        except Exception as exc:
            print(key, "failed", type(exc).__name__, flush=True)
            return {"error": "failed"}
        status = "joined" if joined else status
        print(key, status, digest, flush=True)
        return {"sha256": digest, "entry": tool["entry"], "cache": status}

    async def client(self, reader, writer):
        self.clients += 1
        try:
            if self.clients > 32:
                reply = {"error": "busy"}
            else:
                line = await asyncio.wait_for(reader.readuntil(b"\n"), 2)
                try:
                    reply = await asyncio.wait_for(self.request(line[:-1].decode("ascii")), 170)
                except TimeoutError:
                    reply = {"error": "busy"}
            writer.write(json.dumps(reply).encode() + b"\n")
            await writer.drain()
        except (ValueError, asyncio.LimitOverrunError, EOFError, OSError):
            pass
        finally:
            self.clients -= 1
            writer.close()


async def serve(tools, root):
    os.umask(0o022)
    with (root / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for directory in root.glob(".partial-*"):
            shutil.rmtree(directory)
        (root / "objects").mkdir(exist_ok=True)
        store = Store(tools, root)
        sock = root / "request.sock"
        sock.unlink(missing_ok=True)
        for key, tool in tools.items():
            if tool.get("warm") and "error" in await store.request(key):
                raise RuntimeError("Pre-warm failed: " + key)
        async with await asyncio.start_unix_server(store.client, path=sock, limit=160) as server:
            sock.chmod(0o666)
            print("ready", flush=True)
            await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(serve(catalog(json.loads(Path(sys.argv[1]).read_text())), ROOT))
