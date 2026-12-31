// The authorizer on an API's $default route when api.waf is set
// (src/api-waf.ts). CloudFront adds a secret x-origin-verify header to every
// request it forwards; this checks it, so nobody can skip WAF by calling API
// Gateway's own hostname. API Gateway rejects requests without the header
// itself, and caches each answer for an hour per header value.
//
// Because "no" is cached too, a value that's just been rotated in must never
// be refused: bin/api-rotate-origin-secret.sh stores it as AWSPENDING before
// CloudFront sends it, and a mismatch re-reads the secret here.
import { timingSafeEqual, createHash } from "node:crypto";

const STAGES = ["AWSCURRENT", "AWSPENDING", "AWSPREVIOUS"];
// How long a read is trusted when a value matches, and the least time between
// reads when it doesn't. The second keeps a flood of made-up values from
// becoming a flood of Secrets Manager calls. The rotation script waits longer
// than either before relying on a new value or on an old one being refused.
const MAX_AGE_MS = 30 * 1000;
const MIN_REFRESH_MS = 10 * 1000;

// Hashing first gives timingSafeEqual the equal lengths it needs.
const digest = (value) => createHash("sha256").update(value).digest();

export function createHandler(readStage, now = Date.now) {
    let accepted = [];
    let readAt = -Infinity;

    async function refresh() {
        const values = await Promise.all(
            STAGES.map(async (stage) => {
                try {
                    return await readStage(stage);
                } catch (error) {
                    // Only AWSCURRENT always exists.
                    if (error.name === "ResourceNotFoundException" && stage !== "AWSCURRENT") return undefined;
                    throw error;
                }
            }),
        );
        accepted = values.filter(Boolean).map(digest);
        readAt = now();
    }

    return async (event) => {
        // Payload format 2.0 lowercases header names.
        const sent = digest(event.headers?.["x-origin-verify"] ?? "");
        const matches = () => accepted.some((value) => timingSafeEqual(value, sent));

        const age = now() - readAt;
        if (age > MAX_AGE_MS || (!matches() && age > MIN_REFRESH_MS)) {
            try {
                await refresh();
            } catch (error) {
                // A known value stays good while Secrets Manager is down.
                // Otherwise throw: API Gateway answers 500 and, unlike a
                // refusal, doesn't cache it.
                console.error("could not read the origin secret:", error.name);
                if (!matches()) throw error;
            }
        }
        return { isAuthorized: matches() };
    };
}

let handle;
export const handler = async (event) => {
    if (!handle) {
        // Part of the Lambda runtime. Imported here so tests don't need it.
        const { SecretsManagerClient, GetSecretValueCommand } = await import("@aws-sdk/client-secrets-manager");
        const client = new SecretsManagerClient({});
        handle = createHandler(async (stage) => {
            const { SecretString } = await client.send(
                new GetSecretValueCommand({ SecretId: process.env.SECRET_ARN, VersionStage: stage }),
            );
            return SecretString;
        });
    }
    return handle(event);
};
