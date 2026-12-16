import { afterEach, describe, expect, it, vi } from "vitest";
import { buildModel } from "../../../ar/photoScan/build";
import { createFrontendFeatureComposition } from "../../frontendFeatureModule";
import { registerPhotoScanner } from "../../modelActionRegistry";
import { createPhotoScanModule } from "../../photoScanModule";
import { APPLICATION_FRONTEND_FEATURE_MODULES as defaults } from "../../publicFrontendFeatureManifest";
import { PUBLIC_CORE_FRONTEND_FEATURE_MODULE as core } from "../../publicCoreFrontendFeatureModule";
import { SILHOUETTE_SCAN_MODULE } from "../silhouetteFeatureModule";

const request = { views: [], heightMm: 50 };

afterEach(() => registerPhotoScanner(undefined));

describe("local photo scanner", () => {
  it("ships by default, can be omitted and rejects ambiguous manifests", () => {
    const other = createPhotoScanModule("example.other", vi.fn());
    const compose = createFrontendFeatureComposition;
    expect(compose([core]).photoScanner).toBeUndefined();
    expect(compose(defaults).photoScanner).toBe(SILHOUETTE_SCAN_MODULE.photoScanners?.[0]);
    expect(() => compose([...defaults, other])).toThrow(/one photo scanner/);
  });

  it("never starts work without a scanner or after cancellation", async () => {
    const abort = new AbortController();
    await expect(buildModel(request, abort.signal)).rejects.toThrow(/unavailable/);
    const create = vi.fn();
    registerPhotoScanner(createPhotoScanModule("example.other", create).photoScanners?.[0]);
    abort.abort();
    await expect(buildModel(request, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(create).not.toHaveBeenCalled();
  });

  it("only starts the replacement at build time and terminates it on success, bad output or abort", async () => {
    const workers: Worker[] = [];
    const create = () => {
      const worker = { postMessage: vi.fn(), terminate: vi.fn() } as unknown as Worker;
      workers.push(worker);
      return worker;
    };
    const custom = createPhotoScanModule("example.custom", create);
    registerPhotoScanner(createFrontendFeatureComposition([core, custom]).photoScanner);
    const abort = new AbortController();
    expect(workers).toHaveLength(0);
    const first = buildModel(request, abort.signal);
    expect(workers[0].postMessage).toHaveBeenCalledExactlyOnceWith(request);
    const bytes = new Uint8Array([1, 2, 3]);
    workers[0].onmessage!.call(workers[0], new MessageEvent("message", { data: { bytes } }));
    await expect(first).resolves.toBe(bytes);
    const second = buildModel(request, abort.signal);
    workers[1].onmessage!.call(workers[1], new MessageEvent("message", { data: null }));
    await expect(second).rejects.toThrow(/invalid/i);
    const third = buildModel(request, abort.signal);
    abort.abort();
    await expect(third).rejects.toMatchObject({ name: "AbortError" });
    expect(workers).toHaveLength(3);
    for (const worker of workers) expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
});

it("hands the viewer exactly the returned range of bytes", async () => {
  const worker = { postMessage: vi.fn(), terminate: vi.fn() } as unknown as Worker;
  const mod = createPhotoScanModule("example.range", () => worker);
  registerPhotoScanner(mod.photoScanners?.[0]);
  const pending = buildModel(request, new AbortController().signal);
  const bytes = Uint8Array.of(0, 1, 2, 3, 4).subarray(1, 4);
  worker.onmessage!.call(worker, new MessageEvent("message", { data: { bytes } }));
  const result = await pending;
  expect(new Uint8Array(result.buffer)).toEqual(Uint8Array.of(1, 2, 3));
});
