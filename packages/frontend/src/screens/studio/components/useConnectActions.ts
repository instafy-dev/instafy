import { useCallback, useEffect, useRef } from "react";
import type { SkillConnector } from "./connectors";
import type { ConnectSheetState } from "./useConnectSheetState";
import type { useInstalledSkillNames } from "./useInstalledSkillNames";
import type { useSkillsImportFlow } from "./useSkillsImportFlow";

type InstalledSkills = ReturnType<typeof useInstalledSkillNames>;

// What the Connect sheet's two sending buttons do. Connect sends at once. Update
// replaces the plugin's folder, and somebody may have changed it since the sheet
// looked, so it looks once more and sends only when the copy is still a plain
// earlier version. That can take seconds, and leaving the plugin's page in the
// meantime (Cancel, Close, Escape, Back) stops it.
export function useConnectActions({
  page,
  installedSkills: { check, refresh },
  queueSkillImportTask,
  close,
}: {
  /** A fresh page each time, even when the same plugin is reopened. */
  page: ConnectSheetState | null;
  installedSkills: Pick<InstalledSkills, "check" | "refresh">;
  queueSkillImportTask: ReturnType<typeof useSkillsImportFlow>["queueSkillImportTask"];
  close: () => void;
}) {
  const leavePage = useRef(() => {});
  useEffect(() => () => leavePage.current(), [page]);
  const latest = useRef({ page, refresh, check });
  useEffect(() => {
    latest.current = { page, refresh, check };
  }, [page, refresh, check]);

  const send = useCallback(
    async (connector: SkillConnector, update?: () => Promise<boolean>) => {
      const queued = await queueSkillImportTask({
        source: connector.source,
        skillName: connector.skillName,
        update,
        label: connector.name,
      });
      if (queued && latest.current.page === page) close();
    },
    [close, page, queueSkillImportTask],
  );
  const onConnect = useCallback((connector: SkillConnector) => send(connector), [send]);
  const onUpdate = useCallback(
    (connector: SkillConnector) => send(connector, async () => {
      const left = new Promise<"left">((resolve) => {
        leavePage.current = () => resolve("left");
      });
      let inspect = check;
      let state = await Promise.race([left, inspect(connector)]);
      // A machine that woke up may have edits missing from the saved copy.
      // Check it once. Another change while waiting requires a fresh press.
      if (state === "update" && inspect !== latest.current.check) {
        inspect = latest.current.check;
        state = await Promise.race([left, inspect(connector)]);
      }
      if (state === "update" && inspect === latest.current.check) return true;
      if (state !== "left") void latest.current.refresh();
      return false;
    }),
    [check, send],
  );
  return { onConnect, onUpdate };
}
