# End-to-end test

Checks the goal with real contracts: after a run of the pinner, a fresh IPFS
node fetches each metadata file by the hash in the **on-chain** bytecode, and
each source file by the IPFS URL in that metadata. The bytes must equal the
database rows.

It also runs the metadata repair script of the Sourcify database first,
because some stored metadata texts differ from the compiler's text (non-ASCII
characters), and their hash does not match the bytecode until the repair.

## Steps

```bash
# 1. Sample: 8 mainnet contracts with non-ASCII metadata and 8 without
#    (BigQuery, about 81 GB scanned), then their data from the Sourcify API.
node run-query.js e2e/sample.sql > sample.json
npx tsx e2e/fetch.ts sample.json e2e/seed.json
npx tsx e2e/hashes.ts e2e/seed.json          # which stored texts differ from the bytecode hash

# 2. Local database with the columns that the pinner and the repair script read.
docker run -d --name pinner-e2e-db -e POSTGRES_PASSWORD=e2e -e POSTGRES_DB=sourcify \
  -p 127.0.0.1:55432:5432 postgres:16-alpine
docker exec -i pinner-e2e-db psql -U postgres -d sourcify < e2e/schema.sql
PGHOST=127.0.0.1 PGPORT=55432 PGUSER=postgres PGPASSWORD=e2e PGDATABASE=sourcify \
  npx tsx e2e/seed.ts e2e/seed.json

# 3. Repair script (Sourcify repo, services/database).
POSTGRES_HOST=127.0.0.1 POSTGRES_PORT=55432 POSTGRES_DB=sourcify POSTGRES_USER=postgres \
  POSTGRES_PASSWORD=e2e node schema-updates/restore-compiler-metadata-text.mjs

# 4. Pin on the Filecoin calibration network, as the read-only role.
export PGHOST=127.0.0.1 PGPORT=55432 PGUSER=ipfs_pinner PGPASSWORD=pinner PGDATABASE=sourcify
MODE=backfill FILECOIN_NETWORK=calibration PROVIDER_IDS=... PRIVATE_KEY=... \
  STATE_DIR=e2e-state npx tsx src/run.ts

# 5. Fresh Kubo node, then the check.
docker run -d --name pinner-e2e-kubo -p 127.0.0.1:5101:5001 ipfs/kubo:v0.43.1
KUBO_API=http://127.0.0.1:5101 npx tsx e2e/check.ts e2e/seed.json

# 6. Monitor, unpin, and the piece states.
MODE=monitor ... npx tsx src/run.ts
MODE=unpin ... npx tsx src/run.ts            # after a DELETE and a request in e2e-state/unpin/requests/
npx tsx e2e/pieces.ts <dataSetId>
```

## Result on 2026-12-07 (calibration, provider 2, data set 55118)

| Step | Result |
|---|---|
| sample | 16 contracts, 15 distinct compilations, 101 distinct source files |
| stored text vs bytecode hash before the repair | 8 of 8 non-ASCII contracts differ, 8 of 8 ASCII contracts match |
| repair script | 7 rows fixed (the 7 distinct non-ASCII compilations), 0 left |
| pin | one CAR file, 116 files, one piece, IPNI confirmed the root |
| Kubo fetch by on-chain hash | 15 of 15 metadata files byte-equal; 135 of 135 source files byte-equal (one needed a second try right after the upload) |
| monitor | passed: 20 files in IPNI and served with the right sha256, piece active, runway 1072 days |
| unpin of one deleted row | replacement CAR file with 115 rows active; old piece `PENDING_REMOVAL`; the key whose row still exists stayed pinned |

The test ran with one provider. With filecoin-pin 2.4.0 (Synapse SDK 2.0.2),
the creation of a new data set fails with `InvalidSignature` at providers
whose payment address differs from their worker address. Synapse SDK 3.1.0
fixes this ("sign data set creation with the registered payee",
FilOzone/synapse-sdk PR 1180); filecoin-pin `main` uses it, but no release has
it yet. Repeat the test with two providers when filecoin-pin 3.0.0 is out.
