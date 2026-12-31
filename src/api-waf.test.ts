import { describe, expect, it } from "vitest";
import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { load } from "./config";
import { Api } from "./api";
// @ts-expect-error: plain-JS Lambda asset, no type declarations
import { createHandler } from "../assets/api-origin-authorizer/index.mjs";

function apiTemplate(name: string, environmentIndex = 0, maintenance = false): Template {
    const config = load(`${__dirname}/__fixtures__/${name}.yaml`);
    const environment = config.environments[environmentIndex];
    const stack = new Api(new cdk.App(), environment.api!.stackName, {
        config,
        apiConfig: config.api!,
        environment,
        api: environment.api!,
        maintenance,
        env: { account: "111111111111", region: "us-east-1" },
    });
    return Template.fromStack(stack);
}

const only = (template: Template, type: string): any => {
    const found = Object.entries(template.findResources(type));
    expect(found).toHaveLength(1);
    return { id: found[0][0], ...found[0][1] };
};

const enforced = apiTemplate("api-waf");
const counted = apiTemplate("api-waf", 1);
const rulesOf = (template: Template): any[] => only(template, "AWS::WAFv2::WebACL").Properties.Rules;
const rule = (template: Template, name: string) => rulesOf(template).find((r) => r.Name === name);

describe("web ACL", () => {
    it("runs its rules in a fixed order, cheapest first", () => {
        const rules = rulesOf(enforced);
        expect(rules.map((r) => r.Name)).toEqual([
            "ip-reputation",
            "anonymous-ip",
            "known-bad-inputs",
            "rate-auth",
            "rate-all",
            "rate-limited-origin-1",
            "rate-limited-origin-2",
            "rate-limited-other",
            "challenge",
            "account-creation",
        ]);
        expect(rules.map((r) => r.Priority)).toEqual(rules.map((_, i) => i));
    });

    it("acts when enforcing", () => {
        expect(rule(enforced, "ip-reputation").OverrideAction).toEqual({ None: {} });
        expect(rule(enforced, "challenge").Action).toEqual({ Challenge: {} });
        expect(rule(enforced, "account-creation").OverrideAction).toEqual({ None: {} });
        expect(rule(enforced, "rate-limited-other").Action.Block.CustomResponse.ResponseCode).toBe(429);
    });

    it("only counts in count mode", () => {
        for (const { Action, OverrideAction } of rulesOf(counted)) {
            expect(Action ?? OverrideAction).toEqual({ Count: {} });
        }
    });

    it("answers a limited browser with its own origin", () => {
        const headers = (name: string) =>
            Object.fromEntries(
                rule(enforced, name).Action.Block.CustomResponse.ResponseHeaders.map((h: any) => [h.Name, h.Value]),
            );
        expect(headers("rate-limited-origin-1")).toMatchObject({
            "Access-Control-Allow-Origin": "https://solventsoftware.com",
            "Access-Control-Allow-Credentials": "true",
            "Retry-After": "60",
        });
        expect(headers("rate-limited-origin-2")["Access-Control-Allow-Origin"]).toBe("https://www.solventsoftware.com");
        expect(headers("rate-limited-other")).not.toHaveProperty("Access-Control-Allow-Origin");
        // Subdomain environments have no www.
        expect(rule(counted, "rate-limited-origin-2")).toBeUndefined();
    });

    it("never limits preflights, with or without routes", () => {
        const notOptions = {
            NotStatement: { Statement: { ByteMatchStatement: Match.objectLike({ SearchString: "OPTIONS" }) } },
        };
        const all = rule(enforced, "rate-all").Statement.RateBasedStatement;
        expect(all).toMatchObject({ AggregateKeyType: "IP", Limit: 1000, EvaluationWindowSec: 600 });
        expect(all.ScopeDownStatement.NotStatement.Statement.ByteMatchStatement.SearchString).toBe("OPTIONS");
        enforced.hasResourceProperties("AWS::WAFv2::WebACL", {
            Rules: Match.arrayWith([
                Match.objectLike({
                    Name: "rate-auth",
                    Statement: {
                        RateBasedStatement: Match.objectLike({
                            ScopeDownStatement: {
                                OrStatement: {
                                    Statements: [
                                        {
                                            AndStatement: {
                                                Statements: [
                                                    { ByteMatchStatement: Match.objectLike({ SearchString: "POST" }) },
                                                    {
                                                        ByteMatchStatement: {
                                                            FieldToMatch: { UriPath: {} },
                                                            PositionalConstraint: "STARTS_WITH",
                                                            SearchString: "/v1/auth/",
                                                            TextTransformations: [
                                                                { Priority: 0, Type: "URL_DECODE" },
                                                                { Priority: 1, Type: "NORMALIZE_PATH" },
                                                                { Priority: 2, Type: "LOWERCASE" },
                                                            ],
                                                        },
                                                    },
                                                ],
                                            },
                                        },
                                        {
                                            AndStatement: {
                                                Statements: [
                                                    notOptions,
                                                    {
                                                        ByteMatchStatement: Match.objectLike({
                                                            PositionalConstraint: "EXACTLY",
                                                            SearchString: "/v1/login",
                                                        }),
                                                    },
                                                ],
                                            },
                                        },
                                    ],
                                },
                            },
                        }),
                    },
                }),
            ]),
        });
    });

    it("runs account creation checks on their route only", () => {
        const group = rule(enforced, "account-creation").Statement.ManagedRuleGroupStatement;
        expect(group.ScopeDownStatement.AndStatement.Statements).toHaveLength(2);
        const settings = group.ManagedRuleGroupConfigs[0].AWSManagedRulesACFPRuleSet;
        expect(settings).toMatchObject({
            CreationPath: "/v1/auth/Register",
            RequestInspection: {
                PayloadType: "JSON",
                EmailField: { Identifier: "/email" },
                PasswordField: { Identifier: "/password" },
            },
        });
        const { SuccessCodes, FailureCodes } = settings.ResponseInspection.StatusCode;
        expect(Math.max(SuccessCodes.length, FailureCodes.length)).toBeLessThanOrEqual(10);
        enforced.hasResourceProperties("AWS::WAFv2::WebACL", {
            Scope: "CLOUDFRONT",
            DefaultAction: { Allow: {} },
            TokenDomains: ["solventsoftware.com"],
            ChallengeConfig: { ImmunityTimeProperty: { ImmunityTime: 600 } },
        });
    });

    it("logs and alarms only as asked", () => {
        enforced.hasResourceProperties("AWS::WAFv2::LoggingConfiguration", {
            LoggingFilter: {
                DefaultBehavior: "DROP",
                Filters: [
                    {
                        Behavior: "KEEP",
                        Requirement: "MEETS_ANY",
                        Conditions: [
                            { ActionCondition: { Action: "BLOCK" } },
                            { ActionCondition: { Action: "CHALLENGE" } },
                        ],
                    },
                ],
            },
            RedactedFields: Match.arrayWith([{ SingleHeader: { Name: "authorization" } }]),
        });
        enforced.hasResourceProperties("AWS::Logs::LogGroup", {
            LogGroupName: "aws-waf-logs-solvent-software-api",
            RetentionInDays: 90,
        });
        enforced.resourceCountIs("AWS::CloudWatch::Alarm", 2);
        counted.hasResourceProperties("AWS::WAFv2::LoggingConfiguration", { LoggingFilter: Match.absent() });
        counted.resourceCountIs("AWS::CloudWatch::Alarm", 0);
    });
});

describe("front door", () => {
    it("serves the API's hostname through CloudFront", () => {
        const distribution = only(enforced, "AWS::CloudFront::Distribution");
        expect(distribution.Properties.DistributionConfig.Aliases).toEqual(["api.solventsoftware.com"]);
        const records = Object.values(enforced.findResources("AWS::Route53::RecordSet"));
        expect(records).toHaveLength(2);
        for (const record of records) {
            expect(record.Properties.AliasTarget.DNSName).toEqual({ "Fn::GetAtt": [distribution.id, "DomainName"] });
        }
    });

    it("keeps the record and route logical ids it has without waf", () => {
        const ids = (template: Template) =>
            ["AWS::Route53::RecordSet", "AWS::ApiGatewayV2::Route"].flatMap((type) =>
                Object.keys(template.findResources(type)),
            );
        expect(ids(enforced)).toEqual(ids(apiTemplate("api-limits")));
    });

    it("keeps the origin secret out of the template", () => {
        const [origin] = only(enforced, "AWS::CloudFront::Distribution").Properties.DistributionConfig.Origins;
        const [header] = origin.OriginCustomHeaders;
        expect(header.HeaderName).toBe("x-origin-verify");
        expect(JSON.stringify(header.HeaderValue)).toContain("{{resolve:secretsmanager:");
    });

    it.each([false, true])("locks the route after DNS has moved (maintenance: %s)", (maintenance) => {
        const template = apiTemplate("api-waf", 0, maintenance);
        const route = only(template, "AWS::ApiGatewayV2::Route");
        const authorizer = only(template, "AWS::ApiGatewayV2::Authorizer");
        expect(route.Properties).toMatchObject({
            RouteKey: "$default",
            AuthorizationType: "CUSTOM",
            AuthorizerId: { Ref: authorizer.id },
        });
        const wait = only(template, "Custom::Trigger");
        expect(route.DependsOn).toContain(wait.id);
        expect(wait.DependsOn).toEqual(
            expect.arrayContaining(Object.keys(template.findResources("AWS::Route53::RecordSet"))),
        );
    });

    it("adds nothing without waf", () => {
        const template = apiTemplate("api-limits");
        for (const type of [
            "AWS::CloudFront::Distribution",
            "AWS::WAFv2::WebACL",
            "AWS::ApiGatewayV2::Authorizer",
            "AWS::SecretsManager::Secret",
        ]) {
            template.resourceCountIs(type, 0);
        }
    });
});

describe("origin authorizer", () => {
    const event = (value?: string) => ({ headers: value === undefined ? {} : { "x-origin-verify": value } });
    const missing = Object.assign(new Error("no such stage"), { name: "ResourceNotFoundException" });

    function setup(stages: Record<string, string>) {
        const state = { stages, time: 0, reads: 0, down: false };
        const handler = createHandler(
            async (stage: string) => {
                if (stage === "AWSCURRENT") state.reads++;
                if (state.down) throw new Error("unavailable");
                if (!(stage in state.stages)) throw missing;
                return state.stages[stage];
            },
            () => state.time,
        );
        return { state, handler };
    }

    it("accepts the current, pending and previous values only", async () => {
        const { handler } = setup({ AWSCURRENT: "a", AWSPENDING: "b", AWSPREVIOUS: "c" });
        for (const value of ["a", "b", "c"]) {
            expect(await handler(event(value))).toEqual({ isAuthorized: true });
        }
        for (const value of ["d", "", undefined]) {
            expect(await handler(event(value))).toEqual({ isAuthorized: false });
        }
    });

    it("re-reads on a mismatch, so a new value isn't refused", async () => {
        const { state, handler } = setup({ AWSCURRENT: "a" });
        expect(await handler(event("a"))).toEqual({ isAuthorized: true });
        state.stages.AWSPENDING = "b";
        state.time = 11_000;
        expect(await handler(event("b"))).toEqual({ isAuthorized: true });
    });

    it("doesn't read the secret for every made-up value", async () => {
        const { state, handler } = setup({ AWSCURRENT: "a" });
        for (let i = 0; i < 50; i++) await handler(event(`guess-${i}`));
        expect(state.reads).toBe(1);
    });

    it("stops accepting a retired value", async () => {
        const { state, handler } = setup({ AWSCURRENT: "a" });
        await handler(event("a"));
        state.stages = { AWSCURRENT: "b" };
        state.time = 31_000;
        expect(await handler(event("a"))).toEqual({ isAuthorized: false });
    });

    it("keeps accepting known values, and refuses no one for good, while the secret can't be read", async () => {
        const { state, handler } = setup({ AWSCURRENT: "a" });
        await handler(event("a"));
        state.down = true;
        state.time = 60_000;
        expect(await handler(event("a"))).toEqual({ isAuthorized: true });
        await expect(handler(event("b"))).rejects.toThrow("unavailable");
    });
});
