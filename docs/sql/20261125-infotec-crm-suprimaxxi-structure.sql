-- INF-20261125-006 | Estrutura CRM da Infotec no banco compartilhado.
-- Referência: SHOW CREATE TABLE de homolog-crm-suprimaxxi em 25/11/2026.
-- Executar somente no MySQL srv733293, após conferir o catálogo e as precondições.
-- Execute em sessão única e interrompa no primeiro erro. O MySQL confirma cada DDL.
-- Preserve os defaults de datas legados sem alterar o sql_mode global.
USE `crm-sgr-infotec-prod`;
SET SESSION lock_wait_timeout = 5;
SET @infotec_previous_sql_mode = @@SESSION.sql_mode;
SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(REPLACE(
  CONCAT(',', @@SESSION.sql_mode, ','), ',NO_ZERO_IN_DATE,', ','),
  ',NO_ZERO_DATE,', ','));

CREATE TABLE `auth_impersonation_sessions` (
  `session_id` char(36) NOT NULL,
  `actor_id` int NOT NULL,
  `user_id` int NOT NULL,
  `secret_hash` char(64) NOT NULL,
  `redeemed` tinyint NOT NULL DEFAULT '0',
  `expires_at` datetime NOT NULL,
  `revoked_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`session_id`),
  KEY `idx_impersonation_expiry` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `calendario` (
  `data` date NOT NULL,
  `dia_da_semana` varchar(10) DEFAULT NULL,
  `eh_dia_util` tinyint(1) DEFAULT NULL,
  PRIMARY KEY (`data`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `cliente_bloqueado` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `CODIGO_CAMPANHA_CLIENTE` int NOT NULL,
  `DATA_HORA_CRIACAO` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `BLOQUEADO` enum('S','N') DEFAULT 'N',
  PRIMARY KEY (`CODIGO`),
  KEY `FK_CAMP_CLIENTE_CB` (`CODIGO_CAMPANHA_CLIENTE`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `config_mail` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `CONFIRMACAOLEITURA` enum('SIM','NAO') NOT NULL DEFAULT 'NAO',
  `COPIA` varchar(60) DEFAULT NULL,
  `COPIAOCULTA` varchar(60) DEFAULT NULL,
  `PRIORIDADE` enum('A','N','B') DEFAULT 'N',
  `TEXTO` text,
  `HOST` varchar(60) DEFAULT NULL,
  `AUTENTICA` enum('SIM','NAO') DEFAULT 'NAO',
  `USUARIO` varchar(60) DEFAULT NULL,
  `PASS` varchar(11) DEFAULT 'PORTA',
  `PORT` int DEFAULT NULL,
  `EMAIL_EXIBE` varchar(60) DEFAULT NULL,
  `NOME_EXIBE` varchar(60) DEFAULT NULL,
  `ASSUNTO` varchar(60) DEFAULT NULL,
  `DESCRICAO` varchar(50) DEFAULT NULL,
  `SSL` enum('SIM','NÃO') DEFAULT 'NÃO',
  `TLS` enum('SIM','NÃO') DEFAULT 'NÃO',
  `ALTERAR_DADOS_EMAIL` char(1) DEFAULT NULL,
  PRIMARY KEY (`CODIGO`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `controle_diario_agendamento_operador` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `OPERADOR` int NOT NULL DEFAULT '0',
  `DATA_EXCEDIDO` date DEFAULT '0000-00-00',
  `QTD_AGENDAMENTO_DIARIO` int DEFAULT NULL,
  PRIMARY KEY (`CODIGO`),
  KEY `IDX_OPERADOR_DIARIO` (`OPERADOR`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `crm_administration_transfers` (
  `operation_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `request_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `actor_id` int NOT NULL,
  `transfer_id` int NOT NULL,
  `before_json` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `after_json` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`operation_id`),
  KEY `transfer_id` (`transfer_id`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `crm_campaign_policies` (
  `campaign_id` int NOT NULL,
  `unit_id` int NOT NULL,
  `operation_mode` enum('audience_manual') NOT NULL,
  `overlap_policy` enum('allow') NOT NULL,
  `assignment_policy` enum('explicit_operator') NOT NULL,
  `change_effect` enum('future_batches') NOT NULL,
  PRIMARY KEY (`campaign_id`),
  KEY `crm_campaign_policy_unit` (`unit_id`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `crm_ddd_city_links` (
  `ddd` varchar(5) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `city_id` int NOT NULL,
  `uf` char(2) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `provider_city` varchar(200) COLLATE utf8mb4_bin NOT NULL,
  `created_by` int NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`ddd`,`city_id`),
  KEY `idx_crm_ddd_city_links_city` (`city_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE `crm_import_receipts` (
  `operation_key` varchar(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `request_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `actor_id` int NOT NULL,
  `customer_id` int NOT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`operation_key`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `crm_manual_attendance_operations` (
  `operation_id` char(36) NOT NULL,
  `actor_id` int NOT NULL,
  `customer_id` int NOT NULL,
  `request_hash` char(64) NOT NULL,
  `schedule_id` int NOT NULL,
  `history_id` int NOT NULL,
  `result_json` longtext NOT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`operation_id`),
  UNIQUE KEY `manual_attendance_schedule` (`schedule_id`),
  UNIQUE KEY `manual_attendance_history` (`history_id`),
  KEY `manual_attendance_customer` (`customer_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `crm_manual_attendance_results` (
  `result_id` int NOT NULL,
  PRIMARY KEY (`result_id`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `crm_no_action_inactivations` (
  `operation_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `request_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `actor_id` int NOT NULL,
  `sector_id` int DEFAULT NULL,
  `reason` varchar(500) NOT NULL,
  `customer_ids` text NOT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`operation_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `crm_proposal_events` (
  `operation_id` varchar(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `request_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `proposal_id` int NOT NULL,
  `schedule_id` int NOT NULL,
  `actor_id` int NOT NULL,
  `action` varchar(16) COLLATE utf8mb4_unicode_ci NOT NULL,
  `old_value` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `new_value` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `old_status` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `new_status` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `customer_id` int NOT NULL,
  `campaign_id` int DEFAULT NULL,
  `reason` varchar(250) COLLATE utf8mb4_unicode_ci NOT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`operation_id`,`proposal_id`),
  KEY `proposal_history` (`proposal_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `historico_cli` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `CAMPANHA` varchar(30) DEFAULT '',
  `ATIVO_RECEP` enum('ATIVO','RECEP') DEFAULT NULL,
  `OPERADOR` varchar(35) DEFAULT '',
  `DATAHORA_INICIO` datetime DEFAULT '0000-00-00 00:00:00',
  `DATAHORA_FIM` datetime DEFAULT '0000-00-00 00:00:00',
  `RESULTADO` int DEFAULT '0',
  `TELEFONE` varchar(15) DEFAULT '',
  `OBSERVACAO` text,
  `CLIENTE` int DEFAULT '0',
  `CODIGO_FASE_CONTATO` int DEFAULT NULL,
  `CC_CODIGO` int DEFAULT NULL,
  `MARCA` int DEFAULT NULL,
  PRIMARY KEY (`CODIGO`),
  KEY `FK_HISTO_CLI_CLIENTE` (`CLIENTE`),
  KEY `FK_HISTO_CLI_RESULTADO` (`RESULTADO`),
  KEY `IDX_HIST_CLI_OPERADOR` (`OPERADOR`),
  KEY `IDX_HIST_CLI_CAMPANHA` (`CAMPANHA`),
  KEY `FK_HISTO_CLI_CAMPCLI` (`CC_CODIGO`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `importador_email` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `EMAIL` varchar(150) COLLATE utf8mb4_unicode_ci NOT NULL,
  `ATIVO` char(1) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'S',
  PRIMARY KEY (`CODIGO`),
  UNIQUE KEY `importador_email_email_unique` (`EMAIL`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `login_ativo_receptivo` (
  `CODIGO` int NOT NULL DEFAULT '0',
  `ENTRADA` datetime DEFAULT '0000-00-00 00:00:00',
  `SAIDA` datetime DEFAULT '0000-00-00 00:00:00',
  `TEMPO_LOGADO` time DEFAULT '00:00:00',
  `LIGACOES_OK` int DEFAULT '0',
  `LIGACOES_PERDIDAS` int DEFAULT '0',
  `OPERADOR` int DEFAULT '0',
  `MODULO` varchar(10) DEFAULT '',
  `TEMPO_LIGACAO` time DEFAULT NULL,
  PRIMARY KEY (`CODIGO`),
  KEY `FK_LOG_ATIV_REC_OPERADOR` (`OPERADOR`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `numeros` (
  `n` int NOT NULL,
  PRIMARY KEY (`n`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `operadores_status_log` (
  `DATA` date NOT NULL,
  `HORA` time NOT NULL,
  `OPERADOR` int NOT NULL,
  `STATUS` int NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `parametro_ocultar_ag_operador` (
  `OPERADOR` int NOT NULL,
  PRIMARY KEY (`OPERADOR`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `parametros_envio_relatorios` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `PERIODICIDADE_REL_PRODUTIVIDADE` char(10) NOT NULL,
  `PERIODICIDADE_REL_REGUA` char(10) NOT NULL,
  `LISTA_EMAILS` varchar(5000) DEFAULT NULL,
  `NOME_EXIBICAO` varchar(80) DEFAULT NULL,
  `EMAIL_EXIBICAO` varchar(80) DEFAULT NULL,
  `EMAIL` varchar(80) NOT NULL,
  `SENHA` varchar(40) NOT NULL,
  `CAMINHO_ARQUIVOS` varchar(100) DEFAULT NULL,
  `ENVIO_RELATORIO_PRODUTIVIDADE` char(1) DEFAULT NULL,
  `ENVIO_RELATORIO_REGUA` char(1) DEFAULT NULL,
  `ASSUNTO` varchar(80) NOT NULL,
  `CORPO_EMAIL` varchar(500) DEFAULT NULL,
  `EXCLUIR_ARQUIVOS_ANTIGOS` char(1) DEFAULT NULL,
  PRIMARY KEY (`CODIGO`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `parametros_mail` (
  `CODIGO` int NOT NULL,
  `HOST` varchar(60) NOT NULL,
  `CONFIRMACAOLEITURA` char(3) NOT NULL,
  `ENDERECOCOPIA` varchar(80) DEFAULT NULL,
  `ENDERECOCOPIAOCULTA` varchar(80) DEFAULT NULL,
  `AUTENTICAR` char(3) NOT NULL,
  `PORTA` int NOT NULL,
  `PRIORIDADE` char(1) DEFAULT NULL,
  `PROTOCOLO_SSL` char(3) DEFAULT NULL,
  `PROTOCOLO_TLS` char(3) DEFAULT NULL,
  `ALTERAR_DADOS_EMAIL` char(1) DEFAULT NULL,
  PRIMARY KEY (`CODIGO`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `telephony_call_events` (
  `id` char(36) NOT NULL,
  `call_id` char(36) NOT NULL,
  `type` varchar(20) NOT NULL,
  `occurred_at` datetime NOT NULL,
  `received_at` datetime NOT NULL,
  `detail` varchar(1000) DEFAULT NULL,
  `sip_call_id` varchar(255) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `call_events` (`call_id`,`occurred_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `telephony_call_reviews` (
  `call_id` char(36) NOT NULL,
  `operator_id` int NOT NULL,
  `rating` varchar(8) DEFAULT NULL,
  `comment` varchar(1000) NOT NULL DEFAULT '',
  `version` int NOT NULL,
  `created_at` datetime NOT NULL,
  `updated_at` datetime NOT NULL,
  PRIMARY KEY (`call_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `telephony_calls` (
  `id` char(36) NOT NULL,
  `sequence_id` bigint NOT NULL AUTO_INCREMENT,
  `operator_id` int NOT NULL,
  `direction` varchar(12) NOT NULL,
  `number` varchar(64) NOT NULL,
  `extension` varchar(32) NOT NULL DEFAULT '',
  `schedule_id` int DEFAULT NULL,
  `customer_id` int DEFAULT NULL,
  `history_id` int DEFAULT NULL,
  `state` varchar(20) NOT NULL,
  `prepared_at` datetime NOT NULL,
  `sent_at` datetime DEFAULT NULL,
  `ringing_at` datetime DEFAULT NULL,
  `answered_at` datetime DEFAULT NULL,
  `ended_at` datetime DEFAULT NULL,
  `updated_at` datetime NOT NULL,
  `dialed_number` varchar(32) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `sequence_id` (`sequence_id`),
  KEY `operator_sequence` (`operator_id`,`sequence_id`),
  KEY `schedule_calls` (`schedule_id`),
  KEY `operator_time` (`operator_id`,`prepared_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `telephony_dialing_policy` (
  `id` tinyint unsigned NOT NULL,
  `delphi_dialing` tinyint unsigned NOT NULL DEFAULT '0',
  `outside_prefix` varchar(8) NOT NULL DEFAULT '',
  `ninth_digit` tinyint unsigned NOT NULL DEFAULT '0',
  `auto_connect` tinyint unsigned NOT NULL DEFAULT '0',
  `auto_next` tinyint unsigned NOT NULL DEFAULT '0',
  `updated_by` int NOT NULL,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `telephony_extensions` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(100) NOT NULL,
  `extension` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `version` int NOT NULL DEFAULT '1',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_telephony_extensions_extension` (`extension`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `telephony_finish_operations` (
  `operation_id` char(36) NOT NULL,
  `actor_id` int NOT NULL,
  `schedule_id` int NOT NULL,
  `request_hash` char(64) NOT NULL,
  `result_json` longtext NOT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`operation_id`),
  KEY `schedule_actor` (`schedule_id`,`actor_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `telephony_finish_policy` (
  `id` tinyint NOT NULL,
  `enabled` tinyint NOT NULL DEFAULT '0',
  `sale_enabled` tinyint NOT NULL DEFAULT '0',
  `fidelize_on_sale` tinyint NOT NULL DEFAULT '0',
  `first_contact_assignment` tinyint NOT NULL DEFAULT '0',
  `exclusive_writer` tinyint NOT NULL DEFAULT '0',
  `preflight_revision` char(64) DEFAULT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `telephony_gateway_recordings` (
  `id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `sip_call_id` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `crm_call_id` char(36) DEFAULT NULL,
  `direction` varchar(8) NOT NULL,
  `extension` varchar(32) NOT NULL,
  `number` varchar(64) NOT NULL,
  `answered_at` datetime NOT NULL,
  `ended_at` datetime NOT NULL,
  PRIMARY KEY (`id`),
  KEY `gateway_crm_call` (`crm_call_id`),
  KEY `gateway_recording_time` (`answered_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `telephony_operator_state` (
  `operator_id` int NOT NULL,
  `state` varchar(16) NOT NULL DEFAULT 'available',
  `reason_id` int DEFAULT NULL,
  `pause_id` bigint DEFAULT NULL,
  `pending_schedule_id` int DEFAULT NULL,
  `active_call_id` char(36) DEFAULT NULL,
  `version` int NOT NULL DEFAULT '0',
  `updated_at` datetime DEFAULT NULL,
  `unavailable_since` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`operator_id`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `telephony_pause_segments` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `operator_id` int NOT NULL,
  `reason_id` int NOT NULL,
  `reason_name` varchar(255) NOT NULL,
  `max_seconds` int NOT NULL DEFAULT '0',
  `productive` tinyint NOT NULL DEFAULT '0',
  `started_at` datetime NOT NULL,
  `ended_at` datetime DEFAULT NULL,
  `duration_seconds` int DEFAULT NULL,
  `exceeded_seconds` int DEFAULT NULL,
  `operation_id` varchar(64) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `operator_pause` (`operator_id`,`started_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `telephony_pbx_intents` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `operation_id` varchar(64) NOT NULL,
  `operator_id` int NOT NULL,
  `queue_name` varchar(128) NOT NULL,
  `member_interface` varchar(128) NOT NULL,
  `paused` tinyint NOT NULL,
  `status` varchar(16) NOT NULL,
  `detail` varchar(200) DEFAULT NULL,
  `created_at` datetime NOT NULL,
  `updated_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `actor_pending` (`operator_id`,`status`,`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `telephony_pbx_members` (
  `operator_id` int NOT NULL,
  `queue_name` varchar(128) COLLATE ascii_bin NOT NULL,
  `member_interface` varchar(128) COLLATE ascii_bin NOT NULL,
  `enabled` tinyint NOT NULL DEFAULT '0',
  PRIMARY KEY (`operator_id`,`queue_name`,`member_interface`)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE `telephony_runtime_operations` (
  `operation_id` char(36) NOT NULL,
  `actor_id` int NOT NULL,
  `kind` varchar(24) NOT NULL,
  `request_hash` char(64) NOT NULL,
  `result_json` longtext NOT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`operation_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `telephony_runtime_policy` (
  `id` tinyint NOT NULL,
  `enabled` tinyint NOT NULL DEFAULT '0',
  `allow_change_reason` tinyint NOT NULL DEFAULT '0',
  `preflight_hash` varchar(64) DEFAULT NULL,
  `pause_all_channels` tinyint NOT NULL DEFAULT '0',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `telephony_satisfaction_submissions` (
  `operation_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `schedule_id` int NOT NULL,
  `actor_id` int NOT NULL,
  `history_id` int NOT NULL,
  `survey_json` longtext NOT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`operation_id`),
  UNIQUE KEY `uq_satisfaction_history` (`history_id`),
  KEY `idx_satisfaction_schedule` (`schedule_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `telephony_schedule_edits` (
  `operation_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `request_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `schedule_id` int NOT NULL,
  `actor_id` int NOT NULL,
  `before_json` text NOT NULL,
  `after_json` text NOT NULL,
  `created_at` datetime NOT NULL COMMENT 'UTC audit timestamp',
  PRIMARY KEY (`operation_id`),
  KEY `schedule_created` (`schedule_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE `telephony_schedule_finishes` (
  `operation_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `request_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `schedule_id` int NOT NULL,
  `actor_id` int NOT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`operation_id`),
  KEY `idx_telephony_finish_schedule` (`schedule_id`),
  KEY `idx_telephony_finish_actor` (`actor_id`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `telephony_web_sessions` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `session_id` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `segment` int unsigned NOT NULL,
  `operator_id` int NOT NULL,
  `started_at` datetime NOT NULL,
  `last_seen` datetime NOT NULL,
  `ended_at` datetime DEFAULT NULL,
  `end_reason` varchar(20) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_web_session_segment` (`session_id`,`segment`),
  KEY `ix_web_session_operator_time` (`operator_id`,`started_at`,`last_seen`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `telephony_webrtc_settings` (
  `id` tinyint unsigned NOT NULL,
  `enabled` tinyint unsigned NOT NULL DEFAULT '0',
  `websocket_url` varchar(2048) NOT NULL DEFAULT '',
  `sip_domain` varchar(255) NOT NULL DEFAULT '',
  `ice_servers_json` text NOT NULL,
  `updated_by` int NOT NULL,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `connection_mode` varchar(16) NOT NULL DEFAULT 'direct',
  `pbx_address` varchar(255) NOT NULL DEFAULT '',
  `allow_auto_answer` tinyint unsigned NOT NULL DEFAULT '0',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `temp_clientes` (
  `CODIGO` int NOT NULL,
  `RAZAO SOCIAL` varchar(100) NOT NULL,
  `FANTASIA` varchar(60) NOT NULL,
  `CPF_CNPJ` varchar(20) NOT NULL DEFAULT '',
  `ENDERECO` varchar(1000) NOT NULL DEFAULT '',
  `BAIRRO` varchar(60) NOT NULL DEFAULT '',
  `CIDADE` varchar(60) NOT NULL DEFAULT '',
  `CEP` varchar(15) NOT NULL DEFAULT '',
  `ESTADO` varchar(15) NOT NULL DEFAULT '',
  `AREA1+FONE1` varchar(20) NOT NULL,
  `AREA2+FONE2` varchar(20) NOT NULL,
  `AREA3+FONE3` varchar(20) NOT NULL,
  `EMAIL` varchar(150) NOT NULL,
  `UNIDADE` varchar(50) NOT NULL,
  `SEGMENTO` varchar(50) NOT NULL,
  `CONTATO` varchar(50) NOT NULL,
  `MAIL_CONTATO` varchar(60) NOT NULL,
  `CARGO_CONTATO` varchar(50) NOT NULL,
  `TEL_CONTATO` varchar(20) NOT NULL,
  `DATA_ULT_COMPRA` varchar(50) NOT NULL,
  `OPERADOR` varchar(20) NOT NULL,
  `SALDO` varchar(50) NOT NULL,
  `POTENCIAL` varchar(50) NOT NULL,
  `DISPONIVEL` varchar(50) NOT NULL,
  `HOLD` varchar(50) NOT NULL,
  `LIMITE CREDITO` varchar(50) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `temp_itens` (
  `ID_COMPRA` varchar(60) DEFAULT NULL,
  `CODIGO` varchar(100) DEFAULT NULL,
  `DESCRICAO` varchar(60) DEFAULT NULL,
  `QUANTIDADE` varchar(20) DEFAULT '',
  `UNIDADE_MEDIDA` varchar(1000) DEFAULT '',
  `VALOR_UNITARIO` varchar(60) DEFAULT '',
  `DESCONTO` varchar(60) DEFAULT ''
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `temp_notas` (
  `ID_COMPRA` varchar(60) DEFAULT NULL,
  `CODIGO_ERP_CLIENTE` varchar(100) DEFAULT NULL,
  `DATA_COMPRA` varchar(60) DEFAULT NULL,
  `VALOR_TOTAL_COMPRA` varchar(20) DEFAULT '',
  `FORMA_PAGAMENTO` varchar(1000) DEFAULT '',
  `OPERADOR` varchar(60) DEFAULT '',
  `TIPO` varchar(60) DEFAULT '',
  `SITUACAO` varchar(15) DEFAULT ''
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `tmp_campcli` (
  `CODIGO` int NOT NULL DEFAULT '0',
  `CLIENTE` int DEFAULT '0',
  `CAMPANHA` int DEFAULT '0',
  `DT_RESULTADO` date DEFAULT '0000-00-00',
  `DT_AGENDAMENTO` datetime DEFAULT '0000-00-00 00:00:00',
  `RESULTADO` int DEFAULT '0',
  `CONCLUIDO` enum('SIM','NAO') DEFAULT NULL,
  `FONE1` varchar(12) DEFAULT '',
  `FONE2` varchar(12) DEFAULT '',
  `FONE3` varchar(12) DEFAULT '',
  `ORDEM` int DEFAULT '0',
  `OPERADOR` int DEFAULT '0',
  `OPERADOR_LIGACAO` int DEFAULT '0',
  `DATA_HORA_LIG` datetime DEFAULT '0000-00-00 00:00:00',
  `TELEFONE_LIGADO` varchar(12) DEFAULT '',
  `DATA_HORA_FIM` datetime DEFAULT '0000-00-00 00:00:00',
  `AGENDA` int DEFAULT '1',
  `DESC_FONE1` varchar(30) DEFAULT NULL,
  `DESC_FONE2` varchar(30) DEFAULT NULL,
  `DESC_FONE3` varchar(30) DEFAULT NULL,
  `FIDELIZA` char(1) DEFAULT NULL,
  `MANUAL` char(1) DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `tmp_clicli` (
  `CODIGO` int NOT NULL DEFAULT '0',
  `RAZAO` varchar(100) NOT NULL,
  `FANTASIA` varchar(60) DEFAULT '',
  `PESSOA` enum('FIS','JUR') DEFAULT 'JUR',
  `ATIVO` enum('SIM','NAO') DEFAULT 'SIM',
  `CPF_CNPJ` varchar(16) DEFAULT '',
  `IE_RG` varchar(20) DEFAULT '',
  `GRUPO` int DEFAULT '0',
  `END_RUA` varchar(100) DEFAULT '',
  `CIDADE` varchar(60) DEFAULT '',
  `BAIRRO` varchar(60) DEFAULT '',
  `ESTADO` varchar(2) DEFAULT '',
  `CEP` varchar(15) DEFAULT '',
  `COMPLEMENTO` varchar(100) DEFAULT '',
  `AREA1` int DEFAULT '0',
  `AREA2` int DEFAULT '0',
  `AREA3` int DEFAULT '0',
  `AREAFAX` int DEFAULT '0',
  `FONE1` varchar(12) DEFAULT NULL,
  `FONE2` varchar(12) DEFAULT NULL,
  `FONE3` varchar(12) DEFAULT NULL,
  `FAX` varchar(10) DEFAULT '',
  `DESC_FONE1` varchar(30) DEFAULT '',
  `DESC_FONE2` varchar(30) DEFAULT '',
  `DESC_FONE3` varchar(30) DEFAULT '',
  `DESCFAX` varchar(30) DEFAULT '',
  `EMAIL` varchar(150) DEFAULT NULL,
  `WEBSITE` varchar(100) DEFAULT '',
  `DATACAD` datetime DEFAULT '0000-00-00 00:00:00',
  `STATUS_CAD` varchar(100) DEFAULT '',
  `OBS_ADMIN` text,
  `OBS_OPERADOR` text,
  `ORIGEM` int DEFAULT '0',
  `OPERADOR` int DEFAULT '0',
  `COD_MIDIA` int DEFAULT '0',
  `COD_ERP` varchar(20) DEFAULT '',
  `BLOCK_COMPRAS` enum('SIM','NAO') DEFAULT 'NAO',
  `COD_UNIDADE` int DEFAULT '0',
  `SALDO_DISPONIVEL` float DEFAULT '0',
  `SALDO_LIMITE` float DEFAULT '0',
  `POTENCIAL` float DEFAULT '0',
  `DATA_ULT_COMPRA` date DEFAULT NULL,
  `SEGMENTO` int DEFAULT '0',
  `ULTI_RESULTADO` date DEFAULT '0000-00-00',
  `DT_AGENDAMENTO` date DEFAULT '0000-00-00',
  `COD_CAMPANHA` int DEFAULT '0',
  `COD_RESULTADO` int DEFAULT '0',
  `CONTATO_MAIL` varchar(50) DEFAULT NULL,
  `ATUALIZADOR` enum('CADASTRO','ATUALIZAÇÃO') DEFAULT 'ATUALIZAÇÃO',
  `OPERADOR_LOGIN` varchar(255) DEFAULT NULL,
  `OBS_FONE1` varchar(255) DEFAULT NULL,
  `OBS_FONE2` varchar(255) DEFAULT NULL,
  `OBS_FONE3` varchar(255) DEFAULT NULL,
  `NR_FUNCIONARIOS` int DEFAULT NULL,
  `EMAIL2` varchar(150) DEFAULT NULL,
  `OBS_CLIENTES` varchar(200) DEFAULT NULL,
  `VENCIMENTO_LIMITE_CREDITO` date DEFAULT NULL,
  `PERIODO_RECOMPRA` int DEFAULT NULL,
  `DT_ULTIMO_ORCAMENTO_VENDA` date DEFAULT NULL,
  `POSSUI_ORCAMENTO` enum('S','N') DEFAULT 'N',
  `POSSUI_VENDA` enum('S','N') DEFAULT 'N',
  `CODIGOPRINCIPAL` int DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `w_atendimentos` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `ATIVO_RECEP` enum('ATIVO','RECEP') CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL,
  `CODIGO_OPERADOR` int NOT NULL,
  `CODIGO_OPERADOR_ANTERIOR` int DEFAULT NULL,
  `CODIGO_CLIENTE` int NOT NULL,
  `CODIGO_NUMERO` int NOT NULL,
  `CODIGO_CC` int DEFAULT NULL,
  `CONCLUIDO` tinyint DEFAULT '0',
  `DATA_INICIO` datetime DEFAULT NULL,
  `DATA_FIM` datetime DEFAULT NULL,
  `DATA_AGENDAMENTO` datetime DEFAULT NULL,
  `URGENCIA_SUPERVISOR` enum('URGENTE','MUITO_ALTA','ALTA','MEDIA','NORMAL') CHARACTER SET latin1 COLLATE latin1_spanish_ci DEFAULT NULL,
  `URGENCIA_AGENDAMENTO` enum('MUITO_ALTA','ALTA','MEDIA','NORMAL') CHARACTER SET latin1 COLLATE latin1_spanish_ci DEFAULT NULL,
  `URGENCIA_OPERADOR` enum('ALTA','MEDIA','NORMAL') CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL DEFAULT 'NORMAL',
  `SETOR` int DEFAULT '0',
  `AGUARDANDO_RETORNO` enum('SIM','NAO') CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL DEFAULT 'NAO',
  `TIPO` varchar(50) CHARACTER SET latin1 COLLATE latin1_spanish_ci DEFAULT 'ATENDIMENTO_HUMANO',
  `SETOR_VENDAS` tinyint NOT NULL DEFAULT '0',
  `AVATAR_URL` text CHARACTER SET latin1 COLLATE latin1_spanish_ci,
  `IS_SCHEDULE` tinyint DEFAULT '0',
  `RESULTADO` int DEFAULT NULL,
  PRIMARY KEY (`CODIGO`) USING BTREE
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `w_atendimentos_feedbacks` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `CODIGO_ATENDIMENTO` int NOT NULL,
  `NOTA_ATENDIMENTO` int NOT NULL,
  `COMENTARIO` mediumtext CHARACTER SET latin1 COLLATE latin1_spanish_ci,
  `CODIGO_OPERADOR` int NOT NULL,
  PRIMARY KEY (`CODIGO`) USING BTREE
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `w_clientes_numeros` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `CODIGO_CLIENTE` int NOT NULL,
  `NOME` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  `NUMERO` varchar(32) DEFAULT NULL,
  `IDENTIFICADOR` varchar(191) DEFAULT NULL,
  `TIPO_IDENTIFICADOR` varchar(20) NOT NULL DEFAULT 'PHONE',
  `id` varchar(255) CHARACTER SET utf8mb3 COLLATE utf8mb3_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`CODIGO`) USING BTREE,
  UNIQUE KEY `IDX_70b723cb705c230d80506eace2` (`NUMERO`) USING BTREE,
  UNIQUE KEY `w_clientes_numeros_identificador_key` (`IDENTIFICADOR`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `w_mensagens_arquivos` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `CODIGO_MENSAGEM` int NOT NULL,
  `TIPO` mediumtext CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL,
  `NOME_ARQUIVO` mediumtext CHARACTER SET latin1 COLLATE latin1_spanish_ci,
  `NOME_ORIGINAL` mediumtext CHARACTER SET latin1 COLLATE latin1_spanish_ci,
  `ARMAZENAMENTO` enum('local','meta','outros') CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL DEFAULT 'local',
  `LINK_EXTERNO` mediumtext CHARACTER SET latin1 COLLATE latin1_spanish_ci,
  PRIMARY KEY (`CODIGO`) USING BTREE,
  UNIQUE KEY `REL_92a6c6e890ab015013cf7aedb3` (`CODIGO_MENSAGEM`) USING BTREE
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `w_mensagens_prontas_arquivos` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `CODIGO_MENSAGEM` int NOT NULL,
  `TIPO` varchar(50) CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL DEFAULT '',
  `NOME_ARQUIVO` mediumtext CHARACTER SET latin1 COLLATE latin1_spanish_ci,
  `NOME_ORIGINAL` mediumtext CHARACTER SET latin1 COLLATE latin1_spanish_ci,
  PRIMARY KEY (`CODIGO`) USING BTREE,
  UNIQUE KEY `REL_1b2301126ee804e11de4bf29ca` (`CODIGO_MENSAGEM`) USING BTREE,
  CONSTRAINT `FK_1b2301126ee804e11de4bf29caa` FOREIGN KEY (`CODIGO_MENSAGEM`) REFERENCES `w_mensagens_prontas` (`CODIGO`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `w_setores` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `NOME` varchar(80) CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL,
  `IS_SALES` tinyint NOT NULL DEFAULT '0',
  `WHATSAPP_NUMERO_ID` varchar(255) CHARACTER SET latin1 COLLATE latin1_spanish_ci DEFAULT NULL,
  `WHATSAPP_NUMERO` varchar(255) CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL,
  `RECEBE_MENSAGENS` enum('SIM','NAO') CHARACTER SET latin1 COLLATE latin1_spanish_ci DEFAULT 'NAO',
  PRIMARY KEY (`CODIGO`) USING BTREE
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `w_atendimentos_historico` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `CODIGO_ATENDIMENTO` int NOT NULL,
  `MENSAGEM` mediumtext CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL,
  `DATA_HORA` datetime NOT NULL,
  PRIMARY KEY (`CODIGO`) USING BTREE,
  KEY `FK_2ce701c7fcec40955203ea101b0` (`CODIGO_ATENDIMENTO`) USING BTREE,
  CONSTRAINT `FK_2ce701c7fcec40955203ea101b0` FOREIGN KEY (`CODIGO_ATENDIMENTO`) REFERENCES `w_atendimentos` (`CODIGO`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `w_mensagens` (
  `CODIGO` int NOT NULL AUTO_INCREMENT,
  `CODIGO_ATENDIMENTO` int DEFAULT NULL,
  `CODIGO_NUMERO` int DEFAULT NULL,
  `CODIGO_OPERADOR` int NOT NULL,
  `TIPO` varchar(30) CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL,
  `MENSAGEM` text CHARACTER SET latin1 COLLATE latin1_spanish_ci,
  `FROM_ME` tinyint NOT NULL,
  `DATA_HORA` datetime NOT NULL,
  `TIMESTAMP` bigint NOT NULL,
  `ID` varchar(255) CHARACTER SET latin1 COLLATE latin1_spanish_ci NOT NULL,
  `ID_REFERENCIA` varchar(255) CHARACTER SET latin1 COLLATE latin1_spanish_ci DEFAULT NULL,
  `STATUS` enum('PENDING','SENT','RECEIVED','READ') CHARACTER SET latin1 COLLATE latin1_spanish_ci DEFAULT 'PENDING',
  `LOCAL_ID` varchar(255) DEFAULT NULL,
  PRIMARY KEY (`CODIGO`) USING BTREE,
  KEY `FK_mensagem_contato` (`CODIGO_NUMERO`) USING BTREE,
  KEY `FK_5e2327dfc78e614af1f55aa78af` (`CODIGO_ATENDIMENTO`) USING BTREE,
  CONSTRAINT `FK_5e2327dfc78e614af1f55aa78af` FOREIGN KEY (`CODIGO_ATENDIMENTO`) REFERENCES `w_atendimentos` (`CODIGO`) ON DELETE CASCADE,
  CONSTRAINT `FK_mensagem_contato` FOREIGN KEY (`CODIGO_NUMERO`) REFERENCES `w_clientes_numeros` (`CODIGO`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

CREATE TABLE `w_pesquisa_contato` (
  `id` int NOT NULL AUTO_INCREMENT,
  `customer_id` int DEFAULT '0',
  `contact_method` varchar(50) DEFAULT NULL,
  `ask_date` datetime NOT NULL,
  `answer_date` datetime DEFAULT NULL,
  `attendance_id` int DEFAULT NULL,
  PRIMARY KEY (`id`) USING BTREE,
  KEY `FK_PESQUISA_CLIENTE` (`customer_id`) USING BTREE,
  KEY `FK_PESQUISA_ATENDIMENTO` (`attendance_id`) USING BTREE,
  CONSTRAINT `FK_PESQUISA_ATENDIMENTO` FOREIGN KEY (`attendance_id`) REFERENCES `w_atendimentos` (`CODIGO`) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `FK_PESQUISA_CLIENTE` FOREIGN KEY (`customer_id`) REFERENCES `clientes` (`CODIGO`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

SET SESSION sql_mode = @infotec_previous_sql_mode;

ALTER TABLE `operadores`
  ADD COLUMN `limite_diario_agendamento` int DEFAULT NULL,
  ADD COLUMN `PERMITE_ALTERAR_CODIGOERP` char(1) DEFAULT 'N',
  ADD COLUMN `PERMITE_CHAT_INTERNO` char(1) DEFAULT 'N',
  ADD COLUMN `PERMITE_AGENDA_MASSA` char(1) DEFAULT 'N',
  ALGORITHM=INSTANT;

ALTER TABLE `operadores_status`
  ADD COLUMN `DATA` datetime DEFAULT NULL,
  ALGORITHM=INSTANT;

ALTER TABLE `parametros`
  ADD COLUMN `PERMITE_ALTERAR_PAUSA` enum('S','N') DEFAULT NULL,
  ADD COLUMN `AGENDA_PRIORIDADE_SUPER` char(1) DEFAULT 'S',
  ADD COLUMN `CAMPO_ATIVO_RESPEITA_ARQUIVO` enum('S','N') DEFAULT 'N',
  ADD COLUMN `PERMITE_FINALIZAR_SEM_OBS` char(1) DEFAULT 'N',
  ALGORITHM=INSTANT;

ALTER TABLE `resultados`
  ADD COLUMN `WHATS_ACAO` varchar(50) DEFAULT NULL,
  ADD COLUMN `WHATS_URGENCIA_AGENDAMENTO` enum('MUITO_ALTA','ALTA','MEDIA','NORMAL') DEFAULT NULL,
  ADD COLUMN `WHATS_ALTERAR_AGENDAMENTO` tinyint NOT NULL DEFAULT '0',
  ADD COLUMN `FUNIL_STAGE` varchar(50) DEFAULT NULL,
  ALGORITHM=INSTANT;
