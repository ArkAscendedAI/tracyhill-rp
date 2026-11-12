import type { ChatRuntime } from "@tracyhill-rp/provider-runtime";
import { openaiFastModeFor } from "@tracyhill-rp/model-catalog";

import { recordSystemEvent } from "../system/systemEvents";
import { splitNameList } from "./sceneParser";

export interface PresenceNormalizerUsage {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
}

export interface PresenceNormalizerResult {
  present: string[];
  presentUnaware: string[];
  usage: PresenceNormalizerUsage | null;
}

const SYSTEM_PROMPT = `You normalize free-text scene-presence input from a user into canonical character names.
You receive:
- A roster of known canonical character names from this campaign.
- The user's free-text PRESENT list (their attempt at characters physically present and aware).
- The user's free-text PRESENT_UNAWARE list (physically present but unconscious/asleep/unable to perceive).

Map each free-text entry to its closest canonical roster name. Apply spell correction, capitalization, and nickname-to-canonical-name mapping. If a name isn't in the roster, return it as the user wrote it (with proper capitalization) — do not invent characters.

Output strict JSON only, no prose:
{"present":[...],"present_unaware":[...]}

Rules:
- Use clean names only — no parenthetical annotations.
- Reject group descriptors like "two guards"; only named individuals.
- Deduplicate. A name cannot appear in both lists; if there is ambiguity, prefer PRESENT.`;

function parseResult(raw: string): { present: string[]; presentUnaware: string[] } | null {
  const match = raw.match(/\{[\s\S]*?\}/);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as { present?: unknown; present_unaware?: unknown };
  // Deduplicated within each list too: the prompt asks the model to
  // deduplicate, but a repeated name reached the roster twice when it did not.
  const present = [...new Set(Array.isArray(obj.present) ? obj.present.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean) : [])];
  const presentUnaware = [...new Set(Array.isArray(obj.present_unaware) ? obj.present_unaware.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean) : [])];
  const presentSet = new Set(present);
  const dedupedUnaware = presentUnaware.filter((n) => !presentSet.has(n));
  return { present, presentUnaware: dedupedUnaware };
}

/** The scene parser's list split, used whenever the model is not consulted: commas outside parentheses, the null
 *  tokens dropped, deduplicated. */
function commaSplit(s: string): string[] {
  return splitNameList(s);
}

export async function runPresenceNormalizer(input: {
  runtime: ChatRuntime | null;
  modelId: string;
  roster: string[];
  rawPresent: string;
  rawPresentUnaware: string;
  requestId?: string;
  // For no-silent-failure event recording whenever the model is not consulted
  // and the raw comma split is used instead (the no-runtime branch included).
  // Required, like the scene validator's.
  userId: string;
  sessionId?: string | null;
  // Session dial `openaiFastModeEnabled` (2026-09-09), resolved per model.
  openaiFastMode?: boolean | null;
  /** Stops the model's call: the person's own stop, which is no degradation (no event, no fallback). */
  signal?: AbortSignal;
}): Promise<PresenceNormalizerResult> {
  const { runtime, modelId, roster, rawPresent, rawPresentUnaware, requestId, userId, sessionId } = input;
  const trimmedPresent = rawPresent.trim();
  const trimmedUnaware = rawPresentUnaware.trim();
  if (!trimmedPresent && !trimmedUnaware) return { present: [], presentUnaware: [], usage: null };

  // Fallback path: no runtime available, just split on commas, VISIBLY: this
  // was once the last silent fallback, so a user with no provider configured
  // got no spell-correction and no signal.
  if (!runtime) {
    recordSystemEvent({
      userId, source: "scene_validator", severity: "warn", sessionId: sessionId ?? null,
      message: `presence normalizer skipped (${modelId}): no chat runtime is configured for this user — used the raw comma split (no spell-correction)`,
    });
    return { present: commaSplit(trimmedPresent), presentUnaware: commaSplit(trimmedUnaware), usage: null };
  }

  const userMessage = `<roster>\n${roster.join("\n") || "(empty)"}\n</roster>\n<user_present>${trimmedPresent}</user_present>\n<user_present_unaware>${trimmedUnaware}</user_present_unaware>`;

  let responseText = "";
  let capturedUsage: PresenceNormalizerUsage | null = null;
  try {
    await runtime.streamChat({
      modelId,
      systemPrompt: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userMessage, attachments: [] }],
      temperature: 0,
      thinkingMode: "off",
      thinkingBudget: null,
      effort: null,
      cacheTtl: "off",
      speed: openaiFastModeFor(modelId, input.openaiFastMode),
      requestId: requestId ?? `presence-normalizer-${Date.now()}`,
      signal: input.signal,
    }, {
      onStart: () => {},
      onDelta: (delta) => { responseText += delta; },
      onReset: () => { responseText = ""; },
      onThinkingDelta: () => {},
      onComplete: (result) => {
        capturedUsage = {
          modelId,
          inputTokens: result.usage.inputTokens ?? 0,
          outputTokens: result.usage.outputTokens ?? 0,
        };
      },
    });
  } catch (err) {
    if (input.signal?.aborted) throw err;
    // Fall through to the raw split — but VISIBLY. This catch used to swallow
    // the error with no log or event, so a user typing "mara, brm" for
    // spell-correction got "brm" back with no signal the model was never
    // consulted.
    recordSystemEvent({
      userId, source: "scene_validator", severity: "warn", sessionId: sessionId ?? null,
      message: `presence normalizer failed (${modelId}): ${err instanceof Error ? err.message : String(err)} — used the raw comma split (no spell-correction)`,
    });
    return { present: commaSplit(trimmedPresent), presentUnaware: commaSplit(trimmedUnaware), usage: capturedUsage };
  }

  const parsed = parseResult(responseText);
  if (parsed) return { ...parsed, usage: capturedUsage };

  // Fallback if the LLM returned nothing parseable (empty or malformed output).
  recordSystemEvent({
    userId, source: "scene_validator", severity: "warn", sessionId: sessionId ?? null,
    message: `presence normalizer returned ${responseText.trim() ? "unparseable" : "empty"} output (${modelId}) — used the raw comma split (no spell-correction)`,
    details: { responseLen: responseText.length, head: responseText.slice(0, 160) },
  });
  return { present: commaSplit(trimmedPresent), presentUnaware: commaSplit(trimmedUnaware), usage: capturedUsage };
}
