import assert from "node:assert/strict";
import test from "node:test";
import type { RoomTemplateSettings } from "@vrata/shared-types";
import { createRoomTemplatePreferences } from "./template-preferences.js";

const settings: RoomTemplateSettings = { layout: "personal-workspace", notes: { enabled: true, defaultScope: "private" }, audio: { enabled: true, spatial: true, joinMutedByDefault: false, participantLayout: "owner-focused" }, presentation: { enabled: false } };
function storage() {
  const values = new Map<string, string>();
  return { values, read: (key: string, legacy: string) => values.get(key) ?? values.get(legacy) ?? null, write: (key: string, value: string) => { values.set(key, value); } };
}

test("reference defaults are room-specific and do not inherit shared-note scope from a different room", () => {
  const persisted = storage(); persisted.values.set("vrata.notes.scope", "shared");
  const personal = createRoomTemplatePreferences("personal", persisted);
  personal.setTemplate(settings);
  assert.equal(personal.notesScope(), "private");
  assert.equal(personal.joinMuted(), false);
  personal.setNotesScope("shared");
  const reloaded = createRoomTemplatePreferences("personal", persisted); reloaded.setTemplate(settings);
  assert.equal(reloaded.notesScope(), "shared");
  const another = createRoomTemplatePreferences("another", persisted); another.setTemplate(settings);
  assert.equal(another.notesScope(), "private");
});

const presentation: RoomTemplateSettings = { ...settings, layout: "presentation", audio: { ...settings.audio, joinMutedByDefault: true } };

test("the user's saved choice in a room wins over the template read before entry", () => {
  const persisted = storage(); persisted.values.set("vrata.audio.joinMuted.talk", "false");
  persisted.values.set("noah.notes.scope.talk", "shared");
  const preferences = createRoomTemplatePreferences("talk", persisted); preferences.setTemplate(presentation);
  assert.equal(preferences.joinMuted(true), false);
  assert.equal(preferences.notesScope(), "shared");
  const untouched = createRoomTemplatePreferences("other", persisted); untouched.setTemplate(presentation);
  assert.equal(untouched.joinMuted(true), true, "a room the user has not chosen in follows its template");
  untouched.setTemplate({ ...presentation, notes: { enabled: true, defaultScope: "shared" } });
  assert.equal(untouched.notesScope(), "private");
});
