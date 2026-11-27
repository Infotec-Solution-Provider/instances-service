-- Apply to a verified tenant CRM database before preparing the new ordering.
-- Run the ALTER once, after checking that this column does not already exist.
CREATE TABLE IF NOT EXISTS crm_municipalities (
  id INT UNSIGNED NOT NULL,
  uf CHAR(2) NOT NULL,
  name VARCHAR(120) NOT NULL,
  PRIMARY KEY (id),
  KEY by_address (uf, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS crm_locality_priorities (
  scope VARCHAR(8) NOT NULL,
  locality VARCHAR(7) NOT NULL,
  priority INT NOT NULL,
  PRIMARY KEY (scope, locality)
) ENGINE=InnoDB DEFAULT CHARSET=ascii;

CREATE TABLE IF NOT EXISTS crm_ddd_municipality_links (
  ddd VARCHAR(2) NOT NULL,
  city_id INT NOT NULL,
  uf CHAR(2) NOT NULL,
  provider_city VARCHAR(200) NOT NULL,
  created_by INT NOT NULL,
  created_at DATETIME NOT NULL,
  PRIMARY KEY (ddd, city_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE clientes ADD COLUMN COD_MUNICIPIO_IBGE INT UNSIGNED NULL;
