import {
  canReadUserScope,
  canReadWorkspaceKey,
  canWriteWorkspace,
  parseSettingWrite,
  presentSettingValues,
  settingCatalog,
  visibleKeys,
} from "./settings.js";

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(message);
}

function assertThrows(fn: () => unknown, message: string) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  assert(threw, message);
}

export function runSettingsTests() {
  assert(settingCatalog["transcript.reasoning"].scope === "user", "reasoning belongs to the user");
  assert(settingCatalog["header.note"].scope === "workspace", "the header note belongs to the workspace");
  assert(settingCatalog["transcript.reasoning"].schema.parse(settingCatalog["transcript.reasoning"].defaultValue).open === false, "reasoning defaults closed");
  assert(settingCatalog["header.note"].schema.parse({ text: "  说明  " }).text === "说明", "the note is trimmed before it is stored");
  assert(visibleKeys("user", "viewer").join() === "transcript.reasoning", "a person reads their own user settings");
  assert(visibleKeys("workspace", "owner").join() === "header.note", "the owner reads workspace settings");
  assert(visibleKeys("workspace", "editor").join() === "header.note", "an editor reads interface settings");
  assert(visibleKeys("workspace", "viewer").join() === "header.note", "a viewer reads interface settings");
  for (const key of visibleKeys("workspace", "editor")) assert(settingCatalog[key].affectsUi, `${key} is visible because it affects the interface`);
  for (const key of visibleKeys("workspace", "viewer")) assert(settingCatalog[key].affectsUi, `${key} is visible because it affects the interface`);
  assert(canReadWorkspaceKey("owner", false), "the owner can read a workspace setting that does not affect the interface");
  assert(!canReadWorkspaceKey("editor", false), "an editor cannot read a workspace setting that does not affect the interface");
  assert(!canReadWorkspaceKey("viewer", false), "a viewer cannot read a workspace setting that does not affect the interface");
  assert(canWriteWorkspace("owner") && !canWriteWorkspace("editor") && !canWriteWorkspace("viewer"), "only the owner writes workspace settings");
  assert(canReadUserScope("00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000001"), "a person reads their own user scope");
  assert(!canReadUserScope("00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000099"), "a person cannot read someone else's user scope");

  const reasoning = parseSettingWrite("user", { key: "transcript.reasoning", value: { open: true } });
  assert(reasoning.key === "transcript.reasoning" && "open" in reasoning.value && reasoning.value.open === true, "reasoning accepts a boolean");
  const note = parseSettingWrite("workspace", { key: "header.note", value: { text: "  hi  " } });
  assert(note.key === "header.note" && "text" in note.value && note.value.text === "hi", "the note write uses the catalog shape");
  assertThrows(() => parseSettingWrite("user", { key: "provider.apiKey", value: { apiKey: "sk-example" } }), "a provider secret is not a setting");
  assertThrows(() => parseSettingWrite("user", { key: "transcript.reasoning", value: { open: true, apiKey: "sk-example" } }), "reasoning rejects an extra secret field");
  assertThrows(() => parseSettingWrite("workspace", { key: "header.note", value: { text: "ok", token: "x" } }), "the note rejects an extra field");
  assertThrows(() => parseSettingWrite("user", { key: "header.note", value: { text: "nope" } }), "a workspace key cannot be written as a user setting");
  assertThrows(() => parseSettingWrite("workspace", { key: "transcript.reasoning", value: { open: true } }), "a user key cannot be written as a workspace setting");
  assertThrows(() => parseSettingWrite("workspace", { key: "header.note", value: { text: "x".repeat(81) } }), "the note stays within 80 characters");

  const shown = presentSettingValues("workspace", "editor", [
    { key: "header.note", value: { text: "hi" } },
    { key: "provider.secret", value: { token: "should-not-surface" } },
  ]);
  assert(JSON.stringify(shown) === JSON.stringify({ "header.note": { text: "hi" } }), "unknown workspace json is not returned");
  const mine = presentSettingValues("user", "viewer", [
    { key: "header.note", value: { text: "nope" } },
    { key: "transcript.reasoning", value: { open: true } },
  ]);
  assert(JSON.stringify(mine) === JSON.stringify({ "transcript.reasoning": { open: true } }), "user settings do not include workspace keys");
  const broken = presentSettingValues("user", "owner", [{ key: "transcript.reasoning", value: { open: "yes" } }]);
  assert(JSON.stringify(broken) === JSON.stringify({ "transcript.reasoning": { open: false } }), "a value outside the catalog shape falls back to the default");
  console.log("settings ok");
}
