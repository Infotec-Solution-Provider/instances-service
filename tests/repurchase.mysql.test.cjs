const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const mysql = require("mysql2/promise");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { dueDate, guardRepurchase, guardBatch, parseRepurchase } = require("../dist/tenant-database/repurchase");
const { runRepurchase, repurchaseTables, repurchaseOperation } = require("../dist/tenant-database/repurchase-requests");

test("civil dates include the last day and ignore incomplete customer records", () => {
  assert.equal(dueDate("2026-03-01",30,"2026-03-05"),"2026-03-31");
  assert.equal(dueDate("2024-02-28",1,"2024-03-01"),"2024-02-29");
  for(const [last,days] of [["2023-02-29",30],["0000-00-00",1],["2027-10-31",1],["2026-12-01",0],["2026-11-20",-5]])
    assert.equal(dueDate(last,days,"2026-12-22"),null);
  for(const invalid of [{confirmed:false},{confirmed:true,admin:true},{confirmed:true,reason:"x".repeat(501)},true])
    assert.throws(()=>parseRepurchase(invalid),{code:"TENANT_REPURCHASE_INVALID"});
  assert.deepEqual(parseRepurchase({confirmed:true, reason:"  "} ),{confirmed:true});
});

const schema = `
CREATE TABLE parametros(CODIGO INT PRIMARY KEY,BLOQUEAR_AGENDAMENTO_FORA_PERIODO_RECOMPRA CHAR(1)) ENGINE=InnoDB;
INSERT INTO parametros VALUES(1,'S');
CREATE TABLE operadores(CODIGO INT PRIMARY KEY,NOME VARCHAR(60),ATIVO CHAR(3),NIVEL VARCHAR(8),SETOR INT) ENGINE=InnoDB;
INSERT INTO operadores VALUES (1,'Admin','SIM','ADMIN',1),(2,'Operador','SIM','ATIVO',1),(3,'Outro','SIM','ATIVO',1),(4,'Admin 2','SIM','ADMIN',1);
CREATE TABLE clientes(CODIGO INT PRIMARY KEY,RAZAO VARCHAR(60),ATIVO CHAR(3),SETOR INT,DATA_ULT_COMPRA DATE,PERIODO_RECOMPRA INT) ENGINE=InnoDB;
INSERT INTO clientes VALUES(10,'Cliente','SIM',1,CURDATE()-INTERVAL 1 DAY,1),(11,'Novo','SIM',1,NULL,1);
CREATE TABLE compras(CLIENTE INT, DATA DATE, SITUACAO CHAR(1), INDEX por_cliente(CLIENTE)) ENGINE=InnoDB;
INSERT INTO compras VALUES(10,CURDATE(),NULL),(10,CURDATE(),'A'),(10,CURDATE()-INTERVAL 60 DAY,'C'),
  (10,'1969-12-31','A'),(11,CURDATE(),NULL),(11,CURDATE()-INTERVAL 5 DAY,'A');
CREATE TABLE campanhas(CODIGO INT PRIMARY KEY, PAUSADA CHAR(3), PAUSAR_AG_PUBLICA CHAR(3)) ENGINE=InnoDB;
INSERT INTO campanhas VALUES(1,'NAO','NAO');
CREATE TABLE campanhas_clientes(CODIGO INT AUTO_INCREMENT PRIMARY KEY,CLIENTE INT,CAMPANHA INT,OPERADOR INT,
  CONCLUIDO CHAR(3),DT_AGENDAMENTO DATETIME,DT_RESULTADO DATETIME,RESULTADO INT,ORDEM INT,OPERADOR_LIGACAO INT,
  DATA_HORA_LIG DATETIME,TELEFONE_LIGADO VARCHAR(25),DATA_HORA_FIM DATETIME,AGENDA INT,FIDELIZA CHAR(1),MANUAL CHAR(1),
  FONE1 VARCHAR(15),FONE2 VARCHAR(15),FONE3 VARCHAR(15),DESC_FONE1 VARCHAR(30),DESC_FONE2 VARCHAR(30),DESC_FONE3 VARCHAR(30)) ENGINE=InnoDB;
INSERT INTO campanhas_clientes(CODIGO,CLIENTE,CAMPANHA,OPERADOR,CONCLUIDO,DT_AGENDAMENTO) VALUES (7,10,1,2,'NAO',CURDATE());
`;
const migration=readFileSync(join(__dirname,"../docs/sql/20261222-crm-repurchase.sql"),"utf8");
for(const port of require("./isolated-mysql-ports.cjs")("REPURCHASE_MYSQL_PORTS",[14355,14380])) {
  test("repurchase policy, operator, supervisor and concurrent review on MySQL "+port,
    {skip:process.env.RUN_REPURCHASE_MYSQL!=="1"},async t=>{
    const database="repurchase_test_"+randomUUID().replace(/-/g,"");
    const config={host:"127.0.0.1",port,user:"root",password:""};
    const admin=await mysql.createConnection({...config,multipleStatements:true});
    const db=new TenantDatabase(async tenant=>({...config,tenant,database}));
    const previous=process.env.ADMIN_ENVIRONMENT;
    process.env.ADMIN_ENVIRONMENT="homolog";
    const execute=fn=>db.transaction("infotec",repurchaseOperation,repurchaseTables,fn);
    const api=(action,actorId=1,extra={})=>execute(tx=>runRepurchase(tx,{action,actorId,...extra}));
    const mode=value=>api("settings",1,{mode:value});
    try {
      await admin.query("CREATE DATABASE "+database+"; USE "+database+";"+schema);
      assert.equal((await api("summary")).enabled,false);
      await admin.query(migration);
      const [[{today,next}]]=await admin.query("SELECT CAST(CURDATE() AS CHAR) today,CAST(CURDATE()+INTERVAL 2 DAY AS CHAR) next");
      const scheduledAt=next+"T10:00:00";
      const target={actorId:2,customerId:10,operatorId:2,campaignId:1,scheduleId:7,scheduledAt,source:"EDIT"};
      const guard=extra=>execute(tx=>guardRepurchase(tx,{...target,operationId:randomUUID(),...extra}));
      const repurchase={confirmed:true,reason:"Cliente pediu"};
      assert.equal((await api("summary")).mode,"BLOCK");
      assert.equal((await guard({scheduledAt:today+"T23:59:59"})).pending,false);
      assert.equal((await guard({customerId:11})).pending,false);
      await assert.rejects(guard({actorId:1,repurchase}),{code:"TENANT_REPURCHASE_BLOCKED"});
      const blocked=await execute(tx=>guardBatch(tx,"BATCH",1,scheduledAt,[target,{...target,customerId:11}],false));
      assert.deepEqual([...blocked],[[10,{dueDate:today,daysOverdue:2,basis:"registration",blocked:true}]]);
      // With two distinct purchase days, a later historical forecast overrides the expired registration.
      await admin.query("INSERT INTO compras VALUES(10,CURDATE()-INTERVAL 4 DAY,'A')");
      assert.equal((await guard({})).pending,false);
      await admin.query("DELETE FROM compras WHERE CLIENTE=10 AND DATA=CURDATE()-INTERVAL 4 DAY");
      await assert.rejects(api("settings",2,{mode:"ALLOW"}),{code:"TENANT_REPURCHASE_FORBIDDEN"});
      await mode("REQUEST");
      await admin.query(migration);
      await assert.rejects(guard({}),{code:"TENANT_REPURCHASE_REQUEST"});
      await assert.rejects(guard({actorId:1}),{code:"TENANT_REPURCHASE_CONFIRM"});
      assert.equal((await guard({actorId:1,repurchase})).pending,false);
      const {requestId:id}=await guard({repurchase});
      await assert.rejects(guard({repurchase}),{code:"TENANT_REPURCHASE_PENDING"});
      assert.equal((await api("summary")).pendingCount,1);
      assert.equal((await api("list",3)).total,0);
      assert.equal((await api("list",2)).items[0].reason,"Cliente pediu");
      const decide=(decision,requestId=id,actor=1)=>api("decision",actor,{id:requestId,decision});
      await assert.rejects(decide("APPROVED",id,2),{code:"TENANT_REPURCHASE_FORBIDDEN"});
      const both=await Promise.allSettled([decide("APPROVED"),decide("APPROVED",id,4)]);
      assert.equal(both.filter(r=>r.status==="fulfilled").length,1,JSON.stringify(both));
      assert.equal((await api("summary",2)).latestDecision.status,"APPROVED");
      assert.equal((await api("summary")).pendingCount,0);
      const at=async()=> (await admin.query("SELECT CAST(DT_AGENDAMENTO AS CHAR) d FROM campanhas_clientes WHERE CODIGO=7"))[0][0].d;
      assert.equal(await at(),scheduledAt.replace("T"," "));
      const changed=await guard({repurchase,scheduledAt:next+"T11:00:00"});
      await admin.query("UPDATE campanhas_clientes SET ORDEM=5 WHERE CODIGO=7");
      await assert.rejects(decide("APPROVED",changed.requestId),{code:"TENANT_REPURCHASE_CONFLICT"});
      await decide("REJECTED",changed.requestId);
      assert.equal(await at(),scheduledAt.replace("T"," "));
      const expired=await guard({repurchase,scheduledAt:next+"T12:00:00"});
      await admin.query("UPDATE crm_repurchase_requests SET scheduled_at=NOW()-INTERVAL 1 MINUTE WHERE id=?",[expired.requestId]);
      assert.equal((await api("list",1,{status:"EXPIRED"})).total,1);
      await assert.rejects(decide("APPROVED",expired.requestId),{code:"TENANT_REPURCHASE_EXPIRED"});
      await admin.query("UPDATE campanhas_clientes SET CONCLUIDO='SIM' WHERE CODIGO=7");
      const shared=await guard({source:"PHONE",operatorId:0,repurchase});
      await admin.query("UPDATE campanhas SET PAUSAR_AG_PUBLICA='S' WHERE CODIGO=1");
      await assert.rejects(decide("APPROVED",shared.requestId),{code:"TENANT_REPURCHASE_CONFLICT"});
      await decide("REJECTED",shared.requestId);
      const phone=await guard({source:"PHONE",repurchase,payload:{FONE1:"1111111111",AGENDA:1}});
      await admin.query("INSERT INTO campanhas_clientes(CODIGO,CLIENTE,CONCLUIDO) VALUES(3,10,NULL)");
      await assert.rejects(decide("APPROVED",phone.requestId),{code:"TENANT_REPURCHASE_CONFLICT"});
      await admin.query("UPDATE campanhas_clientes SET CONCLUIDO='SIM' WHERE CODIGO=3");
      await decide("APPROVED",phone.requestId);
      assert.equal((await admin.query("SELECT COUNT(*) n FROM campanhas_clientes WHERE CONCLUIDO='NAO' AND FONE1='1111111111'"))[0][0].n,1);
      const chat={target:{customerId:10,operatorId:2,scheduleId:8,scheduledAt:next+"T13:00:00",expectedScheduledAt:scheduledAt,expectedOperatorId:2,expectedCompleted:false},chatId:5,automatic:true,repurchase};
      assert.equal((await api("chatPreview",2,chat)).pending,true);
      assert.equal((await api("summary")).pendingCount,0);
      const written=await api("chatWrite",2,chat);
      await decide("APPROVED",written.requestId);
      assert.equal((await admin.query("SELECT HOUR(DT_AGENDAMENTO) h FROM campanhas_clientes WHERE CODIGO=8"))[0][0].h,13);
      await mode("ALLOW");
      assert.deepEqual(await guard({}),{pending:false});
      assert.equal((await execute(tx=>guardBatch(tx,"BATCH",1,scheduledAt,[target],false))).size,0);
    } finally {
      if(previous===undefined)delete process.env.ADMIN_ENVIRONMENT;else process.env.ADMIN_ENVIRONMENT=previous;
      await db.close();
      await admin.query("DROP DATABASE IF EXISTS "+database);
      await admin.end();
    }
  });
}
