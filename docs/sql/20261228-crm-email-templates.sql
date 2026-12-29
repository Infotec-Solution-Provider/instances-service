-- Aplicar no banco CRM de cada empresa, antes de habilitar a gravação web.
-- MySQL 5.5+. config_mail.CODIGO deve ser INT assinado, PK, em InnoDB.
-- Não altera modelos nem vínculos do Delphi. A exclusão de um modelo no
-- Delphi também apaga os metadados web e as partes dos anexos desse modelo.
-- Importadores devem manter o CODIGO e usar UPDATE, nunca REPLACE ou TRUNCATE.
CREATE TABLE IF NOT EXISTS crm_email_templates (
  template_id INT NOT NULL,
  revision INT UNSIGNED NOT NULL,
  active TINYINT UNSIGNED NOT NULL,
  locations TEXT NOT NULL,
  blocked_ids TEXT NOT NULL,
  sector_ids TEXT NOT NULL,
  profiles TEXT NOT NULL,
  editor_ids TEXT NOT NULL,
  attachment_parts SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (template_id),
  CONSTRAINT fk_crm_email_template_mail FOREIGN KEY (template_id)
    REFERENCES config_mail (CODIGO) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

-- Texto cifrado em ASCII, fracionado para max_allowed_packet de 1 MiB.
-- A numeração das partes de cada anexo agregado começa em zero.
CREATE TABLE IF NOT EXISTS crm_email_template_attachments (
  template_id INT NOT NULL,
  part SMALLINT UNSIGNED NOT NULL,
  payload MEDIUMTEXT NOT NULL,
  PRIMARY KEY (template_id, part),
  CONSTRAINT fk_crm_email_attachment_template FOREIGN KEY (template_id)
    REFERENCES crm_email_templates (template_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;
