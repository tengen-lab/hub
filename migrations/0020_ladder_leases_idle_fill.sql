ALTER TABLE ladder_leases ADD COLUMN idle_fill INTEGER NOT NULL DEFAULT 0 CHECK (idle_fill IN (0, 1));
