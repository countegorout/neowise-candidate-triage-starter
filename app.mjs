import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { classify as mockClassify } from "./mock-ai.mjs";

/** Topics the manager's UI knows how to display. */
export const TOPICS = Object.freeze(["delivery", "pricing", "other"]);

/** How long we wait for the model before handing the request to a human. */
export const MODEL_TIMEOUT_MS = 300;

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

const html = await readFile(new URL("./index.html", import.meta.url));

/**
 * Validates raw model output. The model is untrusted: anything other than
 * a JSON object with a known topic and a non-blank draft is rejected.
 *
 * @param {unknown} raw Model output, expected to be a JSON string.
 * @returns {{ topic: string, draft: string } | null} Clean result, or null if invalid. Never throws.
 */
export function parseModelOutput(raw) {
  if (typeof raw !== "string") return null;

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(data)) return null;

  const { topic, draft } = data;
  if (!TOPICS.includes(topic)) return null;
  if (typeof draft !== "string" || draft.trim() === "") return null;

  return { topic, draft: draft.trim() };
}

/**
 * Builds the HTTP server without starting it.
 *
 * @param {object} [options]
 * @param {(text: string, options: { signal: AbortSignal }) => Promise<string>} [options.classify] Model client.
 * @param {number} [options.timeoutMs] Model deadline in milliseconds.
 * @returns {import("node:http").Server} A server that is not listening yet.
 */
export function createApp({ classify = mockClassify, timeoutMs = MODEL_TIMEOUT_MS } = {}) {
  return createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/") {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(html);
      } else if (request.method === "POST" && request.url === "/api/triage") {
        await handleTriage(request, response, { classify, timeoutMs });
      } else {
        sendJson(response, 404, { status: "not_found" });
      }
    } catch (error) {
      console.error("[triage] unexpected error:", error);
      if (response.headersSent) response.destroy();
      else sendJson(response, 500, { status: "server_error" });
    }
  });
}

async function handleTriage(request, response, { classify, timeoutMs }) {
  const body = await readJson(request);
  if (!isValidInput(body)) return sendJson(response, 400, { status: "invalid_input" });

  const result = await callModel(classify, body.text, timeoutMs);
  const output = result.ok ? parseModelOutput(result.raw) : null;
  if (!output) {
    console.warn("[triage] manual_review:", result.ok ? "invalid_output" : result.reason);
    return sendJson(response, 200, MANUAL_REVIEW);
  }
  sendJson(response, 200, { status: "ready", ...output });
}

// Calls the model with a hard deadline. The abort signal lets the model cancel
// its work; the race guarantees we stop waiting even if the model ignores it.
async function callModel(classify, text, timeoutMs) {
  const controller = new AbortController();
  const aborted = new Promise((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const raw = await Promise.race([
      // Wrapping in .then() turns a synchronous throw into a rejection.
      Promise.resolve().then(() => classify(text, { signal: controller.signal })),
      aborted,
    ]);
    return { ok: true, raw };
  } catch {
    // We only abort on timeout, so an aborted signal means the deadline passed,
    // even if the model itself rejected with an AbortError.
    return { ok: false, reason: controller.signal.aborted ? "timeout" : "model_error" };
  } finally {
    clearTimeout(timer);
  }
}

// Returns the parsed JSON body, or undefined if it is not valid JSON.
async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

function isValidInput(body) {
  return isPlainObject(body) && typeof body.text === "string" && body.text.trim() !== "";
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendJson(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}
