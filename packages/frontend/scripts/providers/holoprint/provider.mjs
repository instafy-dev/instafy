import { createProviderExecutionContext, createProviderSummary } from "@instafy/provider-contract";
import { defineInstafyFeatureModule, INSTAFY_FEATURE_MODULE_API_VERSION } from "@instafy/sdk/feature-modules";
import { startLocalProviderHost } from "../../local-provider-host-server.mjs";
import { createLocalProviderRegistry } from "../../local-provider-registry.mjs";
import { exact, MAX_GLB } from "./request.mjs";

const type = "holoprint";
const rootUri = "instafy://holoprint";
const profileUri = rootUri + "/profile";
const tools = [
  { id: "instafy.holoprint.prepare", title: "Prepare dry run", description: "Check and slice a saved GLB. Replaces the previous review." },
  { id: "instafy.holoprint.status", title: "Check dry run", description: "Read a specific review and its estimates." },
  { id: "instafy.holoprint.cancel", title: "Cancel dry run", description: "Discard a specific pending or approved job." },
  { id: "instafy.holoprint.finish", title: "Finish dry run", description: "Match the current model and settings against a local operator decision and discard the slice." },
];

function invoke(station, name, args) {
  switch (name) {
    case "instafy.holoprint.prepare":
      return station.start(args);
    case "instafy.holoprint.status":
      exact(args, ["jobId"]);
      return station.status(args.jobId);
    case "instafy.holoprint.cancel":
      exact(args, ["jobId"]);
      return station.cancel(args.jobId);
    case "instafy.holoprint.finish":
      exact(args, ["jobId", "digest", "request"]);
      return station.finish(args.jobId, args.digest, args.request);
    default:
      throw new Error("Unknown dry-run tool.");
  }
}

function provider(id, station) {
  const title = "Holoprint dry run";
  const description = "Review a simulated FFF job on this computer. No printer connection.";
  const kind = "local";
  const capabilityIds = ["print_review"];
  return {
    id,
    summary: createProviderSummary({
      id, title, description, kind, providerType: type, rootUri, configured: true,
      discoverable: true, capabilityIds, toolIds: tools.map(tool => tool.id), resourceUris: [profileUri],
    }),
    discover() {
      return { ok: true, provider: {
        id, title, description, provider_kind: kind, provider_type: type, root_uri: rootUri,
        capability_ids: capabilityIds, tool_surfaces: tools,
        resources: [{ uri: profileUri, title: "Simulated printer" }],
      } };
    },
    readResource(uri) {
      if (uri !== profileUri) return { ok: false, statusCode: 404, error: "Unknown station resource." };
      return { ok: true, uri, exists: true, value: { dryRun: true, printer: station.printer } };
    },
    callTool(name, args, options) {
      // Project matching prevents accidental cross-project use. This process
      // trusts the local OS user. It holds no workspace login or file access grant.
      if (options?.initialization?.projectId !== station.projectId) {
        return { ok: false, statusCode: 403, error: "Select the project configured on this station." };
      }
      try {
        const value = invoke(station, name, args);
        const { jobId, dryRun, state, digest } = value;
        const executionContext = createProviderExecutionContext({
          providerId: id, providerType: type,
          artifactRefs: [{ kind: "print_review", role: "result", metadata: { jobId, dryRun, state, digest } }],
        });
        return { ok: true, name, value, executionContext };
      } catch (error) {
        return { ok: false, statusCode: 400, error: error.message };
      }
    },
  };
}

// Standalone opt-in composition. No printer tools in the default provider host.
export function startStationHost(station, { port, origin }) {
  const featureModule = defineInstafyFeatureModule({
    id: "instafy.holoprint",
    apiVersion: INSTAFY_FEATURE_MODULE_API_VERSION,
    providerFactories: [{ type, create: ({ id }) => provider(id, station) }],
  });
  const { providers, defaultProviderId } = createLocalProviderRegistry({
    featureModules: [featureModule],
    configResult: { config: { defaultProviderId: type, providers: [{ type, id: type, enabled: true }] } },
  });
  const server = startLocalProviderHost({
    providers, defaultProviderId, host: "127.0.0.1", port, serviceName: "holoprint-dry-run",
    allowedOrigins: origin ? [origin] : [], maxRequestBytes: MAX_GLB / 3 * 4 + 16 * 1024,
  });
  server.maxConnections = 4;
  return server;
}
