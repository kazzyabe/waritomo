import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { after, before, test } from "node:test";

// The server module reads these at request time, and a stray DATABASE_URL in
// the developer's shell would otherwise point these tests at a real database.
delete process.env.DATABASE_URL;
delete process.env.APP_ENV;
delete process.env.NODE_ENV;
delete process.env.MAINTENANCE_MODE;

const { handleRequest, readJson, respondToError, settlementInputFromGroup } = await import("../src/server.js");
const { StoreError } = await import("../src/group-store.js");
const { LineAuthError } = await import("../src/line-auth.js");
const { calculateSettlement } = await import("../src/settlement.js");
const { createSessionCookie, createSessionToken } = await import("../src/session.js");

let server;
let origin;

before(async () => {
  server = createServer(handleRequest);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function request(path, options = {}) {
  return fetch(`${origin}${path}`, options);
}

test("maintenance stops app and API traffic before login, preserves health and public pages", async () => {
  process.env.MAINTENANCE_MODE = "true";
  try {
    assert.deepEqual(await (await request("/api/health")).json(), { ok: true, maintenance: true });
    for (const path of ["/", "/index.html", "/groups/example/invite?token=private"]) {
      const response = await request(path);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("retry-after"), "60");
      const html = await response.text();
      assert.match(html, /メンテナンス中/);
      assert.doesNotMatch(html, /private|liff\/edge/);
    }
    for (const [method, path] of [
      ["GET", "/api/me"], ["POST", "/api/auth/line"], ["POST", "/api/groups"],
      ["PATCH", "/api/groups/one"], ["DELETE", "/api/groups/one"], ["POST", "/api/future"],
    ]) {
      const response = await request(path, { method });
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("retry-after"), "60");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("set-cookie"), null);
      assert.equal((await response.json()).error, "maintenance");
    }
    assert.equal((await request("/privacy")).status, 200);
    assert.equal((await request("/waritomo-icon-130.png")).status, 200);
    const { migrateDatabase } = await import("../src/db.js");
    await assert.rejects(migrateDatabase(), /maintenance/);
  } finally {
    delete process.env.MAINTENANCE_MODE;
  }
  assert.equal((await request("/")).status, 200);
  assert.equal((await request("/api/config")).status, 200);
});

// fetch controls the Host header itself. Use the HTTP client to exercise the
// two real Cloud Run hostnames while still connecting to the local server.
function requestOnHost(path, host, method = "GET") {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(`${origin}${path}`, { method, headers: { host } }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

// fetch normalises "//" and absolute-form targets before they reach the wire,
// so these have to go out by hand.
function rawRequest(target) {
  return new Promise((resolve, reject) => {
    const socket = connect(server.address().port, "127.0.0.1");
    let received = "";

    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error(`timed out on ${target}`));
    });
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      received += chunk;
    });
    socket.on("close", () => resolve(received));
    socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
  });
}

const VALID_PREVIEW = {
  baseCurrencyCode: "JPY",
  roundingUnit: "1",
  members: [{ id: "m1" }, { id: "m2" }],
  expenses: [
    {
      payerMemberId: "m1",
      title: "居酒屋",
      splitMode: "equal",
      amount: "3000",
      debtors: [{ memberId: "m1" }, { memberId: "m2" }],
    },
  ],
};

function postPreview(body, headers = {}) {
  return request("/api/settlement/preview", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

test("serves robots.txt as text and keeps groups out of the index", async () => {
  const response = await request("/robots.txt");

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");

  const body = await response.text();
  assert.match(body, /^User-agent: \*$/m);
  assert.match(body, /^Disallow: \/groups\/$/m);
});

test("sitemap pages serve one matching canonical URL on the verified search origin", async () => {
  const sitemap = await request("/sitemap.xml");
  assert.equal(sitemap.status, 200);
  const urls = [...(await sitemap.text()).matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]);
  assert.equal(urls.length, 5);
  assert.ok(!urls.includes("https://waritomo-a5cm7qenuq-an.a.run.app/"));
  assert.ok(urls.includes("https://waritomo-a5cm7qenuq-an.a.run.app/service-overview"));

  const robots = await (await request("/robots.txt")).text();
  assert.match(robots, /^Sitemap: https:\/\/waritomo-a5cm7qenuq-an\.a\.run\.app\/sitemap\.xml$/m);

  for (const canonical of urls) {
    const url = new URL(canonical);
    assert.equal(url.origin, "https://waritomo-a5cm7qenuq-an.a.run.app");
    const response = await requestOnHost(url.pathname, url.host);
    assert.equal(response.status, 200, canonical);
    assert.match(response.headers["content-type"], /text\/html/);
    const html = response.body;
    const links = [...html.matchAll(/<link\s+rel="canonical"\s+href="([^"]+)"\s*\/>/g)];
    assert.deepEqual(links.map((match) => match[1]), [canonical]);
    assert.doesNotMatch(html, /<meta\s+name="robots"[^>]*noindex/i);
  }
});

test("informational pages redirect alternate hosts and URL variants, preserving campaign parameters", async () => {
  for (const page of ["service-overview", "faq", "privacy", "terms", "support"]) {
    for (const [host, suffix] of [
      ["waritomo-46929413374.asia-northeast1.run.app", ""],
      ["waritomo-46929413374.asia-northeast1.run.app", ".html/"],
      ["waritomo-a5cm7qenuq-an.a.run.app", ".html"],
      ["waritomo-a5cm7qenuq-an.a.run.app", "/"],
    ]) {
      const response = await requestOnHost(`/${page}${suffix}?utm_source=line&utm_campaign=seo%20check`, host);
      assert.equal(response.status, 308, `${host}/${page}${suffix}`);
      assert.equal(response.headers.location,
        `https://waritomo-a5cm7qenuq-an.a.run.app/${page}?utm_source=line&utm_campaign=seo%20check`);
    }
  }

  const head = await requestOnHost("/service-overview", "waritomo-46929413374.asia-northeast1.run.app", "HEAD");
  assert.equal(head.status, 308);
  assert.equal(head.body, "");
});

test("the public root opens the MINI App without forwarding query parameters", async () => {
  for (const method of ["GET", "HEAD"]) {
    for (const path of ["/", "/index.html", "/?utm_source=web", "/index.html?redirect=https://example.com/"]) {
      const response = await requestOnHost(path, "waritomo-a5cm7qenuq-an.a.run.app", method);
      assert.equal(response.status, 302, `${method} ${path}`);
      assert.equal(response.headers.location, "https://miniapp.line.me/2010522907-PfrCcL2F");
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.body, "");
    }
  }
});

test("Search Console ownership verification stays reachable without the MINI App redirect", async () => {
  for (const method of ["GET", "HEAD"]) {
    const response = await requestOnHost("/googlea439f1bb2b1898c7.html", "waritomo-a5cm7qenuq-an.a.run.app", method);
    assert.equal(response.status, 200);
    assert.equal(response.headers.location, undefined);
    assert.match(response.headers["content-type"], /text\/html/);
    assert.equal(response.body, method === "HEAD" ? "" : "google-site-verification: googlea439f1bb2b1898c7.html");
  }
});

test("the public entry redirect leaves group links, APIs and the LIFF endpoint usable", async () => {
  for (const path of ["/", "/index.html", "/groups/grp_1", "/groups/grp_1/invite?token=test", "/api/config"]) {
    const response = await requestOnHost(path, "waritomo-46929413374.asia-northeast1.run.app");
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.location, undefined);
  }

  for (const path of ["/groups/grp_1/invite?token=test", "/groups/grp_1/settlement", "/api/config"]) {
    const response = await requestOnHost(path, "waritomo-a5cm7qenuq-an.a.run.app");
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.location, undefined);
  }

  const localRoot = await request("/", { redirect: "manual" });
  assert.equal(localRoot.status, 200);
  await localRoot.text();

  const localPage = await request("/service-overview", { redirect: "manual" });
  assert.equal(localPage.status, 200);
  assert.equal(localPage.headers.get("location"), null);
  await localPage.text();
});

test("a missing asset is a 404, not the app shell", async () => {
  for (const path of ["/missing.js", "/assets/missing.png", "/styles/gone.css"]) {
    const response = await request(path);
    assert.equal(response.status, 404, `${path} should 404`);
    assert.doesNotMatch(response.headers.get("content-type") ?? "", /text\/html/);
  }
});

test("extensionless routes still fall back to the app shell", async () => {
  for (const path of ["/", "/groups/grp_1", "/groups/grp_1/invite"]) {
    const response = await request(path);
    assert.equal(response.status, 200, `${path} should serve the shell`);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  }
});

test("static pages are served from their own file", async () => {
  const response = await request("/privacy");

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/html/);
});

test("malformed JSON is a 400, not a 500", async () => {
  const response = await postPreview("{not json");

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "invalid_json",
    message: "リクエストの形式が正しくありません",
  });
});

test("a well-formed body still works", async () => {
  const response = await postPreview(JSON.stringify(VALID_PREVIEW));

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.ok(Array.isArray(body.items));
});

test("bad preview input is the caller's fault, not a 500", async () => {
  // This endpoint is unauthenticated, so answering bad input with 500 would let
  // anyone fill the log with stack traces and the dashboard with 5xx.
  const bodies = [
    undefined, // no body at all
    JSON.stringify({}),
    JSON.stringify({ members: [{ id: "m1" }] }), // needs at least two
    JSON.stringify({
      members: [{ id: "m1" }, { id: "m2" }],
      expenses: [{ payerMemberId: "ghost", amount: "1", debtors: [{ memberId: "m1" }] }],
    }),
  ];

  for (const body of bodies) {
    const response = body === undefined
      ? await request("/api/settlement/preview", { method: "POST" })
      : await postPreview(body);

    assert.equal(response.status, 400, `${body} should be a 400`);
    assert.equal((await response.json()).error, "invalid_input");
  }
});

test("a preview far larger than any real group is refused before it is computed", async () => {
  // Settlement is superlinear in the member count and this route needs no
  // session, so the work has to be capped by something other than goodwill.
  // A megabyte of body still buys thousands of members.
  const members = Array.from({ length: 101 }, (_, index) => ({ id: `m${index}`, name: `member ${index}` }));
  const tooManyMembers = await postPreview(JSON.stringify({ ...VALID_PREVIEW, members }));

  assert.equal(tooManyMembers.status, 400);
  assert.equal((await tooManyMembers.json()).error, "invalid_input");

  const expenses = Array.from({ length: 1001 }, () => VALID_PREVIEW.expenses[0]);
  const tooManyExpenses = await postPreview(JSON.stringify({ ...VALID_PREVIEW, expenses }));

  assert.equal(tooManyExpenses.status, 400);
  assert.equal((await tooManyExpenses.json()).error, "invalid_input");
});

test("a group of ordinary size is still previewed", async () => {
  // The cap has to sit above anything a real trip produces, or it is a bug
  // rather than a limit.
  const members = Array.from({ length: 40 }, (_, index) => ({ id: `m${index}`, name: `member ${index}` }));
  const expenses = Array.from({ length: 200 }, () => ({
    payerMemberId: "m0",
    title: "居酒屋",
    splitMode: "equal",
    amount: "3000",
    debtors: [{ memberId: "m0" }, { memberId: "m1" }],
  }));
  const response = await postPreview(JSON.stringify({ ...VALID_PREVIEW, members, expenses }));

  assert.equal(response.status, 200);
});

test("a body that is valid JSON but not an object is rejected for every route", async () => {
  // Every handler reads fields off the parsed body, so `null`, `[]` and `7`
  // would each become a TypeError and a logged 500 on whichever route was
  // missed. These two are the ones that parse a body before any gate, so they
  // are reachable by a stranger; the rest stop at auth or database config.
  const routes = ["/api/settlement/preview", "/api/auth/line"];

  for (const path of routes) {
    for (const body of ["null", "[1,2,3]", "7", '"hello"']) {
      const response = await request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });

      assert.equal(response.status, 400, `${path} with ${body} should be a 400`);
      assert.equal((await response.json()).error, "invalid_json");
    }
  }
});

test("an absurdly long number cannot be turned into a much longer answer", async () => {
  // Unbounded digits let one request inside the body cap block the event loop
  // on BigInt arithmetic and answer with several times what it sent.
  const huge = "9".repeat(500000);
  const response = await postPreview(
    JSON.stringify({
      members: [{ id: "a" }, { id: "b" }],
      expenses: [
        { payerMemberId: "a", amount: huge, splitMode: "equal", debtors: [{ memberId: "b" }] },
      ],
    }),
  );

  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, "invalid_input");
});

test("structurally odd preview payloads are still the caller's fault", async () => {
  // These reached calculateSettlement as objects and threw TypeErrors deep
  // inside it ("debtors.forEach is not a function"). That read as our bug: a
  // 500 with a stack, from an unauthenticated endpoint, echoing internals.
  const bodies = [
    { members: [{ id: "a" }, { id: "b" }], expenses: {} },
    { members: "ab", expenses: [] },
    {
      members: [{ id: "a" }, { id: "b" }],
      expenses: [{ payerMemberId: "a", amount: "1", debtors: {} }],
    },
  ];

  for (const body of bodies) {
    const response = await postPreview(JSON.stringify(body));

    assert.equal(response.status, 400, `${JSON.stringify(body)} should be a 400`);
    assert.equal((await response.json()).error, "invalid_input");
  }
});

test("a genuine fault inside the settlement code is still a 500", (t) => {
  // The 400 mapping must not swallow our own bugs, or the alerting this hunk
  // exists to protect goes quiet exactly when it matters.
  t.mock.method(console, "error", () => {});
  const response = collectResponse();

  respondToError({ method: "POST", url: "/api/settlement/preview" }, response, new TypeError("x is not a function"));

  assert.equal(response.status, 500);
  assert.equal(JSON.parse(response.written[0]).error, "internal_error");
});

test("an oversized declared body is rejected before it is buffered", async () => {
  const response = await postPreview("x".repeat(1024 * 1024 + 1));

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), {
    error: "payload_too_large",
    message: "リクエストが大きすぎます",
  });
});

test("a client that vanishes mid-request does not pin the handler forever", async () => {
  // Every route reads its body after an await, and Node destroys an aborted
  // request while nothing is listening — swallowing the error. A reader that
  // subscribes afterwards waits on a stream that will never emit again, and
  // the whole handler frame stays pinned behind the pending promise.
  const settled = [];
  const probe = createServer(async (request, response) => {
    await new Promise((resolve) => setTimeout(resolve, 120)); // stands in for the DB round trip
    await readJson(request).then(
      () => settled.push("resolved"),
      () => settled.push("rejected"),
    );
    try {
      response.end("ok");
    } catch {
      // The socket is gone; that is the case under test.
    }
  });

  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();

  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const socket = connect(port, "127.0.0.1");
      await new Promise((resolve) => socket.on("connect", resolve));
      socket.write(
        "POST /x HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 20\r\n\r\n{",
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      socket.resetAndDestroy();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(settled.length, 3, `every read must settle, got ${JSON.stringify(settled)}`);
  } finally {
    await new Promise((resolve) => probe.close(resolve));
  }
});

test("a rejected upload does not wedge the connection behind it", async () => {
  // Attaching a data listener marks the request consumed, so Node stops
  // auto-draining it. If the rest of a rejected body is never read, the socket
  // sits half-full: the 413 arrives, and then every later request on that
  // keep-alive connection hangs until the server times it out.
  const body = "x".repeat(2 * 1024 * 1024);
  const port = server.address().port;

  const replies = await new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let received = "";

    socket.setTimeout(5000, () => {
      socket.destroy();
      reject(new Error(`connection wedged; only got: ${received.slice(0, 120)}`));
    });
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      received += chunk;
      // Wait for the 413 and then the health check behind it.
      if (received.includes('{"ok":true}')) {
        socket.destroy();
        resolve(received);
      }
    });

    socket.write(
      "POST /api/settlement/preview HTTP/1.1\r\n" +
        "Host: 127.0.0.1\r\n" +
        "Content-Type: application/json\r\n" +
        "Transfer-Encoding: chunked\r\n\r\n",
    );
    for (let sent = 0; sent < body.length; sent += 65536) {
      const chunk = body.slice(sent, sent + 65536);
      socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
    }
    socket.write("0\r\n\r\n");
    socket.write("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
  });

  assert.match(replies, /HTTP\/1\.1 413/);
  assert.match(replies, /payload_too_large/);
  // The second response is the point: the connection survived the rejection.
  assert.match(replies, /HTTP\/1\.1 200/);
});

test("an oversized streamed body is rejected mid-stream", async () => {
  // No content-length, so the limit has to hold while the body is arriving.
  const chunk = "x".repeat(64 * 1024);
  const stream = new ReadableStream({
    start(controller) {
      for (let sent = 0; sent < 1024 * 1024 + chunk.length; sent += chunk.length) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
      controller.close();
    },
  });

  const response = await request("/api/settlement/preview", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: stream,
    duplex: "half",
  });

  assert.equal(response.status, 413);
  assert.equal((await response.json()).error, "payload_too_large");
});

test("a 500 says nothing about what actually broke", (t) => {
  // Driven directly rather than through an endpoint, so the guarantee is not
  // tied to whichever route happens to be able to throw today.
  const logged = t.mock.method(console, "error", () => {});
  const written = [];
  const response = {
    headersSent: false,
    writeHead() {},
    end(body) {
      written.push(body);
    },
    on() {},
  };

  respondToError(
    { method: "POST", url: "/api/whatever" },
    response,
    new Error('relation "group_members" does not exist'),
  );

  assert.deepEqual(JSON.parse(written[0]), {
    error: "internal_error",
    message: "サーバーエラーが発生しました",
  });
  assert.doesNotMatch(written[0], /group_members/);

  // The detail is not discarded, it is moved to where only we can read it.
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0].arguments.at(-1)), /group_members/);
});

test("a response already on the wire is not written to twice", (t) => {
  t.mock.method(console, "error", () => {});
  let destroyed = false;
  const response = {
    headersSent: true,
    writeHead: () => assert.fail("must not write headers again"),
    end: () => assert.fail("must not write a body again"),
    destroy() {
      destroyed = true;
    },
    on() {},
  };

  respondToError({ method: "GET", url: "/late" }, response, new Error("too late"));

  assert.equal(destroyed, true);
});

function collectResponse() {
  const written = [];
  return {
    written,
    status: undefined,
    headersSent: false,
    writeHead(code) {
      this.status = code;
    },
    end(body) {
      written.push(body);
    },
    on() {},
  };
}

test("a StoreError keeps its own status and message", () => {
  const response = collectResponse();

  respondToError({ method: "GET", url: "/x" }, response, new StoreError(404, "group_not_found", "グループが見つかりません"));

  assert.equal(response.status, 404);
  assert.deepEqual(JSON.parse(response.written[0]), {
    error: "group_not_found",
    message: "グループが見つかりません",
  });
});

test("a 4xx LineAuthError reaches the caller, a 5xx one does not", (t) => {
  // The 4xx is about the caller's token and they need to read it. The 5xx is
  // our own misconfiguration — "LINE_CHANNEL_ID is not configured" names an
  // environment variable, and `details` carries the raw upstream response.
  const rejected = collectResponse();
  respondToError({ method: "POST", url: "/api/auth/line" }, rejected, new LineAuthError("IDトークンが無効です", 401));

  assert.equal(rejected.status, 401);
  assert.equal(JSON.parse(rejected.written[0]).message, "IDトークンが無効です");

  t.mock.method(console, "error", () => {});
  const misconfigured = collectResponse();
  respondToError(
    { method: "POST", url: "/api/auth/line" },
    misconfigured,
    new LineAuthError("LINE_CHANNEL_ID is not configured", 500),
  );

  assert.equal(misconfigured.status, 500);
  assert.deepEqual(JSON.parse(misconfigured.written[0]), {
    error: "internal_error",
    message: "サーバーエラーが発生しました",
  });
  assert.doesNotMatch(misconfigured.written[0], /LINE_CHANNEL_ID/);
});

test("a malformed cookie does not break the request", async () => {
  const response = await request("/api/me", {
    headers: { cookie: "broken=%; waritomo_session=%E3%81" },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authenticated: false, user: null });
});

test("a malformed path segment does not break routing", async () => {
  const response = await request("/api/groups/%E3%81/expenses", { method: "POST" });

  // Without a database this stops at the configuration check; the point is that
  // the undecodable segment never reaches the top-level handler as a URIError.
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "database_not_configured");
});

test("a group carrying an unsettleable expense still settles", () => {
  // Removing a member used to strip an expense's last debtor and leave the
  // expense behind. calculateSettlement refuses that, and with the message now
  // redacted the group's settlement was a permanent, unexplained 500.
  const group = {
    members: [{ id: "m1" }, { id: "m2" }],
    expenses: [
      { payerMemberId: "m1", title: "居酒屋", amount: 3000, debtorMemberIds: ["m1", "m2"] },
      { payerMemberId: "m1", title: "取り残された支払い", amount: 5000, debtorMemberIds: [] },
    ],
  };

  const input = settlementInputFromGroup(group);

  assert.equal(input.expenses.length, 1, "the unsettleable expense is dropped");
  assert.equal(input.expenses[0].title, "居酒屋");

  const settled = calculateSettlement(input);
  assert.deepEqual(settled.items, [{ fromMemberId: "m2", toMemberId: "m1", amount: "1500" }]);
});

test("a custom split is passed through with each person's own amount", () => {
  const group = {
    members: [{ id: "m1" }, { id: "m2" }],
    expenses: [
      {
        payerMemberId: "m1",
        title: "飲み放題つき",
        amount: 3000,
        debtorMemberIds: ["m1", "m2"],
        splitMode: "custom",
        debtorAmounts: { m1: 1000, m2: 2000 },
      },
    ],
  };

  const input = settlementInputFromGroup(group);

  assert.equal(input.expenses[0].splitMode, "custom");
  assert.deepEqual(input.expenses[0].debtors, [
    { memberId: "m1", amount: "1000" },
    { memberId: "m2", amount: "2000" },
  ]);

  const settled = calculateSettlement(input);
  assert.deepEqual(settled.items, [{ fromMemberId: "m2", toMemberId: "m1", amount: "2000" }]);
});

test("an expense with no split mode on it is treated as an equal one", () => {
  // What every expense stored before this feature looks like, and what a stale
  // client cache still hands back. Reading it as anything but equal would
  // silently change what those groups owe.
  const group = {
    members: [{ id: "m1" }, { id: "m2" }],
    expenses: [{ payerMemberId: "m1", title: "居酒屋", amount: 3000, debtorMemberIds: ["m1", "m2"] }],
  };

  const input = settlementInputFromGroup(group);

  assert.equal(input.expenses[0].splitMode, "equal");
  assert.deepEqual(input.expenses[0].debtors, [{ memberId: "m1" }, { memberId: "m2" }]);
  assert.deepEqual(calculateSettlement(input).items, [{ fromMemberId: "m2", toMemberId: "m1", amount: "1500" }]);
});

test("a request target that is not origin-form is a 400, not a 500", async () => {
  // `new URL("//", base)` throws, and it used to throw outside the try in
  // serveStatic — an unauthenticated stack trace generator. The authority and
  // absolute forms are rejected for a different reason: `new URL` reads a host
  // out of them, so the router matched one path and serveStatic served another
  // ("//api/health" resolved to "/health" and answered 200 with the shell).
  const targets = ["//", "///", "//?a=1", "//:", "//@", "//%", "//[", "/\\/", "//\\",
    "//api/health", "http://example.com/whatever", "*"];

  for (const target of targets) {
    const raw = await rawRequest(target);
    assert.match(raw, /^HTTP\/1\.1 400 /, `${JSON.stringify(target)} should be a 400`);
    assert.match(raw, /invalid_request_target/);
  }
});

test("ordinary targets are unaffected", async () => {
  for (const [target, expected] of [["/api/health", 200], ["/", 200], ["/robots.txt", 200], ["/nope.js", 404]]) {
    const raw = await rawRequest(target);
    assert.match(raw, new RegExp(`^HTTP/1\\.1 ${expected} `), `${target} should be ${expected}`);
  }
});

test("signing in without a database configured hands out no session", async () => {
  // The in-memory user store used to catch this: login "succeeded", a cookie
  // went out, and every group call behind it answered 503. A session naming a
  // user that was never stored is worse than no session.
  const response = await request("/api/auth/line", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken: "whatever" }),
  });

  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "database_not_configured");
  assert.equal(response.headers.get("set-cookie"), null, "no cookie may be issued");
});

test("a session we signed is never answered with 'not signed in'", async () => {
  // Without a reachable database we cannot say whether this user exists. Saying
  // "not authenticated" sends the client to a login screen, which fixes
  // nothing; the operator needs to see the configuration error.
  const cookie = createSessionCookie(
    createSessionToken({ userId: "usr_abc", lineUserId: "U123" }),
  ).split(";")[0];

  const response = await request("/api/me", { headers: { cookie } });

  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "database_not_configured");
});

test("no session at all is still an ordinary unauthenticated answer", async () => {
  const response = await request("/api/me");

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { authenticated: false, user: null });
});

test("a misconfigured deployment does not name its own environment variables", async () => {
  // Both of these are reachable without a session, so the response is read by
  // strangers. The code and the log carry the detail; the message does not.
  for (const path of ["/api/groups", "/api/invites/g1?token=t"]) {
    const response = await request(path);
    const body = await response.json();

    assert.equal(response.status, 503, path);
    assert.equal(body.error, "database_not_configured");
    assert.doesNotMatch(body.message, /DATABASE_URL/, `${path} must not name the variable`);
  }
});

test("unknown API routes are 404", async () => {
  const response = await request("/api/nope");

  assert.equal(response.status, 404);
  assert.equal((await response.json()).error, "not_found");
});
