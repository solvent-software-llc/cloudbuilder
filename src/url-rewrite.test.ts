import { describe, it, expect } from "vitest";
import { urlRewriteCode } from "./url-rewrite";

// Runs the function's code the way CloudFront calls it: handler(event) with a
// viewer request, returning the request with the URI the origin gets.
function rewrite(code: string, uri: string): string {
    const handler = new Function(`${code}\nreturn handler;`)();
    return handler({ request: { uri } }).uri;
}

describe("urlRewriteCode without spa_routes", () => {
    const code = urlRewriteCode();

    it.each([
        ["/", "/index.html"],
        ["/about", "/about.html"],
        ["/docs/", "/docs/index.html"],
        ["/_app/immutable/start.js", "/_app/immutable/start.js"],
        ["/movies/603-the-matrix", "/movies/603-the-matrix.html"],
    ])("%s → %s", (uri, expected) => {
        expect(rewrite(code, uri)).toBe(expected);
    });

    it("is the same for an empty list", () => {
        expect(urlRewriteCode([])).toBe(code);
    });
});

describe("urlRewriteCode with spa_routes", () => {
    const code = urlRewriteCode(["^/movies/[^/]+$", "^/u/[a-z0-9_]+$"]);

    it.each([
        ["/movies/603-the-matrix", "/404.html"],
        ["/u/ada", "/404.html"],
        // Not a match: the usual rewrites, so these still 404 if missing.
        ["/movies", "/movies.html"],
        ["/movies/603/reviews", "/movies/603/reviews.html"],
        ["/u/Ada", "/u/Ada.html"],
        ["/movies/", "/movies/index.html"],
        // Paths with a dot are files, never routes, however broad the pattern.
        ["/movies/poster.jpg", "/movies/poster.jpg"],
        ["/", "/index.html"],
    ])("%s → %s", (uri, expected) => {
        expect(rewrite(code, uri)).toBe(expected);
    });

    it("can't be broken out of by a pattern", () => {
        // Quotes and a closing bracket stay inside the pattern's string.
        const hostile = urlRewriteCode([String.raw`^/x"\]; throw new Error\("escaped"\); var y = \["$`]);
        expect(rewrite(hostile, "/about")).toBe("/about.html");
        expect(rewrite(hostile, '/x"]; throw new Error("escaped"); var y = ["')).toBe("/404.html");
    });
});
