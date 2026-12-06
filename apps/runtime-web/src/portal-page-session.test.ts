import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { beginPortalPageLogin, exchangePortalPageReturn } from "./portal-page-session.js";

test("the portal page return clears the code before exchange and requires the initiating tab's verifier", async () => {
  const values = new Map<string, string>();
  const storage = {
    setItem: (key: string, value: string) => { values.set(key, value); },
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => { values.delete(key); }
  };
  const login = new URL(await beginPortalPageLogin("room", "about", storage), "https://spaces.example.test");
  assert.equal(login.pathname, "/api/v1/rooms/room/page-login");
  const code = `pc1.${"b".repeat(43)}`;
  let cleanUrl: string | URL | null | undefined;
  const tab: Parameters<typeof exchangePortalPageReturn>[2] & object = {
    location: { hash: `#pageCode=${code}&debug=1`, pathname: "/rooms/room/about", search: "?lang=ru" },
    history: { state: { tag: "existing" }, replaceState: (state, _unused, url) => {
      assert.deepEqual(state, { tag: "existing" });
      cleanUrl = url;
    } },
    sessionStorage: storage
  };
  const noRequest: typeof fetch = async () => { assert.fail("a return for a different page or tab must not be exchanged"); };
  assert.equal(exchangePortalPageReturn("other", "about", tab, noRequest), null);
  assert.equal(exchangePortalPageReturn("room", "admin", tab, noRequest), null);
  const response = await exchangePortalPageReturn("room", "about", tab, async (path, init) => {
    assert.equal(cleanUrl, "/rooms/room/about?lang=ru#debug=1");
    assert.equal(path, "/api/v1/rooms/room/page-session");
    const body = JSON.parse(String(init?.body));
    assert.match(body.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(body, { code, verifier: body.verifier, returnTarget: "about" });
    assert.equal(createHash("sha256").update(body.verifier).digest("base64url"), login.searchParams.get("challenge"));
    return new Response(null, { status: 201 });
  });
  assert.equal(response?.status, 201);
  assert.equal(values.size, 0);
  assert.equal(exchangePortalPageReturn("room", "about", tab, noRequest), null);
});
