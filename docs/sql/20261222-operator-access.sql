-- Executar no CRM de cada empresa antes de habilitar as permissões web. MySQL 5.5+.
-- O histórico é a fonte dos prazos web. Nenhuma data antiga é confirmada nesta migração.
SET @crm_access_columns = CONCAT_WS(', ',
  IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operadores' AND COLUMN_NAME='EXCLUI_CONTATOS'),
     NULL, 'ADD COLUMN EXCLUI_CONTATOS ENUM(''SIM'',''NAO'') NOT NULL DEFAULT ''NAO'''),
  IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operadores' AND COLUMN_NAME='CRM_REVOGADO_ATE'),
     NULL, 'ADD COLUMN CRM_REVOGADO_ATE BIGINT UNSIGNED NOT NULL DEFAULT 0')
);
SET @crm_access_ddl = IF(@crm_access_columns='', 'SELECT 1', CONCAT('ALTER TABLE operadores ', @crm_access_columns));
PREPARE crm_access_statement FROM @crm_access_ddl;
EXECUTE crm_access_statement;
DEALLOCATE PREPARE crm_access_statement;

CREATE TABLE IF NOT EXISTS crm_operator_validity (
  operator_id INT NOT NULL,
  revision INT UNSIGNED NOT NULL,
  actor_id INT NOT NULL,
  decision ENUM('confirm','set','clear') NOT NULL,
  previous_date DATE DEFAULT NULL,
  valid_until DATE DEFAULT NULL,
  revoked_through BIGINT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (operator_id, revision)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
