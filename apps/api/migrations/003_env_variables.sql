-- Per-environment input variables for runs (TF_VAR_*), encrypted with the org key.
ALTER TABLE environments ADD COLUMN variables_sealed bytea;
