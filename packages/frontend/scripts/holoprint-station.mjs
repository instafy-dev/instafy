#!/usr/bin/env node

import { parseArgs } from "node:util";
import { createStation } from "./providers/holoprint/jobs.mjs";
import { startStationHost } from "./providers/holoprint/provider.mjs";
import { openTerminal } from "./providers/holoprint/terminal.mjs";

const usage = "node holoprint-station.mjs --project <id> --printer <id> [--port 8797] [--origin http://127.0.0.1:5196]";

function run() {
  const { values, tokens } = parseArgs({
    options: {
      project: { type: "string" },
      printer: { type: "string" },
      port: { type: "string", default: "8797" },
      origin: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    tokens: true,
  });
  if (values.help) return console.log(usage);
  const { project: projectId, printer: printerId, origin } = values;
  const port = Number(values.port);
  if (new Set(tokens.map(token => token.name)).size !== tokens.length ||
      !/^[1-9]\d{0,4}$/.test(values.port) || port > 65535 || origin === "") {
    throw new Error("Specify each option once and choose a port from 1 to 65535.");
  }

  let server;
  const station = createStation({ projectId, printerId, onChange: receipt => terminal.show(receipt) });
  const terminal = openTerminal(station, {
    onClose() {
      server?.close();
      server?.closeAllConnections();
    },
  });
  try {
    server = startStationHost(station, { port, origin });
    server.once("error", () => {
      console.error("Could not run the local station. Check the port and try again.");
      process.exitCode = 1;
      terminal.close();
    });
    server.once("close", terminal.close);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, terminal.close);
  } catch (error) {
    terminal.close();
    throw error;
  }
}

try {
  run();
} catch (error) {
  console.error(error.code?.startsWith("ERR_PARSE_ARGS") ? "Invalid station options." : error.message);
  console.error(usage);
  process.exitCode = 1;
}
