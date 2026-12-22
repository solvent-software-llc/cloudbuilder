// The viewer-request CloudFront Function (cloudfront-js-1.0) in front of every
// static site: clean URLs to .html files, and with site.spa_routes, a single-
// page app's client-side routes to its shell. See README's "Request flow".

/** The function's code for a site, with or without spa_routes. */
export function urlRewriteCode(spaRoutes?: string[]): string {
    return spaRoutes && spaRoutes.length > 0 ? spaRewriteCode(spaRoutes) : plainRewriteCode;
}

// Without spa_routes. Every site without them deploys exactly this code, so
// keep it byte-for-byte as is: changing it updates every client's function.
const plainRewriteCode = `
                function handler(event) {
                    var request = event.request;
                    var uri = request.uri;

                    if (uri.endsWith('/')) {
                        uri += 'index.html'
                    } else if (!uri.includes('.')) {
                        uri += '.html';
                    }

                    request.uri = uri;
                    return request;
                }
            `;

// With spa_routes: an extensionless path matching one is a client-side route
// with no file of its own, so it gets the SPA shell. Fetched as an ordinary
// object, /404.html then comes back with a 200, and shares one cache entry
// across every such path. Paths with a dot (assets) never match, so a broad
// pattern can't serve HTML in place of a script. Patterns are passed as JSON
// strings to RegExp rather than pasted in as literals, so no pattern can
// break out of the code.
function spaRewriteCode(spaRoutes: string[]): string {
    const patterns = spaRoutes.map((pattern) => `new RegExp(${JSON.stringify(pattern)})`);
    return `
var spaRoutes = [${patterns.join(", ")}];

function handler(event) {
    var request = event.request;
    var uri = request.uri;

    if (uri.endsWith('/')) {
        uri += 'index.html';
    } else if (!uri.includes('.')) {
        uri = isSpaRoute(uri) ? '/404.html' : uri + '.html';
    }

    request.uri = uri;
    return request;
}

function isSpaRoute(uri) {
    for (var i = 0; i < spaRoutes.length; i++) {
        if (spaRoutes[i].test(uri)) return true;
    }
    return false;
}
`;
}
