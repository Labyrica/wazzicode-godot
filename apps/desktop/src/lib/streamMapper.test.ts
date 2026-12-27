import { describe, it, expect } from "vitest";
import parallelAgents from "./fixtures/parallel-agents.json";
import { initialDraft, reduceStream, type StreamDraft } from "./streamMapper";
import { toolLabel } from "./toolLabels";
import {
  MAX_MCP_RESULT_TEXT_CHARS,
  parseGodotDebugEvidence,
} from "./godotDiagnostics";

// Fixtures modeled on real Claude Code 2.1.198 `-p --output-format stream-json
// --verbose --include-partial-messages` lines (fields trimmed to what the
// mapper reads).

const initEvent = {
  type: "system",
  subtype: "init",
  session_id: "sess-abc",
  model: "claude-opus-4-8",
  tools: ["Read", "Edit", "mcp__godot-vibe-os__godot_orient"],
};

const initEventNoGodot = {
  type: "system",
  subtype: "init",
  session_id: "sess-xyz",
  tools: ["Read", "Edit"],
};

const textDelta = (text: string) => ({
  type: "stream_event",
  event: {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  },
});

const toolUseAssistant = {
  type: "assistant",
  message: {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "mcp__godot-vibe-os__godot_orient",
        input: { detail: "summary" },
      },
    ],
  },
};

const diagnosticToolUseAssistant = {
  type: "assistant",
  message: {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "mcp__godot-vibe-os__godot_verify",
        input: {},
      },
    ],
  },
};

const debugToolUseAssistant = {
  type: "assistant",
  message: {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "toolu_1",
        name: "mcp__godot-vibe-os__godot_debug_run",
        input: { scene: "current", observeMs: 3000 },
      },
    ],
  },
};

const toolResultUser = (isError = false) => ({
  type: "user",
  message: {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "toolu_1",
        content: [{ type: "text", text: "Project: MyGame\nScenes open: 1" }],
        is_error: isError,
      },
    ],
  },
});

const resultEvent = {
  type: "result",
  subtype: "success",
  is_error: false,
  total_cost_usd: 0.1234,
  result: "Done — the cube is now red.",
  session_id: "sess-abc",
  num_turns: 3,
};

function fold(lines: unknown[]): StreamDraft {
  return lines.reduce<StreamDraft>((d, l) => reduceStream(d, l), initialDraft());
}

function oversizedDebugRawResult(): string {
  const issues = Array.from({ length: 30 }, (_, index) => ({
    severity: "error",
    source: "runtime",
    kind: `SCRIPT_ERROR_${index}`,
    message: `Issue ${index}: ${"m".repeat(8_000)}`,
    file: `res://${"p".repeat(2_000)}_${index}.gd`,
    line: index + 1,
    function: `debug_${"f".repeat(2_000)}_${index}`,
    count: index + 1,
  }));
  return JSON.stringify({
    ok: true,
    data: {
      verdict: "issues",
      summary: "A noisy run produced grouped diagnostics.",
      scenePath: "res://main.tscn",
      observeMs: 3_000,
      lifecycle: {
        startedByTool: true,
        attachedToExisting: false,
        stopRequested: true,
        stopped: true,
        playingAfter: false,
      },
      diagnostics: {
        errorCount: 465,
        warningCount: 0,
        infoCount: 2,
        droppedEvents: 4,
        droppedSamples: 5,
        missedEvents: 6,
        missedSamples: 7,
        truncatedEvents: 3,
        omittedIssueGroups: 2,
        issues,
      },
      performance: {
        sampleCount: 24,
        fps: { min: 44, average: 57.2, max: 60 },
        frameMs: { p50: 16.4, p95: 23.8, max: 31 },
        findings: [{
          severity: "warning",
          code: "FRAME_TIME_BUDGET",
          message: "Frame time exceeded the configured budget.",
        }],
      },
      runtime: {
        connected: true,
        runId: "run-noisy",
        rootName: "Main",
        rootType: "Node2D",
        nodeCount: 84,
        pid: 8_404,
      },
      screenshot: { available: true, width: 1280, height: 720, bytes: 90_000 },
    },
  });
}

describe("reduceStream", () => {
  it("captures session id and godot-tool availability from init", () => {
    const d = reduceStream(initialDraft(), initEvent);
    expect(d.sessionId).toBe("sess-abc");
    expect(d.hasGodotTools).toBe(true);
    expect(d.toolsSeen).toContain("mcp__godot-vibe-os__godot_orient");
  });

  it("flags missing godot tools", () => {
    const d = reduceStream(initialDraft(), initEventNoGodot);
    expect(d.hasGodotTools).toBe(false);
  });

  it("accumulates streamed text deltas", () => {
    const d = fold([textDelta("Hel"), textDelta("lo"), textDelta("!")]);
    expect(d.text).toBe("Hello!");
  });

  it("adds a running activity on tool_use with a friendly label", () => {
    const d = fold([initEvent, toolUseAssistant]);
    expect(d.activities).toHaveLength(1);
    expect(d.activities[0]).toMatchObject({
      id: "toolu_1",
      toolUseId: "toolu_1",
      status: "running",
      friendlyLabel: "Getting oriented in Godot",
    });
  });

  it("resolves the activity to ok on a successful tool_result", () => {
    const d = fold([toolUseAssistant, toolResultUser(false)]);
    expect(d.activities[0].status).toBe("ok");
    expect(d.activities[0].resultText).toContain("Project: MyGame");
    expect(d.activities[0].resultRaw).toBeUndefined();
    expect(d.activities[0].endedAt).toBeTypeOf("number");
  });

  it("preserves the original MCP text separately from the short chip summary", () => {
    const raw = JSON.stringify(
      {
        ok: true,
        data: { pass: false, problems: [{ message: "A detailed failure" }] },
        warnings: [],
        meta: { source: "godot_bridge", durationMs: 4, detailLevel: "normal" },
      },
      null,
      2,
    );
    const result = {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [{ type: "text", text: raw }],
          },
        ],
      },
    };
    const d = fold([diagnosticToolUseAssistant, result]);
    expect(d.activities[0].resultRaw).toBe(raw);
    expect(d.activities[0].resultRawTruncated).toBeUndefined();
    expect(d.activities[0].resultText!.length).toBeLessThanOrEqual(201);
  });

  it("preserves debug-run evidence through the same raw-result path", () => {
    const raw = JSON.stringify({
      ok: true,
      data: {
        verdict: "clean",
        summary: "No runtime issues observed.",
        scenePath: "res://main.tscn",
      },
    });
    const result = {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: [{ type: "text", text: raw }],
          },
        ],
      },
    };
    const d = fold([debugToolUseAssistant, result]);
    expect(d.activities[0]).toMatchObject({
      friendlyLabel: "Observing runtime evidence",
      resultRaw: raw,
    });
  });

  it("compacts oversized debug evidence without breaking its JSON envelope", () => {
    const raw = oversizedDebugRawResult();
    expect(raw.length).toBeGreaterThan(MAX_MCP_RESULT_TEXT_CHARS);
    const result = {
      type: "user",
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: [{ type: "text", text: raw }],
        }],
      },
    };

    const activity = fold([debugToolUseAssistant, result]).activities[0];
    expect(activity.resultRawTruncated).toBe(true);
    expect(activity.resultRaw!.length).toBeLessThan(MAX_MCP_RESULT_TEXT_CHARS);
    expect(() => JSON.parse(activity.resultRaw!)).not.toThrow();
    const evidence = parseGodotDebugEvidence(activity.resultRaw!);
    expect(evidence).toMatchObject({
      verdict: "issues",
      lifecycle: { startedByTool: true, stopped: true },
      diagnostics: {
        errorCount: 465,
        droppedEvents: 4,
        droppedSamples: 5,
        missedEvents: 6,
        missedSamples: 7,
        truncatedEvents: 3,
        omittedIssueGroups: 7,
      },
      performance: { sampleCount: 24, fps: { average: 57.2 } },
      runtime: { runId: "run-noisy", nodeCount: 84, pid: 8_404 },
      screenshot: { available: true, width: 1280, height: 720, bytes: 90_000 },
    });
    expect(evidence?.diagnostics.issues).toHaveLength(25);
    expect(evidence?.diagnostics.issues.at(-1)?.count).toBe(25);
    expect(evidence?.diagnostics.issues[0].message.length).toBeLessThanOrEqual(512);
    expect(evidence?.diagnostics.issues[0].file!.length).toBeLessThanOrEqual(512);
    expect(evidence?.diagnostics.issues[0].function!.length).toBeLessThanOrEqual(256);
  });

  it("bounds preserved MCP text and records truncation", () => {
    const raw = "x".repeat(MAX_MCP_RESULT_TEXT_CHARS + 100);
    const result = {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_1",
            content: raw,
          },
        ],
      },
    };
    const d = fold([diagnosticToolUseAssistant, result]);
    expect(d.activities[0].resultRaw).toHaveLength(MAX_MCP_RESULT_TEXT_CHARS);
    expect(d.activities[0].resultRawTruncated).toBe(true);
    expect(d.activities[0].resultText).toHaveLength(201);
  });

  it("resolves the activity to error when tool_result is_error", () => {
    const d = fold([toolUseAssistant, toolResultUser(true)]);
    expect(d.activities[0].status).toBe("error");
  });

  it("does not duplicate an activity when the assistant block is re-sent", () => {
    const d = fold([toolUseAssistant, toolUseAssistant]);
    expect(d.activities).toHaveLength(1);
  });

  it("captures cost and done state from the result event", () => {
    const d = fold([textDelta("Done — the cube is now red."), resultEvent]);
    expect(d.done).toBe(true);
    expect(d.isError).toBe(false);
    expect(d.cost).toBeCloseTo(0.1234);
    expect(d.text).toBe("Done — the cube is now red.");
  });

  it("falls back to the result string when no text was streamed", () => {
    const d = fold([toolUseAssistant, toolResultUser(), resultEvent]);
    expect(d.text).toBe("Done — the cube is now red.");
  });

  it("ignores unknown / noise events without throwing", () => {
    const before = fold([initEvent, textDelta("hi")]);
    const after = [
      { type: "system", subtype: "hook_started" },
      { type: "system", subtype: "status", status: "requesting" },
      { type: "rate_limit_event", rate_limit_info: {} },
      { type: "stream_event", event: { type: "message_stop" } },
      null,
      "garbage",
      42,
    ].reduce<StreamDraft>((d, l) => reduceStream(d, l), before);
    expect(after).toEqual(before);
  });

  it("runs a full end-to-end turn", () => {
    const d = fold([
      initEvent,
      toolUseAssistant,
      toolResultUser(false),
      textDelta("All set."),
      resultEvent,
    ]);
    expect(d.sessionId).toBe("sess-abc");
    expect(d.activities[0].status).toBe("ok");
    expect(d.text).toBe("All set.");
    expect(d.done).toBe(true);
    expect(d.cost).toBeCloseTo(0.1234);
  });
});

describe("paragraphs", () => {
  const textStart = {
    type: "stream_event",
    event: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
  };

  it("keeps what the lead says before and after a tool call apart", () => {
    const d = fold([
      textStart,
      textDelta("Let me "),
      textDelta("look."),
      toolUseAssistant,
      toolResultUser(false),
      textStart,
      textDelta("All good."),
    ]);
    expect(d.text).toBe("Let me look.\n\nAll good.");
  });
});

describe("sub-agents", () => {
  const agentUse = (id: string, type: string, description: string) => ({
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      content: [
        {
          type: "tool_use",
          id,
          name: "Agent",
          input: { description, subagent_type: type, prompt: "…" },
        },
      ],
    },
  });
  const stepUse = (parent: string, id: string) => ({
    type: "assistant",
    parent_tool_use_id: parent,
    message: { content: [{ type: "tool_use", id, name: "Read", input: {} }] },
  });
  const launchReceipt = (id: string) => ({
    type: "user",
    parent_tool_use_id: null,
    message: {
      content: [
        { type: "tool_result", tool_use_id: id, content: "Agent launched." },
      ],
    },
    tool_use_result: { status: "async_launched" },
  });
  const task = (subtype: string, fields: object) => ({
    type: "system",
    subtype: `task_${subtype}`,
    ...fields,
  });

  it("attributes the steps of a real parallel run to the agents that took them", () => {
    const d = fold(parallelAgents);
    expect(d.activities.map((a) => [a.id, a.parentId, a.status])).toEqual([
      ["toolu_agent_a", undefined, "ok"],
      ["toolu_agent_b", undefined, "ok"],
      ["toolu_read_a", "toolu_agent_a", "ok"],
      ["toolu_read_b", "toolu_agent_b", "ok"],
    ]);
    expect(d.activities[1].agent).toEqual({
      description: "Read b.txt contents",
      type: "general-purpose",
      taskId: "task_b",
      background: false,
      progress: "Reading b.txt",
      stepCount: 1,
    });
    expect(d.activities[2].agent).toBeUndefined();
  });

  it("keeps an agent's own report, without the wrapper meant for the lead", () => {
    const { resultText } = fold(parallelAgents).activities[0];
    expect(resultText).toMatch(/^The file exists and was readable\./);
    expect(resultText).toContain("```\none\n```");
    expect(resultText).not.toContain("hand-back");
  });

  it("never lets agent text into the lead's answer", () => {
    const result = parallelAgents.find((line) => line.type === "result");
    expect(fold(parallelAgents).text).toBe(result?.result);

    const d = fold([
      agentUse("agent-1", "scout", "Find the spawner"),
      { ...textDelta("Private notes"), parent_tool_use_id: "agent-1" },
    ]);
    expect(d.text).toBe("");
  });

  it("ends each agent on its own while the other works on", () => {
    const firstEnd = parallelAgents.findIndex(
      (line) => line.subtype === "task_notification",
    );
    const d = fold(parallelAgents.slice(0, firstEnd + 1));
    expect(d.activities.slice(0, 2).map((a) => a.status)).toEqual([
      "ok",
      "running",
    ]);
  });

  it("keeps a background agent running past its launch receipt", () => {
    const launched = [
      agentUse("agent-1", "scout", "Find the spawner"),
      task("started", {
        task_id: "t1",
        tool_use_id: "agent-1",
        is_backgrounded: true,
      }),
      launchReceipt("agent-1"),
      task("progress", {
        task_id: "t1",
        tool_use_id: "agent-1",
        description: "Using a tool",
        last_tool_name: "mcp__godot-vibe-os__godot_reflect",
        usage: { tool_uses: 3 },
      }),
    ];
    const [working] = fold(launched).activities;
    expect(working.status).toBe("running");
    expect(working.agent).toMatchObject({
      progress: toolLabel("mcp__godot-vibe-os__godot_reflect"),
      stepCount: 3,
    });

    const [ended] = fold([
      ...launched,
      task("notification", {
        task_id: "t1",
        tool_use_id: "agent-1",
        status: "completed",
        summary: "It is in Spawner.",
        usage: { tool_uses: 4 },
      }),
    ]).activities;
    expect(ended).toMatchObject({
      status: "ok",
      resultText: "It is in Spawner.",
      agent: { stepCount: 4 },
    });
  });

  it("recognizes a launch receipt when nothing announced the background", () => {
    const d = fold([
      agentUse("agent-1", "scout", "Find the spawner"),
      launchReceipt("agent-1"),
    ]);
    expect(d.activities[0].status).toBe("running");
  });

  it("settles an agent that was killed, along with the step it was on", () => {
    const d = fold([
      agentUse("agent-1", "coder", "Edit the spawner"),
      agentUse("agent-2", "coder", "Edit the player"),
      task("started", { task_id: "t1", tool_use_id: "agent-1" }),
      stepUse("agent-1", "read-1"),
      stepUse("agent-2", "read-2"),
      task("updated", { task_id: "t1", patch: { status: "killed" } }),
    ]);
    expect(d.activities.map((a) => [a.id, a.status])).toEqual([
      ["agent-1", "error"],
      ["agent-2", "running"],
      ["read-1", "error"],
      ["read-2", "running"],
    ]);
  });

  it("reports an agent that could not start", () => {
    const d = fold([
      agentUse("agent-1", "scout", "Find the spawner"),
      {
        type: "user",
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "agent-1",
              content: "Agent type 'scout' not found.",
              is_error: true,
            },
          ],
        },
        tool_use_result: "Error: Agent type 'scout' not found.",
      },
    ]);
    expect(d.activities[0]).toMatchObject({
      status: "error",
      resultText: "Agent type 'scout' not found.",
    });
  });

  it("leaves background shells alone, which report through the same lines", () => {
    const before = fold([toolUseAssistant]);
    const after = reduceStream(
      before,
      task("notification", {
        task_id: "b1",
        tool_use_id: "toolu_1",
        status: "completed",
        summary: "exit 0",
      }),
    );
    expect(after).toBe(before);
  });
});
