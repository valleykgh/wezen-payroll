#!/usr/bin/env bash
set -Eeuo pipefail

AWS_REGION="us-west-1"
AWS_ACCOUNT_ID="211125653940"

CLUSTER_NAME="wezen-payroll-cluster"
SERVICE_NAME="wezen-staffing-api-service"
TASK_FAMILY="wezen-staffing-api-task"
CONTAINER_NAME="staffing-api"
ECR_REPO="wezen-staffing-api"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TASK_DEF_FILE="$SCRIPT_DIR/wezen-staffing-api-task-def.json"

TAG="${1:-$(git rev-parse --short HEAD)}"
IMAGE_URI="$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/$ECR_REPO:$TAG"

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "Missing required command: $1" >&2
    exit 1
  }
}

require_cmd aws
require_cmd docker
require_cmd jq
require_cmd git
require_cmd curl

PUBLIC_API_URL="https://api.wezenstaffing.com"

echo "0) Validating required Microsoft administrator sign-in configuration..."
SSO_ENABLED="$(jq -r '[.containerDefinitions[] | select(.name == "'"$CONTAINER_NAME"'") | .environment[]? | select(.name == "ENTRA_WEB_SSO_ENABLED") | .value][0] // empty' "$TASK_DEF_FILE")"
SSO_TENANT_ID="$(jq -r '[.containerDefinitions[] | select(.name == "'"$CONTAINER_NAME"'") | .environment[]? | select(.name == "ENTRA_WEB_TENANT_ID") | .value][0] // empty' "$TASK_DEF_FILE")"
SSO_CLIENT_ID="$(jq -r '[.containerDefinitions[] | select(.name == "'"$CONTAINER_NAME"'") | .environment[]? | select(.name == "ENTRA_WEB_CLIENT_ID") | .value][0] // empty' "$TASK_DEF_FILE")"

if [[ "$SSO_ENABLED" != "true" || ! "$SSO_TENANT_ID" =~ ^[0-9a-fA-F-]{36}$ || ! "$SSO_CLIENT_ID" =~ ^[0-9a-fA-F-]{36}$ ]]; then
  echo "Microsoft administrator sign-in must be enabled with valid tenant and client IDs in $TASK_DEF_FILE." >&2
  exit 1
fi

echo "=== Deploy Staffing API ==="
echo "Region:      $AWS_REGION"
echo "Cluster:     $CLUSTER_NAME"
echo "Service:     $SERVICE_NAME"
echo "Task family: $TASK_FAMILY"
echo "Image:       $IMAGE_URI"
echo

echo "1) Logging into ECR..."
aws ecr get-login-password --region "$AWS_REGION" \
| docker login --username AWS --password-stdin "$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com"

echo "2) Building and pushing staffing-api image for linux/amd64..."
docker buildx build \
  --platform linux/amd64 \
  -f docker/staffing-api.Dockerfile \
  -t "$IMAGE_URI" \
  --push \
  .

echo "3) Preparing new task definition JSON..."
TMP_TASK_DEF="$(mktemp)"

jq \
  --arg IMAGE_URI "$IMAGE_URI" \
  --arg CONTAINER_NAME "$CONTAINER_NAME" \
  '
  .containerDefinitions |= map(
    if .name == $CONTAINER_NAME
    then .image = $IMAGE_URI
    else .
    end
  )
  ' "$TASK_DEF_FILE" > "$TMP_TASK_DEF"

echo "4) Validating task definition JSON..."
jq . "$TMP_TASK_DEF" >/dev/null

echo "5) Registering new task definition revision..."
REGISTER_OUTPUT="$(aws ecs register-task-definition \
  --cli-input-json "file://$TMP_TASK_DEF" \
  --region "$AWS_REGION")"

NEW_TASK_DEF_ARN="$(echo "$REGISTER_OUTPUT" | jq -r '.taskDefinition.taskDefinitionArn')"
NEW_REVISION="$(echo "$REGISTER_OUTPUT" | jq -r '.taskDefinition.revision')"

echo "Registered: $NEW_TASK_DEF_ARN"

echo "6) Updating ECS service..."
aws ecs update-service \
  --cluster "$CLUSTER_NAME" \
  --service "$SERVICE_NAME" \
  --task-definition "$NEW_TASK_DEF_ARN" \
  --force-new-deployment \
  --region "$AWS_REGION" >/dev/null

echo "7) Waiting for service to stabilize..."
aws ecs wait services-stable \
  --cluster "$CLUSTER_NAME" \
  --services "$SERVICE_NAME" \
  --region "$AWS_REGION"

echo "8) Verifying active task definition..."
ACTIVE_TASK_DEF="$(aws ecs describe-services \
  --cluster "$CLUSTER_NAME" \
  --services "$SERVICE_NAME" \
  --region "$AWS_REGION" \
  --query 'services[0].taskDefinition' \
  --output text)"

echo "Active task definition: $ACTIVE_TASK_DEF"

if [[ "$ACTIVE_TASK_DEF" != "$NEW_TASK_DEF_ARN" ]]; then
  echo "Deployment did not land on expected revision." >&2
  exit 1
fi

echo "9) Printing recent ECS service events..."
aws ecs describe-services \
  --cluster "$CLUSTER_NAME" \
  --services "$SERVICE_NAME" \
  --region "$AWS_REGION" \
  --query 'services[0].events[0:10].[createdAt,message]' \
  --output table

echo "10) Verifying live Microsoft administrator sign-in configuration..."
LIVE_SSO_CONFIG="$(curl --fail --silent --show-error --retry 3 --retry-delay 2 "$PUBLIC_API_URL/api/auth/microsoft/config")"
if ! jq -e '.enabled == true and (.tenantId | type == "string") and (.clientId | type == "string") and (.redirectUri == "https://wezenstaffing.com/admin/login")' <<<"$LIVE_SSO_CONFIG" >/dev/null; then
  echo "Live Microsoft administrator sign-in verification failed; the new revision is not considered valid." >&2
  echo "$LIVE_SSO_CONFIG" | jq '{enabled,redirectUri}' >&2 || true
  exit 1
fi
echo "Microsoft administrator sign-in is enabled in the live revision."

rm -f "$TMP_TASK_DEF"

echo
echo "Staffing API deploy complete."
echo "Revision: $NEW_REVISION"
echo "Task ARN:  $NEW_TASK_DEF_ARN"
