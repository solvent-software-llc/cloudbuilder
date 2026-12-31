import * as path from "path";
import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cloudwatchActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as sns from "aws-cdk-lib/aws-sns";
import * as snsSubscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as triggers from "aws-cdk-lib/triggers";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import { ApiWaf, WAF_MANAGED_GROUPS, WafRoute } from "./config";

export interface ApiWafFrontDoorProps {
    // Names the environment, for resource descriptions.
    description: string;
    // The client's name, on alarm emails.
    displayName: string;
    waf: ApiWaf;
    // api.<environment domain>.
    domain: string;
    certificate: acm.ICertificate;
    // API Gateway's own hostname for the custom domain.
    originDomain: string;
    // The site origins the API answers, e.g. https://example.com.
    siteOrigins: string[];
}

const AUTHORIZER_DIR = path.join(__dirname, "..", "assets", "api-origin-authorizer");
// bin/api-rotate-origin-secret.sh uses this name too.
export const ORIGIN_VERIFY_HEADER = "x-origin-verify";
const RATE_LIMITED_LABEL = "rate-limited";
const RATE_LIMIT_BODY = "rate-limited";
const RETRY_AFTER_SECONDS = 60;
// Blocked or challenged requests in 5 minutes that count as a spike.
const ALARM_THRESHOLD = 100;
// By name: this repo's locked aws-cdk-lib has no NODEJS_26_X (see api.ts).
const NODE_RUNTIME = new lambda.Runtime("nodejs26.x", lambda.RuntimeFamily.NODEJS, {
    supportsInlineCode: true,
});

type Statement = wafv2.CfnWebACL.StatementProperty;
type Rule = wafv2.CfnWebACL.RuleProperty;

// CloudFront and AWS WAF in front of an API, since WAF can't be attached to an
// HTTP API directly. See README's "Web application firewall".
export class ApiWafFrontDoor extends Construct {
    readonly distribution: cloudfront.Distribution;
    private readonly secret: secretsmanager.Secret;
    private readonly description: string;

    constructor(scope: Construct, id: string, props: ApiWafFrontDoorProps) {
        super(scope, id);

        const { description, waf, domain, certificate, originDomain, siteOrigins } = props;
        this.description = description;
        const stack = cdk.Stack.of(this);

        const webAcl = new wafv2.CfnWebACL(this, "WebAcl", {
            description,
            scope: "CLOUDFRONT",
            defaultAction: { allow: {} },
            rules: webAclRules(waf, siteOrigins),
            ...(waf.challenge && {
                // On the ACL rather than the challenge rule, so the account
                // creation group's own challenges use it too.
                challengeConfig: { immunityTimeProperty: { immunityTime: waf.challenge.immunitySeconds } },
                tokenDomains: waf.challenge.tokenDomains,
            }),
            ...(waf.rateLimits.length > 0 && {
                customResponseBodies: {
                    // What API Gateway's own throttling answers.
                    [RATE_LIMIT_BODY]: {
                        contentType: "APPLICATION_JSON",
                        content: JSON.stringify({ message: "Too Many Requests" }),
                    },
                },
            }),
            visibilityConfig: visibility(stack.stackName),
        });

        this.secret = new secretsmanager.Secret(this, "OriginSecret", {
            description: `${description}: the ${ORIGIN_VERIFY_HEADER} value CloudFront sends API Gateway`,
            generateSecretString: { passwordLength: 64, excludePunctuation: true },
        });

        this.distribution = new cloudfront.Distribution(this, "Distribution", {
            comment: description,
            domainNames: [domain],
            certificate,
            webAclId: webAcl.attrArn,
            httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
            enableIpv6: true,
            priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
            defaultBehavior: {
                origin: new origins.HttpOrigin(originDomain, {
                    protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
                    // API Gateway gives up at 30s; let its answer through.
                    readTimeout: cdk.Duration.seconds(35),
                    customHeaders: {
                        // A dynamic reference, so the value isn't in the
                        // template. CloudFormation only re-reads it when it
                        // updates the distribution.
                        [ORIGIN_VERIFY_HEADER]: this.secret.secretValue.unsafeUnwrap(),
                    },
                }),
                // Not a redirect: that would send the first request, and any
                // credentials in it, in the clear.
                viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
                allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
                cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
                // Everything the client sent, including Host: API Gateway
                // picks the API by it, and CloudFront checks the origin's
                // certificate against it.
                originRequestPolicy: new cloudfront.OriginRequestPolicy(this, "OriginRequestPolicy", {
                    comment: `${description}: all, plus viewer address`,
                    headerBehavior: cloudfront.OriginRequestHeaderBehavior.all("CloudFront-Viewer-Address"),
                    cookieBehavior: cloudfront.OriginRequestCookieBehavior.all(),
                    queryStringBehavior: cloudfront.OriginRequestQueryStringBehavior.all(),
                }),
            },
            // CloudFront caches errors for 10 seconds on its own, whatever the
            // cache policy says, which would hand one caller's error to others.
            errorResponses: [400, 403, 404, 405, 414, 416, 500, 501, 502, 503, 504].map((httpStatus) => ({
                httpStatus,
                ttl: cdk.Duration.seconds(0),
            })),
        });

        if (waf.logs) {
            const logGroup = new logs.LogGroup(this, "Logs", {
                // WAF only writes to groups with this prefix.
                logGroupName: `aws-waf-logs-${stack.stackName}`,
                retention: waf.logs.keepDays,
                removalPolicy: cdk.RemovalPolicy.DESTROY,
            });
            new wafv2.CfnLoggingConfiguration(this, "Logging", {
                resourceArn: webAcl.attrArn,
                // Without the ":*" that logGroupArn ends in, which WAF refuses.
                logDestinationConfigs: [
                    stack.formatArn({
                        service: "logs",
                        resource: "log-group",
                        resourceName: logGroup.logGroupName,
                        arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
                    }),
                ],
                redactedFields: ["authorization", "cookie", "x-aws-waf-token"].map((Name) => ({
                    singleHeader: { Name },
                })),
                ...(waf.logs.only !== "all" && {
                    loggingFilter: {
                        DefaultBehavior: "DROP",
                        Filters: [
                            {
                                Behavior: "KEEP",
                                Requirement: "MEETS_ANY",
                                Conditions: waf.logs.only.map((action) => ({
                                    ActionCondition: { Action: action.toUpperCase() },
                                })),
                            },
                        ],
                    },
                }),
            });
        }

        if (waf.alarms) {
            // Nothing reaches an address until it clicks SNS's confirmation link.
            const topic = new sns.Topic(this, "Alarms", { displayName: `${props.displayName} API alarms` });
            for (const address of waf.alarms.notify) {
                topic.addSubscription(new snsSubscriptions.EmailSubscription(address));
            }
            const action = new cloudwatchActions.SnsAction(topic);
            for (const [metricName, what] of [
                ["BlockedRequests", "blocked"],
                ["ChallengeRequests", "challenged"],
            ]) {
                const alarm = new cloudwatch.Alarm(this, `${metricName}Alarm`, {
                    alarmName: `${stack.stackName}-waf-${what}`,
                    alarmDescription: `WAF ${what} at least ${ALARM_THRESHOLD} requests to ${domain} in 5 minutes. See cloudbuilder's README, "Web application firewall".`,
                    metric: new cloudwatch.Metric({
                        namespace: "AWS/WAFV2",
                        metricName,
                        dimensionsMap: { WebACL: stack.stackName, Rule: "ALL" },
                        statistic: cloudwatch.Stats.SUM,
                        period: cdk.Duration.minutes(5),
                    }),
                    threshold: ALARM_THRESHOLD,
                    evaluationPeriods: 1,
                    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
                    // WAF publishes nothing when there's nothing to count.
                    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
                });
                alarm.addAlarmAction(action);
                alarm.addOkAction(action);
            }
        }

        // The first two are read by bin/api-rotate-origin-secret.sh.
        const output = (outputId: string, value: string) =>
            new cdk.CfnOutput(this, outputId, { value }).overrideLogicalId(outputId);
        output("DistributionId", this.distribution.distributionId);
        output("OriginSecretArn", this.secret.secretArn);
        output("WebAclArn", webAcl.attrArn);
    }

    // Makes the API's route accept only requests carrying CloudFront's secret
    // header, so WAF can't be skipped through API Gateway's own hostname.
    //
    // Order matters on the deploy that turns api.waf on: callers still on the
    // old DNS answer reach API Gateway without the header, and would get 401s.
    // So the route is changed last: after the records point at CloudFront, and
    // after a pause that outlasts their 60-second TTL.
    requireOnRoute(httpApi: apigwv2.HttpApi, route: apigwv2.HttpRoute, records: Construct[]): void {
        const stack = cdk.Stack.of(this);
        const authorizerFn = new lambda.Function(this, "OriginAuthorizer", {
            description: `${this.description}: checks requests came through CloudFront`,
            runtime: NODE_RUNTIME,
            architecture: lambda.Architecture.ARM_64,
            handler: "index.handler",
            code: lambda.Code.fromAsset(AUTHORIZER_DIR),
            memorySize: 256,
            timeout: cdk.Duration.seconds(5),
            logGroup: new logs.LogGroup(this, "OriginAuthorizerLogs", {
                retention: logs.RetentionDays.ONE_MONTH,
                removalPolicy: cdk.RemovalPolicy.DESTROY,
            }),
            environment: { SECRET_ARN: this.secret.secretArn },
        });
        this.secret.grantRead(authorizerFn);

        const authorizer = new apigwv2.CfnAuthorizer(this, "Authorizer", {
            apiId: httpApi.apiId,
            name: "cloudfront-only",
            authorizerType: "REQUEST",
            authorizerPayloadFormatVersion: "2.0",
            enableSimpleResponses: true,
            // A request without the header gets a 401 without running this.
            identitySource: [`$request.header.${ORIGIN_VERIFY_HEADER}`],
            authorizerResultTtlInSeconds: 3600,
            authorizerUri: stack.formatArn({
                service: "apigateway",
                account: "lambda",
                resource: "path/2015-03-31/functions",
                resourceName: `${authorizerFn.functionArn}/invocations`,
            }),
        });
        authorizerFn.addPermission("ApiGatewayInvoke", {
            principal: new iam.ServicePrincipal("apigateway.amazonaws.com"),
            sourceArn: stack.formatArn({
                service: "execute-api",
                resource: httpApi.apiId,
                resourceName: `authorizers/${authorizer.ref}`,
            }),
        });

        const dnsWait = new triggers.Trigger(this, "DnsWait", {
            handler: new lambda.Function(this, "DnsWaitFunction", {
                description: `${this.description}: waits for DNS to move to CloudFront`,
                runtime: NODE_RUNTIME,
                architecture: lambda.Architecture.ARM_64,
                handler: "index.handler",
                code: lambda.Code.fromInline(
                    "exports.handler = () => new Promise((resolve) => setTimeout(resolve, 120000));",
                ),
                memorySize: 128,
                timeout: cdk.Duration.seconds(150),
                logGroup: new logs.LogGroup(this, "DnsWaitLogs", {
                    retention: logs.RetentionDays.ONE_MONTH,
                    removalPolicy: cdk.RemovalPolicy.DESTROY,
                }),
            }),
            timeout: cdk.Duration.seconds(180),
            executeAfter: records,
            // Once, when api.waf is turned on; not on later deploys.
            executeOnHandlerChange: false,
        });

        // Set on the existing route: replacing it would fail (see api.ts).
        const cfnRoute = route.node.defaultChild as apigwv2.CfnRoute;
        cfnRoute.authorizationType = "CUSTOM";
        cfnRoute.authorizerId = authorizer.ref;
        cfnRoute.node.addDependency(dnsWait, authorizerFn);
    }
}

function visibility(metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty {
    return { cloudWatchMetricsEnabled: true, sampledRequestsEnabled: true, metricName };
}

// The rules in the order WAF runs them. The cheap ones come first, so what
// they block never reaches the account creation group's per-request fee.
export function webAclRules(waf: ApiWaf, siteOrigins: string[]): Rule[] {
    const enforce = waf.mode === "enforce";
    const rules: Omit<Rule, "priority" | "visibilityConfig">[] = [];

    for (const name of waf.managed) {
        rules.push({
            name,
            overrideAction: enforce ? { none: {} } : { count: {} },
            statement: { managedRuleGroupStatement: { vendorName: "AWS", name: WAF_MANAGED_GROUPS[name] } },
        });
    }

    // Limits only label what goes over them; the rules after them block it. A
    // blocked response's headers are fixed per rule, and a browser needs its
    // own origin echoed to read a 429, so there's one rule per site origin.
    for (const { name, routes, limit, windowSeconds } of waf.rateLimits) {
        rules.push({
            name: `rate-${name}`,
            action: { count: {} },
            ruleLabels: [{ name: RATE_LIMITED_LABEL }],
            statement: {
                rateBasedStatement: {
                    aggregateKeyType: "IP",
                    limit,
                    evaluationWindowSec: windowSeconds,
                    scopeDownStatement: routes.length > 0 ? anyRoute(routes) : notPreflight(),
                },
            },
        });
    }
    if (waf.rateLimits.length > 0) {
        const limited: Statement = { labelMatchStatement: { scope: "LABEL", key: RATE_LIMITED_LABEL } };
        const block = (headers: Record<string, string>): wafv2.CfnWebACL.RuleActionProperty => ({
            block: {
                customResponse: {
                    responseCode: 429,
                    customResponseBodyKey: RATE_LIMIT_BODY,
                    responseHeaders: Object.entries({
                        "Retry-After": String(RETRY_AFTER_SECONDS),
                        "Cache-Control": "no-store",
                        Vary: "Origin",
                        ...headers,
                    }).map(([name, value]) => ({ name, value })),
                },
            },
        });
        for (const [i, origin] of siteOrigins.entries()) {
            rules.push({
                name: `rate-limited-origin-${i + 1}`,
                action: enforce
                    ? block({
                          "Access-Control-Allow-Origin": origin,
                          "Access-Control-Allow-Credentials": "true",
                          "Access-Control-Expose-Headers": "Retry-After",
                      })
                    : { count: {} },
                statement: and([
                    limited,
                    {
                        byteMatchStatement: {
                            fieldToMatch: { singleHeader: { Name: "origin" } },
                            positionalConstraint: "EXACTLY",
                            searchString: origin,
                            textTransformations: [{ priority: 0, type: "NONE" }],
                        },
                    },
                ]),
            });
        }
        rules.push({
            name: "rate-limited-other",
            action: enforce ? block({}) : { count: {} },
            statement: limited,
        });
    }

    if (waf.challenge) {
        rules.push({
            name: "challenge",
            action: enforce ? { challenge: {} } : { count: {} },
            statement: anyRoute(waf.challenge.routes),
        });
    }

    if (waf.accountCreation) {
        const { path: creationPath, route, fields } = waf.accountCreation;
        rules.push({
            name: "account-creation",
            overrideAction: enforce ? { none: {} } : { count: {} },
            statement: {
                managedRuleGroupStatement: {
                    vendorName: "AWS",
                    name: "AWSManagedRulesACFPRuleSet",
                    scopeDownStatement: anyRoute([route]),
                    managedRuleGroupConfigs: [
                        {
                            awsManagedRulesAcfpRuleSet: {
                                creationPath,
                                // Required, but the page with the signup form
                                // is on the site's distribution, so this ACL
                                // never sees it.
                                registrationPagePath: creationPath,
                                requestInspection: {
                                    payloadType: "JSON",
                                    emailField: { identifier: fields.email },
                                    passwordField: { identifier: fields.password },
                                },
                                // WAF takes at most 10 codes in each list.
                                responseInspection: {
                                    statusCode: {
                                        successCodes: [200, 201, 202, 204],
                                        failureCodes: [400, 401, 403, 404, 409, 410, 415, 422, 429],
                                    },
                                },
                            },
                        },
                    ],
                },
            },
        });
    }

    return rules.map((rule, priority) => ({ ...rule, priority, visibilityConfig: visibility(rule.name) }));
}

// WAF refuses an and/or of a single statement.
function and(statements: Statement[]): Statement {
    return statements.length === 1 ? statements[0] : { andStatement: { statements } };
}
function or(statements: Statement[]): Statement {
    return statements.length === 1 ? statements[0] : { orStatement: { statements } };
}

function methodIs(method: string): Statement {
    return {
        byteMatchStatement: {
            fieldToMatch: { method: {} },
            positionalConstraint: "EXACTLY",
            searchString: method,
            textTransformations: [{ priority: 0, type: "NONE" }],
        },
    };
}

function notPreflight(): Statement {
    return { notStatement: { statement: methodIs("OPTIONS") } };
}

function anyRoute(routes: WafRoute[]): Statement {
    return or(
        routes.map(({ method, path: routePath, prefix }) =>
            and([
                method ? methodIs(method) : notPreflight(),
                {
                    byteMatchStatement: {
                        fieldToMatch: { uriPath: {} },
                        positionalConstraint: prefix ? "STARTS_WITH" : "EXACTLY",
                        searchString: routePath,
                        // So /V1//auth/%72egister is still /v1/auth/register.
                        textTransformations: ["URL_DECODE", "NORMALIZE_PATH", "LOWERCASE"].map(
                            (type, priority) => ({ priority, type }),
                        ),
                    },
                },
            ]),
        ),
    );
}
