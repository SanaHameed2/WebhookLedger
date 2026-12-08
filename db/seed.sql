-- Development seed. NOT for production. Run as wl_owner after migrations:
--   psql "$DATABASE_URL_OWNER" -f db/seed.sql
-- Intentionally empty in M1: users/tenants are created through the real registration flow (M2),
-- so there is no fake data masquerading as product functionality.
SELECT 1;
