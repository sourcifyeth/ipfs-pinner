-- The columns of the Sourcify schema that the pinner and the metadata repair
-- script read. Types as in services/database/sourcify-database.sql.
CREATE TABLE sources (
  source_hash bytea PRIMARY KEY,
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sources_created_at ON sources (created_at);
CREATE TABLE compiled_contracts_metadata (
  compilation_id uuid PRIMARY KEY,
  metadata json NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX compiled_contracts_metadata_created_at ON compiled_contracts_metadata (created_at);
CREATE TABLE compiled_contracts (
  id uuid PRIMARY KEY,
  language varchar NOT NULL,
  runtime_code_hash bytea NOT NULL
);
CREATE TABLE code (
  code_hash bytea PRIMARY KEY,
  code bytea
);
CREATE ROLE ipfs_pinner LOGIN PASSWORD 'pinner';
GRANT SELECT ON sources, compiled_contracts_metadata TO ipfs_pinner;
ALTER ROLE ipfs_pinner SET default_transaction_read_only = on;
