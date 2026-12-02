import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createApp, parseModelOutput, TOPICS, MODEL_TIMEOUT_MS } from "../app.mjs";

const MOCK_DRAFT = "Спасибо за обращение. Уточним детали заявки.";
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const INVALID_INPUT = { status: "invalid_input" };
const NOT_FOUND = { status: "not_found" };

// Short timeout for injected fakes keeps the hanging-model tests fast.
const FAKE_TIMEOUT_MS = 100;

// Client-side deadline: a handler that never answers fails the test instead of hanging the suite.
const CLIENT_DEADLINE_MS = 2000;

// Model outputs that must never reach the manager as "ready".
// Shared by the HTTP tests (section A) and the parser unit tests (section D).
const INVALID_MODEL_OUTPUTS = [
  ["plain text", "model output is not JSON"],
  ["empty string", ""],
  ["JSON null", "null"],
  ["JSON array", "[]"],
  ["JSON string", '"text"'],
  ["missing draft", '{"topic":"other"}'],
  ["non-string draft", '{"topic":"other","draft":42}'],
  ["whitespace-only draft", '{"topic":"other","draft":"  \\n "}'],
  ["unknown topic", '{"topic":"refund","draft":"x"}'],
  ["wrong-case topic", '{"topic":"Pricing","draft":"x"}'],
  ["non-string output (object)", { topic: "other", draft: "x" }],
];

// --- harness -----------------------------------------------------------------

async function startApp(options) {
  const server = createApp(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

// Starts a short-lived app with injected options, closed when the test ends.
async function startFakeApp(t, options) {
  const app = await startApp({ timeoutMs: FAKE_TIMEOUT_MS, ...options });
  t.after(app.close);
  return app;
}

async function request(url, { method = "GET", body } = {}) {
  const startedAt = performance.now();
  const res = await fetch(url, {
    method,
    body,
    signal: AbortSignal.timeout(CLIENT_DEADLINE_MS),
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
  });
  const text = await res.text();
  const ms = performance.now() - startedAt;
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json, ms };
}

// Sends `body` as JSON, or verbatim when `raw` is set.
function post(url, body, { raw = false } = {}) {
  return request(url, { method: "POST", body: raw ? body : JSON.stringify(body) });
}

function assertJsonResponse(res, status, body) {
  assert.equal(res.status, status);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  assert.deepEqual(res.json, body);
}

// Silences console.warn for the current test and returns the mock for assertions.
function captureWarn(t) {
  return t.mock.method(console, "warn", () => {});
}

function assertWarnedManualReview(warn, reason) {
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(warn.mock.calls[0].arguments, ["[triage] manual_review:", reason]);
}

// One app backed by the real mock model, shared by every section.
let realApp;
let triageUrl;

before(async () => {
  realApp = await startApp();
  triageUrl = `${realApp.url}/api/triage`;
});

after(() => realApp.close());

// --- A. failure path ---------------------------------------------------------

describe("A. model failure → 200 manual_review", () => {
  describe("real mock model", () => {
    test("[timeout] answers at the timeout, not after the mock's 1200 ms", async (t) => {
      const warn = captureWarn(t);
      const res = await post(triageUrl, { text: "Где мой заказ? [timeout]" });

      assertJsonResponse(res, 200, MANUAL_REVIEW);
      assert.ok(res.ms >= MODEL_TIMEOUT_MS - 50, `answered too early: ${res.ms.toFixed(0)} ms`);
      assert.ok(res.ms < 1000, `answered too late: ${res.ms.toFixed(0)} ms`);
      assertWarnedManualReview(warn, "timeout");
    });

    const markers = [
      ["[TIMEOUT] (marker is case-insensitive)", "Где мой заказ? [TIMEOUT]", "timeout"],
      ["[error]", "[error]", "model_error"],
      ["[bad-json]", "[bad-json]", "invalid_output"],
      ["[bad-topic]", "Сколько стоит? [bad-topic]", "invalid_output"],
      ["[empty-draft]", "доставка [empty-draft]", "invalid_output"],
    ];
    for (const [name, text, reason] of markers) {
      test(`${name} → manual_review, logs "${reason}"`, async (t) => {
        const warn = captureWarn(t);
        const res = await post(triageUrl, { text });

        assertJsonResponse(res, 200, MANUAL_REVIEW);
        assertWarnedManualReview(warn, reason);
      });
    }
  });

  describe("injected classify", () => {
    test("hanging model that ignores the signal still times out", async (t) => {
      const warn = captureWarn(t);
      let signal;
      const app = await startFakeApp(t, {
        classify: (_text, options) => {
          signal = options?.signal;
          return new Promise(() => {}); // never settles
        },
      });

      const res = await post(`${app.url}/api/triage`, { text: "привет" });

      assertJsonResponse(res, 200, MANUAL_REVIEW);
      assert.ok(res.ms >= FAKE_TIMEOUT_MS - 20, `answered too early: ${res.ms.toFixed(0)} ms`);
      assert.ok(res.ms < 500, `answered too late: ${res.ms.toFixed(0)} ms`);
      assert.ok(signal instanceof AbortSignal, "classify must receive an AbortSignal");
      assert.equal(signal.aborted, true, "signal must be aborted on timeout");
      assertWarnedManualReview(warn, "timeout");
    });

    const failures = [
      ["throws synchronously", () => { throw new Error("boom"); }, "model_error"],
      ["rejects", async () => { throw new Error("boom"); }, "model_error"],
      ...INVALID_MODEL_OUTPUTS.map(([name, output]) => [
        `resolves ${name}`,
        async () => output,
        "invalid_output",
      ]),
    ];
    for (const [name, classify, reason] of failures) {
      test(`model ${name} → manual_review, logs "${reason}"`, async (t) => {
        const warn = captureWarn(t);
        const app = await startFakeApp(t, { classify });

        const res = await post(`${app.url}/api/triage`, { text: "привет" });

        assertJsonResponse(res, 200, MANUAL_REVIEW);
        assertWarnedManualReview(warn, reason);
      });
    }
  });
});

// --- B. invalid input --------------------------------------------------------

const INVALID_RAW_BODIES = [
  ["empty body", ""],
  ["truncated JSON", "{"],
  ["not JSON", "not json"],
  ["JSON null", "null"],
  ["JSON array", "[]"],
  ["JSON number", "42"],
  ["JSON string", '"text"'],
];

const INVALID_JSON_BODIES = [
  ["no text field", {}],
  ["empty text", { text: "" }],
  ["whitespace-only text", { text: "   \n\t" }],
  ["numeric text", { text: 123 }],
  ["null text", { text: null }],
  ["array text", { text: ["a"] }],
  ["wrong field name", { message: "hi" }],
];

describe("B. invalid input → 400 invalid_input", () => {
  for (const [name, body] of INVALID_RAW_BODIES) {
    test(`raw body: ${name}`, async () => {
      assertJsonResponse(await post(triageUrl, body, { raw: true }), 400, INVALID_INPUT);
    });
  }

  for (const [name, body] of INVALID_JSON_BODIES) {
    test(`JSON body: ${name}`, async () => {
      assertJsonResponse(await post(triageUrl, body), 400, INVALID_INPUT);
    });
  }

  test("the model is never called for invalid input", async (t) => {
    let calls = 0;
    const app = await startFakeApp(t, {
      classify: async () => {
        calls += 1;
        return '{"topic":"other","draft":"x"}';
      },
    });
    const url = `${app.url}/api/triage`;

    for (const [, body] of INVALID_RAW_BODIES) await post(url, body, { raw: true });
    for (const [, body] of INVALID_JSON_BODIES) await post(url, body);

    assert.equal(calls, 0);
  });
});

// --- C. success --------------------------------------------------------------

describe("C. valid model output → 200 ready", () => {
  const cases = [
    ["Когда будет доставка?", "delivery"],
    ["Какая цена?", "pricing"],
    ["Какая стоимость доставки?", "pricing"], // pricing wins over delivery
    ["Здравствуйте", "other"],
  ];
  for (const [text, topic] of cases) {
    test(`"${text}" → ${topic}`, async () => {
      const res = await post(triageUrl, { text });

      assertJsonResponse(res, 200, { status: "ready", topic, draft: MOCK_DRAFT });
      assert.deepEqual(Object.keys(res.json).sort(), ["draft", "status", "topic"]);
    });
  }

  test("trims the draft and drops extra model fields", async (t) => {
    const app = await startFakeApp(t, {
      classify: async () => '{"topic":"other","draft":"  hi  ","extra":1}',
    });

    const res = await post(`${app.url}/api/triage`, { text: "привет" });

    assertJsonResponse(res, 200, { status: "ready", topic: "other", draft: "hi" });
  });

  test("passes the original, untrimmed text to the model", async (t) => {
    let received;
    const app = await startFakeApp(t, {
      classify: async (text) => {
        received = text;
        return '{"topic":"other","draft":"x"}';
      },
    });

    await post(`${app.url}/api/triage`, { text: "  Здравствуйте \n" });

    assert.equal(received, "  Здравствуйте \n");
  });

  test("a model answering within the timeout is not cut off", async (t) => {
    const app = await startFakeApp(t, {
      timeoutMs: 300,
      classify: () =>
        new Promise((resolve) => setTimeout(resolve, 50, '{"topic":"delivery","draft":"ok"}')),
    });

    const res = await post(`${app.url}/api/triage`, { text: "доставка" });

    assertJsonResponse(res, 200, { status: "ready", topic: "delivery", draft: "ok" });
  });
});

// --- D. parseModelOutput -----------------------------------------------------

describe("D. parseModelOutput", () => {
  test("exports the allowed topics and the 300 ms model timeout", () => {
    assert.deepEqual(TOPICS, ["delivery", "pricing", "other"]);
    assert.ok(Object.isFrozen(TOPICS));
    assert.equal(MODEL_TIMEOUT_MS, 300);
  });

  for (const topic of ["delivery", "pricing", "other"]) {
    test(`accepts topic "${topic}"`, () => {
      const raw = JSON.stringify({ topic, draft: MOCK_DRAFT });
      assert.deepEqual(parseModelOutput(raw), { topic, draft: MOCK_DRAFT });
    });
  }

  test("returns only topic and draft, with the draft trimmed", () => {
    assert.deepEqual(parseModelOutput('{"topic":"other","draft":"  hi  ","extra":1}'), {
      topic: "other",
      draft: "hi",
    });
  });

  const nonStrings = [
    ["undefined", undefined],
    ["number", 123],
    ["plain object", {}],
  ];
  for (const [name, raw] of [...INVALID_MODEL_OUTPUTS, ...nonStrings]) {
    test(`returns null without throwing: ${name}`, () => {
      assert.equal(parseModelOutput(raw), null);
    });
  }
});

// --- E. routing --------------------------------------------------------------

describe("E. routing", () => {
  test("GET / serves the HTML page", async () => {
    const res = await request(`${realApp.url}/`);

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(res.text, /<form/);
  });

  const notFound = [
    ["GET", "/api/triage"],
    ["POST", "/nope"],
  ];
  for (const [method, path] of notFound) {
    test(`${method} ${path} → 404 not_found`, async () => {
      const body = method === "POST" ? JSON.stringify({ text: "hi" }) : undefined;
      const res = await request(`${realApp.url}${path}`, { method, body });

      assertJsonResponse(res, 404, NOT_FOUND);
    });
  }
});
