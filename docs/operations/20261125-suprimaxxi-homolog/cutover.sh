#!/usr/bin/env bash
set -euo pipefail
umask 077

root=/home/inpulse/htdocs/homolog
stage=homolog-crm-suprimaxxi-stage-20261125
target=homolog-crm-suprimaxxi
old=crm-sgr-suprimaxi-homolog
hsql="$root/bin/hsql.sh"

catalog_db() {
  "$hsql" homolog-instances -N -B -e \
    "SELECT \`database\` FROM clients_servers WHERE instance_name='suprimaxxi' AND host='127.0.0.1' AND port=3306 AND username='homolog'"
}

check_stage() {
  local config_ok
  config_ok=$("$hsql" "$stage" -N -B <<'SQL'
SELECT (
  SUBSTRING_INDEX(CURRENT_USER(), '@', 1)='homolog'
  AND (SELECT COUNT(*) FROM parametros)=1
  AND (SELECT COUNT(*) FROM wpp_runtime_parameters WHERE instance='suprimaxxi' AND scope='INSTANCE' AND value='true' AND `key` LIKE 'feature\_%\_enabled')=33
  AND (SELECT COUNT(*) FROM wpp_runtime_clients WHERE instance='suprimaxxi')=4
  AND (SELECT COUNT(*) FROM wpp_runtime_clients WHERE instance='suprimaxxi' AND is_active=1)=1
  AND EXISTS (SELECT 1 FROM wpp_runtime_clients WHERE instance='suprimaxxi' AND id=12 AND is_active=1 AND type='REMOTE' AND remote_client_url='http://127.0.0.1:7127/sessions/simulator-suprimaxxi')
  AND NOT EXISTS (SELECT 1 FROM wpp_runtime_clients WHERE id<>12 AND (remote_client_url IS NOT NULL OR waba_token IS NOT NULL OR gupshup_token IS NOT NULL OR waba_phone_id IS NOT NULL OR waba_account_id IS NOT NULL OR gupshup_app_id IS NOT NULL))
  AND NOT EXISTS (SELECT 1 FROM wpp_runtime_schedules WHERE chat_id IS NULL)
  AND NOT EXISTS (SELECT 1 FROM wpp_runtime_message_queue_items)
  AND NOT EXISTS (SELECT 1 FROM wpp_runtime_waba_webhook_queue)
  AND NOT EXISTS (SELECT 1 FROM wpp_runtime_gupshup_webhook_queue)
  AND NOT EXISTS (SELECT 1 FROM wpp_runtime_internal_message_processing_queue)
  AND NOT EXISTS (SELECT 1 FROM wpp_runtime_pipeline_enrollment_outbox)
  AND NOT EXISTS (SELECT 1 FROM wpp_runtime_wpp_message_processing_queue WHERE status <> 'COMPLETED')
  AND NOT EXISTS (SELECT 1 FROM wpp_runtime_remote_inbound_event_inbox WHERE status IN ('PENDING','PROCESSING'))
  AND NOT EXISTS (SELECT 1 FROM wpp_runtime_operator_outbound_send WHERE status IN ('PENDING','PROCESSING'))
  AND (SELECT COUNT(*) FROM wpp_runtime_messages WHERE instance='suprimaxxi')>500000
  AND (SELECT COUNT(*) FROM wpp_runtime_chats WHERE instance='suprimaxxi')>70000
  AND (SELECT COUNT(*) FROM wpp_runtime_contacts WHERE instance='suprimaxxi')>10000
  AND (SELECT COUNT(*) FROM clientes)>20000
  AND (SELECT COUNT(*) FROM w_atendimentos)>25000
  AND (SELECT COUNT(*) FROM w_mensagens)>150000
);
SQL
  )
  [[ "$config_ok" == 1 ]] || { echo "Estágio incompleto ou sem isolamento" >&2; exit 2; }
}

verify_target() {
  local db="$1" manifest
  manifest=$("$hsql" "$db" -N -B <<'SQL'
SELECT table_type, COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() GROUP BY table_type ORDER BY table_type;
SELECT 'clientes', COUNT(*), MIN(CODIGO), MAX(CODIGO) FROM clientes;
SELECT 'contatos_crm', COUNT(*), MIN(CODIGO), MAX(CODIGO) FROM contatos;
SELECT 'atendimentos_crm', COUNT(*), MIN(CODIGO), MAX(CODIGO) FROM w_atendimentos;
SELECT 'mensagens_crm', COUNT(*), MIN(CODIGO), MAX(CODIGO) FROM w_mensagens;
SELECT 'canais', COUNT(*), MIN(id), MAX(id) FROM wpp_runtime_clients;
SELECT 'contatos', COUNT(*), MIN(id), MAX(id) FROM wpp_runtime_contacts;
SELECT 'atendimentos', COUNT(*), MIN(id), MAX(id) FROM wpp_runtime_chats;
SELECT 'mensagens', COUNT(*), MIN(id), MAX(id) FROM wpp_runtime_messages;
SELECT 'mensagens_internas', COUNT(*), MIN(id), MAX(id) FROM wpp_runtime_internalmessages;
SELECT 'features', COUNT(*), COUNT(DISTINCT `key`) FROM wpp_runtime_parameters WHERE scope='INSTANCE' AND value='true';
SQL
  )
  printf '%s\n' "$manifest"
}

case "${1:-}" in
  --check)
    [[ "$(catalog_db)" == "$old" ]] || { echo "Vínculo do catálogo mudou" >&2; exit 2; }
    check_stage
    verify_target "$stage"
    ;;
  --prepare)
    [[ "$(catalog_db)" == "$old" ]] || { echo "Vínculo do catálogo mudou" >&2; exit 2; }
    check_stage
    [[ "$("$hsql" homolog-instances -N -B -e "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name='$target'")" == 0 ]] || { echo "Destino já existe" >&2; exit 2; }

    # Reutiliza a senha de testes conforme o procedimento original de homologação.
    # shellcheck disable=SC1091
    source "$root/.secrets"
    password_hex=$(printf '%s' "${HOMOLOG_ADMIN_PASSWORD:?}" | od -An -v -tx1 | tr -d '[:space:]')
    [[ "$password_hex" =~ ^([a-f0-9]{2})+$ ]]
    "$hsql" "$stage" >/dev/null <<SQL
SET SESSION sql_mode='NO_AUTO_VALUE_ON_ZERO';
UPDATE operadores SET SENHA=CONVERT(UNHEX('$password_hex') USING utf8mb4);
SQL
    unset password_hex HOMOLOG_ADMIN_PASSWORD

    expected=$(verify_target "$stage")
    cnf=$(mktemp)
    trap 'rm -f "$cnf"' EXIT
    printf '[client]\nhost=127.0.0.1\nport=3306\nuser=homolog\npassword="%s"\ndefault-character-set=utf8mb4\n' "$(tr -d '\r\n' < "$root/.db-password")" > "$cnf"
    "$hsql" homolog-instances -e "CREATE DATABASE \`$target\` CHARACTER SET latin1"
    mysqldump --defaults-extra-file="$cnf" --single-transaction --quick --no-tablespaces \
      --set-gtid-purged=OFF --column-statistics=0 --skip-triggers --skip-add-drop-table "$stage" |
      "$hsql" "$target"
    actual=$(verify_target "$target")
    [[ "$actual" == "$expected" ]] || { echo "A cópia final diverge do estágio" >&2; exit 3; }
    printf '%s\n' "$actual"
    ;;
  --activate)
    [[ "$(catalog_db)" == "$old" ]] || { echo "Vínculo do catálogo mudou" >&2; exit 2; }
    [[ "$(verify_target "$stage")" == "$(verify_target "$target")" ]] || { echo "A cópia final diverge do estágio" >&2; exit 3; }
    ready=$("$hsql" "$target" -N -B <<'SQL'
SELECT (SELECT COUNT(*) FROM information_schema.triggers WHERE trigger_schema=DATABASE() AND trigger_name LIKE 'wpp_runtime_%')=9
  AND (SELECT COUNT(*) FROM wpp_runtime_session_change_streams WHERE instance='suprimaxxi')=1
  AND NOT EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema=DATABASE() AND LOCATE('homolog-crm-suprimaxxi-stage-20261125',view_definition)>0);
SQL
    )
    [[ "$ready" == 1 ]] || { echo "Journal ausente ou view vinculada a outro banco" >&2; exit 3; }
    db_hex=$(tr -d '\r\n' < "$root/.db-password" | od -An -v -tx1 | tr -d '[:space:]')
    [[ "$db_hex" =~ ^([a-f0-9]{2})+$ ]]
    "$hsql" homolog-instances -B <<SQL
START TRANSACTION;
UPDATE clients_servers SET \`database\`='$target', password=CONVERT(UNHEX('$db_hex') USING utf8mb4)
WHERE instance_name='suprimaxxi' AND \`database\`='$old' AND host='127.0.0.1' AND port=3306 AND username='homolog';
SELECT ROW_COUNT() AS vinculo_atualizado;
COMMIT;
SQL
    [[ "$(catalog_db)" == "$target" ]] || exit 3
    ;;
  *) echo "Uso: cutover.sh --check | --prepare | --activate" >&2; exit 1 ;;
esac
