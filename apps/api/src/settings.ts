import { z } from "zod";

const reasoningValue = z.object({ open: z.boolean() }).strict();

const noteValue = z.preprocess((input) => {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  if (typeof record.text !== "string") return input;
  return { ...record, text: record.text.trim() };
}, z.object({ text: z.string().max(80) }).strict());

export const settingCatalog = {
  "transcript.reasoning": {
    scope: "user" as const,
    affectsUi: true,
    schema: reasoningValue,
    defaultValue: { open: false },
  },
  "header.note": {
    scope: "workspace" as const,
    affectsUi: true,
    schema: noteValue,
    defaultValue: { text: "" },
  },
};

export type SettingKey = keyof typeof settingCatalog;
export type SettingScope = "user" | "workspace";
export type MemberRole = "owner" | "editor" | "viewer";

const settingKeys = Object.keys(settingCatalog) as SettingKey[];

export function memberRole(role: string): MemberRole {
  if (role === "owner" || role === "editor" || role === "viewer") return role;
  return "viewer";
}

export function canReadUserScope(actorId: string, scopeId: string) {
  return actorId === scopeId;
}

export function canWriteWorkspace(role: string) {
  return role === "owner";
}

export function canReadWorkspaceKey(role: MemberRole, affectsUi: boolean) {
  return role === "owner" || affectsUi;
}

export function visibleKeys(scope: SettingScope, role: MemberRole): SettingKey[] {
  return settingKeys.filter((key) => {
    const definition = settingCatalog[key];
    if (definition.scope !== scope) return false;
    if (scope === "workspace" && !canReadWorkspaceKey(role, definition.affectsUi)) return false;
    return true;
  });
}

export function parseSettingWrite(scope: SettingScope, body: unknown) {
  const keys = visibleKeys(scope, "owner");
  const envelope = z
    .object({
      key: z.enum(keys as [SettingKey, ...SettingKey[]]),
      value: z.unknown(),
    })
    .strict()
    .parse(body);
  const definition = settingCatalog[envelope.key];
  return { key: envelope.key, value: definition.schema.parse(envelope.value) };
}

export function readSettingValue(key: SettingKey, stored: unknown) {
  const parsed = settingCatalog[key].schema.safeParse(stored);
  if (parsed.success) return parsed.data;
  return settingCatalog[key].defaultValue;
}

export function presentSettingValues(scope: SettingScope, role: MemberRole, rows: { key: string; value: unknown }[]) {
  const keys = visibleKeys(scope, role);
  const allowed = new Set<string>(keys);
  const stored = new Map(rows.filter((row) => allowed.has(row.key)).map((row) => [row.key, row.value]));
  const settings: Record<string, unknown> = {};
  for (const key of keys) {
    settings[key] = stored.has(key) ? readSettingValue(key, stored.get(key)) : settingCatalog[key].defaultValue;
  }
  return settings;
}
