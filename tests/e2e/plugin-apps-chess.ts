import { expect, type Browser, type BrowserContext, type Page } from "playwright/test";
import { openMeetingPanel } from "./meeting-tools-acceptance";
import { bearer, type buildClientExample, pluginPath, privateHttp } from "./plugin-author-scenarios";
import { act, uploadThroughUi } from "./plugin-author-ui";
import { createOwnedPluginRoom, deleteOwnedPluginRoom, type RoomPluginOrigin, enterPluginRoom } from "./room-plugin-fixture";


// Hold only the first legal move, after both real clients have obtained their own
// keys. A transport retry changes requestId but preserves the entire SDK command.
export async function observe(context: BrowserContext, page: Page, holdMove = true) {
  await context.addInitScript(hold => {
    const send = WebSocket.prototype.send;
    const probe = (window as any).game = {
      replies: [] as string[], snapshots: [] as { epoch: number; revision: number }[],
      moveReplies: new Map<string, string[]>(),
      release: null as null | (() => void), socket: null as WebSocket | null
    };
    WebSocket.prototype.send = function(data) {
      if (typeof data === "string" && data.startsWith("{")) {
        const frame = JSON.parse(data);
        if (frame.type === "room_plugin") {
          if (probe.socket !== this) {
            probe.socket = this;
            this.addEventListener("message", ({ data }) => {
              if (typeof data !== "string" || !data.startsWith("{")) return;
              const result = JSON.parse(data);
              if (result.type !== "room_plugin") return;
              probe.replies.push(result.status);
              probe.moveReplies.get(result.requestId)?.push(result.status);
              if (result.status === "snapshot") {
                const { epoch, revision } = result.snapshot;
                probe.snapshots.push({ epoch, revision });
              }
            });
          }
          if (hold && frame.kind === "command" && frame.input.payload === "g2g4") {
            probe.release = () => {
              const retryId = crypto.randomUUID();
              probe.moveReplies.set(frame.requestId, []);
              probe.moveReplies.set(retryId, []);
              send.call(this, data);
              send.call(this, JSON.stringify({ ...frame, requestId: retryId }));
              probe.release = null;
            };
            return;
          }
        }
      }
      send.call(this, data);
    };
  }, holdMove);
}

export const panel = (page: Page) => page.locator("#room-plugin-panels");
export async function shows(page: Page, text: string) {
  try { await expect(panel(page)).toContainText(text, { timeout: 30_000 }); }
  catch (error) {
    console.warn("Chess transport", await page.evaluate(() => {
      const { game, __VRATA_DEBUG__: debug } = window as any;
      return { connected: debug?.roomStateConnected, running: debug?.plugins?.running,
        replies: game.replies.slice(-12), revisions: game.snapshots.map((s: { revision: number }) => s.revision) };
    }));
    throw error;
  }
}
export const latest = (page: Page) => page.evaluate(() => (window as any).game.snapshots.at(-1));
// A delayed command can also trigger an outcome lookup with its own requestId.
const moveReplies = (page: Page): Promise<string[][]> => page.evaluate(() =>
  [...(window as any).game.moveReplies.values()]);
export async function play(page: Page, move: string) {
  await openMeetingPanel(page, "room");
  await panel(page).getByRole("button", { name: move }).click();
}

export async function runChess(browser: Browser, fixture: RoomPluginOrigin,
  artifact: Awaited<ReturnType<typeof buildClientExample>>, cleanup: Array<() => Promise<unknown>>) {
  const roomId = await createOwnedPluginRoom(fixture);
  cleanup.unshift(() => deleteOwnedPluginRoom(fixture, roomId));
  const join = async (role: "host" | "member" | "guest") => {
    const user = await enterPluginRoom(browser, fixture, roomId, role, `Chess ${role}`, observe);
    cleanup.unshift(() => user.context.close());
    return user;
  };
  const host = await join("host"), a = host.page;
  await uploadThroughUi(a, artifact);
  const entry = a.locator(`.room-plugin-author-entry[data-plugin-id="${artifact.pluginId}"]`);
  for (const role of ["host", "member", "guest"]) await entry.locator(`[data-read-role="${role}"]`).check();
  for (const role of ["host", "member"]) await entry.locator(`[data-command="move"][data-command-role="${role}"]`).check();
  await entry.locator('[data-role="approval"]').check();
  await act(a, entry, "enable", "Behavior enabled");
  await shows(a, "White to move");
  const member = await join("member"), b = member.page;
  await shows(b, "White to move");
  const { epoch } = await latest(a);
  expect(await latest(b)).toEqual({ epoch, revision: 0 });
  await play(a, "g2g5");
  await shows(a, "illegal");
  expect(await latest(a)).toEqual({ epoch, revision: 0 });

  // Opening the other player's panel can outlast the first command key.
  // Finish navigation and scrolling on both pages before either requests a key.
  const players = [a, b];
  const moves = await Promise.all(players.map(async page => {
    await openMeetingPanel(page, "room");
    const move = panel(page).getByRole("button", { name: "g2g4" });
    await move.click({ trial: true });
    return move;
  }));
  await Promise.all(moves.map(move => move.click()));
  await Promise.all(players.map(async page => {
    await expect.poll(() => page.evaluate(() => !!(window as any).game.release)).toBe(true);
  }));
  await Promise.all(players.map(page => page.evaluate(() => (window as any).game.release())));
  for (const page of [a, b]) await shows(page, "2. g4 · Black to move");
  const [first, second] = await Promise.all(players.map(async page => {
    await expect.poll(() => moveReplies(page)).toEqual([[expect.any(String)], [expect.any(String)]]);
    return moveReplies(page);
  }));
  const aWon = first[0][0] === "accepted";
  const [white, black] = aWon ? [a, b] : [b, a];
  expect(aWon ? first : second).toEqual([["accepted"], ["accepted"]]);
  expect(aWon ? second : first).toEqual([["conflict"], ["conflict"]]);
  for (const page of [a, b]) await expect.poll(() => latest(page)).toEqual({ epoch, revision: 1 });
  await play(white, "d8h4");
  await shows(white, "wrongSide");

  const viewer = (await join("guest")).page;
  await shows(viewer, "2. g4 · Black to move");
  expect(await latest(viewer)).toEqual({ epoch, revision: 1 });
  await expect(panel(viewer).locator("button")).toHaveCount(0);
  // Reconnect the player whose access will be revoked. The other clients
  // need their remaining starts for the authority change and process loss.
  const count = await b.evaluate(() => {
    const game = (window as any).game;
    game.socket.close();
    return game.snapshots.length;
  });
  await expect.poll(() => b.evaluate(() => (window as any).game.snapshots.length), { timeout: 30_000 }).toBeGreaterThan(count);
  await shows(b, "2. g4 · Black to move");
  expect(await latest(b)).toEqual({ epoch, revision: 1 });
  await play(black, "d8h4");
  for (const page of [a, b, viewer]) {
    await shows(page, "Qh4# · Black wins");
    // The mover can render the accepted reply before the snapshot broadcast arrives.
    await expect.poll(() => latest(page)).toEqual({ epoch, revision: 2 });
  }

  const base = `/api/rooms/${roomId}`;
  const control = await privateHttp(fixture.origin, `${base}/session-control`, "GET", { "x-vrata-admin-token": fixture.adminToken });
  const removed = await privateHttp(fixture.origin, `${base}/participants/${member.session.participantId}/remove`,
    "POST", bearer(host.session.token), { expectedRevision: control.json<{ authorityRevision: number }>().authorityRevision });
  expect(removed.status).toBe(200);
  await expect.poll(() => b.evaluate(() => (window as any).game.socket.readyState)).toBe(WebSocket.CLOSED);
  const denied = await privateHttp(fixture.origin, pluginPath(roomId, "runtime?schemaVersion=2&publicInputs=1"), "GET", bearer(member.session.token));
  expect(denied.status).toBe(409);
  expect(denied.json<{ reason: string }>().reason).toBe("identity_recovery_required");
  return { a, viewer, base, roomId, host, epoch };
}
