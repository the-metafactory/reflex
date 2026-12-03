import { readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";
import { KEY_STARTUP_FAILURES, ReflexConsumer, startupRetryDelayMs, type ReflexEdgeEnv } from "../../src/edge/consumer-do";
import type { DurableObjectState, KVNamespace } from "@cloudflare/workers-types";

function consumer(timeout: string | undefined) {
  const env = {
    REFLEX_PRINCIPAL: "jc",
    REFLEX_NATS_WS_URL: "ws://localhost:4222",
    REFLEX_NATS_TIMEOUT_MS: timeout,
    REFLEX_NATS_CREDS: "",
    REFLEX_BLUEPRINTS: {
      list: async () => ({ keys: [], list_complete: true }),
    } as unknown as KVNamespace,
  } as ReflexEdgeEnv;
  return new ReflexConsumer({} as DurableObjectState, env);
}

describe("edge NATS timeout configuration", () => {
  for (const value of [undefined, "", "1", "30000", "2147483647"]) {
    it(`accepts ${JSON.stringify(value)} and proceeds to the credentials check`, async () => {
      await expect(consumer(value).fetch(new Request("https://reflex.example/status")))
        .rejects.toThrow("REFLEX_NATS_CREDS secret is required");
    });
  }

  for (const value of ["0", "-1", "1.5", "nope", "Infinity", "2147483648", " "]) {
    it(`labels invalid timeout ${JSON.stringify(value)}`, async () => {
      await expect(consumer(value).fetch(new Request("https://reflex.example/status")))
        .rejects.toThrow(`Invalid REFLEX_NATS_TIMEOUT_MS: ${value}`);
    });
  }
});

const FIXTURE = readFileSync(new URL("../../examples/f-testing/reflex.yaml", import.meta.url), "utf8");

describe("edge startup retry", () => {
  it("backs off 1, 2, 4, 8 then 15 minutes", () => {
    expect([1, 2, 3, 4, 5, 6, 20].map(startupRetryDelayMs))
      .toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000]);
  });

  it("does not reload KV when a failed startup is retried, and backs off", async () => {
    let lists = 0;
    let gets = 0;
    const kv = {
      list: async () => { lists += 1; return { keys: [{ name: "activation/a.yaml" }], list_complete: true }; },
      get: async () => { gets += 1; return FIXTURE; },
    } as unknown as KVNamespace;
    const stored = new Map<string, unknown>();
    const alarms: number[] = [];
    const state = {
      storage: {
        get: async (key: string) => stored.get(key),
        put: async (key: string, value: unknown) => { stored.set(key, value); },
        delete: async (key: string) => stored.delete(key),
        setAlarm: async (at: number) => { alarms.push(at - Date.now()); },
      },
    } as unknown as DurableObjectState;
    const env = {
      REFLEX_PRINCIPAL: "jc",
      REFLEX_NATS_WS_URL: "ws://127.0.0.1:1",
      REFLEX_NATS_TIMEOUT_MS: "200",
      REFLEX_NATS_CREDS: "not a creds file",
      REFLEX_BLUEPRINTS: kv,
    } as ReflexEdgeEnv;
    const consumer = new ReflexConsumer(state, env);

    await consumer.alarm();
    await consumer.alarm();
    await consumer.alarm();

    expect({ lists, gets }).toEqual({ lists: 1, gets: 1 });
    expect(stored.get(KEY_STARTUP_FAILURES)).toBe(3);
    expect(alarms.map((ms) => Math.round(ms / 1000))).toEqual([60, 120, 240]);
  });
});
