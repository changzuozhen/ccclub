import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SOURCES,
  PRICING_SNAPSHOT,
  createCostCalculator,
  mergePricingTables,
} from "@ccclub/shared";
import { collectUsageEntries } from "../collector.js";
import { aggregateToBlocks } from "../aggregator.js";
import { createScanCacheFactory } from "../scan-cache.js";
import { canonicalAntigravityModel } from "../sources/antigravity.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ccclub-antigravity-"));
  tempDirs.push(dir);
  return dir;
}

async function writeTranscript(
  rootDir: string,
  conversationId: string,
  rows: Array<Record<string, unknown> | string>,
  fileName = "transcript.jsonl",
): Promise<string> {
  const logsDir = join(rootDir, "brain", conversationId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  const path = join(logsDir, fileName);
  const content = rows
    .map((row) => (typeof row === "string" ? row : JSON.stringify(row)))
    .join("\n");
  await writeFile(path, content);
  return path;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("canonicalAntigravityModel", () => {
  it("strips Gemini effort and tiered suffixes without touching base model IDs", () => {
    expect(canonicalAntigravityModel("gemini-4-neon-xhigh")).toBe("gemini-4-neon");
    expect(canonicalAntigravityModel("gemini-4-hydrogen-tiered-high")).toBe("gemini-4-hydrogen");
    expect(canonicalAntigravityModel("gemini-3-pro-high")).toBe("gemini-3-pro");
    expect(canonicalAntigravityModel("gemini-3-flash-low")).toBe("gemini-3-flash");
    expect(canonicalAntigravityModel("gemini-2.5-pro")).toBe("gemini-2.5-pro");
  });

  it("strips Claude thinking suffixes while preserving non-Gemini/Claude LiteLLM keys", () => {
    expect(canonicalAntigravityModel("claude-sonnet-4-6-thinking")).toBe("claude-sonnet-4-6");
    expect(canonicalAntigravityModel("claude-opus-4-6-thinking-high")).toBe("claude-opus-4-6");
    expect(canonicalAntigravityModel("gpt-5.4-high")).toBe("gpt-5.4-high");
    expect(canonicalAntigravityModel("deepseek-v4-flash-thinking")).toBe("deepseek-v4-flash-thinking");
  });

  it("falls back to gemini-2.5-pro when model is absent or blank", () => {
    expect(canonicalAntigravityModel(undefined)).toBe("gemini-2.5-pro");
    expect(canonicalAntigravityModel("   ")).toBe("gemini-2.5-pro");
  });
});

describe("antigravity collector", () => {
  it("is enabled by default", () => {
    expect(DEFAULT_SOURCES).toContain("antigravity");
  });

  it("collects per-call PLANNER_RESPONSE usage, USER_INPUT turns, and subagent conversations", async () => {
    const agyHome = await makeTempDir();
    // Parent conversation with two human turns and two planner calls.
    await writeTranscript(agyHome, "conv-parent", [
      {
        type: "USER_INPUT",
        status: "DONE",
        source: "USER_EXPLICIT",
        step_index: 0,
        created_at: "2026-12-01T08:55:40Z",
        content: "inspect the logs",
      },
      {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        source: "MODEL",
        step_index: 1,
        created_at: "2026-12-01T08:55:41Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 20_000,
        output_tokens: 1_000,
        cache_read_tokens: 0,
      },
      {
        type: "GENERIC",
        status: "DONE",
        source: "MODEL",
        step_index: 2,
        created_at: "2026-12-01T08:55:42Z",
      },
      {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        source: "MODEL",
        step_index: 3,
        created_at: "2026-12-01T08:56:10Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 5_000,
        output_tokens: 500,
        cache_read_tokens: 20_000,
      },
      // In-progress / zero-token / malformed rows are skipped safely.
      {
        type: "PLANNER_RESPONSE",
        status: "RUNNING",
        step_index: 4,
        created_at: "2026-12-01T08:56:11Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 1_000,
        output_tokens: 100,
        cache_read_tokens: 0,
      },
      {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 5,
        created_at: "2026-12-01T08:56:12Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
      },
      "{not-json",
    ]);

    // Sibling subagent conversation has no USER_INPUT but its own model calls.
    await writeTranscript(agyHome, "conv-subagent", [
      {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        source: "MODEL",
        step_index: 1,
        created_at: "2026-12-01T08:56:00Z",
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 10_000,
        output_tokens: 2_000,
        cache_read_tokens: 30_000,
      },
    ]);

    vi.stubEnv("ANTIGRAVITY_HOME", agyHome);
    const pricingTable = mergePricingTables(PRICING_SNAPSHOT, {
      version: "v3-test",
      updatedAt: "2026-12-01T00:00:00.000Z",
      source: "litellm",
      models: {
        "gemini-4-neon": { input: 3, output: 15, cacheCreation: 0, cacheRead: 0.15 },
        "gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheCreation: 0, cacheRead: 0.075 },
      },
    });

    const result = await collectUsageEntries({
      sources: ["antigravity"],
      calculateCost: createCostCalculator(pricingTable),
    });

    expect(result.warnings).toEqual([]);
    expect(result.sources[0].files).toBe(2);
    expect(result.entries).toHaveLength(3);
    expect(result.humanTurns).toHaveLength(1);

    // Input tokens stay exclusive of cache_read_tokens; total = input + output + cacheRead.
    const [first, subagent, second] = result.entries;
    expect(first).toMatchObject({
      source: "antigravity",
      sessionId: "conv-parent",
      model: "gemini-4-neon",
      inputTokens: 20_000,
      outputTokens: 1_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 21_000,
    });
    expect(first.costUSD).toBeCloseTo(20_000 * 3 / 1e6 + 1_000 * 15 / 1e6, 6);

    expect(subagent).toMatchObject({
      source: "antigravity",
      sessionId: "conv-subagent",
      model: "gemini-4-hydrogen",
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 30_000,
      totalTokens: 42_000,
    });
    expect(subagent.costUSD).toBeCloseTo(10_000 * 1.5 / 1e6 + 2_000 * 7.5 / 1e6 + 30_000 * 0.075 / 1e6, 6);

    expect(second).toMatchObject({
      source: "antigravity",
      sessionId: "conv-parent",
      model: "gemini-4-neon",
      inputTokens: 5_000,
      outputTokens: 500,
      cacheReadTokens: 20_000,
      totalTokens: 25_500,
    });

    const blocks = aggregateToBlocks(result.entries, result.humanTurns);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      source: "antigravity",
      inputTokens: 35_000,
      outputTokens: 3_500,
      cacheReadTokens: 50_000,
      totalTokens: 88_500,
      entryCount: 3,
      chatCount: 1,
      models: ["gemini-4-neon", "gemini-4-hydrogen"],
    });
  });

  it("ignores transcript_full.jsonl and chunked transcript copies to avoid double counting", async () => {
    const agyHome = await makeTempDir();
    const row = {
      type: "PLANNER_RESPONSE",
      status: "DONE",
      step_index: 1,
      created_at: "2026-12-01T10:00:00Z",
      model: "gemini-3-pro-high",
      input_tokens: 1_000,
      output_tokens: 200,
      cache_read_tokens: 4_000,
    };

    await writeTranscript(agyHome, "conv-1", [row], "transcript.jsonl");
    await writeTranscript(agyHome, "conv-1", [row], "transcript_full.jsonl");
    const chunksDir = join(agyHome, "brain", "conv-1", ".system_generated", "logs", "chunks", "transcript");
    await mkdir(chunksDir, { recursive: true });
    await writeFile(join(chunksDir, "00000000.jsonl"), JSON.stringify(row));

    vi.stubEnv("ANTIGRAVITY_HOME", agyHome);
    const result = await collectUsageEntries({ sources: ["antigravity"] });

    expect(result.sources[0].files).toBe(1);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0].totalTokens).toBe(5_200);
  });

  it("supports comma-separated ANTIGRAVITY_HOME paths and direct brain paths", async () => {
    const appHome = await makeTempDir();
    const cliHome = await makeTempDir();
    await writeTranscript(appHome, "conv-app", [
      {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 1,
        created_at: "2026-12-01T11:00:00Z",
        model: "gemini-3-flash-low",
        input_tokens: 500,
        output_tokens: 100,
        cache_read_tokens: 0,
      },
    ]);
    await writeTranscript(cliHome, "conv-cli", [
      {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 1,
        created_at: "2026-12-01T11:05:00Z",
        model: "gemini-3-pro",
        input_tokens: 700,
        output_tokens: 200,
        cache_read_tokens: 0,
      },
    ]);

    // Mix root dir and direct `brain` dir; both resolve cleanly.
    vi.stubEnv("ANTIGRAVITY_HOME", `${appHome},${join(cliHome, "brain")}`);
    const result = await collectUsageEntries({ sources: ["antigravity"] });

    expect(result.sources[0].files).toBe(2);
    expect(result.entries.map((entry) => entry.sessionId)).toEqual(["conv-app", "conv-cli"]);
  });

  it("uses the scan cache and survives dangling symlinks or unreadable transcript paths", async () => {
    const agyHome = await makeTempDir();
    const cacheDir = await makeTempDir();
    await writeTranscript(agyHome, "conv-live", [
      {
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 1,
        created_at: "2026-12-01T12:00:00Z",
        model: "gemini-2.5-pro",
        input_tokens: 1_000,
        output_tokens: 250,
        cache_read_tokens: 0,
      },
    ]);

    // Dangling symlink matching the transcript path
    const deadLogs = join(agyHome, "brain", "conv-dead", ".system_generated", "logs");
    await mkdir(deadLogs, { recursive: true });
    const dangling = join(deadLogs, "transcript.jsonl");
    await symlink(join(agyHome, "gone.jsonl"), dangling);

    // Directory masquerading as transcript.jsonl (triggers EISDIR on stream read)
    const dirLogs = join(agyHome, "brain", "conv-eisdir", ".system_generated", "logs", "transcript.jsonl");
    await mkdir(dirLogs, { recursive: true });

    vi.stubEnv("ANTIGRAVITY_HOME", agyHome);
    const openScanCache = createScanCacheFactory(cacheDir);

    const first = await collectUsageEntries({ sources: ["antigravity"], openScanCache });
    expect(first.entries).toHaveLength(1);
    expect(first.entries[0].sessionId).toBe("conv-live");
    expect(first.warnings.some((w) => w.includes(dangling))).toBe(true);
    expect(first.warnings.some((w) => w.includes(dirLogs) && w.includes("EISDIR"))).toBe(true);

    // Second run hits scan cache for conv-live while still warning on the bad paths.
    const second = await collectUsageEntries({ sources: ["antigravity"], openScanCache });
    expect(second.entries).toHaveLength(1);
    expect(second.entries[0].totalTokens).toBe(1_250);
  });
});
