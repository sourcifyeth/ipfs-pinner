# Deploy on Google Cloud

Replace the values in capitals. Use the region of the Cloud SQL instance, so
that the database traffic has no network cost. Do the steps in
[wallet-setup.md](wallet-setup.md) first.

```bash
PROJECT=sourcify-project
REGION=REGION_OF_CLOUD_SQL
IMAGE=$REGION-docker.pkg.dev/$PROJECT/REPOSITORY/ipfs-pinner:latest
SQL=PROJECT:REGION:INSTANCE
SA=ipfs-pinner@$PROJECT.iam.gserviceaccount.com
COMMON="--image=$IMAGE --region=$REGION --service-account=$SA \
  --set-cloudsql-instances=$SQL \
  --set-env-vars=^@^PGHOST=/cloudsql/$SQL@PGDATABASE=sourcify@PGUSER=ipfs_pinner@STATE_BUCKET=sourcify-ipfs-pinner-state@FILECOIN_NETWORK=mainnet@PROVIDER_IDS=ID1,ID2@WALLET_ADDRESS=0xOWNER \
  --set-secrets=PGPASSWORD=ipfs-pinner-db-password:latest,SESSION_KEY=ipfs-pinner-session-key:latest \
  --max-retries=1"

# "^@^" makes "@" the separator, because PROVIDER_IDS has a comma.

# State bucket. The service account needs roles/storage.objectAdmin on it,
# roles/cloudsql.client on the project, and access to the two secrets.
gcloud storage buckets create gs://sourcify-ipfs-pinner-state --location=$REGION

# Daily job: new rows, one CAR file.
gcloud run jobs create ipfs-pinner $COMMON --memory=2Gi --task-timeout=3h \
  --update-env-vars=MODE=incremental,MAX_RUN_MINUTES=150
gcloud scheduler jobs create http ipfs-pinner-daily --location=$REGION --schedule="17 3 * * *" \
  --uri="https://run.googleapis.com/v2/projects/$PROJECT/locations/$REGION/jobs/ipfs-pinner:run" \
  --http-method=POST --oauth-service-account-email=$SA

# Monitor job, daily, after the upload.
gcloud run jobs create ipfs-pinner-monitor $COMMON --memory=512Mi --task-timeout=30m \
  --update-env-vars=MODE=monitor
gcloud scheduler jobs create http ipfs-pinner-monitor-daily --location=$REGION --schedule="17 9 * * *" \
  --uri="https://run.googleapis.com/v2/projects/$PROJECT/locations/$REGION/jobs/ipfs-pinner-monitor:run" \
  --http-method=POST --oauth-service-account-email=$SA

# Backfill job. Start it by hand. It continues where it stopped.
gcloud run jobs create ipfs-pinner-backfill $COMMON --memory=2Gi --task-timeout=24h \
  --update-env-vars=MODE=backfill,MAX_BYTES_PER_SECOND=4000000,MAX_RUN_MINUTES=1380
gcloud run jobs execute ipfs-pinner-backfill --region=$REGION

# Unpin job. Start it by hand after you put a request into unpin/requests/.
gcloud run jobs create ipfs-pinner-unpin $COMMON --memory=2Gi --task-timeout=3h \
  --update-env-vars=MODE=unpin
```

## Order

1. Run the metadata repair script of the Sourcify database
   (`services/database/schema-updates/restore-compiler-metadata-text.mjs`) on
   production first. Before it, some old metadata rows hold a changed text, and
   the CID of a changed text does not match the hash in the bytecode.
2. Run the daily job once. The first run only sets its cursor to the present.
3. Start the backfill job. It covers every row that exists at that time.
4. Rows that arrive during the backfill are covered by the daily job. A row
   can be uploaded by both jobs. That is harmless.

The backfill reads about 200 GB of text (November 2026). At 4 MB per second
this takes about 14 hours, in several executions of 23 hours at most. Watch
the CPU and the disk read charts of Cloud SQL in the first hour. To slow
down, lower `MAX_BYTES_PER_SECOND` and start the job again.

`/tmp` in Cloud Run is in memory. The job holds one CAR file there
(`CAR_MAX_BYTES`, default 512 MiB), so give it 2 GiB of memory.

## Rows that change without a new created_at

The incremental job reads rows by `created_at`. Two writes change a row and
keep its `created_at`: the repair script (step 1) and the private
`replace-metadata` endpoint of the Sourcify server. After a run of the repair
script before the backfill, nothing is needed. Otherwise, put the changed
keys into a request, and the next daily run pins the new text:

```json
// pin/requests/<name>.json
{ "table": "compiled_contracts_metadata", "keys": ["<compilation_id>"] }
```

## Alerts

Every job exits with a non-zero code on any error. The monitor job also exits
with code 1 when a check fails. Create one Cloud Monitoring alert policy on
failed executions of Cloud Run jobs
(metric `run.googleapis.com/job/completed_execution_count`, label `result=failed`).
