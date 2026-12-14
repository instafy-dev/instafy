import { memo } from "react";
import { InlineNotice } from "../../../components/InlineNotice";
import { Text } from "../../../components/Text";
import type { FileVersionMap, MapCoordinate } from "./mapVersionHistory";

interface MapVersionPreviewProps {
  version: FileVersionMap;
  opposite: FileVersionMap | null;
  label: string;
}

const WIDTH = 480;
const HEIGHT = 280;
const PADDING = 42;

// A shared equirectangular view keeps a moved stop visible even when each
// revision has just one point. Cut the globe in the largest empty gap so a
// route crossing the date line stays together.
function sharedProjection(version: FileVersionMap, opposite: FileVersionMap | null) {
  const longitudes: number[] = [];
  let south = 90;
  let north = -90;
  function extend([lon, lat]: MapCoordinate) {
    longitudes.push(lon);
    south = Math.min(south, lat);
    north = Math.max(north, lat);
  }
  for (const map of [version, opposite]) {
    if (!map) continue;
    for (const feature of map.features) for (const path of feature.paths) path.forEach(extend);
    for (const note of map.notes) extend(note.at);
  }
  longitudes.sort((a, b) => a - b);
  if (!longitudes.length) return () => ({ x: WIDTH / 2, y: HEIGHT / 2 });
  let west = longitudes[0];
  let gap = west + 360 - longitudes[longitudes.length - 1];
  for (let i = 1; i < longitudes.length; i++) {
    const delta = longitudes[i] - longitudes[i - 1];
    if (delta > gap) {
      gap = delta;
      west = longitudes[i];
    }
  }
  const span = 360 - gap;
  const latitude = (north + south) / 2;
  const factor = Math.cos(latitude * Math.PI / 180);
  const scale = Math.min(
    (WIDTH - 2 * PADDING) / Math.max(span * factor, 1e-6),
    (HEIGHT - 2 * PADDING) / Math.max(north - south, 1e-6),
  );
  return ([lon, lat]: MapCoordinate) => ({
    x: Math.round(WIDTH / 2 + (lon + (lon < west ? 360 : 0) - west - span / 2) * factor * scale),
    y: Math.round(HEIGHT / 2 + (latitude - lat) * scale),
  });
}

const symbols = {
  area: { glyph: "▧", colour: "#13715c", name: "Area" },
  line: { glyph: "━", colour: "#1d5ca6", name: "Line" },
  point: { glyph: "●", colour: "#ae3546", name: "Point" },
  note: { glyph: "◆", colour: "#955000", name: "Note" },
};

function MapVersionPreview({ version, opposite, label }: MapVersionPreviewProps) {
  const { features, notes, title, attribution, warnings } = version;
  const project = sharedProjection(version, opposite);
  const entries = [
    ...features.map(({ kind, layer, name, paths, note, description }) => ({
      kind, layer, name, at: paths[0][Math.floor(paths[0].length / 2)], details: [note, description],
    })),
    ...notes.map(({ text, at }) => ({ kind: "note" as const, name: text, at, layer: "", details: [] })),
  ];

  // Limit labels and leave the full list below for dense or coincident features.
  const labels: { x: number; y: number; width: number; text: string }[] = [];
  for (const entry of entries) {
    if (labels.length >= 12) break;
    const point = project(entry.at);
    const text = entry.name.length > 22 ? entry.name.slice(0, 21) + "…" : entry.name;
    const width = text.length * 9 + 12;
    const x = Math.max(6, Math.min(point.x - width / 2, WIDTH - width - 6));
    for (const y of [point.y - 16, point.y + 27]) {
      if (labels.every(other => Math.abs(y - other.y) > 20 || x + width < other.x || x > other.x + other.width)) {
        labels.push({ x, y, width, text });
        break;
      }
    }
  }

  return (
    <figure className="min-w-0 space-y-2 [overflow-wrap:anywhere]">
      <Text variant="bodyStrong" tone="primary" className="truncate" title={title}>{title}</Text>
      {entries.length ? (
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="block w-full rounded-xl border border-slate-200 bg-[#f2f6f7]"
          role="img" aria-label={`${label} · ${title} · North up`}>
          <g stroke="#dce7ea" strokeWidth="1">
            {Array.from({ length: 11 }, (_, i) => <path key={i} d={`M${40 * (i + 1)} 0V${HEIGHT}`} />)}
            {Array.from({ length: 6 }, (_, i) => <path key={i} d={`M0 ${40 * (i + 1)}H${WIDTH}`} />)}
          </g>
          <g strokeLinejoin="round" strokeLinecap="round">
            {(["area", "line"] as const).map(kind => features.map((feature, i) => {
              if (feature.kind !== kind) return null;
              const area = kind === "area";
              const d = feature.paths.map(path => path.map((coord, index) => {
                const { x, y } = project(coord);
                return `${index === 0 ? "M" : "L"}${x} ${y}`;
              }).join("") + (area ? "Z" : "")).join("");
              return <path key={i} d={d} fillRule="evenodd" fill={area ? "#9ddbc6" : "none"} fillOpacity={0.65}
                stroke={symbols[kind].colour} strokeWidth={area ? 2 : 4}><title>{feature.name}</title></path>;
            }))}
          </g>
          <g stroke="white" strokeWidth="2">
            {/* Notes pinned to a stop leave the stop visible inside the diamond. */}
            {notes.map(({ at, text }, index) => {
              const { x, y } = project(at);
              return <path key={index} d={`M${x} ${y - 14}l14 14 -14 14 -14 -14Z`}
                fill={symbols.note.colour}><title>{text}</title></path>;
            })}
            {features.map(({ kind, paths, name }, index) => {
              if (kind !== "point") return null;
              const { x, y } = project(paths[0][0]);
              return <circle key={index} cx={x} cy={y} r={7} fill={symbols.point.colour}><title>{name}</title></circle>;
            })}
          </g>
          <g fontSize="15" fontWeight="600" textAnchor="middle" fill="#192d41" paintOrder="stroke" stroke="#f2f6f7" strokeWidth="4">
            {labels.map(({ x, y, width, text }, i) => <text key={i} x={x + width / 2} y={y}>{text}</text>)}
          </g>
          <g fill="#425669">
            <text x="460" y="18" fontSize="12" fontWeight="600" textAnchor="middle">N</text>
            <path d="M460 22l6 15 -6 -4 -6 4Z" />
          </g>
        </svg>
      ) : <Text tone="muted" variant="bodyCompact">No saved geometry in this version.</Text>}
      <figcaption className="space-y-2">
        {warnings.length > 0 && <InlineNotice tone="warning" role="status">{warnings.join(" ")}</InlineNotice>}
        {entries.length > 0 && (
          <ul aria-label={`${label} map details`} tabIndex={0} className="max-h-28 space-y-1 overflow-y-auto overscroll-contain">
            {entries.map(({ kind, layer, name, at, details }, index) => (
              <li key={index} className="flex items-baseline gap-2">
                <span aria-hidden="true" className="w-4 shrink-0 text-center dark:brightness-150"
                  style={{ color: symbols[kind].colour }}>{symbols[kind].glyph}</span>
                <Text as="span" variant="bodyCompact">
                  <span className="sr-only">{symbols[kind].name} </span>{name}
                  <Text as="span" tone="muted" variant="caption">
                    {layer && layer !== name && ` · ${layer}`}
                    {(kind === "point" || kind === "note") && ` · ${at[1].toFixed(5)}, ${at[0].toFixed(5)}`}
                  </Text>
                  {details.map((detail, i) => detail && (
                    <Text key={i} as="span" variant="bodyCompact" className="block whitespace-pre-wrap">{detail}</Text>
                  ))}
                </Text>
              </li>
            ))}
          </ul>
        )}
        {attribution.length > 0 && <Text variant="caption" tone="muted">{attribution.join(" · ")}</Text>}
      </figcaption>
    </figure>
  );
}

export default memo(MapVersionPreview);
