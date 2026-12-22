-- Executar uma vez no CRM selecionado. Não altera o parâmetro usado pelo Delphi.
CREATE TABLE IF NOT EXISTS crm_repurchase_requests (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT,
  source VARCHAR(16) NOT NULL,
  operation_key VARCHAR(112) CHARACTER SET ascii NOT NULL,
  requester_id INT NOT NULL,
  customer_id INT NOT NULL,
  campaign_id INT NOT NULL,
  operator_id INT NOT NULL,
  schedule_id INT DEFAULT NULL,
  applied_id INT DEFAULT NULL,
  last_purchase DATE NOT NULL,
  period_days INT NOT NULL,
  due_date DATE NOT NULL,
  scheduled_at DATETIME NOT NULL,
  requested_at DATETIME NOT NULL,
  reason VARCHAR(500) DEFAULT NULL,
  status VARCHAR(12) NOT NULL,
  decider_id INT DEFAULT NULL,
  decided_at DATETIME DEFAULT NULL,
  decision_reason VARCHAR(500) DEFAULT NULL,
  details TEXT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY operation_key (operation_key),
  KEY by_pending (status, scheduled_at, id),
  KEY by_requester (requester_id, status, id),
  KEY by_customer (customer_id, status, scheduled_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS crm_repurchase_settings (
  id TINYINT UNSIGNED NOT NULL,
  policy VARCHAR(8) NOT NULL,
  updated_by INT DEFAULT NULL,
  updated_at DATETIME DEFAULT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO crm_repurchase_settings (id,policy)
SELECT 1,IF(BLOQUEAR_AGENDAMENTO_FORA_PERIODO_RECOMPRA IN ('S','SIM','1'),'BLOCK','ALLOW')
FROM parametros ORDER BY CODIGO LIMIT 1 ON DUPLICATE KEY UPDATE id=1;
