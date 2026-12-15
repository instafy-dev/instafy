import { useLayoutEffect, useState } from "react";
import { gitBlobOid } from "../utils/gitBlobOid";
import { readModel } from "./modelFile";
import { prepare, type Asset } from "./modelPreview";
import { disposeModel } from "./modelScene";

export interface ModelRefresh {
  blobOid?: string | null;
  signal: AbortSignal;
  /** Obtain a fresh signed URL only when the editor can accept this revision. */
  getUrl: () => Promise<string | null>;
  /** A listing without an ID needs a successful byte check before chat can use it again. */
  onVerified?: () => void;
}

export function useModelRefresh(
  refresh: ModelRefresh | undefined, blocked: boolean, currentOid: string | null | undefined,
  apply: (next: Asset, oid: string | null) => void,
) {
  const [result, setResult] = useState<{ request: ModelRefresh; failed: boolean }>();
  const pending = refresh && !refresh.signal.aborted &&
    (!currentOid || currentOid !== refresh.blobOid) ? refresh : undefined;
  const settled = result?.request === pending ? result : undefined;
  // A new listing can supersede an in-flight read even when the file has
  // reverted to the original blob and no replacement read will be started.
  useLayoutEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    const cancel = () => {
      controller.abort();
      setResult({ request: pending, failed: false });
    };
    pending.signal.addEventListener("abort", cancel, { once: true });
    const { signal } = controller;
    async function load(request: ModelRefresh) {
      try {
        const url = await request.getUrl();
        if (signal.aborted) return;
        if (!url) throw new Error("Unavailable model");
        const bytes = await readModel(url, signal);
        if (signal.aborted) return;
        const oid = await gitBlobOid(bytes);
        if (signal.aborted) return;
        if (!oid && request.onVerified) throw new Error("Could not verify the model revision");
        if (request.blobOid && oid && request.blobOid !== oid) throw new Error("Different model revision");
        if (!oid || oid !== currentOid) {
          const next = await prepare({ format: "glb", bytes });
          if (signal.aborted) {
            if (next.scene) disposeModel(next.scene.model);
            return;
          }
          apply(next, oid);
        }
        if (oid) request.onVerified?.();
        setResult({ request, failed: false });
      } catch {
        if (!signal.aborted) setResult({ request, failed: true });
      }
    }
    if (!blocked && !settled) void load(pending);
    return () => {
      pending.signal.removeEventListener("abort", cancel);
      controller.abort();
    };
  }, [apply, blocked, currentOid, pending, settled]);

  return {
    waiting: !!pending && (!settled || settled.failed),
    failed: !!settled?.failed,
    retry: () => setResult(undefined),
  };
}
