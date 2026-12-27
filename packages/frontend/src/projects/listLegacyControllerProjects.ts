import { controllerClient, type ControllerProjectSummary } from "../sdk/instafy";

// Older controllers can enumerate a team's spaces but cannot guarantee the
// list includes spaces shared directly with the signed-in person.
export async function listLegacyControllerProjects(signal: AbortSignal): Promise<ControllerProjectSummary[]> {
  const orgs = await controllerClient.organizations.list({ throwOnError: true, signal });
  signal.throwIfAborted();
  const results = await Promise.all(
    orgs.map(async (org) => {
      const result = await controllerClient.projects.listResult({ orgId: org.id, signal });
      if (result.status !== "success") {
        throw new Error("Unable to discover all organization spaces.");
      }
      return result.projects;
    }),
  );
  return results.flat();
}
