import {TenantDatabaseError} from "../tenant-database/error";
export type Value=string|number|boolean|null;
export type Row=Record<string,unknown>;
export interface CrmOperation {operation:"crm.registration";instance:"odim";actorId:number;actorRole?:"ADMIN";action:"batch"|"single"|"receipt"|"preflight";operationId:string;requestHash?:string;kind:string;entity:"customer"|"contact"|"brand";customerId:number;id:number;input:Row}
export interface Statement {sql:string;params:Value[];expectAffectedRows:number}
export interface CustomerBatch {operation:"crm.customer.write";customerId:number;syncPhones:boolean;deferredPhones?:Record<string,Value>;tables:string[];statements:Statement[]}
export const phoneColumns=["AREA1","FONE1","DESC_FONE1","OBS_FONE1","AREA2","FONE2","DESC_FONE2","OBS_FONE2","AREA3","FONE3","DESC_FONE3","OBS_FONE3","AREAFAX","FAX","DESCFAX","OBS_FAX"];
export const contactColumns=["NOME","TRATAMENTO","CARGO","EMAIL","AREA_DIRETO","AREA_CEL","AREA_RESI","FONE_DIRETO","CELULAR","FONE_RESIDENCIAL","ANIVERSARIO","TIME_FUTEBOL","SEXO","FILHOS"];
export const customerTables=["clientes","parametros","motivo_desativacao_cliente","operadores","grupos","origens_sgr","midias","unidades","segmentos","campanhas","uf","fones_campanha_cli"];
export const invalid=():never=>{throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");};
export const canonical=(v:unknown):string=>v&&typeof v==="object"?Array.isArray(v)?`[${v.map(canonical).join(",")}]`:`{${Object.keys(v).sort().map(k=>JSON.stringify(k)+":"+canonical((v as Row)[k])).join(",")}}`:JSON.stringify(v);
export function object(v:unknown,keys?:string[]):Row{if(!v||typeof v!=="object"||Array.isArray(v)||(keys&&Object.keys(v).some(k=>!keys.includes(k))))return invalid();return v as Row;}
export function id(v:unknown,zero=false):number{if(typeof v!=="number"||!Number.isSafeInteger(v)||v<(zero?0:1)||v>2147483647)return invalid();return v;}
export function values(v:unknown,keys:string[]):Record<string,Value>{const out=object(v);if(Object.keys(out).length>100||Object.keys(out).some(k=>!keys.includes(k))||Object.values(out).some(x=>x!==null&&typeof x!=="boolean"&&!(typeof x==="string"&&Buffer.byteLength(x)<=65536)&&!(typeof x==="number"&&Number.isFinite(x))))return invalid();return out as Record<string,Value>;}
export function parseOperation(raw: unknown): CrmOperation {
  const value = object(raw, ["operation","instance","actorId","actorRole","action","operationId","requestHash","kind","entity","customerId","id","input"]);
  const {action, actorId, actorRole, customerId, entity, input, instance, kind, operation, operationId, requestHash} = value;
  if (operation !== "crm.registration" || instance !== "odim" ||
      !["batch","single","receipt","preflight"].includes(String(action)) ||
      (actorRole !== undefined && actorRole !== "ADMIN") ||
      typeof operationId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId) ||
      !["customer","contact","brand"].includes(String(entity)) ||
      typeof kind !== "string" || !/^(?:customer|contact|brand)\.(?:create|patch|remove|receipt)$/.test(kind) ||
      (requestHash !== undefined && (typeof requestHash !== "string" || !/^[a-f0-9]{64}$/.test(requestHash))) ||
      (action !== "receipt" && !requestHash)) return invalid();
  id(actorId);
  id(customerId, true);
  id(value["id"], true);
  object(input);
  return value as unknown as CrmOperation;
}
export function mayRunRegistration(op: CrmOperation, pilotId: number): boolean {
  id(op.actorId);
  if (op.actorId === pilotId) return true;
  if (op.entity === "contact") {
    return op.actorRole === "ADMIN" && op.kind === "contact.patch" && op.customerId > 0 && op.id > 0 &&
      (op.action === "single" || op.action === "receipt");
  }
  if (op.entity !== "customer") return false;
  if (op.actorRole === "ADMIN" && op.kind === "customer.patch" && op.customerId > 0 && op.id === op.customerId) {
    return op.action === "batch" || op.action === "receipt";
  }
  if (op.customerId !== 0 || op.id !== 0) return false;
  return op.action === "batch" ? op.kind === "customer.create" :
    op.action === "receipt" && ["customer.create", "customer.receipt"].includes(op.kind);
}
export function isSupervisorPatchKind(kind: unknown): boolean {
  return kind === "customer.patch" || kind === "contact.patch";
}
export function parseCustomerBatch(raw:unknown):CustomerBatch {
 const b=object(raw,["operation","customerId","syncPhones","deferredPhones","tables","statements"]),customerId=id(b['customerId'],true);
 if(b['operation']!=='crm.customer.write'||!Array.isArray(b['tables'])||!['clientes','parametros'].every(t=>(b['tables'] as unknown[]).includes(t))||b['tables'].some(t=>typeof t!=='string'||!customerTables.includes(t))||!Array.isArray(b['statements'])||b['statements'].length<1||b['statements'].length>2||(b['syncPhones']!==undefined&&b['syncPhones']!==true)||b['tables'].includes('fones_campanha_cli')!==(b['syncPhones']===true))return invalid();
 const statements=b['statements'].map((raw,index)=>{const s=object(raw,['sql','params','expectAffectedRows']),sql=s['sql'],params=s['params'];if(typeof sql!=='string'||Buffer.byteLength(sql)>65536||/\b(?:SALDO_DISPONIVEL|SALDO_LIMITE|POTENCIAL|DATA_ULT_COMPRA|VENCIMENTO_LIMITE_CREDITO|BLOCK_COMPRAS)\b/i.test(sql)||/;|--|\/\*|#/.test(sql)||!(index===0?customerId===0?/^INSERT INTO `?clientes`?\s*\(/i:/^UPDATE `?clientes`?\s/i:/^INSERT INTO `?motivo_desativacao_cliente`?\s*\(/i).test(sql)||!Array.isArray(params)||params.length>200||params.some(x=>x!==null&&typeof x!=='string'&&typeof x!=='boolean'&&!(typeof x==='number'&&Number.isFinite(x)))||(index===0?s['expectAffectedRows']!==1:![0,1].includes(Number(s['expectAffectedRows']))))return invalid();if(index===1&&!(b['tables'] as unknown[]).includes('motivo_desativacao_cliente'))return invalid();return{sql,params:params as Value[],expectAffectedRows:Number(s['expectAffectedRows'])};});
 if(!b['syncPhones']&&(customerId===0||/\b(?:AREA[123]|AREAFAX|FONE[123]|FAX|DESC_FONE[123]|DESCFAX|OBS_FONE[123]|OBS_FAX)`?\s*=/i.test(statements[0]!.sql)))return invalid();
 const deferred=b['deferredPhones']===undefined?undefined:values(b['deferredPhones'],phoneColumns);if(deferred&&(customerId!==0||b['syncPhones']!==true||!Object.keys(deferred).length))return invalid();if(customerId===0&&!deferred)return invalid();
 return{operation:'crm.customer.write',customerId,syncPhones:b['syncPhones']===true,...(deferred?{deferredPhones:deferred}:{}),tables:[...new Set(b['tables'] as string[])],statements};
}
