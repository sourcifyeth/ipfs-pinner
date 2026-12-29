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

### Two providers, calibration and mainnet (2026-12-08)

filecoin-pin 2.4.0 (Synapse SDK 2.0.2) cannot create a new data set at a
provider whose payment address differs from its worker address: the contract
answers `InvalidSignature`. Synapse SDK 3.1.0 fixes this ("sign data set
creation with the registered payee", FilOzone/synapse-sdk PR 1180). The runs
below used filecoin-pin `main` (commit 228dc43, Synapse SDK 3.1.0), built
locally. The pinner code needed no change for it.

| Step | Calibration, providers 2 and 9 | Mainnet, providers 38 and 36 |
|---|---|---|
| pin | new data sets 61413 and 61412, piece at both | new data sets 2078 and 2077, piece at both |
| Kubo fetch by on-chain hash | 150 of 150 files byte-equal | 150 of 150 files byte-equal, all on the first try |
| monitor (20 files, both providers) | passed, after the fix for 429 answers | passed |
| unpin | replacement active at both, old piece `PENDING_REMOVAL` at both | not run |

Cost on mainnet: 0.072 USDFC for the two new data sets, 0.0001 FIL gas;
then 0.24 USDFC per month while the two data sets exist.

A stop during the unpin run, after the upload and before the manifest write,
left the replacement piece twice in each calibration data set. Fixed: before
an upload, the job computes the piece CID and uses the active copies in its
data sets; a removal removes every active piece ID with that piece CID.
Checked on 2026-12-08: a second mainnet backfill with fresh state uploaded
nothing and used the pieces in data sets 2077 and 2078; `e2e/remove.ts`
scheduled the removal of both copies (IDs 1 and 2) in each calibration data set.

### filecoin-pin 3.1.0 from npm (2026-12-29)

The pinner now uses the released filecoin-pin 3.1.0 (Synapse SDK 3.3). Run on
calibration with providers 2 and 9 and a new `DATA_SET_SOURCE`, so that the
run must create new data sets:

| Step | Result |
|---|---|
| pin | new data sets 65581 and 65582, piece at both, 118 files |
| pin again with fresh state | found the piece at both providers, uploaded nothing |
| Kubo fetch by on-chain hash | 150 of 150 files byte-equal (two files needed a second try) |
| monitor (20 files, both providers) | passed |
| unpin of one deleted row | replacement piece active at both, old piece `PENDING_REMOVAL` at both; a key whose row still exists stayed pinned |

These files were also in the older calibration pieces, so the Kubo fetch alone
does not prove that the new pieces serve them.

### Stops, a missing copy, and equal files (calibration, 2026-12-29)

Run with the journal (`src/journal.ts`), providers 2 and 9, data set tag
`sourcify-ipfs-pinner-journal`:

| Case | Result |
|---|---|
| `kill -9` of a backfill after both providers had the piece, before the manifest write; then unpin of a row of that piece | unpin finished the upload first, without a new upload, and then found the row |
| the deleted row has the same text as another row, so the new CAR file is the same piece | the piece stayed active at both providers, only the manifest changed |
| `kill -9` after the transaction of provider 2, before provider 9; then a new row arrives | the next run stored the first piece only at provider 9, and the new row as its own piece at both |
| unpin of a row with its own text | replacement at both, old piece removed at both, confirmed by a new read of the chain |
| monitor with an empty state store, and without a daily job | fails, as it must |
| RPC address with a key that cannot be reached | the key is not in the log |

After the second review (tag `sourcify-ipfs-pinner-r2`):

| Case | Result |
|---|---|
| provider 9 refuses the piece (the test deposit was too low), then a row of it is deleted and unpin runs | the backfill fails; unpin removes the copy at provider 2 and keeps the request open |
| backfill, unpin of a row, first daily run, monitor | all pass; the old piece is removed at both |

The first monitor run failed for one file: IPNI (cid.contact) keeps an answer
for about 2 hours, and an earlier test had asked for that file too soon. The
next run passed. In production the monitor runs 6 hours after the daily job.
