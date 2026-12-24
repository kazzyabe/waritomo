#!/usr/bin/env bash
# Run once for a new dedicated bucket and two new service accounts.
# "deploy" only updates the job and verifies one execution, e.g. after cutover.
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${1:-}" in
  install|resume|deploy) ;;
  *) echo "Usage: bash ops/backup/setup.sh install|resume|deploy" >&2; exit 2 ;;
esac

: "${PROJECT_ID:?Set PROJECT_ID}"
: "${BACKUP_BUCKET:?Set the dedicated bucket name without gs://}"
: "${BACKUP_SECRET:?Set the Secret Manager secret name, without a version}"
: "${SECRET_VERSION:?Pin a numeric secret version}"
: "${BACKUP_SOURCE:?Choose cloudsql or neon}"
region=asia-northeast1
job=waritomo-backup
worker="$job@$PROJECT_ID.iam.gserviceaccount.com"
invoker="waritomo-schedule@$PROJECT_ID.iam.gserviceaccount.com"
[[ "$SECRET_VERSION" =~ ^[0-9]+$ ]] || exit 2
[[ "$BACKUP_SECRET" =~ ^[A-Za-z0-9_-]+$ ]] || exit 2
[[ "$BACKUP_BUCKET" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || exit 2
env_vars="BACKUP_BUCKET=$BACKUP_BUCKET"
case "$BACKUP_SOURCE" in
  cloudsql)
    : "${CLOUD_SQL_CONNECTION_NAME:?Set the source instance connection name}"
    [[ "$CLOUD_SQL_CONNECTION_NAME" =~ ^[a-z0-9-]+:[a-z0-9-]+:[a-z0-9-]+$ ]] || exit 2
    [[ "${CLOUD_SQL_CONNECTION_NAME%%:*}" == "$PROJECT_ID" ]] || exit 2
    db_flag="--set-cloudsql-instances=$CLOUD_SQL_CONNECTION_NAME"
    env_vars+=",CLOUD_SQL_CONNECTION_NAME=$CLOUD_SQL_CONNECTION_NAME"
    ;;
  neon) db_flag=--set-cloudsql-instances= ;;
  *) exit 2 ;;
esac

cloud() { gcloud --project="$PROJECT_ID" "$@"; }

if [[ $1 == install ]]; then
  : "${NOTIFICATION_CHANNEL:?Set the full resource name of an existing verified notification channel}"
  cloud services enable run.googleapis.com cloudscheduler.googleapis.com cloudbuild.googleapis.com \
    artifactregistry.googleapis.com secretmanager.googleapis.com monitoring.googleapis.com logging.googleapis.com
  cloud storage buckets create "gs://$BACKUP_BUCKET" --location="$region" \
    --uniform-bucket-level-access --public-access-prevention --soft-delete-duration=0 \
    --lifecycle-file=ops/backup/lifecycle.json
  cloud iam service-accounts create "$job" --display-name="Waritomo backup writer"
  cloud iam service-accounts create waritomo-schedule --display-name="Waritomo scheduled job invoker"
  cloud storage buckets add-iam-policy-binding "gs://$BACKUP_BUCKET" \
    --member="serviceAccount:$worker" --role=roles/storage.objectCreator
  cloud monitoring policies create --policy-from-file=ops/backup/alerts.json \
    --notification-channels="$NOTIFICATION_CHANNEL"
fi

if [[ $BACKUP_SOURCE == cloudsql ]]; then
  instance="${CLOUD_SQL_CONNECTION_NAME##*:}"
  cloud projects add-iam-policy-binding "$PROJECT_ID" --member="serviceAccount:$worker" \
    --role=roles/cloudsql.client --quiet \
    --condition="title=waritomo-backup-source,expression=resource.name == 'projects/$PROJECT_ID/instances/$instance'" >/dev/null
fi
cloud secrets add-iam-policy-binding "$BACKUP_SECRET" --member="serviceAccount:$worker" \
  --role=roles/secretmanager.secretAccessor --condition=None >/dev/null

# Allowlist build inputs. Never upload the working tree, dotenv files or dumps.
build_dir="$(mktemp -d)"
trap 'rm -rf -- "$build_dir"' EXIT
cp ops/backup/Dockerfile package.json package-lock.json "$build_dir/"
mkdir "$build_dir/src" "$build_dir/scripts"
cp src/*.js "$build_dir/src/"
cp scripts/ledger-check.js scripts/db-backup.js "$build_dir/scripts/"
cloud run jobs deploy "$job" --region="$region" --source="$build_dir" --quiet \
  --tasks=1 --parallelism=1 --max-retries=1 --task-timeout=20m --cpu=1 --memory=1Gi \
  --service-account="$worker" --set-env-vars="$env_vars" "$db_flag" \
  --set-secrets="DATABASE_URL=$BACKUP_SECRET:$SECRET_VERSION"
cloud run jobs execute "$job" --region="$region" --wait

if [[ $1 != deploy ]]; then
  cloud run jobs add-iam-policy-binding "$job" --region="$region" \
    --member="serviceAccount:$invoker" --role=roles/run.invoker
  cloud scheduler jobs create http "$job" --location="$region" --schedule="15 4 * * *" \
    --time-zone=Asia/Tokyo --http-method=POST --oauth-service-account-email="$invoker" \
    --uri="https://run.googleapis.com/v2/projects/$PROJECT_ID/locations/$region/jobs/$job:run"
fi
