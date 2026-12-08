const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { setTimeout: delay } = require("node:timers/promises");

const key = "CRM_OPERATIONAL_LOG_ALLOWED_USER_IDS";
const scope = "INSTANCE";
const api = "/infotec/admin/api";

function orderedIds(ids) {
  if (!Array.isArray(ids) || !ids.every(id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647))
    throw new Error("A fonte retornou identificadores inválidos.");
  return [...new Set(ids)].sort((first, second) => first - second);
}

async function main() {
  const [tenant, mode, ...rest] = process.argv.slice(2);
  if (!tenant || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(tenant) || (mode && mode !== "--apply") || rest.length)
    throw new Error("Informe um tenant de homologação e use --apply para aplicar a alteração.");

  const homologOrigin = "https://homolog.infotecrs.inf.br";
  const origin = new URL(process.env.G27_HOMOLOG_ADMIN_ORIGIN || homologOrigin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if ((origin.origin !== homologOrigin && !(loopback && ["http:", "https:"].includes(origin.protocol))) ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash)
    throw new Error("Use a origem oficial do painel Admin de homologação ou loopback.");

  async function request(path, options = {}) {
    let response;
    try {
      response = await fetch(origin.origin + api + path, {
        ...options, redirect: "error", signal: AbortSignal.timeout(10000),
      });
    } catch {
      throw new Error("O painel Admin está indisponível.");
    }
    if (!response.ok) throw new Error(`O painel Admin retornou HTTP ${response.status}.`);
    const data = response.status === 204 ? null : await response.json();
    return { data, response };
  }

  const { data: health } = await request("/health");
  if (health?.service !== "admin" || health.environment !== "homolog")
    throw new Error("A origem precisa servir o painel Admin dedicado à homologação.");
  if (process.stdin.isTTY) throw new Error("Envie o token do CRM de homologação pela entrada padrão.");
  const token = readFileSync(0, "utf8").trim();
  if (!/^[\w.~-]{1,15990}$/.test(token)) throw new Error("Token do CRM de homologação inválido.");
  const { data: session, response } = await request("/session", {
    method: "POST", headers: { origin: origin.origin, authorization: `Bearer ${token}` },
  });
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  const headers = {
    origin: origin.origin, cookie, "x-csrf-token": session?.csrfToken, "content-type": "application/json",
  };
  if (!/^(?:__Host-inpulse-admin|inpulse-admin-local)=[A-Za-z0-9_-]{43}$/.test(cookie || "") ||
      typeof session?.csrfToken !== "string" || !session.csrfToken ||
      session.actor?.instance !== "infotec" || session.actor.role !== "ADMIN" ||
      !Array.isArray(session.environments) || !session.environments.includes("homolog"))
    throw new Error("O painel Admin retornou uma sessão inválida.");

  const path = `/environments/homolog/tenants/${encodeURIComponent(tenant)}/settings/operational-log`;
  async function settings() {
    const { data } = await request(`${path}?scope=${scope}`, { headers });
    const field = data?.catalog?.find(item => item.key === key);
    if (data?.tenant !== tenant || data.source !== "operational-log" || typeof data.revision !== "string" ||
        data.application?.state !== "applied" || data.application.message ||
        field?.type !== "multi-select" || field.readOnly || !Array.isArray(field.options))
      throw new Error("A configuração G27 e a lista de supervisores precisam estar disponíveis neste tenant.");
    const eligible = orderedIds(field.options.map(option => option.value));
    const selected = orderedIds(data.values?.[key]);
    return { eligible, selected, revision: data.revision };
  }
  const print = output => process.stdout.write(JSON.stringify({ environment: "homolog", tenant, ...output }) + "\n");

  try {
    const { eligible, selected, revision } = await settings();
    const selectedSet = new Set(selected);
    const eligibleSet = new Set(eligible);
    const summary = {
      supervisoresElegiveis: eligible.length,
      acessosAtuais: selected.length,
      novosAcessos: eligible.filter(id => !selectedSet.has(id)).length,
      selecoesIndisponiveis: selected.filter(id => !eligibleSet.has(id)).length,
    };
    print({ estado: mode ? "plano" : "simulacao", ...summary });
    if (!mode || summary.novosAcessos === 0) return;

    const value = orderedIds([...selected, ...eligible]);
    const operationId = randomUUID();
    print({ estado: "enviando", operationId });
    try {
      await request(path, {
        method: "PATCH", headers,
        body: JSON.stringify({ operationId, revision, target: { scope }, changes: [{ key, action: "set", value }] }),
      });
      const until = Date.now() + 45000;
      while (Date.now() < until) {
        const { data: operation } = await request(`/operations/${operationId}`, { headers });
        if (operation?.state === "NOT_COMMITTED") throw new Error("O painel recusou a atualização.");
        if (operation?.state === "COMMITTED" && operation.operationId === operationId) {
          const stored = await settings();
          const saved = new Set(stored.selected);
          if (![...value, ...stored.eligible].every(id => saved.has(id)))
            throw new Error("A lista lida após a gravação divergiu do plano.");
          print({ estado: "confirmado", operationId, acessosAtuais: saved.size });
          return;
        }
        await delay(750);
      }
      throw new Error("A gravação ainda aguarda confirmação.");
    } catch (error) {
      throw new Error(`${error.message} Consulte a operação ${operationId} no painel Admin antes de repetir.`);
    }
  } finally {
    await request("/session", { method: "DELETE", headers }).catch(() => {});
  }
}

main().catch(error => {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
});
