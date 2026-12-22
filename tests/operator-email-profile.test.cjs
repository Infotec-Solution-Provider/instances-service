const assert = require("node:assert/strict");
const test = require("node:test");
const { operatorEmailProfileTables, parseOperatorEmailProfileCommand, writeOperatorEmailProfile } = require("../dist/tenant-database/operator-email-profile");

const input = {
  operation: "crm.user.emailProfile", actorId: 1, operatorId: 2,
  changes: { signature: "Equipe Suporte", typeIds: [9, 6] },
  expected: { signature: null, typeIds: [5, 6] },
};

function fixture({ allowed = true, currentType = 5 } = {}) {
  const writes = [];
  const tx = { tenant: "fixture", execute: async (sql, args = []) => {
    let result;
    if (sql.includes("information_schema.TRIGGERS")) result = [];
    else if (sql.startsWith("SELECT CODIGO,ATIVO")) result = [
      { CODIGO: 1, ATIVO: "SIM", NIVEL: allowed ? "ADMIN" : "ATIVO" }, { CODIGO: 2, ATIVO: "NAO", NIVEL: "ATIVO" },
    ];
    else if (sql.includes("CHARACTER_MAXIMUM_LENGTH")) result = [{ length: 255, nullable: "YES" }];
    else if (sql.includes("ASSINATURA_EMAIL AS signature")) result = [{ signature: null }];
    else if (sql.includes("TABLE_NAME AS tableName")) result = [
      { tableName: "config_mail", name: "CODIGO", extra: "auto_increment" },
      ...["CODIGO", "CODIGOCONFIGEMAIL", "CODIGOOPERADORES"].map(name => ({ tableName: "config_mail_operador", name, extra: name === "CODIGO" ? "auto_increment" : "" })),
    ];
    else if (sql.includes("CODIGOCONFIGEMAIL AS id")) result = [{ id: currentType }, { id: 6 }];
    else if (sql.includes("SELECT CODIGO AS id FROM config_mail")) result = args.map(id => ({ id }));
    else if (/^(INSERT|DELETE|UPDATE) /.test(sql)) {
      writes.push({ sql, args });
      result = { affectedRows: 1 };
    } else assert.fail(`Unexpected query: ${sql}`);
    return result;
  } };
  return { tx, writes };
}

test("writes only changed links and the requested operator signature", async () => {
  const command = parseOperatorEmailProfileCommand(input);
  assert.deepEqual(operatorEmailProfileTables(command), ["operadores", "config_mail", "config_mail_operador"]);
  const { tx, writes } = fixture();
  const result = await writeOperatorEmailProfile(tx, command);
  assert.deepEqual(result, { signature: "Equipe Suporte", typeIds: [6, 9] });
  assert.deepEqual(writes.map(({ args }) => args), [[2, 9], [2, 5], ["Equipe Suporte", 2]]);
});

test("rejects mismatched scope, stale linkage and a demoted actor without writing", async () => {
  assert.throws(() => parseOperatorEmailProfileCommand({ ...input, changes: { ...input.changes, ownerId: 4 } }), /INVALID/);
  assert.throws(() => parseOperatorEmailProfileCommand({ ...input, expected: { typeIds: [5, 6] } }), /INVALID/);
  const command = parseOperatorEmailProfileCommand(input);
  const stale = fixture({ currentType: 4 });
  await assert.rejects(writeOperatorEmailProfile(stale.tx, command), /CHANGED/);
  assert.deepEqual(stale.writes, []);
  const demoted = fixture({ allowed: false });
  await assert.rejects(writeOperatorEmailProfile(demoted.tx, command), /FORBIDDEN/);
  assert.deepEqual(demoted.writes, []);
});
