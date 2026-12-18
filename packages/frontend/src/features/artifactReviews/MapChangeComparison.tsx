import { lazy, useMemo } from "react";
import { Text } from "../../components/Text";
import type { FileHistoryScope } from "../../screens/studio/components/fileVersionHistory";
import type { FileVersionMap, MapFeature } from "../../screens/studio/components/mapVersionHistory";
import { isMapConfigPath, mapConfigFor } from "../../screens/studio/components/mapVersionPaths";
import type { ArtifactChangeReviewProps } from "../frontendFeatureModule";
import { VersionPair } from "./VersionPair";

const MapVersionPreview = lazy(() => import("../../screens/studio/components/MapVersionPreview"));

async function readMapVersion(scope: FileHistoryScope, revision: string, signal: AbortSignal) {
  const path = mapConfigFor(scope.path);
  if (!path) throw new Error("This file is outside the saved map.");
  const history = await import("../../screens/studio/components/mapVersionHistory");
  return history.readMapVersion({ ...scope, path }, revision, signal);
}

// Saved multipart geometry shares a single layer and feature ID. An anonymous
// shape can only be matched by its exact contents, never by its list position.
function indexFeatures(features: MapFeature[]) {
  const byId = new Map<string, MapFeature[]>();
  const anonymous = new Map<string, number>();
  for (const feature of features) {
    if (!feature.id) {
      const signature = JSON.stringify(feature);
      const occurrence = anonymous.get(signature) ?? 0;
      anonymous.set(signature, occurrence + 1);
      byId.set(occurrence + signature, [feature]);
      continue;
    }
    const key = JSON.stringify([feature.layer, feature.id]);
    const parts = byId.get(key);
    if (parts) parts.push(feature);
    else byId.set(key, [feature]);
  }
  return byId;
}

function compareFeatures(before: FileVersionMap, after: FileVersionMap) {
  const left = indexFeatures(before.features);
  const right = indexFeatures(after.features);
  const marks = new Map<MapFeature, string>();
  let added = 0, removed = 0, changed = 0;
  for (const [id, parts] of left) {
    const next = right.get(id);
    if (!next) {
      removed++;
      for (const part of parts) marks.set(part, "−");
    } else if (JSON.stringify(parts) !== JSON.stringify(next)) {
      changed++;
      for (const part of [...parts, ...next]) marks.set(part, "Δ");
    }
  }
  for (const [id, parts] of right) {
    if (left.has(id)) continue;
    added++;
    for (const part of parts) marks.set(part, "+");
  }
  const highlight = (map: FileVersionMap) => ({
    ...map,
    features: map.features.map(feature => marks.has(feature)
      ? { ...feature, name: marks.get(feature) + " " + feature.name }
      : feature),
  });
  return { added, removed, changed, earlier: highlight(before), later: highlight(after) };
}

export default function MapChangeComparison(props: ArtifactChangeReviewProps) {
  return (
    <VersionPair {...props} read={readMapVersion}>
      {(before, after) => {
        // A map folder may hold spare datasets. For a layer-only turn,
        // require the exact layer files read by both pinned configurations.
        if (!isMapConfigPath(props.group.primaryPath) && !props.group.paths.every(path =>
          before.files.some(file => file.path === path) && after.files.some(file => file.path === path))) {
          return <Text variant="bodyCompact" role="alert">Both saved maps must use the changed data files to compare them.</Text>;
        }
        const shown = new Set([...before.files, ...after.files].map(file => file.path));
        const otherFiles = props.group.paths.some(path => !shown.has(path));
        return <MapComparison before={before} after={after} otherFiles={otherFiles} />;
      }}
    </VersionPair>
  );
}

interface MapComparisonProps {
  before: FileVersionMap;
  after: FileVersionMap | null;
  labels?: readonly [string, string];
  otherFiles?: boolean;
}

export function MapComparison({ before, after, labels, otherFiles }: MapComparisonProps) {
  // Mark copies for display only. Restore continues to use the verified data.
  const compared = useMemo(() => after && compareFeatures(before, after), [before, after]);
  const [first, second] = labels ?? ["Before", "After"];
  if (!compared || !after) return <MapVersionPreview label={first} version={before} opposite={null} />;
  const { added, removed, changed, earlier, later } = compared;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        <Text variant="caption" tone="muted">Visible features</Text>
        <Text variant="captionStrong" tone="success">+ {added} added</Text>
        <Text variant="captionStrong" tone="danger">− {removed} removed</Text>
        <Text variant="captionStrong" tone="accent">Δ {changed} changed</Text>
        {JSON.stringify(before.notes) !== JSON.stringify(after.notes) &&
          <Text variant="captionStrong" tone="accent">Map notes changed</Text>}
      </div>
      {otherFiles && <Text variant="bodyCompact" tone="muted">
        Some changed files aren’t used by either map. See technical changes for the full list.
      </Text>}
      <div className="grid gap-4 sm:grid-cols-2">
        <section aria-label={first} className="min-w-0 space-y-1">
          {!labels && <h3 className="text-sm font-semibold">{first}</h3>}
          <MapVersionPreview label={first} version={earlier} opposite={later} />
        </section>
        <section aria-label={second} className="min-w-0 space-y-1">
          {!labels && <h3 className="text-sm font-semibold">{second}</h3>}
          <MapVersionPreview label={second} version={later} opposite={earlier} />
        </section>
      </div>
    </div>
  );
}
