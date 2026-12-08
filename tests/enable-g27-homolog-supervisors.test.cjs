const { createServer } = require("node:http");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { join } = require("node:path");
const assert = require("node:assert/strict");
const { test } = require("node:test");

const key = "CRM_OPERATIONAL_LOG_ALLOWED_USER_IDS";
const script = join(__dirname, "../scripts/enable-g27-homolog-supervisors.cjs");
const api = "/infotec/admin/api";
const setting = api + "/environments/homolog/tenants/fixture/settings/operational-log";
const cookie = "inpulse-admin-local=" + "A".repeat(43);

async function exercise({ environment = "homolog", apply = false, unavailable = false, origin } = {}) {
  const calls = [];
  let selected = [51, 7];
  let mutation;
  const server = createServer(async (req, res) => {
    const route = req.url;
    calls.push([req.method, route]);
    const body = [];
    for await (const chunk of req) body.push(chunk);
    const json = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (route === api + "/health") return json({ service: "admin", environment });
    if (route === api + "/session" && req.method === "POST") {
      if (req.headers.authorization !== "Bearer token-teste") return json({}, 401);
      res.setHeader("set-cookie", cookie + "; Path=/; HttpOnly");
      return json({ csrfToken: "csrf-fixture", actor: { instance: "infotec", role: "ADMIN" }, environments: ["homolog"] });
    }
    if (req.headers.cookie !== cookie || req.headers["x-csrf-token"] !== "csrf-fixture") return json({}, 403);
    if (route === api + "/session" && req.method === "DELETE") {
      res.writeHead(204);
      return res.end();
    }
    if (route === setting + "?scope=INSTANCE" && req.method === "GET") return json({
      tenant: "fixture", source: "operational-log", revision: mutation ? "updated" : "initial",
      values: { [key]: selected },
      catalog: [{ key, type: "multi-select", options: unavailable ? [] : [9, 7].map(value => ({ value })) }],
      application: { state: "applied", ...(unavailable ? { message: "CRM indisponível." } : {}) },
    });
    if (route === setting && req.method === "PATCH") {
      mutation = JSON.parse(Buffer.concat(body).toString("utf8"));
      selected = mutation.changes[0].value;
      return json({ operationId: mutation.operationId, state: "ACCEPTED" }, 202);
    }
    if (route === api + "/operations/" + mutation?.operationId)
      return json({ operationId: mutation.operationId, state: "COMMITTED" });
    return json({}, 404);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const env = { ...process.env, G27_HOMOLOG_ADMIN_ORIGIN: origin ?? "http://127.0.0.1:" + server.address().port };
    const child = spawn(process.execPath, [script, "fixture", ...(apply ? ["--apply"] : [])], { env });
    let output = "", stderr = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdin.end("token-teste");
    const [code] = await once(child, "close");
    return { code, calls, mutation, stderr, events: output.trim().split("\n").filter(Boolean).map(JSON.parse) };
  } finally {
    server.close();
    await once(server, "close");
  }
}

test("simulação lista alterações sem gravar o parâmetro e encerra a sessão", async () => {
  const result = await exercise();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.mutation, undefined);
  assert.equal(result.events[0].estado, "simulacao");
  assert.equal(result.events[0].novosAcessos, 1);
  assert.equal(result.events[0].selecoesIndisponiveis, 1);
  assert.deepEqual(result.calls.at(-1), ["DELETE", api + "/session"]);
});

test("aplicação preserva seleções, confirma o recibo e relê o parâmetro", async () => {
  const result = await exercise({ apply: true });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.mutation.changes, [{ key, action: "set", value: [7, 9, 51] }]);
  assert.equal(result.mutation.revision, "initial");
  assert.equal(result.events.at(-1).operationId, result.mutation.operationId);
  assert.equal(result.events.at(-1).estado, "confirmado");
  assert.equal(result.calls.filter(([method, route]) => method === "GET" && route.includes("/settings/")).length, 2);
});

test("a automação recusa o painel de produção e falha sem gravar quando o CRM está indisponível", async () => {
  const unknown = await exercise({ origin: "https://example.invalid", apply: true });
  assert.match(unknown.stderr, /origem oficial/);
  assert.deepEqual(unknown.calls, []);
  const production = await exercise({ environment: "production", apply: true });
  assert.equal(production.code, 1);
  assert.deepEqual(production.calls, [["GET", api + "/health"]]);
  const unavailable = await exercise({ unavailable: true, apply: true });
  assert.equal(unavailable.code, 1);
  assert.equal(unavailable.mutation, undefined);
  assert.deepEqual(unavailable.calls.at(-1), ["DELETE", api + "/session"]);
});
