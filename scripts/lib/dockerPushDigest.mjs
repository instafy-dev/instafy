#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DOCKER_PUSH_DIGEST_LINE =
  /^(?:\S+: )?digest: (sha256:[0-9a-f]{64}) size: [0-9]+$/;

export function extractDockerPushDigest(output) {
  if (typeof output !== "string") {
    throw new TypeError("Docker push output must be a string.");
  }

  const matches = output
    .split(/\r?\n/u)
    .map((line) => DOCKER_PUSH_DIGEST_LINE.exec(line)?.[1])
    .filter(Boolean);

  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one Docker push digest line; found ${matches.length}.`,
    );
  }
  return matches[0];
}

export function isRetryableBlobFailure(output) {
  // Only ignore Docker's normal layer progress. A mixed error list or a
  // digest followed by an error leaves the outcome uncertain.
  const lines = output.split(/\r?\n/u);
  while (lines.at(-1) === "") lines.pop();
  const header = /^The push refers to repository \[ghcr\.io\/[a-z0-9._/-]+\]$/u;
  const layer = /^[0-9a-f]{12}: (?:Preparing|Waiting|Pushed|Layer already exists)$/u;
  let i = header.test(lines[0]) ? 1 : 0;
  while (layer.test(lines[i])) i++;
  if (lines[i] === "unknown blob") return i === lines.length - 1;
  if (lines[i] !== "errors:" || i + 1 >= lines.length) return false;
  return lines.slice(i + 1).every(
    (line) => line === "manifest blob unknown: blob unknown to registry",
  );
}

function main() {
  if (process.argv.length === 4 && process.argv[2] === "--retryable") {
    const output = fs.readFileSync(process.argv[3], "utf8");
    if (!isRetryableBlobFailure(output)) process.exitCode = 1;
    return;
  }
  if (process.argv.length !== 3) {
    throw new Error("Usage: dockerPushDigest.mjs [--retryable] <docker-push-log>");
  }
  const logPath = path.resolve(process.argv[2]);
  const output = fs.readFileSync(logPath, "utf8");
  process.stdout.write(`${extractDockerPushDigest(output)}\n`);
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error(
      `[docker-push-digest] ${error instanceof Error ? error.message : error}`,
    );
    process.exit(1);
  }
}
