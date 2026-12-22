import fs from "node:fs";

// The small fake DOM runs as a classic script in node:vm, including on Node
// versions without VM modules. Supply the actual factories in that same realm
// and simulate an already cached presentation for synchronous gesture tests.
// The browser suite exercises the unmodified network imports and first load.
const read = file => fs.readFileSync(new URL("../client/" + file, import.meta.url), "utf8");
export const SOURCE = [
  read("location.mjs").replace("export function", "function"),
  read("presentation.mjs").replace("export function", "function"),
  read("bind-client.js")
    .replace('import(base + "location.mjs")', 'Promise.resolve({ createLocation })')
    .replace('import(base + "presentation.mjs")', '({ then: start => Promise.resolve(start({ createPresentation })) })'),
].join("\n");
