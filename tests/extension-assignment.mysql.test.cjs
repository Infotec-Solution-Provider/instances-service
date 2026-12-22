const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { assignExtension, parseExtensionAssignment } = require("../dist/telephony-runtime/extension-assignment");

for (const port of [13555, 13480]) test(`extension writes serialize on MySQL ${port}`, {
  skip: process.env.RUN_EXTENSION_ASSIGNMENT_MYSQL !== "1",
}, async () => {
  const name = `extension_fixture_${randomUUID().replaceAll("-", "")}`;
  const db = await mysql.createConnection({ host: "127.0.0.1", port, user: "root", multipleStatements: true });
  const tenant = new TenantDatabase(async instance => ({
    tenant: instance, host: "127.0.0.1", port, user: "root", password: "", database: name,
  }));
  const apply = command => assignExtension(tenant, "fixture", parseExtensionAssignment({ operation: "telephony.extension.assign", ...command }));
  try {
    await db.query(`CREATE DATABASE \`${name}\`; USE \`${name}\`;
      CREATE TABLE parametros(CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
      CREATE TABLE operadores(CODIGO INT PRIMARY KEY, HORARIO INT NULL DEFAULT NULL, ASTERISK_RAMAL VARCHAR(32), NOME VARCHAR(80), ATIVO VARCHAR(3)) ENGINE=InnoDB;
      CREATE TABLE operadores_config_sip(COD_CONFIG_SIP INT PRIMARY KEY, COD_OPERADOR INT, RAMAL_SIP VARCHAR(32), LOGIN_SIP VARCHAR(32), SENHA_SIP VARCHAR(32), KEY(COD_OPERADOR)) ENGINE=InnoDB;
      CREATE TABLE horarios(CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
      INSERT INTO parametros VALUES(1);
      INSERT INTO horarios VALUES(1),(2);
      INSERT INTO operadores VALUES(1,1,NULL,'Ana','NAO'),(2,1,NULL,'Beto','SIM'),(3,2,NULL,'Caio','SIM');`);
    const results = await Promise.all([
      apply({ kind: "operator", operatorId: 1, changes: { ASTERISK_RAMAL: "02710" } }),
      apply({ kind: "sip", operatorId: 2, changes: { RAMAL_SIP: "02710" } }),
    ]);
    assert.equal(results.filter(result => result.conflict).length, 1);
    const winner = results[0].conflict ? 2 : 1;
    const other = winner === 1 ? 2 : 1;
    assert.equal(results.find(result => result.conflict).conflict.operatorId, winner);
    assert.ok(!(await apply({ kind: "sip", operatorId: other, changes: { RAMAL_SIP: "2710" } })).conflict);
    assert.ok(!(await apply({ kind: "sip", operatorId: 3, changes: { RAMAL_SIP: "02710" } })).conflict);
    const saved = await apply({ kind: "sip", operatorId: 3, changes: { SENHA_SIP: "fixture-only" } });
    assert.equal(Object.hasOwn(saved, "SENHA_SIP"), false);
    await apply({ kind: "sip", operatorId: 3, changes: { LOGIN_SIP: "updated-login" } });
    const [[sip]] = await db.query("SELECT RAMAL_SIP,LOGIN_SIP,SENHA_SIP FROM operadores_config_sip WHERE COD_OPERADOR=3");
    assert.deepEqual(sip, { RAMAL_SIP: "02710", LOGIN_SIP: "updated-login", SENHA_SIP: "fixture-only" });
    assert.equal((await apply({ kind: "shift", operatorId: 3, changes: { HORARIO: 1 }, expected: { HORARIO: 2 } })).conflict.operatorId, winner);
    const [[unchanged]] = await db.query("SELECT HORARIO FROM operadores WHERE CODIGO=3");
    assert.equal(unchanged.HORARIO, 2);
    const create = { kind: "create", changes: { NOME: "Dani", ASTERISK_RAMAL: "042" } };
    assert.equal((await apply(create)).CODIGO, 4);
    assert.deepEqual((await apply(create)).conflict, { operatorId: 4, name: "Dani" });
  } finally {
    await tenant.close();
    await db.query(`DROP DATABASE \`${name}\``);
    await db.end();
  }
});
