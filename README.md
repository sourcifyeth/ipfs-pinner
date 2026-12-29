# ipfs-pinner

Keeps the source files and the metadata files of Sourcify available on IPFS.

The Solidity compiler writes the IPFS hash of `metadata.json` into the
contract bytecode, and `metadata.json` lists an IPFS hash for each source
file. This job makes those hashes resolve. It is separate from the Sourcify
server and only reads two tables of the Sourcify database.

Storage is [Filecoin Pin](https://docs.filecoin.io/builder-cookbook/filecoin-pin):
each upload becomes one piece, and two storage providers keep a copy each.
The providers prove on-chain every day that they still hold the piece, serve
each file at `https://<provider>/ipfs/<cid>`, and announce every CID to IPNI
(the index that IPFS clients ask "who has this CID?").

## How it works, step by step, with contract 0x79b3…0E91

1. The daily run reads the new rows of `sources` (column `content`) and
   `compiled_contracts_metadata` (column `metadata`).
2. For a metadata row, `src/rule.ts` decides from the metadata text alone if
   the bytecode has an IPFS hash. This metadata says solc 0.8.26 and
   `bytecodeHash` `ipfs` (also the default when the setting is absent), so
   the file is pinned:
   ```
   "compiler":{"version":"0.8.26+commit.8a97fa7a"}
   "metadata":{"bytecodeHash":"ipfs"}
   ```
   Skipped: solc before 0.6.0 (Swarm hash), `bytecodeHash` `bzzr1` or `none`,
   `appendCBOR: false`, and languages other than Solidity.
3. `src/unixfs.ts` builds the IPFS blocks in the exact form that the compiler
   assumes (CIDv0, 256 KiB chunks). The file gets this CID, which is also the
   hash at the end of the on-chain bytecode:
   ```
   QmbGTVgQ969BoEYiKqmWu5uj2twBfD7ymJCfHiS6jKtmTA   (0x1220c014ed43…8435)
   ```
4. `src/car.ts` packs the blocks of all rows of the run into one CAR file (an
   archive of IPFS blocks). Its root is a directory of subdirectories, so one
   piece holds every file of the run.
5. `src/filecoin.ts` uploads the CAR file to each provider in `PROVIDER_IDS`.
   If a copy is missing, it tries again. If a copy is still missing, the run
   fails and the cursor does not move.
6. The run writes a manifest (`manifests/<name>.json`: piece CID, copies,
   one entry per row with its CID) and then moves the cursor.

A run can stop at any point. Before each upload, `src/journal.ts` writes a
pending record with the rows and the piece CID. The next run reads the same
rows again, builds the same CAR file, and stores it only at providers that do
not have it. If one of the rows changed or is gone, it removes the piece and
starts again from the cursor. A transaction of the stopped run can land late,
so the piece is removed again by each run until one hour has passed. So each
piece at a provider is known to the state store, and `unpin` finds it. The
monitor checks this.

A row can be in two CAR files (the overlap of the incremental and the backfill
run). Equal content gives equal CIDs, so this costs a little storage.

## Modes

| `MODE` | Does | Run |
|---|---|---|
| `incremental` | rows by `created_at` after the cursor and older than `LAG_MINUTES`; one CAR file | daily |
| `backfill` | all rows in primary key order, with a read rate limit; a CAR file per `CAR_MAX_BYTES` | once |
| `unpin` | removes deleted rows from IPFS (see below) | on demand |
| `monitor` | checks from outside that the files can be found and fetched (see below) | daily |

The backfill does not read by `created_at`, because millions of metadata rows
share one `created_at` value and the index cannot order them.

### Unpin

A piece cannot be changed, only removed. To remove rows, put a request in the
state store at `unpin/requests/<name>.json`:

```json
{ "table": "compiled_contracts_metadata", "keys": ["<compilation_id>"], "reason": "takedown request" }
```

The `unpin` run then:

1. ignores each key whose row still exists in the database (so a wrong request
   cannot remove live data),
2. finishes or removes the uploads that an earlier run did not finish,
3. finds each CAR file that holds a removed row,
4. builds and uploads a new CAR file from the other rows of that CAR file,
5. schedules the removal of the old piece in every data set, and reads the
   chain again to confirm it. If another CAR file is the same piece (two rows
   with the same text), the piece stays,
6. moves the request to `unpin/done/` with the result.

If one CAR file or one provider fails, the run works on the others, keeps the
affected requests open, and fails at the end. Start it again.

The run also fails, and the request stays open, if no CAR file ever had one of
the removed rows. This finds typing errors. If the key is correct (the pin rule
skipped the row, or it was deleted before the daily run), add
`"allowMissing": true` to the request.

Copies that other IPFS nodes already fetched are out of our control.

### Monitor

The `monitor` run exits with code 1 and logs an ERROR line for each failed check:

- there is at least one CAR file;
- each CAR file has a copy at each provider in `PROVIDER_IDS`;
- each copy's data set is live and not terminated, and lists the piece as active;
- no data set still has a piece that the unpin mode removed, or a piece that
  no record in the state store names;
- for a sample of files (always some from the newest CAR file): IPNI lists
  each provider for the CID, and each provider serves a block whose sha256
  matches the CID;
- the cursor of the incremental job is not older than 3 days, and no upload
  is unfinished for more than 2 days;
- the owner wallet has at least `MIN_FIL`;
- the Filecoin Pay deposit lasts at least `MIN_RUNWAY_DAYS`;
- the session key's grants last at least `MIN_SESSION_DAYS`.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `MODE` | `incremental` | see above |
| `PGHOST`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` | | database connection (read-only role: [deploy/db-role.sql](deploy/db-role.sql)) |
| `STATE_BUCKET` or `STATE_DIR` | `./state` | where cursors, manifests and unpin requests live |
| `FILECOIN_NETWORK` | `mainnet` | `mainnet` or `calibration` |
| `PROVIDER_IDS` | | comma-separated storage provider IDs, for example `4,9` |
| `WALLET_ADDRESS` + `SESSION_KEY` | | production signing: a session key that can only create data sets, add pieces and schedule removals ([deploy/wallet-setup.md](deploy/wallet-setup.md)) |
| `PRIVATE_KEY` | | test signing with the wallet key itself |
| `RPC_URL` | public endpoint | Filecoin RPC endpoint. Its value is removed from the logs, because it can hold an API key |
| `DATA_SET_SOURCE` | `sourcify-ipfs-pinner` | tag of the data sets that hold the pieces |
| `UPLOAD_DIR` | | if set, CAR files go to this folder (two fake providers) and nothing is uploaded |
| `TABLES` | both | comma-separated list |
| `BATCH_ROWS` | 500 | rows per query |
| `CAR_MAX_FILES` | 200000 | files per CAR file |
| `CAR_MAX_BYTES` | 512 MiB | content bytes per CAR file |
| `MAX_BYTES_PER_SECOND` | 0 (no limit) | read rate limit, for the backfill |
| `LAG_MINUTES` | 60 | rows younger than this wait for the next run, because a row gets its `created_at` at the start of its transaction |
| `MAX_RUN_MINUTES` | 0 (no limit) | the run uploads what it has and stops after this time |
| `MONITOR_SAMPLE` | 20 | files that the monitor fetches |
| `MIN_RUNWAY_DAYS` | 30 | monitor: minimum payment runway |
| `MIN_SESSION_DAYS` | 30 | monitor: minimum session key validity |
| `MIN_FIL` | 0.2 | monitor: minimum FIL in the owner wallet |
| `FILECOIN_PIN_TELEMETRY_DISABLED` | | `true` stops the anonymous upload counts that Filecoin Pin sends to its team |

State layout:

```
cursors/incremental.json   cursors/backfill.json
locks/<mode>.json
pending/<name>.json        pending/<name>.entries.json.gz    (uploads that are not finished)
abandoned/<name>-<time>.json  .entries.json.gz               (unfinished uploads that were removed)
manifests/<name>.json      manifests/<name>.entries.json.gz
unpin/requests/*.json      unpin/done/*.json
pin/requests/*.json        pin/done/*.json      (rows that changed without a new created_at)
```

## Develop

```bash
npm install
npm test        # CIDs against Kubo and an on-chain hash; pin, unpin and monitor with fakes
npm run typecheck
```

Deploy: [deploy/gcp.md](deploy/gcp.md). Wallet and session key: [deploy/wallet-setup.md](deploy/wallet-setup.md).
