import { expect, it, vi } from "vitest";
import { installScanWorker, type ScanMesh } from "../../../feature-api/scan-worker";

function run(reconstruct: () => ScanMesh, input: object) {
  const postMessage = vi.fn();
  const scope = { postMessage, onmessage: vi.fn() };
  vi.stubGlobal("self", scope);
  try {
    installScanWorker(reconstruct);
    scope.onmessage({ data: input });
    expect(postMessage).toHaveBeenCalledOnce();
    return postMessage.mock.calls[0][0];
  } finally {
    vi.unstubAllGlobals();
  }
}

const tetrahedron = {
  positions: new Float32Array([0,0,0, 0.02,0,0, 0,0.05,0, 0,0,0.03]),
  indices: new Uint32Array([0,2,1, 0,1,3, 0,3,2, 1,2,3]),
};

it("checks requested measurements independently of the selected engine", () => {
  const reconstruct = vi.fn(() => tetrahedron);
  const views = Array.from({ length: 8 }, () => ({ width: 1, height: 1, mask: new Uint8Array([1]) }));
  const input = { views, heightMm: 50, widthMm: 20, depthMm: 30 };
  const { bytes } = run(reconstruct, input);
  expect(reconstruct).toHaveBeenCalledExactlyOnceWith(views, 50);
  expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe("glTF");
  expect(run(reconstruct, { ...input, depthMm: 40 }).error).toMatch(/depth/);
  expect(run(reconstruct, { ...input, widthMm: 40 }).error).toMatch(/wide/);
  expect(run(reconstruct, { ...input, heightMm: 40 }).error).toMatch(/solid shape/);
  const wrong = { ...tetrahedron, indices: new Uint16Array(tetrahedron.indices) } as unknown as ScanMesh;
  expect(run(() => wrong, input).error).toMatch(/solid shape/);
  expect(run(reconstruct, { capture: bytes }).bytes).toBeInstanceOf(Uint8Array);
  expect(reconstruct).toHaveBeenCalledTimes(4);
});
