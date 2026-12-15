import { describe, expect, it } from "vitest";
import type { ControllerCredentialListItem } from "../../sdk/instafy";
import {
  formatCredentialKind,
  formatCredentialOptions,
  resolveCredentialAccountHint,
} from "../credentialFormatting";

function createCredential(
  overrides: Partial<ControllerCredentialListItem> = {},
): ControllerCredentialListItem {
  return {
    id: "credential-local-codex",
    kind: "codex_auth_json",
    label: "Local Codex auth.json",
    isDefault: true,
    metadata: { source: "codex_cli", provider: "openai" },
    lastUsedAt: "2026-06-08T11:45:40.000Z",
    revokedAt: null,
    createdAt: "2026-06-08T09:05:18.000Z",
    updatedAt: "2026-06-08T11:45:40.000Z",
    ...overrides,
  };
}

describe("credentialFormatting", () => {
  it("labels local Codex CLI credentials as machine-local", () => {
    const credential = createCredential();

    expect(formatCredentialKind(credential)).toBe("This machine");
    expect(formatCredentialOptions([credential])[0].label).toBe("Local Codex auth.json · This machine");
  });

  it("tells two ChatGPT sign-ins with the same label apart by their accounts", () => {
    const first = createCredential({
      id: "credential-chatgpt-1",
      label: "ChatGPT",
      metadata: { source: "device_code", account_id: "acct-aaaaaa111111" },
    });
    const second = createCredential({
      id: "credential-chatgpt-2",
      label: "ChatGPT",
      metadata: { source: "device_code", account_id: "acct-bbbbbb222222" },
    });

    expect(formatCredentialOptions([first])[0].label).toMatch(/^ChatGPT · .+ · acct …111111$/);
    const options = formatCredentialOptions([first, second]);
    expect(options[0].label).toBe("acct …111111 · ChatGPT");
    expect(options[1].label).toBe("acct …222222 · ChatGPT");
    expect(resolveCredentialAccountHint(first)).toBe("acct …111111");
    expect(resolveCredentialAccountHint({ ...first, metadata: { source: "device_code" } })).toBe(
      "id …creden",
    );
  });

  it("uses short connection ids for repeated accounts, missing details and same-name keys", () => {
    for (const fields of [
      { metadata: { account_id: "one-private-account" } },
      { metadata: {} },
      { kind: "openai_api_key", metadata: { provider: "openai" } },
    ]) {
      const options = formatCredentialOptions(["111111", "222222"].map(prefix =>
        createCredential({ ...fields, id: prefix + "-private", label: "Personal" }),
      ));
      expect(options[0].label).toBe("id …111111 · Personal");
      expect(options[1].label).toBe("id …222222 · Personal");
      expect(options.map(option => option.label).join()).not.toContain("private");
    }
  });

  it("preserves the source when it helps distinguish same-name connections", () => {
    const options = formatCredentialOptions([
      createCredential({ id: "111111-local", label: "Personal" }),
      createCredential({ id: "222222-key", label: "Personal", kind: "openai_api_key" }),
    ]);
    expect(options[0].label).toBe("id …111111 · Personal · This machine");
    expect(options[1].label).toBe("id …222222 · Personal · OpenAI API key");
  });

  it("keeps otherwise indistinguishable options distinct when the list is reordered", () => {
    const list = ["same-id-b", "same-id-a"].map(id => createCredential({ id, label: "Personal" }));
    const options = formatCredentialOptions(list);
    expect(options[0].label).not.toBe(options[1].label);
    expect(formatCredentialOptions([...list].reverse())).toEqual([...options].reverse());
  });
});
