# Deploy on Google Cloud

Do the steps in [wallet-setup.md](wallet-setup.md) first. Then run the blocks
below from top to bottom, in one `bash` shell (in zsh, start `bash` first). Two
values are not in this file: `INSTANCE`, the name of the Cloud SQL instance, and
`DIGEST`, the digest of the image.

## 1. Image

The workflow `.github/workflows/image.yml` builds the image of `main` and
pushes it to `ghcr.io/sourcifyeth/ipfs-pinner`. Its summary page shows the
digest. Google Cloud reads the image through the Artifact Registry repository
`ghcr`, a proxy of ghcr.io.

## 2. Settings

The region is the region of the Cloud SQL instance, so that the database
traffic has no network cost.

```bash
PROJECT=sourcify-project
REGION=europe-west1
IMAGE=$REGION-docker.pkg.dev/$PROJECT/ghcr/sourcifyeth/ipfs-pinner:main@sha256:DIGEST
SQL=$PROJECT:$REGION:INSTANCE
BUCKET=sourcify-ipfs-pinner-state
SA=ipfs-pinner@$PROJECT.iam.gserviceaccount.com
gcloud config set project "$PROJECT"
```

## 3. Service account and secrets

`ipfs-pinner-session-key` comes from step 4 of wallet-setup.md. The second
command creates the password of the database user and does not show it.

```bash
gcloud iam service-accounts create ipfs-pinner --display-name="IPFS pinner"
openssl rand -hex 24 | tr -d '\n' | gcloud secrets create ipfs-pinner-db-password --data-file=-
```

## 4. Database user

Run [db-role.sql](db-role.sql) as a database admin (`psql ... -f db-role.sql`).
Then set the password in the same psql login:

```
\password ipfs_pinner
```

psql asks for the password two times. On a Mac, this command copies it from
Secret Manager to the clipboard:

```bash
gcloud secrets versions access latest --secret=ipfs-pinner-db-password | pbcopy
```

`\password` sends only a hash of the password, so the password is not in the
database log. Clear the clipboard afterwards.

## 5. Jobs and schedules

```bash
# create_job NAME MEMORY TIMEOUT SETTINGS
# "^@^" makes "@" the separator, because PROVIDER_IDS has a comma. gcloud
# accepts only one environment option per command, so all settings are in it.
create_job() {
  gcloud run jobs create "$1" --memory="$2" --task-timeout="$3" \
    --image="$IMAGE" --region="$REGION" --service-account="$SA" --max-retries=1 \
    --set-cloudsql-instances="$SQL" \
    --set-env-vars="^@^PGHOST=/cloudsql/$SQL@PGDATABASE=sourcify@PGUSER=ipfs_pinner@STATE_BUCKET=$BUCKET@FILECOIN_NETWORK=mainnet@PROVIDER_IDS=38,36@WALLET_ADDRESS=0x93b8822518495E9A376656DFd85EF925EC5B14ef@$4" \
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
  --member="serviceAccount:$SA" --role=roles/cloudsql.client --condition=None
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
monitor job at their next time.

To give a new image to the jobs, set `IMAGE` to the new digest and run:

```bash
for JOB in ipfs-pinner ipfs-pinner-monitor ipfs-pinner-backfill ipfs-pinner-unpin; do
  gcloud run jobs update "$JOB" --image="$IMAGE" --region="$REGION"
done
```

If `RPC_URL` is set and holds an API key, store it in Secret Manager and pass
it with `--set-secrets`, not with `--set-env-vars`.

## Order

1. Run the daily job once. The first run uploads nothing: it only sets its
   cursor to the present. This does not have to wait for step 2, because new
   rows hold the compiler's exact text since the server release of 2026-12-21.
   ```bash
   gcloud run jobs execute ipfs-pinner --region="$REGION" --wait
   ```
2. Before the backfill, the metadata repair script of the Sourcify database
   (`services/database/schema-updates/restore-compiler-metadata-text.mjs`,
   argotorg/sourcify PR 3111, restore the compiler's metadata text) must be
   finished on production: its last dry run shows `fixed=0`. Before it, some
   old metadata rows hold a changed text, and the CID of a changed text does
   not match the hash in the bytecode.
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
keep their `created_at`: the repair script (step 2 of "Order") and the private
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
with code 1 when a check fails. Two alerts are needed:

1. **A job failed.** This alert exists: the policy `sourcify-cloud-run-job-fails`
   reacts to every log line with `severity=ERROR` of any Cloud Run job.
2. **The monitor job did not run.** Create this policy in Cloud Monitoring. A job that never starts cannot fail, so
   the first alert stays silent. The monitor runs twice a day, so 25 hours
   without a success is a fault. PromQL condition:
   ```
   (sum(increase(run_googleapis_com:job_completed_execution_count{job_name="ipfs-pinner-monitor", result="succeeded"}[25h])) or vector(0)) < 1
   ```

The monitor checks the daily job: it fails when the cursor of the daily job is
older than 3 days.
