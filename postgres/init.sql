-- Use a restricted role and let only local administrators use the bootstrap account.
BEGIN;
CREATE ROLE usage LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
SELECT format('ALTER ROLE usage PASSWORD %L', rolpassword)
  FROM pg_authid WHERE rolname = current_user \gexec
ALTER ROLE postgres PASSWORD NULL;
REVOKE ALL ON DATABASE usage FROM PUBLIC;
GRANT CONNECT, TEMP ON DATABASE usage TO usage;
GRANT USAGE, CREATE ON SCHEMA public TO usage;
COMMIT;
