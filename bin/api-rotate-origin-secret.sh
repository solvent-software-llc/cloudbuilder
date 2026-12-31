#!/usr/bin/env bash
# Replaces the secret x-origin-verify header that CloudFront sends an API with
# api.waf set (src/api-waf.ts), without downtime. Run by hand, with admin
# credentials for the client's account:
#
#   AWS_REGION=us-east-1 STACK=<api stack name> bin/api-rotate-origin-secret.sh
#
# The new value is stored as AWSPENDING, which the authorizer already accepts,
# then given to CloudFront, and only once that's live everywhere does it become
# AWSCURRENT and the old value stop working. If it fails partway, run it again:
# it picks up the pending value. Don't deploy the API while it's running, since
# a deploy that updates the distribution puts AWSCURRENT back in it.
#
# Secret values only ever go through private temporary files, never arguments
# (visible to other processes) or output.
set -euo pipefail

if [[ $# -gt 0 ]]; then
    echo "usage: STACK=<api stack name> $0" >&2
    exit 2
fi
: "${STACK:?STACK is required}"

HEADER=x-origin-verify
# Longer than the authorizer trusts what it last read
# (assets/api-origin-authorizer/index.mjs).
AUTHORIZER_REFRESH_SECONDS=45

umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

outputs=$(aws cloudformation describe-stacks --stack-name "$STACK" \
    --query 'Stacks[0].Outputs' --output json)
output() {
    jq -r --arg key "$1" '(. // [])[] | select(.OutputKey == $key) | .OutputValue' <<<"$outputs"
}
api_id=$(output HttpApiId)
distribution_id=$(output DistributionId)
secret_arn=$(output OriginSecretArn)
if [[ -z "$api_id" || -z "$distribution_id" || -z "$secret_arn" ]]; then
    echo "stack $STACK has no api.waf, so there's no origin secret to rotate" >&2
    exit 1
fi

version_at() {
    aws secretsmanager describe-secret --secret-id "$secret_arn" --output json |
        jq -r --arg stage "$1" \
            '.VersionIdsToStages | to_entries[] | select(.value | index($stage)) | .key'
}
current=$(version_at AWSCURRENT)
pending=$(version_at AWSPENDING)

if [[ -n "$pending" && "$pending" != "$current" ]]; then
    echo "Resuming with the value an earlier run left pending"
else
    echo "Storing a new value"
    aws secretsmanager get-random-password --password-length 64 --exclude-punctuation \
        --query RandomPassword --output text | tr -d '\n' >"$tmp/value"
    pending=$(aws secretsmanager put-secret-value --secret-id "$secret_arn" \
        --secret-string "file://$tmp/value" --version-stages AWSPENDING \
        --query VersionId --output text)
fi
aws secretsmanager get-secret-value --secret-id "$secret_arn" --version-id "$pending" \
    --query SecretString --output text | tr -d '\n' >"$tmp/value"
[[ -s "$tmp/value" ]] || { echo "the pending value is empty" >&2; exit 1; }
sleep "$AUTHORIZER_REFRESH_SECONDS"

echo "Updating CloudFront distribution $distribution_id"
aws cloudfront get-distribution-config --id "$distribution_id" --output json >"$tmp/before.json"
etag=$(jq -r .ETag "$tmp/before.json")
jq --arg header "$HEADER" --rawfile value "$tmp/value" '
    .DistributionConfig
    | [.Origins.Items[].CustomHeaders.Items[]? | select(.HeaderName | ascii_downcase == $header)] as $found
    | if ($found | length) != 1 then error("expected one \($header) origin header, found \($found | length)") else . end
    | (.Origins.Items[].CustomHeaders.Items[]? | select(.HeaderName | ascii_downcase == $header) | .HeaderValue) = $value
' "$tmp/before.json" >"$tmp/after.json"
aws cloudfront update-distribution --id "$distribution_id" --if-match "$etag" \
    --distribution-config "file://$tmp/after.json" >/dev/null
echo "Waiting for it to reach every edge location (a few minutes)"
aws cloudfront wait distribution-deployed --id "$distribution_id"

echo "Retiring the old value"
# This also labels the old version AWSPREVIOUS, which the authorizer accepts.
aws secretsmanager update-secret-version-stage --secret-id "$secret_arn" \
    --version-stage AWSCURRENT --move-to-version-id "$pending" \
    --remove-from-version-id "$current" >/dev/null
aws secretsmanager update-secret-version-stage --secret-id "$secret_arn" \
    --version-stage AWSPENDING --remove-from-version-id "$pending" >/dev/null
previous=$(version_at AWSPREVIOUS)
if [[ -n "$previous" ]]; then
    aws secretsmanager update-secret-version-stage --secret-id "$secret_arn" \
        --version-stage AWSPREVIOUS --remove-from-version-id "$previous" >/dev/null
fi
# API Gateway remembers the old value as good for up to an hour otherwise.
sleep "$AUTHORIZER_REFRESH_SECONDS"
aws apigatewayv2 reset-authorizers-cache --api-id "$api_id" --stage-name '$default'

echo "Done"
