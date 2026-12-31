import * as fs from "fs";
import * as yaml from "js-yaml";

export interface Environment {
    name: string;
    subdomain?: string;
    branch: string;
    // Fully-qualified host this environment serves (`<subdomain>.<domain>`, or
    // the bare domain for production).
    domain: string;
    // Present iff the config has a top-level `site:` block. Each environment
    // gets its own stack, bucket, and distribution.
    site?: {
        stackName: string;
        bucketName: string;
    };
    // Present iff the config has a top-level `api:` block and this environment
    // doesn't opt out with `api.enabled: false`.
    api?: {
        stackName: string;
        // Always api.<environment domain>.
        domain: string;
        env: Record<string, string>;
        // Env var key -> SSM SecureString parameter name. The function receives
        // the name as <KEY>_PARAM and reads the value at runtime.
        secrets: Record<string, string>;
        // API Gateway throttling on the stage, shared by every client. Unset
        // means only the account-wide default applies. See README's
        // "Limiting traffic".
        throttle?: ApiThrottle;
        // Reserved concurrency for the API function: at most this many
        // instances (and their database connections) at once. Unset means
        // the function shares the account's unreserved pool.
        maxConcurrency?: number;
        // CloudFront and AWS WAF in front of the API (src/api-waf.ts). Unset
        // means neither. See README's "Web application firewall".
        waf?: ApiWaf;
    };
    // Present iff the config has a top-level `database:` block and this
    // environment has an API and doesn't opt out with `database.enabled:
    // false`. One RDS instance per environment, in its own stack; see
    // docs/database.md.
    database?: {
        stackName: string;
        // Major version only, e.g. "18"; RDS applies minor versions.
        postgresVersion: string;
        instanceClass: string;
        storageGb: number;
        // Storage autoscaling ceiling.
        maxStorageGb: number;
        backupRetentionDays: number;
    };
}

export interface ApiThrottle {
    // Steady requests per second.
    rate: number;
    // Requests absorbed at once above the rate.
    burst: number;
}

// A method and path a WAF rule applies to, from "[METHOD ]/path[/*]".
export interface WafRoute {
    // Unset means every method except OPTIONS: limiting or challenging a CORS
    // preflight breaks the browser call behind it.
    method?: string;
    // Lowercase, since rules match the lowercased path. For a prefix route
    // it's what precedes the "*", with its trailing slash.
    path: string;
    prefix: boolean;
}

export type WafLogAction = "block" | "challenge" | "count";

export interface ApiWaf {
    // count: rules only count and label what they match. enforce: they act.
    mode: "count" | "enforce";
    // Short names; keys of WAF_MANAGED_GROUPS.
    managed: WafManagedGroup[];
    rateLimits: {
        name: string;
        // Empty means every route.
        routes: WafRoute[];
        limit: number;
        windowSeconds: number;
    }[];
    challenge?: {
        routes: WafRoute[];
        immunitySeconds: number;
        tokenDomains: string[];
    };
    accountCreation?: {
        // Exactly as written: AWS's rule group takes the path as is.
        path: string;
        route: WafRoute;
        // JSON pointers into the request body.
        fields: { email: string; password: string };
    };
    logs?: {
        keepDays: number;
        only: WafLogAction[] | "all";
    };
    alarms?: { notify: string[] };
}

// AWS managed rule groups with no charge beyond WAF's base request fee.
export const WAF_MANAGED_GROUPS = {
    "ip-reputation": "AWSManagedRulesAmazonIpReputationList",
    "anonymous-ip": "AWSManagedRulesAnonymousIpList",
    "known-bad-inputs": "AWSManagedRulesKnownBadInputsRuleSet",
} as const;
export type WafManagedGroup = keyof typeof WAF_MANAGED_GROUPS;

export interface Config {
    slug: string;
    domain: string;
    name: string;
    www: boolean;
    aws: {
        region: string;
        hostedZoneId: string;
    };
    environments: Environment[];
    // A client.yaml only deploys a static site if it says so explicitly — the
    // API repo's client.yaml shares slug/domain/environments but has no site.
    site?: {
        publicEnv: Record<string, string>;
        // Patterns (JavaScript regular expressions, matched against the whole
        // path) for a single-page app's parameterised routes. Matching
        // extensionless paths are served the SPA shell (/404.html) with a 200
        // instead of a 404. Unset for sites without client-side routes.
        spaRoutes?: string[];
    };
    // Build/runtime settings shared by every environment's API stack. The
    // deploy workflow builds one binary from these and every environment runs it.
    api?: {
        // Directory containing go.mod, relative to the repo root.
        module: string;
        // Package to build, relative to module.
        main: string;
        architecture: "arm64" | "x86_64";
        memoryMb: number;
        timeoutSeconds: number;
        // Migration package, relative to module. When set, each API stack runs
        // it as a deploy-time trigger before updating the API function.
        migrate?: {
            main: string;
            timeoutSeconds: number;
        };
    };
    github?: {
        org: string;
        repos: string[];
    };
    // SES identities the API functions may send from. Identities are
    // account-wide, so there's one stack per client, not per environment.
    // See README's "Sending email".
    email?: {
        stackName: string;
        identities: EmailIdentity[];
        // Set by email.suppress: a configuration set, named after the stack,
        // that every identity sends through by default. SES stops sending to
        // addresses that bounced or complained, for the listed reasons.
        configurationSet?: {
            name: string;
            suppress: EmailSuppressionReason[];
        };
        // Set by email.alarms: who's emailed when the account's bounce or
        // complaint rate reaches these percentages.
        alarms?: {
            notify: string[];
            bouncePercent: number;
            complaintPercent: number;
        };
        // Set by email.dmarc: the domain's DMARC record, published in the
        // hosted zone.
        dmarc?: {
            policy: DmarcPolicy;
            // Where receivers send aggregate reports; may be empty.
            reports: string[];
        };
    };
}

export type EmailSuppressionReason = "bounce" | "complaint";
export type DmarcPolicy = "none" | "quarantine" | "reject";

// A domain identity covers every address at the domain and is verified with
// DKIM records in the hosted zone; an address identity is verified by a link
// AWS emails to it.
export interface EmailIdentity {
    name: string;
    kind: "domain" | "address";
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const LABEL_RE = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
const STACK_NAME_RE = /^[A-Za-z][A-Za-z0-9-]*$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Set by the API stack itself, or reserved by the Lambda runtime.
const RESERVED_ENV_KEYS = new Set(["ALLOWED_ORIGINS", "ENVIRONMENT", "API_DOMAIN"]);
const RESERVED_ENV_PREFIXES = [
    "AWS_",
    "LAMBDA_",
    "_",
    // Parameters and Secrets Lambda Extension settings, set by the API stack.
    "PARAMETERS_SECRETS_EXTENSION_",
    "SSM_PARAMETER_STORE_",
    "SECRETS_MANAGER_",
];
// Hierarchical SSM names only, so the parameter ARN is simply
// arn:...:parameter<name>.
const SSM_NAME_RE = /^(\/[A-Za-z0-9_.-]+)+$/;
// API Gateway HTTP API caps integration timeouts at 30s.
const MAX_API_TIMEOUT_SECONDS = 30;
// Lambda allows 15 minutes, but the trigger provider that waits on the
// migration is itself a Lambda capped at 15 minutes, and needs headroom.
const MAX_MIGRATE_TIMEOUT_SECONDS = 600;

// Where a database stack publishes what its API stack needs. api-deploy.yml
// reads them and hands them to the CDK app as API_DATABASE_PARAMETERS; see
// docs/database.md ("Wiring the API stacks to the database").
export const DATABASE_PARAMETERS = ["host", "port", "resource-id", "secret-arn"] as const;
export type DatabaseParameter = (typeof DATABASE_PARAMETERS)[number];
export function databaseParameterPrefix(stackName: string): string {
    return `/cloudbuilder/${stackName}/`;
}

// Set by the API stack for environments with a database; see docs/database.md.
const DATABASE_ENV_KEYS = ["DB_HOST", "DB_PORT", "DB_NAME", "DB_USER", "DB_SECRET_ARN"];
const POSTGRES_MAJOR_RE = /^[1-9][0-9]*$/;
const INSTANCE_CLASS_RE = /^db\.[a-z0-9-]+\.[a-z0-9]+$/;
// Deliberately loose: SES itself rejects anything it can't verify.
const EMAIL_ADDRESS_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// SES's limit on configuration set names.
const CONFIGURATION_SET_NAME_MAX = 64;
// The rates, in percent, at which SES reviews an account. Alarms default to
// half, so there's time to act before it does.
export const SES_REVIEW_PERCENT = { bounce: 5, complaint: 0.1 };
const DEFAULT_ALARM_PERCENT = { bounce: 2.5, complaint: 0.05 };

// gp3 limits for RDS for PostgreSQL.
const MIN_STORAGE_GB = 20;
const MAX_STORAGE_GB = 65536;

// API Gateway and CloudFront both accept these. OPTIONS is left out on
// purpose; see WafRoute.
const WAF_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const WAF_WINDOWS: Record<string, number> = { "1m": 60, "2m": 120, "5m": 300, "10m": 600 };
const WAF_LOG_ACTIONS: WafLogAction[] = ["block", "challenge", "count"];
// The longest string a WAF byte match takes.
const WAF_PATH_MAX = 200;
// WAF's limits for a rate-based rule and for a challenge's immunity time.
const WAF_RATE_LIMIT = { min: 10, max: 2_000_000_000 };
const WAF_IMMUNITY_SECONDS = { min: 300, max: 259_200 };
// Retention periods CloudWatch Logs accepts.
const LOG_RETENTION_DAYS = [
    1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653,
];
const DOMAIN_RE = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

type DatabaseSettings = Omit<NonNullable<Environment["database"]>, "stackName">;

// Parses one level of database settings (top-level or per-environment),
// falling back to `defaults` for anything unset.
function parseDatabaseSettings(raw: any, defaults: DatabaseSettings, where: string): DatabaseSettings {
    const postgresVersion =
        raw.postgres_version === undefined ? defaults.postgresVersion : String(raw.postgres_version);
    if (!POSTGRES_MAJOR_RE.test(postgresVersion)) {
        throw new Error(`client.yaml: ${where}.postgres_version "${postgresVersion}" must be a major version like "18"`);
    }
    const instanceClass = raw.instance_class ?? defaults.instanceClass;
    if (typeof instanceClass !== "string" || !INSTANCE_CLASS_RE.test(instanceClass)) {
        throw new Error(`client.yaml: ${where}.instance_class "${instanceClass}" must be an RDS instance class like "db.t4g.micro"`);
    }
    return {
        postgresVersion,
        instanceClass,
        storageGb: parseIntInRange(raw.storage, defaults.storageGb, MIN_STORAGE_GB, MAX_STORAGE_GB, `${where}.storage`),
        maxStorageGb: parseIntInRange(raw.max_storage, defaults.maxStorageGb, MIN_STORAGE_GB, MAX_STORAGE_GB, `${where}.max_storage`),
        // 0 would turn off automated backups, which are the disaster plan
        // for a bad migration.
        backupRetentionDays: parseIntInRange(raw.backup_retention, defaults.backupRetentionDays, 1, 35, `${where}.backup_retention`),
    };
}

function parsePackagePath(raw: unknown, where: string): string {
    if (typeof raw !== "string" || !raw.startsWith("./") || raw.split("/").includes("..")) {
        throw new Error(`client.yaml: ${where} "${raw}" must be a package path like "./cmd/lambda", relative to api.module`);
    }
    return raw;
}

function parseEnvKeys(raw: unknown, where: string): [string, unknown][] {
    if (raw === undefined) return [];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`client.yaml: ${where} must be a mapping`);
    }
    const entries = Object.entries(raw);
    for (const [key] of entries) {
        if (!ENV_KEY_RE.test(key)) {
            throw new Error(`client.yaml: ${where} key "${key}" is not a valid env var name`);
        }
        if (
            RESERVED_ENV_KEYS.has(key) ||
            RESERVED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
        ) {
            throw new Error(`client.yaml: ${where} key "${key}" is reserved`);
        }
    }
    return entries;
}

function parseEnvVars(raw: unknown, where: string): Record<string, string> {
    return Object.fromEntries(
        parseEnvKeys(raw, where).map(([key, value]) => [key, String(value)]),
    );
}

function parseSecrets(raw: unknown, where: string): Record<string, string> {
    return Object.fromEntries(
        parseEnvKeys(raw, where).map(([key, value]) => {
            if (typeof value !== "string" || !SSM_NAME_RE.test(value)) {
                throw new Error(
                    `client.yaml: ${where}.${key} must be an SSM parameter name like "/client/api/key" (never the secret value itself)`,
                );
            }
            return [key, value];
        }),
    );
}

// Parses an optional `throttle: { rate, burst }` mapping. Both are required
// when it's set; API Gateway takes a fractional rate but a whole burst.
function parseThrottle(raw: unknown, where: string): ApiThrottle | undefined {
    if (raw === undefined) return undefined;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`client.yaml: ${where} must be a mapping with rate and burst`);
    }
    const { rate, burst } = raw as { rate?: unknown; burst?: unknown };
    if (typeof rate !== "number" || !(rate > 0)) {
        throw new Error(`client.yaml: ${where}.rate must be a number of requests per second above 0`);
    }
    if (typeof burst !== "number" || !Number.isInteger(burst) || burst < 1) {
        throw new Error(`client.yaml: ${where}.burst must be a whole number of requests, at least 1`);
    }
    return { rate, burst };
}

// Parses an optional reserved concurrency. 0 would stop the function
// entirely, so it starts at 1; the upper bound depends on the account's quota,
// which synth can't see, so too high a value fails at deploy time instead.
function parseMaxConcurrency(raw: unknown, where: string): number | undefined {
    if (raw === undefined) return undefined;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
        throw new Error(`client.yaml: ${where} must be a whole number of instances, at least 1`);
    }
    return raw;
}

function parseMapping(raw: unknown, where: string, keys: string[]): Record<string, unknown> {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`client.yaml: ${where} must be a mapping`);
    }
    // A misspelled key here would silently leave a protection off.
    for (const key of Object.keys(raw)) {
        if (!keys.includes(key)) {
            throw new Error(`client.yaml: ${where} has an unknown key "${key}" (known: ${keys.join(", ")})`);
        }
    }
    return raw as Record<string, unknown>;
}

function parseNonEmptyList(raw: unknown, where: string): unknown[] {
    if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error(`client.yaml: ${where} must be a non-empty list`);
    }
    return raw;
}

// Parses a duration like "90s", "5m", "1h" or "30d" into seconds.
function parseDuration(raw: unknown, where: string): number {
    const match = typeof raw === "string" ? /^([1-9][0-9]*)([smhd])$/.exec(raw) : null;
    if (!match) {
        throw new Error(`client.yaml: ${where} must be a duration like 5m, 1h or 30d`);
    }
    return Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[match[2] as "s" | "m" | "h" | "d"];
}

function parseWafRoute(raw: unknown, where: string): WafRoute & { rawPath: string } {
    const match = typeof raw === "string" ? /^(?:([A-Za-z]+) )?(\/\S*)$/.exec(raw) : null;
    if (!match) {
        throw new Error(`client.yaml: ${where} ${JSON.stringify(raw)} must look like "POST /v1/login" or "/v1/auth/*"`);
    }
    const [, method, rawPath] = match;
    if (method === "OPTIONS") {
        throw new Error(
            `client.yaml: ${where} "${raw}" can't be an OPTIONS route: acting on CORS preflights breaks the browser calls behind them`,
        );
    }
    if (method !== undefined && !WAF_METHODS.includes(method)) {
        throw new Error(`client.yaml: ${where} "${raw}" must use one of ${WAF_METHODS.join(", ")}, or no method`);
    }
    const prefix = rawPath.endsWith("/*");
    const path = prefix ? rawPath.slice(0, -1) : rawPath;
    // Rules see the decoded, normalized path without its query string, so a
    // route containing any of these could never match.
    if (/[*?#%{}]/.test(path) || path.includes("//") || path.split("/").some((part) => part === "." || part === "..")) {
        throw new Error(
            `client.yaml: ${where} "${raw}" must be a plain path; the only wildcard is a trailing /*`,
        );
    }
    if (Buffer.byteLength(path) > WAF_PATH_MAX) {
        throw new Error(`client.yaml: ${where} "${raw}" is longer than ${WAF_PATH_MAX} bytes`);
    }
    return { ...(method && { method }), path: path.toLowerCase(), prefix, rawPath };
}

function parseWafRoutes(raw: unknown, where: string): WafRoute[] {
    return parseNonEmptyList(raw, where).map((entry) => {
        const { rawPath: _, ...route } = parseWafRoute(entry, `${where} entry`);
        return route;
    });
}

// Parses an optional `waf` mapping. `siteDomain` is the default token domain:
// it also covers every host under it, so www.<domain> and api.<domain>.
function parseWaf(raw: unknown, where: string, siteDomain: string): ApiWaf | undefined {
    if (raw === undefined) return undefined;
    const waf = parseMapping(raw, where, [
        "mode", "managed", "rate_limits", "challenge", "account_creation", "logs", "alarms",
    ]);
    if (waf.mode !== "count" && waf.mode !== "enforce") {
        throw new Error(`client.yaml: ${where}.mode must be count or enforce`);
    }

    const managed: WafManagedGroup[] = [];
    if (waf.managed !== undefined) {
        for (const name of parseNonEmptyList(waf.managed, `${where}.managed`)) {
            if (typeof name !== "string" || !Object.hasOwn(WAF_MANAGED_GROUPS, name)) {
                throw new Error(
                    `client.yaml: ${where}.managed entry ${JSON.stringify(name)} must be one of ${Object.keys(WAF_MANAGED_GROUPS).join(", ")}`,
                );
            }
            if (managed.includes(name as WafManagedGroup)) {
                throw new Error(`client.yaml: ${where}.managed lists "${name}" more than once`);
            }
            managed.push(name as WafManagedGroup);
        }
    }

    const rateLimits: ApiWaf["rateLimits"] = [];
    if (waf.rate_limits !== undefined) {
        for (const [i, entry] of parseNonEmptyList(waf.rate_limits, `${where}.rate_limits`).entries()) {
            const at = `${where}.rate_limits[${i}]`;
            const { name, routes, limit, window } = parseMapping(entry, at, ["name", "routes", "limit", "window"]);
            // Part of the rule's name and its CloudWatch metric.
            if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) {
                throw new Error(`client.yaml: ${at}.name must be lowercase letters, digits and hyphens, at most 64`);
            }
            if (rateLimits.some((other) => other.name === name)) {
                throw new Error(`client.yaml: ${where}.rate_limits uses the name "${name}" more than once`);
            }
            if (
                typeof limit !== "number" || !Number.isInteger(limit) ||
                limit < WAF_RATE_LIMIT.min || limit > WAF_RATE_LIMIT.max
            ) {
                throw new Error(`client.yaml: ${at}.limit must be a whole number of requests, at least ${WAF_RATE_LIMIT.min}`);
            }
            if (typeof window !== "string" || !Object.hasOwn(WAF_WINDOWS, window)) {
                throw new Error(`client.yaml: ${at}.window must be one of ${Object.keys(WAF_WINDOWS).join(", ")}`);
            }
            rateLimits.push({
                name,
                routes: routes === undefined ? [] : parseWafRoutes(routes, `${at}.routes`),
                limit,
                windowSeconds: WAF_WINDOWS[window],
            });
        }
    }

    let accountCreation: ApiWaf["accountCreation"];
    if (waf.account_creation !== undefined) {
        const at = `${where}.account_creation`;
        const { route: rawRoute, fields: rawFields } = parseMapping(waf.account_creation, at, ["route", "fields"]);
        const { rawPath, ...route } = parseWafRoute(rawRoute, `${at}.route`);
        if (route.method !== "POST" || route.prefix) {
            throw new Error(`client.yaml: ${at}.route must be a single POST route, like "POST /v1/register"`);
        }
        const fields = parseMapping(rawFields, `${at}.fields`, ["email", "password"]);
        for (const key of ["email", "password"]) {
            const pointer = fields[key];
            if (typeof pointer !== "string" || !/^(\/[^/\s]+)+$/.test(pointer)) {
                throw new Error(`client.yaml: ${at}.fields.${key} must be a JSON pointer into the request body, like "/${key}"`);
            }
        }
        accountCreation = {
            path: rawPath,
            route,
            fields: { email: fields.email as string, password: fields.password as string },
        };
    }

    let challenge: ApiWaf["challenge"];
    if (waf.challenge !== undefined) {
        const at = `${where}.challenge`;
        const { routes, immunity, token_domains: rawDomains } = parseMapping(waf.challenge, at, [
            "routes", "immunity", "token_domains",
        ]);
        // AWS only serves the browser script that gets a token (challenge.js)
        // for web ACLs with a rule group like this one. Without it, a
        // single-page app has no way to pass the challenge.
        if (!accountCreation) {
            throw new Error(
                `client.yaml: ${at} requires ${where}.account_creation: AWS only provides the browser challenge script to web ACLs that have it`,
            );
        }
        const immunitySeconds = immunity === undefined ? 300 : parseDuration(immunity, `${at}.immunity`);
        if (immunitySeconds < WAF_IMMUNITY_SECONDS.min || immunitySeconds > WAF_IMMUNITY_SECONDS.max) {
            throw new Error(`client.yaml: ${at}.immunity must be from 5m to 3d`);
        }
        const tokenDomains =
            rawDomains === undefined
                ? [siteDomain.toLowerCase()]
                : parseNonEmptyList(rawDomains, `${at}.token_domains`).map((domain) => {
                      if (typeof domain !== "string" || !DOMAIN_RE.test(domain)) {
                          throw new Error(`client.yaml: ${at}.token_domains entry ${JSON.stringify(domain)} must be a lowercase domain`);
                      }
                      return domain;
                  });
        challenge = { routes: parseWafRoutes(routes, `${at}.routes`), immunitySeconds, tokenDomains };
    }
    // Its checks rely on the token the challenge makes the browser get.
    if (
        accountCreation &&
        !challenge?.routes.some(
            ({ method, path, prefix }) =>
                method === "POST" && !prefix && path === accountCreation.route.path,
        )
    ) {
        throw new Error(
            `client.yaml: ${where}.account_creation.route must also be listed in ${where}.challenge.routes`,
        );
    }

    let logs: ApiWaf["logs"];
    if (waf.logs !== undefined) {
        const at = `${where}.logs`;
        const { keep = "30d", only = WAF_LOG_ACTIONS } = parseMapping(waf.logs, at, ["keep", "only"]);
        const keepDays = parseDuration(keep, `${at}.keep`) / 86400;
        if (!LOG_RETENTION_DAYS.includes(keepDays)) {
            throw new Error(`client.yaml: ${at}.keep must be a CloudWatch Logs retention: ${LOG_RETENTION_DAYS.join(", ")} days, e.g. 30d`);
        }
        if (only !== "all") {
            for (const action of parseNonEmptyList(only, `${at}.only`)) {
                if (!WAF_LOG_ACTIONS.includes(action as WafLogAction)) {
                    throw new Error(`client.yaml: ${at}.only must be "all" or a list of ${WAF_LOG_ACTIONS.join(", ")}`);
                }
            }
        }
        logs = { keepDays, only: only === "all" ? "all" : [...new Set(only as WafLogAction[])] };
    }

    let alarms: ApiWaf["alarms"];
    if (waf.alarms !== undefined) {
        const { notify } = parseMapping(waf.alarms, `${where}.alarms`, ["notify"]);
        alarms = { notify: parseAddressList(notify, `${where}.alarms.notify`) };
    }

    return {
        mode: waf.mode,
        managed,
        rateLimits,
        ...(challenge && { challenge }),
        ...(accountCreation && { accountCreation }),
        ...(logs && { logs }),
        ...(alarms && { alarms }),
    };
}

// Parses an optional `suppress: [bounce, complaint]` list.
function parseEmailSuppress(raw: unknown): EmailSuppressionReason[] | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error(`client.yaml: email.suppress must be a non-empty list of bounce and/or complaint`);
    }
    const reasons = new Set<EmailSuppressionReason>();
    for (const reason of raw) {
        if (reason !== "bounce" && reason !== "complaint") {
            throw new Error(`client.yaml: email.suppress entries must be bounce or complaint, not ${JSON.stringify(reason)}`);
        }
        reasons.add(reason);
    }
    return [...reasons];
}

// Parses an optional `alarms: { notify, bounce_percent?, complaint_percent? }`
// mapping.
function parseEmailAlarms(raw: unknown): NonNullable<NonNullable<Config["email"]>["alarms"]> | undefined {
    if (raw === undefined) return undefined;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`client.yaml: email.alarms must be a mapping with notify`);
    }
    const {
        notify,
        bounce_percent: bouncePercent = DEFAULT_ALARM_PERCENT.bounce,
        complaint_percent: complaintPercent = DEFAULT_ALARM_PERCENT.complaint,
    } = raw as { notify?: unknown; bounce_percent?: unknown; complaint_percent?: unknown };
    return {
        notify: parseAddressList(notify, "email.alarms.notify"),
        bouncePercent: parsePercent(bouncePercent, "email.alarms.bounce_percent"),
        complaintPercent: parsePercent(complaintPercent, "email.alarms.complaint_percent"),
    };
}

// Parses an optional `dmarc: { policy?, reports? }` mapping (`dmarc: {}` for
// all defaults).
function parseEmailDmarc(raw: unknown): NonNullable<NonNullable<Config["email"]>["dmarc"]> | undefined {
    if (raw === undefined) return undefined;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`client.yaml: email.dmarc must be a mapping (use "dmarc: {}" for policy none and no reports)`);
    }
    const { policy = "none", reports } = raw as { policy?: unknown; reports?: unknown };
    if (policy !== "none" && policy !== "quarantine" && policy !== "reject") {
        throw new Error(`client.yaml: email.dmarc.policy must be none, quarantine or reject, not ${JSON.stringify(policy)}`);
    }
    if (reports === undefined) {
        return { policy, reports: [] };
    }
    const addresses = parseAddressList(reports, "email.dmarc.reports");
    for (const address of addresses) {
        // They're joined into the record as mailto: URIs, where these would
        // end or split one.
        if (/[,;!]/.test(address)) {
            throw new Error(`client.yaml: email.dmarc.reports entry "${address}" can't contain , ; or !`);
        }
    }
    return { policy, reports: addresses };
}

// Parses a non-empty list of email addresses, lowercased and deduplicated.
function parseAddressList(raw: unknown, where: string): string[] {
    if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error(`client.yaml: ${where} must be a non-empty list of email addresses`);
    }
    const addresses = new Set<string>();
    for (const address of raw) {
        if (typeof address !== "string" || !EMAIL_ADDRESS_RE.test(address)) {
            throw new Error(`client.yaml: ${where} entry ${JSON.stringify(address)} is not an email address`);
        }
        addresses.add(address.toLowerCase());
    }
    return [...addresses];
}

// Each pattern ends up inside a CloudFront Function (cloudfront-js-1.0), so
// it's kept to what that runtime and Node agree on: a plain pattern, no flags,
// anchored to a whole path.
function parseSpaRoutes(raw: unknown): string[] | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error(`client.yaml: site.spa_routes must be a non-empty list of patterns like "^/movies/[^/]+$"`);
    }
    const seen = new Set<string>();
    return raw.map((pattern) => {
        if (typeof pattern !== "string") {
            throw new Error(`client.yaml: site.spa_routes entry ${JSON.stringify(pattern)} must be a string`);
        }
        if (!pattern.startsWith("^/") || !pattern.endsWith("$")) {
            throw new Error(
                `client.yaml: site.spa_routes entry "${pattern}" must match a whole path: start with ^/ and end with $`,
            );
        }
        // Lookbehind and named groups postdate the ES5.1 regex syntax
        // cloudfront-js-1.0 is built around.
        if (pattern.includes("(?<")) {
            throw new Error(
                `client.yaml: site.spa_routes entry "${pattern}" uses lookbehind or a named group, which CloudFront Functions may not support`,
            );
        }
        try {
            new RegExp(pattern);
        } catch (error) {
            throw new Error(`client.yaml: site.spa_routes entry "${pattern}" is not a valid pattern: ${(error as Error).message}`);
        }
        if (seen.has(pattern)) {
            throw new Error(`client.yaml: site.spa_routes entry "${pattern}" is listed twice`);
        }
        seen.add(pattern);
        return pattern;
    });
}

function parsePercent(raw: unknown, where: string): number {
    if (typeof raw !== "number" || !(raw > 0) || raw > 100) {
        throw new Error(`client.yaml: ${where} must be a percentage above 0 and at most 100, e.g. 2.5`);
    }
    return raw;
}

function parseIntInRange(raw: unknown, fallback: number, min: number, max: number, where: string): number {
    if (raw === undefined) return fallback;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
        throw new Error(`client.yaml: ${where} must be an integer from ${min} to ${max}`);
    }
    return raw;
}

export function load(path: string): Config {
    const raw = yaml.load(fs.readFileSync(path, "utf-8")) as any;

    for (const key of ["slug", "domain", "aws"]) {
        if (!raw[key]) throw new Error(`client.yaml: missing required key "${key}"`);
    }

    if (!SLUG_RE.test(raw.slug)) {
        throw new Error(`client.yaml: slug "${raw.slug}" fails ${SLUG_RE}`);
    }

    for (const key of ["region", "hosted_zone_id"]) {
        if (!raw.aws[key])
            throw new Error(`client.yaml: missing required key aws.${key}`);
    }

    const www = raw.www === undefined ? true : raw.www === true;

    // V1 keys that moved under `site:` in V2. Fail loudly rather than silently
    // ignore them, or a V1 config would quietly deploy with default names.
    const moved: [boolean, string, string][] = [
        [raw.public_env !== undefined, "public_env", "site.public_env"],
        [raw.aws.stack_name !== undefined, "aws.stack_name", "site.stack_name"],
        [raw.aws.bucket_name !== undefined, "aws.bucket_name", "site.bucket_name"],
    ];
    for (const env of raw.environments ?? []) {
        for (const key of ["stack_name", "bucket_name"]) {
            moved.push([
                env[key] !== undefined,
                `environments[].${key}`,
                `environments[].site.${key}`,
            ]);
        }
    }
    for (const [present, from, to] of moved) {
        if (present) {
            throw new Error(`client.yaml: "${from}" moved to "${to}" in V2`);
        }
    }

    const rawSite = raw.site;
    if (rawSite !== undefined && (rawSite === null || typeof rawSite !== "object")) {
        throw new Error(`client.yaml: site must be a mapping (use "site: {}" for all defaults)`);
    }

    const rawApi = raw.api;
    let apiConfig: Config["api"];
    if (rawApi !== undefined) {
        if (rawApi === null || typeof rawApi !== "object") {
            throw new Error(`client.yaml: api must be a mapping`);
        }
        if (typeof rawApi.module !== "string" || !rawApi.module) {
            throw new Error(`client.yaml: missing required key api.module`);
        }
        if (rawApi.module.startsWith("/") || rawApi.module.split("/").includes("..")) {
            throw new Error(`client.yaml: api.module "${rawApi.module}" must be a path inside the repo`);
        }
        const main = parsePackagePath(rawApi.main ?? "./cmd/lambda", "api.main");
        let migrate: NonNullable<Config["api"]>["migrate"];
        if (rawApi.migrate !== undefined) {
            migrate = {
                main: parsePackagePath(rawApi.migrate, "api.migrate"),
                timeoutSeconds: parseIntInRange(
                    rawApi.migrate_timeout, 300, 1, MAX_MIGRATE_TIMEOUT_SECONDS, "api.migrate_timeout",
                ),
            };
            if (migrate.main === main) {
                throw new Error(`client.yaml: api.migrate must be a different package from api.main`);
            }
        } else if (rawApi.migrate_timeout !== undefined) {
            throw new Error(`client.yaml: api.migrate_timeout is set but api.migrate is not`);
        }
        const architecture = rawApi.architecture ?? "arm64";
        if (architecture !== "arm64" && architecture !== "x86_64") {
            throw new Error(`client.yaml: api.architecture must be "arm64" or "x86_64"`);
        }
        apiConfig = {
            module: rawApi.module,
            main,
            architecture,
            memoryMb: parseIntInRange(rawApi.memory, 256, 128, 10240, "api.memory"),
            timeoutSeconds: parseIntInRange(
                rawApi.timeout, 10, 1, MAX_API_TIMEOUT_SECONDS, "api.timeout",
            ),
            migrate,
        };
    }

    const rawDatabase = raw.database;
    let databaseDefaults: DatabaseSettings | undefined;
    if (rawDatabase !== undefined) {
        if (rawDatabase === null || typeof rawDatabase !== "object") {
            throw new Error(`client.yaml: database must be a mapping (use "database: {}" for all defaults)`);
        }
        // The API connects as the `app` role, which only the migrations can
        // create (docs/database.md, "Who creates the app user").
        if (!apiConfig?.migrate) {
            throw new Error(`client.yaml: database requires an api block with api.migrate set`);
        }
        databaseDefaults = parseDatabaseSettings(
            rawDatabase,
            {
                postgresVersion: "18",
                instanceClass: "db.t4g.micro",
                storageGb: 20,
                maxStorageGb: 100,
                backupRetentionDays: 7,
            },
            "database",
        );
    }

    if (!raw.environments) {
        throw new Error(`client.yaml: missing environments`);
    }

    const environments: Environment[] = [];
    const seenBranches = new Set<string>();
    const seenSubdomains = new Set<string | undefined>();
    const seenStackNames = new Set<string>();
    const seenBucketNames = new Set<string>();
    for (const env of raw.environments) {
        if (env.subdomain && !LABEL_RE.test(env.subdomain)) {
            throw new Error(
                `client.yaml: environments[].subdomain "${env.subdomain}" must be a single DNS label`,
            );
        }
        if (!env.branch) {
            throw new Error(
                `client.yaml: environments[].branch is required (environment "${env.name}" has none)`,
            );
        }
        if (seenBranches.has(env.branch)) {
            throw new Error(
                `client.yaml: environments[].branch "${env.branch}" is used by more than one environment`,
            );
        }
        seenBranches.add(env.branch);
        // Two environments on the same host would both claim the same Route53
        // record and CloudFront alias. This also limits production (no
        // subdomain) to a single entry.
        if (seenSubdomains.has(env.subdomain)) {
            throw new Error(
                env.subdomain
                    ? `client.yaml: environments[].subdomain "${env.subdomain}" is used by more than one environment`
                    : `client.yaml: more than one environment has no subdomain (only production may omit it)`,
            );
        }
        seenSubdomains.add(env.subdomain);

        const domain = env.subdomain ? `${env.subdomain}.${raw.domain}` : raw.domain;
        // Stack names share one namespace across site and API stacks.
        const claimStackName = (stackName: string) => {
            if (!STACK_NAME_RE.test(stackName)) {
                throw new Error(
                    `client.yaml: stack name "${stackName}" (environment "${env.name}") fails ${STACK_NAME_RE}`,
                );
            }
            if (seenStackNames.has(stackName)) {
                throw new Error(
                    `client.yaml: stack name "${stackName}" is used by more than one stack`,
                );
            }
            seenStackNames.add(stackName);
        };

        let site: Environment["site"];
        if (!rawSite) {
            if (env.site !== undefined) {
                throw new Error(
                    `client.yaml: environments[].site is set (environment "${env.name}") but there is no top-level site block`,
                );
            }
        } else {
            // Production keeps V1's names (and their V1 defaults) so an existing V1
            // production stack can be updated in place. Every other environment
            // gets its own, derived from the subdomain rather than `name` (which
            // may contain spaces).
            const stackName =
                env.site?.stack_name ??
                (env.subdomain
                    ? `${raw.slug}-${env.subdomain}-site`
                    : (rawSite.stack_name ?? `${raw.slug}-site`));
            const bucketName =
                env.site?.bucket_name ??
                (env.subdomain
                    ? `${raw.slug}-${env.subdomain}-site`
                    : (rawSite.bucket_name ?? `${raw.domain}-site`));

            claimStackName(stackName);
            if (seenBucketNames.has(bucketName)) {
                throw new Error(
                    `client.yaml: bucket name "${bucketName}" is used by more than one environment`,
                );
            }
            seenBucketNames.add(bucketName);
            site = { stackName, bucketName };
        }

        let api: Environment["api"];
        if (!rawApi) {
            if (env.api !== undefined) {
                throw new Error(
                    `client.yaml: environments[].api is set (environment "${env.name}") but there is no top-level api block`,
                );
            }
        } else {
            // api.<subdomain>.<domain> is always derived, so an environment whose
            // own subdomain is "api" would collide with production's API host.
            if (env.subdomain === "api") {
                throw new Error(
                    `client.yaml: environments[].subdomain "api" collides with the production API host api.${raw.domain}`,
                );
            }
            // Validated even when every environment overrides them.
            const defaultThrottle = parseThrottle(rawApi.throttle, "api.throttle");
            const defaultMaxConcurrency = parseMaxConcurrency(rawApi.max_concurrency, "api.max_concurrency");
            const defaultWaf = parseWaf(rawApi.waf, "api.waf", domain);
            const rawEnvApi = env.api ?? {};
            if (rawEnvApi === null || typeof rawEnvApi !== "object") {
                throw new Error(`client.yaml: environments[].api (environment "${env.name}") must be a mapping`);
            }
            if (rawEnvApi.enabled !== false) {
                const stackName =
                    rawEnvApi.stack_name ??
                    (env.subdomain
                        ? `${raw.slug}-${env.subdomain}-api`
                        : (rawApi.stack_name ?? `${raw.slug}-api`));
                claimStackName(stackName);

                const where = `environments[].api (environment "${env.name}")`;
                const envVars = {
                    ...parseEnvVars(rawApi.env, "api.env"),
                    ...parseEnvVars(rawEnvApi.env, `${where}.env`),
                };
                const secrets = {
                    ...parseSecrets(rawApi.secrets, "api.secrets"),
                    ...parseSecrets(rawEnvApi.secrets, `${where}.secrets`),
                };
                // Each secret is exposed to the function as <KEY>_PARAM (the
                // parameter name, never the value) — it must not shadow a plain
                // env var.
                for (const key of Object.keys(secrets)) {
                    if (`${key}_PARAM` in envVars) {
                        throw new Error(
                            `client.yaml: secret "${key}" (environment "${env.name}") is exposed as ${key}_PARAM, which collides with an env var of the same name`,
                        );
                    }
                }
                // An environment's own throttle replaces api.throttle whole.
                const throttle =
                    rawEnvApi.throttle !== undefined
                        ? parseThrottle(rawEnvApi.throttle, `${where}.throttle`)
                        : defaultThrottle;
                const maxConcurrency =
                    rawEnvApi.max_concurrency !== undefined
                        ? parseMaxConcurrency(rawEnvApi.max_concurrency, `${where}.max_concurrency`)
                        : defaultMaxConcurrency;
                const waf =
                    rawEnvApi.waf !== undefined
                        ? parseWaf(rawEnvApi.waf, `${where}.waf`, domain)
                        : defaultWaf;
                // CloudFront only takes web ACLs and certificates from there.
                if (waf && raw.aws.region !== "us-east-1") {
                    throw new Error(`client.yaml: api.waf requires aws.region us-east-1, not "${raw.aws.region}"`);
                }
                api = {
                    stackName,
                    domain: `api.${domain}`,
                    env: envVars,
                    secrets,
                    ...(throttle && { throttle }),
                    ...(maxConcurrency !== undefined && { maxConcurrency }),
                    ...(waf && { waf }),
                };
            }
        }

        let database: Environment["database"];
        if (!databaseDefaults) {
            if (env.database !== undefined) {
                throw new Error(
                    `client.yaml: environments[].database is set (environment "${env.name}") but there is no top-level database block`,
                );
            }
        } else {
            const rawEnvDatabase = env.database ?? {};
            const where = `environments[].database (environment "${env.name}")`;
            if (rawEnvDatabase === null || typeof rawEnvDatabase !== "object") {
                throw new Error(`client.yaml: ${where} must be a mapping`);
            }
            if (!api) {
                // Only an environment's API uses its database.
                if (env.database !== undefined) {
                    throw new Error(`client.yaml: ${where} is set but the environment has no API`);
                }
            } else if (rawEnvDatabase.enabled !== false) {
                const stackName =
                    rawEnvDatabase.stack_name ??
                    (env.subdomain
                        ? `${raw.slug}-${env.subdomain}-db`
                        : (rawDatabase.stack_name ?? `${raw.slug}-db`));
                claimStackName(stackName);
                for (const key of DATABASE_ENV_KEYS) {
                    if (key in api.env) {
                        throw new Error(
                            `client.yaml: env var "${key}" (environment "${env.name}") is reserved because the environment has a database`,
                        );
                    }
                }
                const settings = parseDatabaseSettings(rawEnvDatabase, databaseDefaults, where);
                if (settings.maxStorageGb < settings.storageGb) {
                    throw new Error(
                        `client.yaml: ${where}: max_storage (${settings.maxStorageGb}) must be at least storage (${settings.storageGb})`,
                    );
                }
                database = { stackName, ...settings };
            }
        }

        environments.push({
            name: env.name,
            subdomain: env.subdomain,
            branch: env.branch,
            domain,
            site,
            api,
            database,
        });
    }

    const rawEmail = raw.email;
    let email: Config["email"];
    if (rawEmail !== undefined) {
        if (rawEmail === null || typeof rawEmail !== "object" || Array.isArray(rawEmail)) {
            throw new Error(`client.yaml: email must be a mapping (use "email: {}" to verify just the domain)`);
        }
        // Only API functions send email, and keeping identities in the API
        // repo's client.yaml stops two repos deploying the same identities.
        if (!apiConfig) {
            throw new Error(`client.yaml: email requires an api block`);
        }
        const rawIdentities = rawEmail.identities ?? [raw.domain];
        if (!Array.isArray(rawIdentities) || rawIdentities.length === 0) {
            throw new Error(`client.yaml: email.identities must be a non-empty list`);
        }
        const seenIdentities = new Set<string>();
        const identities: EmailIdentity[] = rawIdentities.map((rawIdentity: unknown) => {
            if (typeof rawIdentity !== "string") {
                throw new Error(`client.yaml: email.identities entries must be strings`);
            }
            const name = rawIdentity.toLowerCase();
            if (seenIdentities.has(name)) {
                throw new Error(`client.yaml: email.identities lists "${name}" more than once`);
            }
            seenIdentities.add(name);
            if (name.includes("@")) {
                if (!EMAIL_ADDRESS_RE.test(name)) {
                    throw new Error(`client.yaml: email.identities entry "${name}" is not an email address`);
                }
                return { name, kind: "address" };
            }
            // Its DKIM records go in aws.hosted_zone_id, which is the zone for
            // `domain` only.
            if (name !== String(raw.domain).toLowerCase()) {
                throw new Error(
                    `client.yaml: email.identities entry "${name}" must be ${raw.domain} (the hosted zone's domain) or an email address`,
                );
            }
            return { name, kind: "domain" };
        });
        const stackName = rawEmail.stack_name ?? `${raw.slug}-email`;
        if (!STACK_NAME_RE.test(stackName)) {
            throw new Error(`client.yaml: email.stack_name "${stackName}" fails ${STACK_NAME_RE}`);
        }
        if (seenStackNames.has(stackName)) {
            throw new Error(`client.yaml: stack name "${stackName}" is used by more than one stack`);
        }
        seenStackNames.add(stackName);
        email = { stackName, identities };

        const suppress = parseEmailSuppress(rawEmail.suppress);
        if (suppress) {
            if (stackName.length > CONFIGURATION_SET_NAME_MAX) {
                throw new Error(
                    `client.yaml: email.suppress names a configuration set after the stack, so email.stack_name "${stackName}" must be at most ${CONFIGURATION_SET_NAME_MAX} characters`,
                );
            }
            email.configurationSet = { name: stackName, suppress };
        }
        const dmarc = parseEmailDmarc(rawEmail.dmarc);
        if (dmarc) {
            // The domain's mail passes DMARC through SES's DKIM signature for
            // it (SES's own SPF is for amazonses.com, not the domain), so
            // without the domain identity a strict policy would block it.
            if (!identities.some((identity) => identity.kind === "domain")) {
                throw new Error(
                    `client.yaml: email.dmarc requires ${raw.domain} in email.identities, since its DKIM signature is what lets the domain's mail pass DMARC`,
                );
            }
            email.dmarc = dmarc;
        }
        const alarms = parseEmailAlarms(rawEmail.alarms);
        if (alarms) {
            email.alarms = alarms;
        }
    }

    let github: Config["github"];
    if (raw.github) {
        if (!raw.github.org) {
            throw new Error(`client.yaml: missing required key github.org`);
        }
        if (raw.github.repos !== undefined && !Array.isArray(raw.github.repos)) {
            throw new Error(`client.yaml: github.repos must be a list`);
        }
        github = {
            org: raw.github.org,
            repos: raw.github.repos ?? [],
        };
    }

    let site: Config["site"];
    if (rawSite) {
        const publicEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawSite.public_env ?? {})) {
            if (!k.startsWith("PUBLIC_")) {
                throw new Error(
                    `client.yaml: site.public_env key "${k}" must start with PUBLIC_ or SvelteKit ignores it`,
                );
            }
            publicEnv[k] = String(v);
        }
        site = { publicEnv };
        const spaRoutes = parseSpaRoutes(rawSite.spa_routes);
        if (spaRoutes) site.spaRoutes = spaRoutes;
    }

    return {
        slug: raw.slug,
        domain: raw.domain,
        name: raw.name,
        www: www,
        aws: {
            region: raw.aws.region,
            hostedZoneId: raw.aws.hosted_zone_id,
        },
        environments: environments,
        site: site,
        api: apiConfig,
        github: github,
        email: email,
    };
}

export function resolveEnvironment(config: Config, branch: string): Environment {
    const env = config.environments.find((e) => e.branch === branch);
    if (!env) {
        const known = config.environments.map((e) => e.branch).join(", ");
        throw new Error(
            `client.yaml: no environments[] entry has branch "${branch}" (known branches: ${known})`,
        );
    }
    return env;
}
