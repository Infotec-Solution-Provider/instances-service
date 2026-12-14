const assert = require("node:assert/strict");
const { createHmac, randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { test } = require("node:test");
const express = require("express");
const { createOdimAdministrationActionsRouter } = require("../dist/controllers/odim-administration-actions.controller");

test("Odim administration transactions reject proxy callers and invalid signatures before touching a tenant", async () => {
  const key = randomBytes(32).toString("hex");
  const instant = Date.now();
  let dispatched = 0;
  const router = createOdimAdministrationActionsRouter(() => ({
    transaction(tenant, operation, tables) {
      assert.equal(tenant, "odim");
      assert.equal(operation, "crm.administration.actions");
      assert.ok(tables.includes("parametros"));
      dispatched++;
      return Promise.resolve({ executionAvailable: true });
    },
  }), () => key, () => instant);
  const app = express().use(router);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const route = "/api/instances/odim/administration-actions";
    const input = { operation: "crm.administration.actions", actorId: 1, kind: "release", action: "preview", customerIds: [2] };
    const sign = (body, nonce = randomUUID(), timestamp = String(instant)) => ({
      "content-type": "application/json",
      "x-tenant-nonce": nonce,
      "x-tenant-timestamp": timestamp,
      "x-tenant-signature": createHmac("sha256", key).update(`${timestamp}\n${nonce}\n${route}\n${body}`).digest("hex"),
    });
    const body = JSON.stringify(input);
    const post = (options = {}) => fetch(origin + route, { method: "POST", body, headers: sign(body), ...options });
    assert.equal((await post({ headers: { ...sign(body), "x-forwarded-for": "127.0.0.1" } })).status, 403);
    assert.equal((await post({ headers: { "content-type": "application/json" } })).status, 401);
    assert.equal((await post({ headers: sign(body, randomUUID(), String(instant - 60_001)) })).status, 401);
    assert.equal((await post({ body: JSON.stringify({ ...input, actorId: 3 }), headers: sign(body) })).status, 401);
    const badBody = JSON.stringify({ ...input, untrustedSql: "SELECT 1" });
    assert.equal((await post({ body: badBody, headers: sign(badBody) })).status, 400);
    assert.equal(dispatched, 0);
    const headers = sign(body);
    const response = await post({ headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), { data: { executionAvailable: true } });
    assert.equal((await post({ headers })).status, 409);
    assert.equal(dispatched, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
