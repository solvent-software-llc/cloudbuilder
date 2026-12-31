# cloudbuilder

A CDK app (`bin/app.ts`) that defines these kinds of stacks:

- `github-oidc-bootstrap` (`src/oidc.ts`) — a one-time, account-wide GitHub
  Actions OIDC provider. Only ever one of these per AWS account.
- a per-client static site stack (`src/static-site.ts`) — S3 bucket, ACM
  certificate, CloudFront distribution (with a URL-rewrite function for
  clean URLs and subdomain routing), and Route53 records. Described by a
  `client.yaml` file and only synthesized when `CONFIG_PATH` is set.
- a per-environment API stack (`src/api.ts`) — a Go Lambda behind an API
  Gateway HTTP API at `api.<environment domain>`, with its own regional
  certificate and Route53 records, plus a maintenance function the route can
  be switched to. With `api.waf`, CloudFront and AWS WAF sit in front of it.
  Only synthesized when `client.yaml` has an `api:` block (normally only the
  API repo's). See "Deploying an API", "Web application firewall" and "API
  maintenance mode" below.
- a per-environment database stack (`src/database.ts`) — a publicly
  reachable RDS Postgres instance in its own small VPC, for that
  environment's API. Only synthesized when `client.yaml` has a `database:`
  block, and deployed by hand, never by a workflow. See "API database" below
  and `docs/database.md`.
- a per-repo GitHub deploy-role stack (`src/github-deploy-role.ts`) — an
  IAM role a client's GitHub Actions workflow can assume via the OIDC
  provider to deploy that client's site stack. One is synthesized per
  entry in `client.yaml`'s `github.repos` list.

Because the app can contain multiple stacks at once, `cdk` commands must
name the stack to act on explicitly — running e.g. `cdk deploy` with no
stack name and `CONFIG_PATH` set will refuse to run and list the available
stacks instead of deploying all of them.

The per-client and per-repo stacks are re-deployable — running `cdk deploy`
again after editing `client.yaml` (or the CDK source) updates the existing
stack rather than creating a new one.

## Prerequisites

- Node.js and npm installed, dependencies installed via `npm install`.
- AWS credentials for the client's target account active in your shell
  (e.g. via `AWS_PROFILE` or exported env vars), with permissions to manage
  S3, CloudFront, ACM, Route53, and (for the one-time bootstrap only) IAM.
- The target account/region must already be CDK-bootstrapped: `make
  cdk-bootstrap` from a client repo (see "Running cloudbuilder from a client
  repo"), or from a checkout:
  ```
  npx cdk bootstrap aws://<ACCOUNT_ID>/<REGION>
  ```
- An existing Route53 hosted zone for the client's domain, and its
  hosted zone ID.

## `client.yaml` schema

| Key                     | Required | Description                                                                 |
|-------------------------|----------|-------------------------------------------------------------------------------|
| `slug`                  | yes      | Lowercase, hyphenated identifier (3-32 chars). Used to name AWS resources.  |
| `domain`                | yes      | Root domain, e.g. `example.com`.                                            |
| `name`                  | no       | Human-readable client name.                                                 |
| `www`                   | no       | Also provision `www.<domain>` for the production environment (never for subdomain environments). Defaults to `true`. |
| `aws.region`            | yes      | AWS region the stack is deployed to.                                       |
| `aws.hosted_zone_id`    | yes      | Route53 hosted zone ID for `domain`.                                        |
| `site`                  | no       | Static-site settings. **Site stacks are synthesized only if this block is present** (use `site: {}` for all defaults) — an API repo's `client.yaml` omits it. |
| `site.stack_name`       | no       | Production's CloudFormation stack name. Defaults to `<slug>-site`.          |
| `site.bucket_name`      | no       | Production's S3 bucket name. Defaults to `<domain>-site` — which contains dots, so always set this explicitly (see CLAUDE.md). |
| `site.public_env`       | no       | Map of `PUBLIC_`-prefixed build-time env vars (e.g. for SvelteKit).         |
| `site.spa_routes`       | no       | For a single-page app: patterns (JavaScript regular expressions, `^/` to `$`, no lookbehind or named groups) for its parameterised routes, e.g. `"^/movies/[^/]+$"`. Matching extensionless paths are served the app's shell, `/404.html`, **with a 200**, so search engines and link previews don't see a 404. Every other missing path still gets a real 404. See "Request flow". |
| `api`                   | no       | Go API settings. **API stacks are synthesized only if this block is present** — normally only in the API repo's `client.yaml`. Each enabled environment gets an API at `api.<environment domain>`. |
| `api.module`            | yes*     | Directory containing `go.mod`, relative to the repo root. Required if `api` is set. |
| `api.main`              | no       | Package to build, relative to `api.module`. Defaults to `./cmd/lambda`.     |
| `api.migrate`           | no       | Migration package to build, relative to `api.module` (e.g. `./cmd/migrate`). When set, every deploy runs it before updating the API. See "Database migrations". |
| `api.migrate_timeout`   | no       | Migration timeout in seconds, 1–600. Defaults to `300`. Only valid with `api.migrate`. |
| `api.architecture`      | no       | `arm64` (default) or `x86_64`.                                              |
| `api.memory`            | no       | Lambda memory in MB, 128–10240. Defaults to `256`.                          |
| `api.timeout`           | no       | Lambda timeout in seconds, 1–30 (API Gateway's integration cap). Defaults to `10`. |
| `api.stack_name`        | no       | Production's API stack name. Defaults to `<slug>-api`; other environments default to `<slug>-<subdomain>-api`. |
| `api.env`               | no       | Plain env vars for the function. `AWS_`/`LAMBDA_`/`_`-prefixed keys, the Parameters and Secrets extension's `PARAMETERS_SECRETS_EXTENSION_`/`SSM_PARAMETER_STORE_`/`SECRETS_MANAGER_` prefixes, and the stack-set `ALLOWED_ORIGINS`, `ENVIRONMENT`, `API_DOMAIN` are reserved, as are `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_SECRET_ARN` in environments with a database. |
| `api.secrets`           | no       | Map of env var key → SSM `SecureString` parameter **name** (e.g. `/client/api/key`), never a value. The function receives the name as `<KEY>_PARAM` and reads the value at runtime. Its role may read exactly these parameters, one at a time (`ssm:GetParameter`) or several in one call (`ssm:GetParameters`). |
| `api.throttle`          | no       | `{ rate, burst }`: API Gateway throttling for each environment's API, in requests per second (`rate`, may be fractional) and requests absorbed at once above it (`burst`, a whole number). Shared by every client; requests over it get a 429. Unset means only AWS's account-wide default applies. See "Limiting traffic". |
| `api.max_concurrency`   | no       | Reserved concurrency for each environment's API function: the most instances (and so database connections) it can run at once. At least 1. Unset means it shares the account's pool. **Can't be set while the account is at Lambda's starting quota of 10.** See "Limiting traffic". |
| `api.waf`               | no       | Puts CloudFront and AWS WAF in front of each environment's API. Unset means neither. Requires `aws.region: us-east-1`. See "Web application firewall" for this and every key below. |
| `api.waf.mode`          | yes*     | `count` (rules only count what they match) or `enforce` (they block and challenge). Required if `api.waf` is set; start at `count`. |
| `api.waf.managed`       | no       | List of AWS managed rule groups: `ip-reputation`, `anonymous-ip`, `known-bad-inputs`. |
| `api.waf.rate_limits`   | no       | List of per-IP limits, `{ name, routes?, limit, window }`. `name` is unique (lowercase letters, digits, hyphens); `limit` is requests per window, at least 10; `window` is `1m`, `2m`, `5m` or `10m`. Without `routes` it covers every route. |
| `api.waf.challenge.routes` | yes*  | Routes that need a token proving a real browser. Required if `api.waf.challenge` is set, which itself requires `api.waf.account_creation`. |
| `api.waf.challenge.immunity` | no  | How long a token stays good, `5m` (the default) to `3d`.                    |
| `api.waf.challenge.token_domains` | no | Domains whose pages may get tokens; each covers its subdomains. Defaults to the environment's domain, which covers its `www.` and `api.`. |
| `api.waf.account_creation` | no    | `{ route, fields: { email, password } }`: AWS's paid signup-fraud checks, on that one `POST` route (also required in `challenge.routes`). Fields are JSON pointers into the request body, e.g. `/email`. |
| `api.waf.logs`          | no       | Log requests WAF acted on, `{ keep?, only? }`. `keep` is a CloudWatch Logs retention in days (default `30d`). `only` lists `block`, `challenge` and/or `count` (default: all three), or is `all` for every request. |
| `api.waf.alarms.notify` | no       | List of email addresses told when WAF blocks or challenges at least 100 requests in 5 minutes. |
| `database`              | no       | Postgres settings. **Database stacks are synthesized only if this block is present** (use `database: {}` for all defaults). Every environment with an API gets its own RDS instance. Requires `api` with `api.migrate`. See "API database". |
| `database.postgres_version` | no   | Major version only, e.g. `"18"` (the default); RDS picks and upgrades the minor version. |
| `database.instance_class` | no     | RDS instance class. Defaults to `db.t4g.micro`.                             |
| `database.storage`      | no       | Allocated gp3 storage in GB, 20–65536. Defaults to `20`.                    |
| `database.max_storage`  | no       | Storage autoscaling ceiling in GB, at least `storage`. Defaults to `100`.   |
| `database.backup_retention` | no   | Automated backup retention in days, 1–35. Defaults to `7`.                  |
| `database.stack_name`   | no       | Production's database stack name. Defaults to `<slug>-db`; other environments default to `<slug>-<subdomain>-db`. |
| `email`                 | no       | SES sending. **The email stack is synthesized only if this block is present** (use `email: {}` to verify just the domain). One stack per client, shared by every environment; every API function may send from its identities. Requires `api`. See "Sending email". |
| `email.identities`      | no       | List of SES identities to create: `domain` itself (verified with DKIM records added to the hosted zone; covers every address at the domain) and/or email addresses (each verified by a link AWS emails to it). Defaults to `[<domain>]`. Lowercased; no duplicates. |
| `email.stack_name`      | no       | The email stack's name. Defaults to `<slug>-email`.                         |
| `email.suppress`        | no       | List of `bounce` and/or `complaint`: SES stops sending to addresses that did either, through a configuration set every identity uses by default. Named after the stack, so `email.stack_name` must then be at most 64 characters. See "Bounces and complaints". |
| `email.alarms.notify`   | no       | List of email addresses alerted when the account's SES bounce or complaint rate reaches its threshold. Required if `email.alarms` is set. See "Bounces and complaints". |
| `email.alarms.bounce_percent` | no | Bounce-rate alarm threshold, in percent (above 0, at most 100). Defaults to `2.5`, half the rate at which SES reviews an account. |
| `email.alarms.complaint_percent` | no | Complaint-rate alarm threshold, in percent (above 0, at most 100). Defaults to `0.05`, half the rate at which SES reviews an account. |
| `email.dmarc`           | no       | Publish a `_dmarc.<domain>` TXT record (use `dmarc: {}` for policy `none` and no reports). Requires `domain` in `email.identities`. Fails to deploy over an existing `_dmarc` record. See "DMARC". |
| `email.dmarc.policy`    | no       | `none` (default), `quarantine` or `reject`: what receivers do with mail from the domain that fails DMARC. |
| `email.dmarc.reports`   | no       | List of addresses receivers send daily aggregate reports to (`rua`). Lowercased; can't contain `,` `;` or `!`. An address at another domain needs that domain's permission record; see "DMARC". |
| `environments`          | yes      | List of `{ name, branch, subdomain?, site?: { stack_name?, bucket_name? }, api?: { enabled?, stack_name?, env?, secrets?, throttle?, max_concurrency?, waf? }, database?: { enabled?, stack_name?, postgres_version?, instance_class?, storage?, max_storage?, backup_retention? } }`. At most one entry may omit `subdomain`: that's the production/root site. Entries with a `subdomain` serve `<subdomain>.<domain>`. With `site` set, every environment gets its own stack, bucket, and CloudFront distribution; `environments[].site.stack_name`/`bucket_name` default to `site.stack_name`/`site.bucket_name` for production and `<slug>-<subdomain>-site` otherwise. With `api` set, `environments[].api` may set `enabled: false` (no API for that environment), `stack_name`, `env`/`secrets` (merged over `api.env`/`api.secrets`), and `throttle`/`max_concurrency`/`waf` (each replacing its `api.*` counterpart whole); no environment may use the `api` subdomain. With `database` set, `environments[].database` may set `enabled: false` (no database for that environment), `stack_name`, and any `database` setting (overriding it); it's an error on an environment without an API. Each `branch`, `subdomain`, stack name, and bucket name must be unique — `branch` is what a deploy workflow run resolves against to pick this environment, and what scopes the GitHub OIDC deploy role's trust policy. V1's `public_env`, `aws.stack_name`, and `aws.bucket_name` are rejected with a pointer to their new location. |
| `github.org`            | no*      | GitHub org/user the client's repos live under. Required if `github` is set. |
| `github.repos`          | no       | List of repo names allowed to deploy this client's site. One `github-deploy-role-<slug>-<repo>` stack is synthesized per entry. Defaults to `[]`. |

See `example/client.yaml` for a working example.

## Request flow

Each environment has its own stack, bucket, and CloudFront distribution, so
a request only ever touches that environment's resources:

1. **Viewer request → `UrlRewriteFunction`** (CloudFront Function,
   `viewer-request`, code in `src/url-rewrite.ts`). Appends `index.html` to a
   trailing-slash URI or `.html` to an extensionless one (`/about` →
   `/about.html`). With `site.spa_routes`, an extensionless URI matching one
   becomes `/404.html` instead: a client-side route (`/movies/603-the-matrix`)
   has no file of its own, and fetched as an ordinary object the shell comes
   back with a 200. Every such route shares that one cache entry, which the
   deploy's invalidation already covers. Paths with a dot never match, so a
   broad pattern can't serve HTML in place of an asset. Without
   `spa_routes` the function's code is unchanged from before the option
   existed, so adding it didn't touch other clients' distributions.
2. **Cache lookup** (`CachePolicy.CACHING_OPTIMIZED`). A miss forwards to
   the origin.
3. **S3 origin (via OAC).** Found → 200. Not found → S3 returns 403
   (`BlockPublicAccess.BLOCK_ALL` + OAC).
4. **Error response.** The distribution's `errorResponses` map 403 and 404
   to `/404.html`, returned as a real 404 (a SPA route never gets here). That internal fetch skips
   `UrlRewriteFunction`, which is fine: every environment's `404.html` sits
   at its own bucket's root.

V1 served every environment from one shared bucket under key prefixes,
which needed a host→prefix map, an `X-Env-Prefix` header, an
`OriginRequestPolicy`, and a Lambda@Edge function to get step 4 right. See
`docs/v2-redesign.md`.

> **Known limitation:** the ACM certificate is created in `aws.region`, but
> CloudFront requires certificates to live in `us-east-1`. Until this is
> fixed, set `aws.region: us-east-1` in every `client.yaml`.

An API request goes straight to API Gateway at `api.<environment domain>` and
on to the function. With `api.waf`, it goes through more:

1. **CloudFront → WAF.** WAF blocks, challenges or lets the request through,
   in the order listed in "Web application firewall".
2. **CloudFront → API Gateway.** Nothing is cached, errors included. The
   request is forwarded as the client sent it, `Host` and cookies included,
   plus `CloudFront-Viewer-Address` and a secret `x-origin-verify` header.
3. **API Gateway → `OriginAuthorizer`.** Requests without the right
   `x-origin-verify` get refused, so nobody can skip WAF by calling API
   Gateway's own hostname. The answer is cached for an hour, so this function
   rarely runs.
4. **`$default` route →** the API function, or the maintenance function.

## Running cloudbuilder from a client repo

Workflows deploy the site and API stacks. The rest (CDK's bootstrap, the
GitHub OIDC provider, deploy roles, databases) are deployed by hand, from
the client repo itself, with your own AWS credentials and no cloudbuilder
checkout. Each client repo carries a copy of
[`example/Makefile`](example/Makefile) for this. Copy the file rather than
pasting from this page: recipe lines must start with a tab.

Set its variables for the repo:

| Variable | Set to |
|---|---|
| `CLOUDBUILDER_REF` | The same ref the repo's workflows pin (`@v2` / `cloudbuilder-ref: v2`), so a hand deploy runs the same CDK code as CI. |
| `DEPLOY_ROLE_STACK` | This repo's `github-deploy-role-*` stack, as `make stacks` lists it. |
| `DB` | API repo only: production's database stack (`<slug>-db`). |
| `EMAIL` | API repo only, with an `email:` block: the email stack (`<slug>-email`). |
| `AWS_REGION` | Leave as `us-east-1` (the static tier's only region). |

Then run each target with an admin profile for the client's account, e.g.
`AWS_PROFILE=acme-admin make deploy-role`:

| Target | When | What it runs |
|---|---|---|
| `make stacks` | Any time | Lists this client's stacks |
| `make cdk-bootstrap` | Once per AWS account and region | `cdk bootstrap` for the account your credentials point at |
| `make oidc-bootstrap` | Once per AWS account, from any one client repo | Deploys `github-oidc-bootstrap` (see "Account bootstrap") |
| `make deploy-role` | Once per repo, and again after changing `client.yaml`'s environments, stack names, or databases | Deploys this repo's deploy role |
| `make db-diff` / `make db-deploy` | API repo: first setup, then any database change | Diffs/deploys the database stack. `DB=<stack>` picks another environment's, e.g. `make db-deploy DB=acme-preview-db` |
| `make email-diff` / `make email-deploy` | API repo with an `email:` block: first setup, then any identity change | Diffs/deploys the email stack (see "Sending email") |

For a brand-new client account, in order:

1. `make cdk-bootstrap`
2. `make oidc-bootstrap` (skip if the account already has the provider)
3. `make deploy-role` in each client repo, then put its `RoleArn` output in
   that repo's `AWS_ROLE_ARN` variable for the workflows
4. API repo with a database: `make db-diff`, then `make db-deploy`, for each
   environment (see "API database")
5. API repo with an `email:` block: `make email-diff`, then `make email-deploy`
   (see "Sending email")
6. Push, and the workflows deploy the site and API

How it works: each target runs
`npx --allow-git=root github:solvent-software-llc/cloudbuilder#<ref> <cdk
args>`. That runs cloudbuilder's CDK app against the `client.yaml` at the
repo's git root, passing the arguments through to the CDK CLI. Things to
know:

- **`--allow-git=root`:** npm 12 refuses git dependencies by default. This
  opts in for the one package named, not its dependencies.
- **Moved refs:** npx checks the ref again on every run, so a moved `v2`
  tag is picked up next time. To force a clean reinstall, delete
  `"$(npm config get cache)/_npx"`.
- **First run** takes a couple of minutes to install the CDK; later runs
  use npm's cache. Nothing is written to the client repo (`cdk.out` lands
  in the cache).
- **Other commands:** add a target, or run the npx command directly with
  any CDK arguments. `--config <path>` points it at a different
  `client.yaml`.

From a cloudbuilder checkout, `CONFIG_PATH=path/to/client.yaml npx cdk
<command> <stack>` does the same thing.

## Account bootstrap (one-time)

Before onboarding the *first* client in a given AWS account, create the
GitHub Actions OIDC provider once, manually, with an admin-capable
credential (never from a GitHub Actions workflow itself): `make
oidc-bootstrap` from any client repo, or from a checkout:
```
npx cdk deploy github-oidc-bootstrap
```
No `client.yaml` or `CONFIG_PATH` is needed for this — it's account-wide,
not per-client. Its output `OIDCProviderArn` (also exported as
`github-actions-oidc-provider-arn`) is what per-project deploy-role stacks
should reference in their trust policy. Any such role's trust policy must
still scope its `token.actions.githubusercontent.com:sub` condition to the
specific repo/branch that should be allowed to assume it — this stack only
establishes that AWS will accept GitHub's tokens at all.

## Onboarding a new client

1. Create a hosted zone for the client's domain in Route53 (or confirm one
   already exists) and note its hosted zone ID.
2. Write a `client.yaml` for the client (copy `example/client.yaml` as a
   starting point).
3. Confirm the target AWS account/region is bootstrapped (see
   Prerequisites) and that the account bootstrap above has already been run.
4. Preview the changes:
   ```
   CONFIG_PATH=path/to/client.yaml npx cdk diff <stack-name>
   ```
5. Deploy:
   ```
   CONFIG_PATH=path/to/client.yaml npx cdk deploy <stack-name>
   ```
   `<stack-name>` is the target environment's stack (see `environments` above;
   `CONFIG_PATH=... npx cdk ls` lists them all). It's required because with
   `CONFIG_PATH` set the app contains one stack per environment plus
   `github-oidc-bootstrap`, so `cdk` refuses to guess which one you mean.
   This creates the S3 bucket, requests and DNS-validates the ACM
   certificate, creates the CloudFront distribution, and creates the
   Route53 A/AAAA records. Certificate validation can take several minutes.
6. Note the stack outputs — `BucketName`, `DistributionId`, `SiteUrl` — and
   wire them into the client's site-build pipeline (uploading built assets
   to the bucket and invalidating the CloudFront distribution after each
   deploy is outside the scope of this repo).
7. For each GitHub repo that should be able to deploy this client's site,
   add it to `github.repos` in `client.yaml`, then deploy its role with
   `make deploy-role` from that repo, or from a checkout:
   ```
   CONFIG_PATH=path/to/client.yaml npx cdk deploy github-deploy-role-<slug>-<repo>
   ```
   This creates an IAM role (`github-deploy-<slug>-<repo>`) that
   `github.org/<repo>`'s GitHub Actions workflow can assume via OIDC —
   scoped to pushes to exactly the branches listed in `environments[].branch`,
   and permitted to manage only this client's CloudFormation stack, S3
   bucket, and Route53 hosted zone (CloudFront and ACM cannot be scoped to a
   single resource; see the comments in `src/github-deploy-role.ts`). Note
   the `RoleArn` output and put it in that repo's deploy workflow.

## Deploying an API

An API repo carries its own `client.yaml` (same `slug`, `domain`, `www`,
`aws`, and `environments[].subdomain`s as the site's, plus an `api:` block and
its own `github.repos`) and calls the reusable `api-deploy.yml` workflow:

```yaml
jobs:
  deploy:
    uses: solvent-software-llc/cloudbuilder/.github/workflows/api-deploy.yml@v2
    with:
      aws-role-arn: ${{ vars.AWS_ROLE_ARN }}
      cloudbuilder-ref: v2
```

The workflow resolves the branch to an environment (failing if it sets
`api.enabled: false`), runs `go test ./...` in `api.module` (skip with
`go-test: false`), builds `api.main` into a static `bootstrap` binary for
`api.architecture`, and `cdk deploy`s that environment's API stack with
`API_BUILD_DIR` pointing at the binary. Client repos don't choose build
flags.

Without `API_BUILD_DIR`, API stacks still appear in `cdk ls`/`synth` (using a
placeholder asset) but carry an error annotation, so they can't be deployed by
hand without a build. To deploy one manually:

```
(cd <api module> && CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -tags lambda.norpc -o /tmp/api-build/bootstrap ./cmd/lambda)
CONFIG_PATH=path/to/client.yaml API_BUILD_DIR=/tmp/api-build npx cdk deploy <slug>-api
```

With `api.migrate` set, also build the migration package into its own
directory and pass it as `API_MIGRATE_BUILD_DIR`. With a database, also pass
`API_DATABASE_PARAMETERS` (see "API database").

A hand-run deploy turns maintenance mode **off** unless you also pass
`API_MAINTENANCE=on` (check first with `STACK=<stack> bin/api-maintenance.sh
status`). See below.

## Limiting traffic

Two optional settings cap what an API can be asked to do. Both apply per
environment, with `environments[].api` overriding them.

```yaml
api:
  throttle:
    rate: 50            # requests/second, steady
    burst: 100          # spikes absorbed above that
  max_concurrency: 20   # at most 20 instances at once
```

### `throttle`: requests per second, at API Gateway

Requests over the limit get `429 {"message":"Too Many Requests"}` from API
Gateway itself (no `Retry-After` header), so they cost nothing and never
reach Lambda or the database. Clients should treat any 429 as "back off and
retry".

- It's one budget shared by **every client**, not a limit per caller: one
  abusive client can use it up and get everyone 429s. It's a backstop against
  floods and runaway cost. For limits per IP address, use `api.waf` (below);
  limits per account or per user belong in the app, backed by the database.
- It's stage-wide. Every request goes through the API's single `$default`
  route, so there's no per-route limit.
- It also applies in maintenance mode.

### `max_concurrency`: instances, at Lambda

Sets reserved concurrency on the API function (not the migration or
maintenance functions). Each instance handles one request at a time and holds
its own database connections, so this caps those connections. With
`MAX_OPEN_DB_CONNS: 2`, `max_concurrency: 20` means at most ~40. At the cap,
Lambda rejects further requests rather than queueing them.

Reserved concurrency is set aside from the account's pool, and Lambda
requires at least 100 of the pool to stay unreserved:

- **New accounts often start with a pool of 10**, and then it can't be set
  at all: the deploy fails. Leave it unset; the pool already caps the API at
  10. Check with
  `aws lambda get-account-settings --query AccountLimit.ConcurrentExecutions`,
  and request the standard 1,000 (free, usually approved within a day or two):
  ```
  aws service-quotas request-service-quota-increase \
    --service-code lambda --quota-code L-B99A9384 --desired-value 1000
  ```
- Every environment's reservation, and any other function's, comes out of
  the same pool.
- The CDK app synthesizes without AWS credentials, so it can't check the
  quota: a value too high for the account only fails at deploy time.

### Web application firewall

`api.waf` puts CloudFront and AWS WAF in front of the API. (WAF can't be
attached to an HTTP API directly.)

```yaml
api:
  waf:
    mode: count            # then enforce, once the counts look right
    managed: [ip-reputation, anonymous-ip, known-bad-inputs]
    rate_limits:           # per IP address
      - name: auth
        routes: [POST /v1/auth/*]
        limit: 20
        window: 5m
      - name: all
        limit: 1000
        window: 5m
    challenge:             # needs a token from a real browser
      routes: [POST /v1/auth/register]
      immunity: 5m
    account_creation:      # paid signup-fraud checks
      route: POST /v1/auth/register
      fields:
        email: /email
        password: /password
    logs:
      keep: 30d
      only: [block, challenge, count]
    alarms:
      notify: [ops@example.com]
```

An environment's own `api.waf` replaces this whole block, so staging can stay
at `count` while production enforces.

**Rules** run in this order: managed groups, rate limits, challenge, account
creation. The paid checks come last, so they're never charged for a request
something cheaper blocked. Anything that passes is still subject to
`api.throttle`.

**Routes** are `[METHOD ]/path`:

- No method means every method **except `OPTIONS`**. Limiting or challenging a
  CORS preflight would break the browser call behind it, so WAF rules on
  routes and rate limits never apply to one.
- A trailing `/*` matches everything under a path (`/v1/auth/*` matches
  `/v1/auth/login`, not `/v1/auth`). Otherwise the match is exact.
- Matching ignores case, repeated slashes and percent-encoding, so
  `/V1//auth/%72egister` doesn't slip past.

#### Turning it on

1. Prepare the app: its CORS preflight answer must allow the
   `x-aws-waf-token` request header (for `challenge`), and anything using the
   caller's IP address must change (see "What the app sees").
2. Deploy with `mode: count`. The first deploy takes several minutes longer:
   it creates the distribution, moves `api.<domain>` to it, waits two minutes
   for DNS caches to expire, and only then makes API Gateway refuse requests
   that didn't come through CloudFront.
3. Watch the counts: the web ACL's sampled requests in the WAF console, its
   metrics (`AWS/WAFV2`), or `logs`. For a rate limit, look at its
   `rate-<name>` rule. Alarms stay quiet in this mode, since nothing is blocked.
4. Switch to `mode: enforce` and deploy.

**To roll back,** set `mode: count`, or remove `waf` and deploy. Removing it
moves DNS back to API Gateway; a few requests may get a 401 in the seconds
between that and the route's check being lifted.

#### Over a rate limit

```
HTTP/1.1 429 Too Many Requests
Retry-After: 60
Access-Control-Allow-Origin: <the requesting site origin, if allowed>

{"message":"Too Many Requests"}
```

WAF counts over a sliding window and takes a little while to notice, so a
limit is approximate. Everyone behind one address (an office, a mobile
carrier) shares it, so leave room. Requests blocked by the `managed` or
`account_creation` groups get WAF's plain 403 instead. It has no CORS headers,
so a browser reports a network error.

#### The browser challenge

A challenged route needs a token that AWS's script gets by running checks in
the browser. The site has to load that script and send the token along,
because the cookie it's kept in doesn't reach another hostname by itself:

```html
<script src="<integration URL>/challenge.js" defer></script>
```
```js
window.awsWafCookieDomainList = ["example.com"];

const token = await AwsWafIntegration.getToken();
await fetch("https://api.example.com/v1/auth/register", {
  method: "POST",
  headers: { "Content-Type": "application/json", "x-aws-waf-token": token },
  body: JSON.stringify({ email, password }),
});
```

The integration URL is on the WAF console's "Application integration" page, or
the `ApplicationIntegrationURL` that `aws wafv2 get-web-acl` returns. AWS only
provides one for a web ACL with a rule group like the `account_creation` one,
which is why `challenge` requires it.

- **A request without a valid token gets a `202`**, with the header
  `x-amzn-waf-action: challenge`, and never reaches the app. A 202 looks like
  success, so check for the header (or for the body you expect).
- `account_creation` can also answer `405` with `x-amzn-waf-action: captcha`
  for a suspicious signup. The site can show AWS's CAPTCHA or an error.
- **Only browsers can pass.** A mobile app or script calling a challenged
  route is turned away once enforcing. AWS has separate mobile SDKs.

`account_creation` checks signups for leaked credentials, disposable addresses
and scripted patterns. AWS charges extra for it, and expects to see the page
with the signup form too. That page is on the site's distribution, which this
WAF doesn't cover, so watch how it judges real signups in `count` mode before
relying on it.

#### What the app sees

- `requestContext.http.sourceIp` is now a CloudFront address. The client's is
  in the `cloudfront-viewer-address` header, as `<ip>:<port>` (an IPv6 address
  contains colons too, so split at the last one). **Only trust that header
  with `waf` on**: without it, a client can send whatever it likes.
- Requests carry `x-origin-verify`, the secret that proves they came through
  CloudFront. Don't log it.

#### Rotating the origin secret

CloudFormation generates the secret and nothing rotates it by itself. Someone
who learned it could skip WAF, but not the app's own login or `api.throttle`.
To replace it, from a cloudbuilder checkout with admin credentials for the
client's account:

```
AWS_REGION=us-east-1 STACK=<slug>-api bin/api-rotate-origin-secret.sh
```

It takes a few minutes and is designed to refuse no requests. Don't deploy the
API meanwhile. If it fails partway, run it again. Don't change the secret in
the console: CloudFront wouldn't learn the new value.

## Database migrations

With `api.migrate` set, `api-deploy.yml` builds that package into a second
`bootstrap` binary, and the API stack runs it as a Lambda that CloudFormation
calls during `cdk deploy` (a CDK trigger), **before** it updates the API
function. It gets the same `env`, `secrets`, and `ENVIRONMENT` as the API, so
it reaches the same database.

The binary is an ordinary Lambda handler that applies pending migrations and
returns an error if any fail. It's invoked with an empty payload. For example,
with goose and migrations embedded in the binary:

```go
//go:embed migrations/*.sql
var migrations embed.FS

func handler(ctx context.Context) error {
    db, err := openDB(ctx) // with a cloudbuilder database, see "API database"
    if err != nil {
        return err
    }
    defer db.Close()
    goose.SetBaseFS(migrations)
    if err := goose.SetDialect("postgres"); err != nil {
        return err
    }
    return goose.UpContext(ctx, db, "migrations")
}

func main() { lambda.Start(handler) }
```

How it behaves:

- **When it runs:** on a deploy where the migration binary changed. Embedding
  the migrations means adding one changes the binary. A deploy that changes
  only API code may skip it, which is fine because there's nothing new to
  apply. Migrations must be idempotent (goose and golang-migrate skip
  versions already applied).
- **On failure:** the deploy fails and CloudFormation rolls the stack back,
  so the old API code keeps serving. The schema is **not** rolled back:
  whatever the migration already applied stays.
- **Write migrations the old code can live with:** add columns and tables
  first; drop or rename them in a later deploy, once no running code uses
  them. When a change can't be made compatible, turn on maintenance mode
  (below) before deploying, so no old code serves the new schema.
- **Environments sharing a database:** every environment with an API runs
  its migrations on deploy. If preview and production point at the same
  database, a preview deploy migrates production's schema. A cloudbuilder
  `database:` gives each environment its own instance, so this can't happen.
- **Not on hotswap:** `cdk deploy --hotswap` / `cdk watch` update code without
  going through CloudFormation, so migrations don't run.

Output goes to the stack's `MigrateLogs` log group. A failed run's error also
appears in the CloudFormation events for the `MigrateTrigger` resource.

## API database

With a `database:` block, every environment with an API gets its own RDS
Postgres instance in its own stack (`<slug>-db`, `<slug>-<subdomain>-db`).
The design and its tradeoffs are in `docs/database.md`. In short, the
instance is **publicly reachable**, so the API Lambdas need no VPC or NAT and
can still call Stripe and other outside services. TLS is forced, the API
authenticates with short-lived IAM tokens, and the master password lives in
Secrets Manager. The instance has encrypted storage, automated backups,
deletion protection, and a final snapshot on stack deletion. A `db.t4g.micro`
environment costs about $18/month.

### Setting one up

1. Add `database: {}` (or settings) to the API repo's `client.yaml`, which
   must also set `api.migrate`.
2. `make deploy-role` in the API repo, so its deploy role can read the new
   database's connection parameters.
3. Deploy the database stack **by hand**; workflows never deploy it. From
   the API repo:
   ```
   AWS_PROFILE=<client admin> make db-diff
   AWS_PROFILE=<client admin> make db-deploy
   ```
   That's production's (`DB` in the Makefile). Pass `DB=<stack>` for each
   other environment, e.g. `make db-deploy DB=<slug>-preview-db`. The stack
   publishes `host`, `port`, `resource-id`, and `secret-arn` as SSM
   parameters under `/cloudbuilder/<database stack>/`.
4. Add the first migration below, then deploy the API through
   `api-deploy.yml`. The workflow reads those SSM parameters and passes them
   to the CDK app as `API_DATABASE_PARAMETERS`; if the database stack doesn't
   exist yet, it fails before deploying and names the missing parameters.

For a hand-run API deploy, pass the same JSON yourself:
`API_DATABASE_PARAMETERS='{"stack":"<slug>-db","host":"...","port":"5432","resource-id":"db-...","secret-arn":"arn:..."}'`.

### What the API and migrations get

| | API function | Migration function |
|---|---|---|
| Env vars | `DB_HOST`, `DB_PORT`, `DB_NAME` (`app`), `DB_USER` (`app`) | `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_SECRET_ARN` |
| Connects as | `app`, with an IAM auth token | `postgres` (master), with the password from the secret |
| Permission | `rds-db:connect` for `app` on this instance only | `secretsmanager:GetSecretValue` on this secret only |

The API's `app` role can read and write data but not change the schema;
migrations own it. Only SQL can create that role, so **the first migration
must**:

```sql
CREATE ROLE app WITH LOGIN;
GRANT rds_iam TO app;
GRANT USAGE ON SCHEMA public TO app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO app;
```

`ALTER DEFAULT PRIVILEGES` covers tables the master user creates later, so
later migrations don't need their own grants.

### Connecting from Go

Every connection uses TLS, verified against the RDS CA bundle
(`https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem`), which
isn't in the system trust store, so embed it. The API mints an IAM token for
each new connection (tokens expire after 15 minutes; open connections stay
up), with pgx and `github.com/aws/aws-sdk-go-v2/feature/rds/auth`:

```go
//go:embed global-bundle.pem
var rdsCABundle []byte

func newPool(ctx context.Context) (*pgxpool.Pool, error) {
    awsCfg, err := config.LoadDefaultConfig(ctx)
    if err != nil {
        return nil, err
    }
    host, port, user := os.Getenv("DB_HOST"), os.Getenv("DB_PORT"), os.Getenv("DB_USER")
    cfg, err := pgxpool.ParseConfig(fmt.Sprintf(
        "host=%s port=%s dbname=%s user=%s sslmode=verify-full",
        host, port, os.Getenv("DB_NAME"), user))
    if err != nil {
        return nil, err
    }
    roots := x509.NewCertPool()
    roots.AppendCertsFromPEM(rdsCABundle)
    cfg.ConnConfig.TLSConfig.RootCAs = roots
    // Each Lambda instance handles one request at a time.
    cfg.MaxConns = 2
    cfg.BeforeConnect = func(ctx context.Context, cc *pgx.ConnConfig) error {
        token, err := auth.BuildAuthToken(ctx, host+":"+port, awsCfg.Region, user, awsCfg.Credentials)
        if err != nil {
            return err
        }
        cc.Password = token
        return nil
    }
    return pgxpool.NewWithConfig(ctx, cfg)
}
```

Migrations read the master password through the Parameters and Secrets
extension already attached to the function, then connect the same way
(`stdlib.OpenDB(*cfg)` gives goose its `*sql.DB`):

```go
req, _ := http.NewRequestWithContext(ctx, http.MethodGet,
    "http://localhost:2773/secretsmanager/get?secretId="+url.QueryEscape(os.Getenv("DB_SECRET_ARN")), nil)
req.Header.Set("X-Aws-Parameters-Secrets-Token", os.Getenv("AWS_SESSION_TOKEN"))
// The response's SecretString is JSON with "username" and "password".
```

### Connecting by hand

The endpoint and secret ARN are the database stack's `Endpoint` and
`SecretArn` outputs:

```
aws secretsmanager get-secret-value --secret-id <SecretArn> --query SecretString --output text
curl -o global-bundle.pem https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
psql "host=<Endpoint> port=5432 dbname=app user=postgres sslmode=verify-full sslrootcert=global-bundle.pem"
```

### Changing or removing a database

Edit `client.yaml`, then `make db-diff` and `make db-deploy` (with
`DB=<stack>` for a non-production environment). Read the diff first, since
some changes (e.g. a storage *decrease*) aren't possible in place. Deleting the stack fails until deletion protection is turned off
on the instance, and even then leaves a final snapshot.

## Sending email

With an `email:` block, the API repo gets one `<slug>-email` stack of SES
identities, and every environment's API function may send from them
(`ses:SendEmail` and `ses:SendRawEmail` on those identities only; the
migration and maintenance functions get nothing).

```yaml
email:
  identities:            # optional; defaults to [<domain>]
    - example.com        # any address @example.com can send
    - you@gmail.com      # e.g. a test recipient while in the sandbox
```

### Setting it up

1. Add the block to the API repo's `client.yaml`.
2. Deploy the email stack **by hand**; workflows never deploy it:
   ```
   AWS_PROFILE=<client admin> make email-diff
   AWS_PROFILE=<client admin> make email-deploy
   ```
3. Verify the identities. The domain verifies itself: the stack adds its
   three DKIM CNAME records to the hosted zone, and SES picks them up
   (usually within minutes, up to 72 hours). Each address gets an email from
   AWS with a link that has to be clicked. Check with
   `aws sesv2 get-email-identity --email-identity <identity>`.
4. Deploy the API (push). Its permission is built from the identity names,
   so it doesn't depend on the email stack, but sending fails until the
   identity is verified.

The API sends with the SES v2 `SendEmail` call in the stack's region. Its
From address must be at a verified domain identity (any address
`@example.com`) or be a verified address identity exactly.

### The SES sandbox

A new account starts in the SES sandbox: it can only send **to** verified
identities, at most 200 emails a day. While testing, list your own address
under `identities` so it's verified and covered by the API's permission.
Leaving the sandbox is an account-level request AWS reviews (usually within
a day), so it isn't part of any stack:

```
aws sesv2 put-account-details --production-access-enabled \
  --mail-type TRANSACTIONAL --website-url https://example.com \
  --use-case-description "Account emails (welcome, password reset) for example.com users" \
  --contact-language EN
```

### Bounces and complaints

SES watches each account's bounce and complaint rates. It reviews an account
at about 5% bounces or 0.1% complaints, and can pause its sending at about
10% or 0.5%. AWS also asks how you handle both when you request production
access. Two opt-in settings cover it:

```yaml
email:
  suppress: [bounce, complaint]   # stop sending to addresses that bounced or complained
  alarms:
    notify: [ops@example.com]     # who hears when the rates climb
    bounce_percent: 2.5           # optional; the default
    complaint_percent: 0.05       # optional; the default
```

- **`suppress`** creates a configuration set named after the email stack,
  with SES's suppression for the listed reasons, and makes it every
  identity's default. Sends go through it without the app naming it, and SES
  quietly drops mail to an address that hard-bounced or complained. The
  API function's permission covers the configuration set too, since SES
  checks it on every send through it.
- **`alarms`** emails `notify` (through an SNS topic) when the account's
  bounce rate reaches `bounce_percent` or its complaint rate
  `complaint_percent`, and again when it recovers. The defaults, 2.5% and
  0.05%, are half the review levels; raise them only if you'd still have
  time to act before SES does. Each address gets a confirmation email from
  AWS first, and nothing reaches it until the link is clicked.

**Turning `suppress` on:** deploy the API first (push), then
`make email-deploy`. The API's permission for the configuration set is
built from its name, so it can go out before the set exists; the other way
round, sends would be refused until the API deploy.

**When an alarm fires:** find where the bounces or complaints come from
(e.g. sign-ups with addresses nobody owns), and fix that. SES's own
suppression list holds the addresses it's stopped sending to:
`aws sesv2 list-suppressed-destinations`.

### DMARC

DMARC tells receiving mail servers what to do with mail that claims to be
from the domain but fails authentication, and where to send reports. It's
opt-in, since many domains already have a record:

```yaml
email:
  dmarc:
    policy: none                    # none (default), quarantine or reject
    reports: [dmarc@example.com]    # optional: where daily aggregate reports go
```

This publishes a `_dmarc.<domain>` TXT record, e.g.
`v=DMARC1; p=none; rua=mailto:dmarc@example.com`.

- **Mail sent through SES passes through DKIM.** Its DKIM signature is for
  the domain, which matches the From address. SES's own SPF is for
  `amazonses.com` and doesn't count, so `dmarc` requires the domain in
  `identities`.
- **Start at `none`.** Mail is delivered either way, and the reports show
  who sends as the domain and whether it passes. Once they show only mail
  you expect, move to `quarantine` (failing mail goes to spam), then
  `reject` (refused). Under a strict policy, anything else that sends as
  the domain without signing it for the domain is blocked too, e.g. a
  newsletter tool or a helpdesk.
- **Reports are XML,** one per receiver per day. A DMARC report service
  reads them for you; a dedicated mailbox works too.
- **Reports to another domain need its permission.** If a `reports` address
  isn't at the domain (e.g. `dmarc@other.com` for `example.com`), receivers
  only send to it if that domain publishes a TXT record
  `example.com._report._dmarc.other.com` with the value `v=DMARC1`. Report
  services do this for you; for your own domain, add it by hand.
- **An existing `_dmarc` record fails `email-deploy`** rather than adding a
  second, which receivers would ignore. Delete it first, or leave `dmarc`
  out.

### Limitations

- An identity that already exists in the account (e.g. created in the
  console) makes `email-deploy` fail; delete it there first, or leave it
  out of `identities`.
- Removing an identity from the list deletes it on the next `email-deploy`,
  and sending from it stops.
- Only the client's own `domain` can be a domain identity: its DKIM records
  go in `aws.hosted_zone_id`. Subdomains and other domains aren't supported.
- A custom MAIL FROM domain isn't managed, so SPF never matches the domain;
  DMARC relies on DKIM alone.
- Bounce and complaint events aren't delivered to the app; with `suppress`,
  SES just stops sending to those addresses, and the app isn't told.

## API maintenance mode

Every API stack also deploys a small maintenance function. Maintenance mode
points the API's `$default` route at it instead of the Go function, so every
request to `api.<domain>` gets the maintenance response. The site itself keeps
loading from CloudFront; only its API calls are affected.

### The maintenance response

Clients (the site, the mobile app) should treat this as "we'll be right back",
not as a generic error:

```
HTTP/1.1 503 Service Unavailable
Content-Type: application/json
Cache-Control: no-store
Retry-After: 60
Access-Control-Allow-Origin: <the requesting site origin, if allowed>
Access-Control-Allow-Credentials: true
Access-Control-Expose-Headers: Retry-After

{"maintenance": true}
```

- Detect it by the `{"maintenance": true}` body, not the 503 alone: other
  failures can also be 503s.
- CORS preflights (`OPTIONS`) are answered with `204` and the usual CORS
  headers for allowed origins, so a browser's real request still goes out and
  receives the 503 instead of failing as a network error.
- While in maintenance, every route returns this, including a health
  endpoint, so a client can poll any cheap endpoint every `Retry-After`
  seconds (plus some jitter) and resume when it stops getting it.

### Switching it on and off

The API repo adds a manual workflow calling `api-maintenance.yml`:

```yaml
name: API maintenance
on:
  workflow_dispatch:
    inputs:
      state:
        type: choice
        options: ["on", "off"]
jobs:
  maintenance:
    uses: solvent-software-llc/cloudbuilder/.github/workflows/api-maintenance.yml@v2
    with:
      aws-role-arn: ${{ vars.AWS_ROLE_ARN }}
      cloudbuilder-ref: v2
      state: ${{ inputs.state }}
```

Run it from the branch of the environment to switch (e.g. `main` for
production): the branch picks the environment, the same way it does for
`api-deploy.yml`, and must be one of `environments[].branch` for the deploy
role to trust the run. The switch takes effect within seconds; no `cdk
deploy` is involved.

`api-deploy.yml` reads the current state before deploying and keeps it, so
**deploys never turn maintenance on or off** — only this workflow does. A
deploy made while maintenance is on finishes with a warning saying so.

Typical uses:

- **Shipping code and a schema change together:** turn maintenance on,
  deploy, check the new code directly (below), turn maintenance off.
- **A major bug:** turn maintenance on immediately, deploy fixes as many times
  as needed, check, turn maintenance off.

### Checking the new code while in maintenance

`api.<domain>` only returns the maintenance response while maintenance is on,
so call the function directly with your own AWS credentials. `FunctionName` is
an API stack output. Adjust the event to whatever your Go adapter requires:

```
aws lambda invoke --function-name <FunctionName> \
  --cli-binary-format raw-in-base64-out \
  --payload '{"version":"2.0","routeKey":"$default","rawPath":"/healthz","rawQueryString":"","headers":{},"requestContext":{"http":{"method":"GET","path":"/healthz"}},"isBase64Encoded":false}' \
  /dev/stdout
```

## Updating an existing client

Edit the client's `client.yaml` (e.g. to add a new environment/subdomain,
toggle `www`, change `public_env`) and re-run:
```
CONFIG_PATH=path/to/client.yaml npx cdk diff <stack-name>
CONFIG_PATH=path/to/client.yaml npx cdk deploy <stack-name>
```
`cdk deploy` diffs against the currently deployed stack and only updates
what changed.

## Development

```
npm test                                                             # run config parsing tests
npx cdk synth github-oidc-bootstrap                                  # render the bootstrap template
CONFIG_PATH=path/to/client.yaml npx cdk synth <stack-name>           # render a client's site template
CONFIG_PATH=path/to/client.yaml npx cdk synth github-deploy-role-<slug>-<repo>  # render a deploy-role template
CONFIG_PATH=path/to/client.yaml npx cdk synth <slug>-db              # render a database template
```
