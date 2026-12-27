import type { FilePreparationResult } from "../frontendFeatureModule";
import { InvalidScan, prepareScan } from "./prepareScan";

const send = (result: FilePreparationResult) => self.postMessage(result);

self.onmessage = async ({ data }: MessageEvent<File>) => {
  try {
    const file = await prepareScan(data, progress => send({ progress }));
    send({ file });
  } catch (error) {
    send({ error: error instanceof InvalidScan ? error.message :
      "Couldn’t make a smaller scan on this device. Choose an SPZ export up to 20 MB." });
  }
};
