import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, describe, expect, it } from "vitest";
import * as yaml from "js-yaml";
import { load } from "./config";

const FIXTURE = `${__dirname}/__fixtures__/api-waf.yaml`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "api-waf-"));
afterAll(() => fs.rmSync(dir, { recursive: true }));

// Loads the fixture after `change` edits it, rather than keeping a fixture
// file for each of these many one-line mistakes.
function loadWith(change: (raw: any) => void) {
    const raw = yaml.load(fs.readFileSync(FIXTURE, "utf-8")) as any;
    change(raw);
    const file = path.join(dir, "client.yaml");
    fs.writeFileSync(file, yaml.dump(raw));
    return load(file);
}

describe("load: api.waf", () => {
    it("parses every setting", () => {
        expect(load(FIXTURE).environments[0].api?.waf).toStrictEqual({
            mode: "enforce",
            managed: ["ip-reputation", "anonymous-ip", "known-bad-inputs"],
            rateLimits: [
                {
                    name: "auth",
                    routes: [
                        { method: "POST", path: "/v1/auth/", prefix: true },
                        { path: "/v1/login", prefix: false },
                    ],
                    limit: 20,
                    windowSeconds: 300,
                },
                { name: "all", routes: [], limit: 1000, windowSeconds: 600 },
            ],
            challenge: {
                routes: [{ method: "POST", path: "/v1/auth/register", prefix: false }],
                immunitySeconds: 600,
                tokenDomains: ["solventsoftware.com"],
            },
            accountCreation: {
                path: "/v1/auth/Register",
                route: { method: "POST", path: "/v1/auth/register", prefix: false },
                fields: { email: "/email", password: "/password" },
            },
            logs: { keepDays: 90, only: ["block", "challenge"] },
            alarms: { notify: ["ops@example.com"] },
        });
    });

    it("lets an environment replace it whole, with its own default token domain", () => {
        const waf = load(FIXTURE).environments[1].api?.waf;
        expect(waf?.mode).toBe("count");
        expect(waf?.managed).toEqual([]);
        expect(waf?.alarms).toBeUndefined();
        expect(waf?.challenge).toMatchObject({ immunitySeconds: 300, tokenDomains: ["preview.solventsoftware.com"] });
        expect(waf?.logs).toEqual({ keepDays: 30, only: "all" });
    });

    it("is absent by default", () => {
        const config = loadWith((raw) => {
            delete raw.api.waf;
        });
        expect(config.environments[0].api).not.toHaveProperty("waf");
        expect(config.environments[1].api).toHaveProperty("waf");
    });

    it("accepts an explicit token domain list", () => {
        const config = loadWith((raw) => (raw.api.waf.challenge.token_domains = ["example.org"]));
        expect(config.environments[0].api?.waf?.challenge?.tokenDomains).toEqual(["example.org"]);
    });

    it.each<[string, (waf: any) => void, RegExp]>([
        ["no mode", (w) => delete w.mode, /api\.waf\.mode must be count or enforce/],
        ["an unknown mode", (w) => (w.mode = "block"), /api\.waf\.mode must be/],
        ["an unknown key", (w) => (w.rate_limit = []), /api\.waf has an unknown key "rate_limit"/],
        ["an unknown managed group", (w) => (w.managed = ["bot-control"]), /managed entry "bot-control" must be one of/],
        ["an inherited name as a group", (w) => (w.managed = ["toString"]), /managed entry "toString"/],
        ["a duplicate managed group", (w) => w.managed.push("ip-reputation"), /lists "ip-reputation" more than once/],
        ["a duplicate limit name", (w) => (w.rate_limits[1].name = "auth"), /uses the name "auth" more than once/],
        ["a limit name with spaces", (w) => (w.rate_limits[0].name = "a b"), /rate_limits\[0\]\.name must be/],
        ["a limit below 10", (w) => (w.rate_limits[0].limit = 9), /limit must be a whole number of requests, at least 10/],
        ["a fractional limit", (w) => (w.rate_limits[0].limit = 10.5), /limit must be a whole number/],
        ["an unsupported window", (w) => (w.rate_limits[0].window = "3m"), /window must be one of 1m, 2m, 5m, 10m/],
        ["empty routes", (w) => (w.rate_limits[0].routes = []), /routes must be a non-empty list/],
        ["an OPTIONS route", (w) => (w.rate_limits[0].routes = ["OPTIONS /v1"]), /can't be an OPTIONS route/],
        ["an unknown method", (w) => (w.rate_limits[0].routes = ["FETCH /v1"]), /must use one of GET/],
        ["a lowercase method", (w) => (w.rate_limits[0].routes = ["post /v1"]), /must use one of GET/],
        ["a relative path", (w) => (w.rate_limits[0].routes = ["POST v1"]), /must look like/],
        ["a wildcard mid-path", (w) => (w.rate_limits[0].routes = ["/v1/*/x"]), /only wildcard is a trailing/],
        ["a path parameter", (w) => (w.rate_limits[0].routes = ["/v1/{id}"]), /must be a plain path/],
        ["too long a path", (w) => (w.rate_limits[0].routes = ["/" + "a".repeat(200)]), /longer than 200 bytes/],
        ["challenge without account_creation", (w) => delete w.account_creation, /challenge requires api\.waf\.account_creation/],
        ["account_creation without challenge", (w) => delete w.challenge, /must also be listed in api\.waf\.challenge\.routes/],
        ["an unchallenged account_creation route", (w) => (w.challenge.routes = ["POST /v1/other"]), /must also be listed in/],
        ["a GET account_creation route", (w) => (w.account_creation.route = "GET /v1/x"), /must be a single POST route/],
        ["a wildcard account_creation route", (w) => (w.account_creation.route = "POST /v1/*"), /must be a single POST route/],
        ["a field that isn't a pointer", (w) => (w.account_creation.fields.email = "email"), /fields\.email must be a JSON pointer/],
        ["a missing field", (w) => delete w.account_creation.fields.password, /fields\.password must be a JSON pointer/],
        ["too short an immunity", (w) => (w.challenge.immunity = "60s"), /immunity must be from 5m to 3d/],
        ["too long an immunity", (w) => (w.challenge.immunity = "4d"), /immunity must be from 5m to 3d/],
        ["an immunity without a unit", (w) => (w.challenge.immunity = 300), /immunity must be a duration/],
        ["a URL token domain", (w) => (w.challenge.token_domains = ["https://a.com"]), /must be a lowercase domain/],
        ["an unsupported retention", (w) => (w.logs.keep = "31d"), /keep must be a CloudWatch Logs retention/],
        ["an unknown log action", (w) => (w.logs.only = ["allow"]), /only must be "all" or a list/],
        ["alarms without notify", (w) => (w.alarms = {}), /alarms\.notify must be a non-empty list/],
        ["a bad alarm address", (w) => (w.alarms.notify = ["ops"]), /is not an email address/],
    ])("rejects %s", (_, change, error) => {
        expect(() => loadWith((raw) => change(raw.api.waf))).toThrow(error);
    });

    it("validates api.waf even when every environment overrides it", () => {
        expect(() =>
            loadWith((raw) => {
                raw.environments.shift();
                raw.api.waf.mode = "nope";
            }),
        ).toThrow(/api\.waf\.mode/);
    });

    it("requires us-east-1", () => {
        expect(() => loadWith((raw) => (raw.aws.region = "us-west-2"))).toThrow(/api\.waf requires aws\.region us-east-1/);
    });
});
