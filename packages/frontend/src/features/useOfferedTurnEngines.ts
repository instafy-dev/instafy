import { useEffect, useState } from "react";
import type { FrontendTurnEngineConnect, FrontendTurnEngineConnectContext } from "./frontendFeatureModule";
import { registeredTurnEngines } from "./turnEngineRegistry";

/** A turn engine a person can choose as an agent's AI on this device, where the chat asks for one. */
export type OfferedTurnEngine = Pick<FrontendTurnEngineConnect, "label" | "Choice"> & { id: string };

const NONE: readonly OfferedTurnEngine[] = Object.freeze([]);

/**
 * The turn engines the getting-started card and its Add AI connection window
 * offer beside the person's connections (docs/Local-Engine-Turns.md 5.4).
 * Asked while either shows (`enabled`), and again when the person comes back
 * to the window: they may have set the engine up elsewhere meanwhile.
 */
export function useOfferedTurnEngines({
  enabled,
  projectId,
  fetchRuntimeStatus,
  resolveControllerUrl,
}: Omit<FrontendTurnEngineConnectContext, "projectId"> & {
  enabled: boolean;
  projectId: string | null;
}): readonly OfferedTurnEngine[] {
  const [offered, setOffered] = useState<readonly OfferedTurnEngine[]>(NONE);
  useEffect(() => {
    const engines = registeredTurnEngines().filter((engine) => engine.connect);
    if (!enabled || !projectId || engines.length === 0) {
      setOffered(NONE);
      return undefined;
    }
    let current = true;
    const ask = async () => {
      const answers = await Promise.all(
        engines.map(async ({ id, connect }) =>
          (await connect!.isOffered({ projectId, fetchRuntimeStatus, resolveControllerUrl }).catch(() => false))
            ? { id, label: connect!.label, Choice: connect!.Choice }
            : null,
        ),
      );
      if (current) {
        const next = answers.filter((engine) => engine !== null);
        setOffered((before) =>
          before.length === next.length && before.every((engine, index) => engine.id === next[index]?.id) ? before : next,
        );
      }
    };
    void ask();
    const onFocus = () => void ask();
    window.addEventListener("focus", onFocus);
    return () => {
      current = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled, fetchRuntimeStatus, projectId, resolveControllerUrl]);
  return offered;
}
