import { createInterface } from "node:readline";

const instructions = "Type review, approve <full SHA-256>, reject <full SHA-256>, cancel or quit.";
const statuses = {
  preparing: "Checking the model and preparing a slice",
  awaiting_approval: "Ready for review",
  approved: "Approved for this dry run. Waiting for the client to confirm the same plan.",
  rejected: "Rejected",
  completed: "Dry run complete. Nothing was printed.",
  invalidated: "Review invalidated. Any previous approval is void.",
  expired: "Review expired",
  failed: "Preparation failed",
  cancelled: "Cancelled",
};

function receiptText(receipt, detailed = false) {
  const { state, manifest, jobId, digest, expiresAt, error } = receipt;
  const lines = [`DRY RUN  ${statuses[state]}`, `Job  ${jobId}`];
  if (error) lines.push(error);
  if (manifest && (detailed || state === "awaiting_approval")) {
    const { source, printer, settings, mesh, slice } = manifest;
    lines.push(
      `Expires  ${new Date(expiresAt).toISOString()}`,
      `Project  ${source.projectId}    Origin  ${source.originId}`,
      `Source  ${JSON.stringify(source.path)}`,
      `Revision  ${source.revision}`,
      `Git blob  ${source.blobOid}`,
      `GLB SHA-256  ${source.sha256}`,
      `Printer  ${printer.id}    Profile  ${printer.profile}`,
      `Bed X × Y × Z  ${printer.bedMm.join(" × ")} mm    Edge clearance  ${printer.edgeClearanceMm} mm`,
      `Material  ${printer.material}    Filament  ${printer.filamentMicrons} µm    Nozzle  ${printer.nozzleMicrons} µm`,
      `Scale  ${settings.scalePermille / 10}% (${settings.scalePermille}‰)    Orientation  ${settings.orientation}`,
      `Size X × Y × Z  ${mesh.sizeMm.join(" × ")} mm    Volume  ${mesh.volumeMm3} mm³`,
      `Triangles  ${mesh.triangles}    Shells  ${mesh.components}    Copies  ${settings.quantity}`,
      `Layer  ${settings.layerMicrons} µm    Infill  ${settings.infillPercent}%    Supports  ${settings.supports ? "yes" : "no"}`,
      `Slicer  ${slice.engine}    Layers  ${slice.layers}    Slice  ${slice.bytes} bytes`,
      `Estimates  ${slice.estimatedGrams} g    ${slice.estimatedTime}`,
      `STL SHA-256  ${mesh.stlSha256}`,
      `Profile SHA-256  ${slice.profileSha256}`,
      `Slice SHA-256  ${slice.sha256}`,
      "Decision SHA-256", digest,
    );
    if (state === "awaiting_approval") lines.push("Check this exact job before deciding.", instructions);
  }
  // Keep each field on its own line, even in a terminal that interprets escapes.
  return lines.map(line => line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "�")).join("\n");
}

export function openTerminal(station, { input = process.stdin, output = process.stdout, onClose }) {
  if (!input.isTTY || !output.isTTY) throw new Error("Run the dry-run station in an interactive operator terminal.");
  const terminal = createInterface({ input, output, historySize: 0, prompt: "" });
  let current;
  let closed = false;
  const print = text => output.write(text + "\n");

  function show(receipt, detailed = false) {
    if (closed) return;
    if (terminal.line) {
      // Discard any half-typed decision when the job changes under the operator.
      terminal.line = "";
      terminal.cursor = 0;
      print("\nReview changed. Unfinished command discarded.");
    }
    current = receipt;
    print("\n" + receiptText(receipt, detailed));
  }

  function close() {
    if (closed) return;
    closed = true;
    station.close();
    onClose();
    terminal.close();
  }

  terminal.on("line", line => {
    if (closed || input.readableEnded) return;
    if (line === "quit") return close();
    if (!current) return print("Waiting for a dry run.");
    try {
      if (line === "review") return show(station.status(current.jobId), true);
      if (line === "cancel") return station.cancel(current.jobId);
      const match = /^(approve|reject) ([0-9a-f]{64})$/.exec(line);
      if (!match) return print(instructions);
      if (current.state !== "awaiting_approval" || current.digest !== match[2]) {
        return print("No matching pending job. Type review for the current details.");
      }
      station.decide(current.jobId, match[2], match[1]);
    } catch (error) {
      print(error.message);
    }
  });
  terminal.on("SIGINT", close);
  terminal.on("close", close);
  terminal.on("error", close);
  input.once("close", close);
  output.once("error", close);
  print(`HOLOPRINT DRY RUN    Project  ${station.projectId}    Printer  ${station.printer.id}`);
  print("Decisions apply only to simulations. This station cannot start a physical print.");
  print(instructions);
  return { show, close };
}
