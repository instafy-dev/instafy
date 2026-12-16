# Optional tool cache for hosted skill packs

Enable this on a Docker host when several disposable workers need the same large executable. The regular runtime, proxy and workspace need no downloader. There is one service per compatible host. A pack asks for a tool when a command actually needs it, without switching machines or restarting the turn.

| Situation | Operator choice |
| --- | --- |
| Small helper used on every machine | Keep it in the runtime image or pack. |
| Large, occasionally used dependency | Use an HTTPS catalog entry. The first request on each host downloads it. |
| Long download or strict first-use latency | Mark it `"warm": true`. Wait for service health before scheduling workers. |
| Limited network or costly egress | Seed a local mirror, omit `url`, optionally warm. A nearby private HTTPS mirror also works. |
| Tool needs a GPU driver, system services, different ABI or more than 4 GiB | Use an appropriate prebuilt runtime and host pool. |

Project files follow the space through the usual workspace service. The executable cache follows the host volume. Another worker on this host reuses it, including after a service restart. Moving to a different host can incur another download. There is no cross-host cache or worker affinity requirement.

## Pack author

Declare exact versions in the pack's existing `.instafy-pack.json`. This example is the optional field only.

```json
{ "tools": { "blender": "4.3.2" } }
```

Include [client.mjs](client.mjs) in `scripts/` **before** computing the pack tree hash. From a module inside that directory, resolve the tool after validating the job. Call the returned executable directly with argument arrays. The runtime installer validates the declaration and never contacts the tool service.

```js
import { resolvePackTool } from "./client.mjs";

const { executable, version, sha256, cache } =
  await resolvePackTool(new URL("../", import.meta.url), "blender");
```

The optional third argument accepts `{ signal }`. A cancelled caller stops waiting. A shared installation may finish for other callers. Expose `miss`, `joined` or `hit` in the pack's setup check. Explain an unavailable dependency to the user and retain the saved work. Do not fetch a fallback from a workspace URL. The client requires a mounted service, Node.js 22+ and an installed pack. A local desktop integration can handle an existing trusted installation separately.

## Operator

1. Build and review a relocatable bundle against the target runtime. Use a single compatible base per cache, including libc and system libraries. Architecture alone does not establish compatibility. Check redistribution rights and keep all required notices. The service never executes the bundle.
2. Use a gzip-compressed plain USTAR archive with paths rooted at `tool/`. Include regular files and directories only. Mark executables with an execute bit. Symlinks, hard links, devices, nested package installers and extended tar headers are unsupported. The archive may contain up to 32,768 members. Both compressed and total regular-file bytes must be positive and at most 4 GiB each. Use a small relative launcher to set private library paths if needed.
3. Put `catalog.json` in a dedicated operator-owned directory. Pin the SHA-256 of the **compressed** bytes and both exact sizes from trusted build output. Never accept pins supplied by a chat or workspace. This illustrative record uses the measurements of one Debian 13 ARM64 build. Replace it with your own reviewed build record.

```json
{
  "schema": 1,
  "tools": [{
    "name": "blender",
    "version": "4.3.2",
    "platform": "linux-arm64",
    "entry": "blender",
    "sha256": "e705fd48e3d344fcd69c6c6e20c28dc69659ebe72ed696eef4591fc30cc7169d",
    "bytes": 141490376,
    "unpackedBytes": 406324233,
    "warm": true
  }]
}
```

The platform is `linux-arm64` or `linux-x64`. Each of up to 64 records has a distinct name, version and platform combination. The entry is relative to `tool/`. With no URL, place the archive at `$INSTAFY_TOOL_BUNDLES/<sha256>.tar.gz`. Alternatively add `"url": "https://mirror.example.org/tools/immutable.tar.gz"` and supply an empty mirror directory. Use a direct endpoint with no credentials, query, fragment or redirects. The unprivileged service (UID 65532) needs read access to both dedicated input directories.

Start the service once on the Docker host. From the repository root, with the two directories populated, run

```sh
export INSTAFY_TOOL_CONFIG=/srv/instafy/tools/config
export INSTAFY_TOOL_BUNDLES=/srv/instafy/tools/bundles
docker compose -f docker/skill-tools/compose.yaml up -d --build --wait
docker compose -f docker/skill-tools/compose.yaml logs cache
```

Use a dedicated local Docker volume on an executable filesystem. Compose initializes the default volume `instafy-skill-tools` on first creation. If using a custom `INSTAFY_TOOL_VOLUME`, set it for both the cache and provider. Configure the Docker provider's `DOCKER_COMPOSE_FILE` with the absolute path of [runtime.yaml](runtime.yaml) and its agent image with the managed pack. Make both that file and the adjacent `../docker-compose.runtime.provider.yml` available in the provider's filesystem. The override extends the standard provider services and adds a read-only mount only to workers. Existing workers need replacement to gain the mount. Run the pack's setup check in a fresh worker.

## Limits and operations

- A worker can request **any** approved catalog entry via the Unix socket. A pack declaration is a convenience and validation step. Every mounted worker can read all published objects, including retained versions. Only share public tools suitable for every tenant on that host. Keep workspaces, credentials, the Docker socket and user-specific licenses out of the service. Restrict its egress to the approved mirror where appropriate.
- Workers send a name, version and platform. They cannot choose an install path, URL, shell command or checksum. A single writer locks the volume, serializes cold installs, checks disk space, verifies compressed bytes before unpacking and publishes by atomic rename. Concurrent requests for one digest share the work. Hits check the executable and trust the operator-controlled store without rehashing hundreds of megabytes.
- Reserve space for all distinct installed versions plus a temporary archive, filesystem overhead and a safety margin. Free space is checked before each install. There is no automatic eviction under running jobs. For changes, add a version, update the catalog, restart the service and check health. Drain the host before removing obsolete objects. For suspected damage, drain and rebuild a clean volume from trusted pins.
- The socket appears after warm-up. An unavailable service or absent catalog record fails the command. A failed transfer publishes nothing. Check service logs and the catalog, then retry after the 60-second failure cooldown. A cold install has a 145-second processing budget with 15-second network timeouts. The client waits up to 180 seconds including queuing. Use local seeding for larger or slower transfers.
- To disable, drain workers, restore the standard provider compose file and stop the cache service. Keep the volume for reuse or retire it once all workers are detached.

Run the service tests with Python 3.11+ and the installer and client tests with Node.js. The Linux Node suite also runs the service tests.

```sh
python3 -B -m unittest discover -s docker/skill-tools
node --test scripts/install-skill-packs.test.mjs
```
