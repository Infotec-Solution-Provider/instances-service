-- G05, apply in each approved tenant CRM database before enabling administration.
CREATE TABLE crm_phone_digit_rules (
  ddd CHAR(2) NOT NULL,
  mode ENUM('legacy','apply-nine','disabled') NOT NULL,
  revision INT UNSIGNED NOT NULL,
  PRIMARY KEY (ddd)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

CREATE TABLE crm_phone_digit_rule_audit (
  ddd CHAR(2) NOT NULL,
  revision INT UNSIGNED NOT NULL,
  before_mode ENUM('legacy','apply-nine','disabled') NOT NULL,
  after_mode ENUM('legacy','apply-nine','disabled') NOT NULL,
  actor_id INT UNSIGNED NOT NULL,
  changed_at DATETIME NOT NULL,
  PRIMARY KEY (ddd, revision)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;
