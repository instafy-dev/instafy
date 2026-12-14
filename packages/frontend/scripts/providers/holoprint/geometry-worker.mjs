import { parentPort, workerData } from "node:worker_threads";
import { prepareGeometry } from "./geometry.mjs";

const { bytes, settings } = workerData;
const result = prepareGeometry(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), settings);
parentPort.postMessage(result, [result.stl.buffer]);
