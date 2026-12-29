# Deploy on Google Cloud

Replace the values in capitals. Use the region of the Cloud SQL instance, so
that the database traffic has no network cost. Do the steps in
[wallet-setup.md](wallet-setup.md) first.

```bash
PROJECT=sourcify-project
REGION=REGION_OF_CLOUD_SQL
IMAGE=$REGION-docker.pkg.dev/$PROJECT/REPOSITORY/ipfs-pinner:latest
SQL=PROJECT:REGION:INSTANCE
BUCKET=sourcify-ipfs-pinner-state
SA=ipfs-pinner@$PROJECT.iam.gserviceaccount.com
gcloud config set project "$PROJECT"

# create_job NAME MEMORY TIMEOUT SETTINGS
# "^@^" makes "@" the separator, because PROVIDER_IDS has a comma. gcloud
# accepts only one environment option per command, so all settings are in it.
create_job() {
  gcloud run jobs create "$1" --memory="$2" --task-timeout="$3" \
    --image="$IMAGE" --region="$REGION" --service-account="$SA" --max-retries=1 \
    --set-cloudsql-instances="$SQL" \
    --set-env-vars="^@^PGHOST=/cloudsql/$SQL@PGDATABASE=sourcify@PGUSER=ipfs_pinner@STATE_BUCKET=$BUCKET@FILECOIN_NETWORK=mainnet@PROVIDER_IDS=ID1,ID2@WALLET_ADDRESS=0xOWNER@$4" \
    --set-secrets="PGPASSWORD=ipfs-pinner-db-password:latest,SESSION_KEY=ipfs-pinner-session-key:latest"
}

# schedule_job NAME CRON
schedule_job() {
  gcloud scheduler jobs create http "$1-schedule" --location="$REGION" --schedule="$2" \
    --uri="https://run.googleapis.com/v2/projects/$PROJECT/locations/$REGION/jobs/$1:run" \
    --http-method=POST --oauth-service-account-email="$SA"
}

# State bucket, and the roles of the service account.
gcloud storage buckets create "gs://$BUCKET" --location="$REGION"
gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" \
  --member="serviceAccount:$SA" --role=roles/storage.objectAdmin
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="serviceAccount:$SA" --role=roles/cloudsql.client
for SECRET in ipfs-pinner-db-password ipfs-pinner-session-key; do
  gcloud secrets add-iam-policy-binding "$SECRET" \
    --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor
done

create_job ipfs-pinner          2Gi   3h  "MODE=incremental@MAX_RUN_MINUTES=150"
create_job ipfs-pinner-monitor  1Gi   30m "MODE=monitor"
create_job ipfs-pinner-backfill 2Gi   24h "MODE=backfill@MAX_BYTES_PER_SECOND=4000000@MAX_RUN_MINUTES=1380"
create_job ipfs-pinner-unpin    2Gi   3h  "MODE=unpin"

# Cloud Scheduler starts the two scheduled jobs as this service account.
for JOB in ipfs-pinner ipfs-pinner-monitor; do
  gcloud run jobs add-iam-policy-binding "$JOB" --region="$REGION" \
    --member="serviceAccount:$SA" --role=roles/run.invoker
done
schedule_job ipfs-pinner         "17 3 * * *"
schedule_job ipfs-pinner-monitor "17 9,21 * * *"
```

These commands start no upload. The two schedules start the daily job and the
monitor job at their next time, so do step 1 of "Order" on the same day.

If `RPC_URL` is set and holds an API key, store it in Secret Manager and pass
it with `--set-secrets`, not with `--set-env-vars`.

## Order

1. Run the metadata repair script of the Sourcify database
   (`services/database/schema-updates/restore-compiler-metadata-text.mjs`) on
   production first (argotorg/sourcify PR 3111, restore the compiler's metadata
   text; not merged yet on 2026-12-29). Before it, some old metadata rows hold a changed text, and
   the CID of a changed text does not match the hash in the bytecode.
2. Run the daily job once. The first run only sets its cursor to the present:
   ```bash
   gcloud run jobs execute ipfs-pinner --region="$REGION" --wait
   ```
3. Start the backfill job. It covers every row that exists at that time, and
   it continues where it stopped, so start it again until its log says
   `"stopped":false`. The monitor job fails until the first CAR file is stored.
   ```bash
   gcloud run jobs execute ipfs-pinner-backfill --region="$REGION"
   ```
4. Rows that arrive during the backfill are covered by the daily job. A row
   can be uploaded by both jobs. That is harmless.

The backfill reads about 200 GB of text (November 2026). At 4 MB per second,
the reads take about 14 hours. The uploads come on top: about 400 CAR files of
512 MiB, one after the other. At the upload speed of a test (138 MiB in 95
seconds) they take about 40 hours. So plan for 2 to 3 days, in several
executions of 23 hours at most. Watch the CPU and the disk read charts of
Cloud SQL in the first hour. To slow down, lower `MAX_BYTES_PER_SECOND` and
start the job again.

`/tmp` in Cloud Run is in memory. The job holds one CAR file there
(`CAR_MAX_BYTES`, default 512 MiB), so give it 2 GiB of memory.

## Unpin

Put a request into `unpin/requests/` (see the README), and start the job:

```bash
gcloud run jobs execute ipfs-pinner-unpin --region="$REGION" --wait
```

If a provider does not answer, the job removes the file at the other provider,
works on the other requests, and fails at the end. The request stays open
until every copy is removed, so start the job again.

## Two runs at the same time

Each run holds a lock in the state bucket (`locks/`). The daily job can run
during the backfill. The unpin job needs all locks, so stop the backfill
before you start it, and start the backfill again afterwards. A run waits up
to 15 minutes for a lock, and then fails. A killed run keeps its lock for 10
minutes.

An upload that a run did not finish stays in `pending/`. The next run of the
same mode, or an unpin run, finishes it first. If a provider is down for
days, the daily job fails every day and continues with the same CAR file when
the provider is back.

To replace a provider, change `PROVIDER_IDS`. New CAR files then go to the new
provider. There is no mode yet that copies the older CAR files to it, so the
monitor fails for them.

## Rows that change without a new created_at

The incremental job reads rows by `created_at`. Two writes change a row and
keep their `created_at`: the repair script (step 1) and the private
`replace-metadata` endpoint of the Sourcify server. After a run of the repair
script before the backfill, nothing is needed. Otherwise, put the changed
keys into a request, and the next daily run pins the new text:

```json
// pin/requests/<name>.json
{ "table": "compiled_contracts_metadata", "keys": ["<compilation_id>"] }
```

A long request is split into several CAR files, like the backfill.

## Alerts

Every job exits with a non-zero code on any error. The monitor job also exits
with code 1 when a check fails. Create two alert policies in Cloud Monitoring:

1. **A job failed.** Metric `run.googleapis.com/job/completed_execution_count`,
   label `result=failed`, more than 0.
2. **The monitor job did not run.** A job that never starts cannot fail, so
   the first alert stays silent. The monitor runs twice a day, so 25 hours
   without a success is a fault. PromQL condition:
   ```
   (sum(increase(run_googleapis_com:job_completed_execution_count{job_name="ipfs-pinner-monitor", result="succeeded"}[25h])) or vector(0)) < 1
   ```

The monitor checks the daily job: it fails when the cursor of the daily job is
older than 3 days.
