// One controller, one step. The parent writes exactly this many bytes of
// embedded code before it can hand the child to a caller. The size comes
// from the binary, never the request. No step data is compiled as JavaScript.
const fs = require("node:fs");
const code = Buffer.alloc(Number(process.argv[1]));
for (let offset = 0; offset < code.length;) {
  const count = fs.readSync(0, code, offset, code.length - offset);
  if (!count) throw new Error("Incomplete Shared Browser controller");
  offset += count;
}

const run = require("node:vm").compileFunction(code.toString("utf8"), ["require", "readBrowserStep"]);
run(require, () => {
  // EOF without a request means the parent went away. Never attach on EOF.
  const input = fs.readFileSync(0, "utf8");
  if (!input) process.exit(0);
  try {
    return JSON.parse(input);
  } catch {
    // SyntaxError can quote the text of a truncated request in stderr.
    throw new Error("Incomplete Shared Browser request");
  }
});
