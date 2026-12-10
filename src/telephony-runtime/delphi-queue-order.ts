import { compileOrder, localityOrderMarker, parseOrder } from "../catalog-ordering/ordering";
import { fail } from "./contract";

/** Fixed expressions emitted by sgr/UordenaCampanhas.pas. Stored SQL is never executed. */
const legacyTerms = [
  "cc.Agenda",
  "c.prioridade",
  "if(cc.dt_agendamento = '2011-11-08 13:55:31', DATE_ADD(now(),INTERVAL 1 year),cc.dt_agendamento)",
  "IFNULL((select MAX(ORDEM) ORDEM from cidades where nome = c_.cidade),999999999)",
  "if((select MAX(ORDEM) ORDEM from uf u where c_.estado = u.uf)>0,(select MAX(ORDEM) ORDEM from uf u where c_.estado = u.uf),9999999)",
  "if((select MAX(ORDEM) ORDEM from segmentos ss where c_.segmento = ss.codigo)>0,(select MAX(ORDEM) ORDEM from segmentos ss where c_.segmento = ss.codigo),999999999)",
  "c_.potencial desc",
  "cc.ordem",
  "c_.DATA_ULT_COMPRA desc",
  "coalesce((select MAX(ORDEMCIDADE) ORDEM from cidades where nome = c_.cidade),999999999)",
];
const normalize = (sql: string) => sql.replace(/\s+/g, "").toLowerCase();
const legacyPatterns = legacyTerms.map(sql => ({ sql, normalized: normalize(sql) }));

function parseLegacyOrder(stored: string) {
  let remaining = normalize(stored);
  const expressions = new Set<string>();
  while (remaining) {
    const match = legacyPatterns.find(({ normalized }) =>
      remaining === normalized || remaining.startsWith(normalized + ","));
    if (!match || expressions.has(match.sql)) return null;
    expressions.add(match.sql);
    remaining = remaining.slice(match.normalized.length);
    if (remaining === ",") return null;
    remaining = remaining.slice(1);
  }
  return [...expressions, "cc.CODIGO ASC"].join(",");
}

export function compileDelphiQueueOrder(stored: string, sequence: string, cityMode: string) {
  if (!stored.trim()) return fail("QUEUE_ORDER_MISSING");
  if (sequence) {
    try {
      const criteria = parseOrder(sequence.split(","));
      const canonical = compileOrder(criteria, cityMode === "S" ? "S" : "N", stored.startsWith(localityOrderMarker));
      if (canonical === stored) return canonical;
    } catch {
      // A Delphi ORDERBY can still be recognized when the web sequence format does not match.
    }
  }
  return parseLegacyOrder(stored) ?? fail("QUEUE_ORDER_INVALID");
}
