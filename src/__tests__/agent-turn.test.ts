import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { MAX_AGENT_STEPS } from "@/components/chat/constants";
import {
  AGENT_TURN_TIMEOUT_MS,
  FINAL_REPLY_RESERVE_MS,
  EMPTY_REPLY_TEXT,
  isEmptyReplyFallback,
  openRouterModel,
  runAgentTurn,
  type AgentWorker,
} from "@/lib/agent-turn";
import type { WorkerRenderResult } from "@/lib/cad-worker-protocol";
import { ALLOWED_MODEL_IDS, allowedModelId } from "@/lib/utils";

// The agent turn tested at its interface: a mock model, a fake worker adapter,
// and the stream the callers consume.

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
} as const;
const CUBE = "import cadquery as cq\nresult = cq.Workplane().box(10,10,10)";
const STL = "STL_PAYLOAD_THAT_MUST_NOT_REACH_THE_MODEL";
// No timer-based delays, so the timeout test can fake setTimeout.
const NO_DELAY = { initialDelayInMs: null, chunkDelayInMs: null };

type DoStream = (options: LanguageModelV4CallOptions) => Promise<{ stream: ReadableStream<LanguageModelV4StreamPart> }>;

function toolStep(id: string): LanguageModelV4StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "tool-call", toolCallId: id, toolName: "runCadquery", input: JSON.stringify({ code: CUBE }) },
    { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: USAGE },
  ];
}

/** A step that reasons and then ends with neither text nor a tool call. */
function emptyStep(reason: "length" | "other" | "content-filter" | "error"): LanguageModelV4StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "reasoning-start", id: "r" },
    { type: "reasoning-delta", id: "r", delta: "Thinking at length..." },
    { type: "reasoning-end", id: "r" },
    { type: "finish", finishReason: { unified: reason, raw: undefined }, usage: USAGE },
  ];
}

function textStep(): LanguageModelV4StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: "Done." },
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: "stop", raw: undefined }, usage: USAGE },
  ];
}

/** Serves the scripted steps in order, then text-only steps. */
function scripted(steps: LanguageModelV4StreamPart[][]) {
  let i = 0;
  return vi.fn<DoStream>(async () => ({
    stream: simulateReadableStream({ chunks: steps[i++] ?? textStep(), ...NO_DELAY }),
  }));
}

function okRender(): WorkerRenderResult {
  return {
    stl_base64: STL,
    warnings: [],
    console_output: null,
    metrics: { bbox: { x: 10, y: 10, z: 10 }, volume: 1000 },
  };
}

function fakeWorker(overrides: Partial<AgentWorker> = {}): AgentWorker {
  return { ping: async () => true, render: async () => okRender(), ...overrides };
}

/** A render that only ends when its abort signal fires, like a slow worker. */
function hangingRender() {
  let markStarted!: (signal: AbortSignal | undefined) => void;
  const started = new Promise<AbortSignal | undefined>((resolve) => (markStarted = resolve));
  const render = vi.fn<AgentWorker["render"]>(
    (_code, _requestId, options) =>
      new Promise<WorkerRenderResult>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("CAD worker request aborted")), { once: true });
        markStarted(options?.signal);
      }),
  );
  return { render, started };
}

async function startedTurn(options: Parameters<typeof runAgentTurn>[0]) {
  const turn = await runAgentTurn(options);
  if (!turn.ok) throw new Error(`turn refused: ${turn.reason}`);
  return turn.stream;
}

describe("runAgentTurn", () => {
  it("disables tools early when slow renders leave too little time for another step", async () => {
    // Each render takes ~70 s of wall clock (simulated): after three, less
    // than FINAL_REPLY_RESERVE_MS of the turn is left, so the next step gets
    // no tools and the model replies instead of hitting the timeout.
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const renderMs = 70_000;
      const render = vi.fn<AgentWorker["render"]>(async () => {
        clock += renderMs;
        return okRender();
      });
      let i = 0;
      const doStream = vi.fn<DoStream>(async (options) => ({
        stream: simulateReadableStream({
          chunks: options.toolChoice?.type === "none" ? textStep() : toolStep(`c${i++}`),
          ...NO_DELAY,
        }),
      }));
      const stream = await startedTurn({
        model: new MockLanguageModelV4({ doStream }),
        prompt: "make a cube",
        worker: fakeWorker({ render }),
        requestId: "slow-renders",
      });
      await stream.consumeStream();

      const choices = doStream.mock.calls.map(([options]) => options.toolChoice?.type);
      const toolSteps = Math.floor((AGENT_TURN_TIMEOUT_MS - FINAL_REPLY_RESERVE_MS) / renderMs) + 1;
      expect(toolSteps).toBeLessThan(MAX_AGENT_STEPS - 1);
      expect(choices).toEqual([...Array(toolSteps).fill("auto"), "none"]);
      expect(JSON.stringify(doStream.mock.calls.at(-1)![0].prompt.at(-1))).toContain("out of time");
      expect(JSON.stringify(doStream.mock.calls.at(-2)![0].prompt)).not.toContain("out of time");
      expect(await stream.text).toBe("Done.");
    } finally {
      now.mockRestore();
    }
  });

  it("caps the turn at MAX_AGENT_STEPS and disables tools on the final step", async () => {
    let i = 0;
    const doStream = vi.fn<DoStream>(async () => ({ stream: simulateReadableStream({ chunks: toolStep(`c${i++}`) }) }));
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ doStream }),
      prompt: "make a cube",
      worker: fakeWorker(),
      requestId: "steps",
    });
    await stream.consumeStream();

    const choices = doStream.mock.calls.map(([options]) => options.toolChoice?.type);
    expect(choices).toEqual([...Array(MAX_AGENT_STEPS - 1).fill("auto"), "none"]);
    expect(JSON.stringify(doStream.mock.calls.at(-1)![0].prompt)).not.toContain("out of time");
  });

  it.each([
    ["anthropic/claude-sonnet-5.6", { openrouter: { reasoning: { max_tokens: 2048 } } }],
    ["deepseek/deepseek-v4.1-flash-1214", { openrouter: { reasoning: { effort: "low" } } }],
    ["google/gemini-helium", undefined],
  ])("applies the provider options for %s from the model id", async (modelId, expected) => {
    const doStream = scripted([textStep()]);
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ modelId, doStream }),
      prompt: "make a cube",
      worker: fakeWorker(),
      requestId: "provider-options",
    });
    await stream.consumeStream();
    expect(doStream.mock.calls[0][0].providerOptions).toEqual(expected);
    expect(doStream.mock.calls[0][0].maxOutputTokens).toBe(16_000);
  });

  it.each([
    ["openai/gpt-6-luna", undefined],
    ["anthropic/claude-sonnet-5.6", undefined],
    ["google/gemini-helium", 0.2],
    ["deepseek/deepseek-v4.1-flash-1214", 0.2],
  ])("sends temperature to %s only when the model supports it", async (modelId, expected) => {
    const doStream = scripted([textStep()]);
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ modelId, doStream }),
      prompt: "make a cube",
      worker: fakeWorker(),
      requestId: "temperature",
    });
    await stream.consumeStream();
    expect(doStream.mock.calls[0][0].temperature).toBe(expected);
  });

  it.each([
    ["length", EMPTY_REPLY_TEXT.length],
    ["content-filter", EMPTY_REPLY_TEXT["content-filter"]],
    ["other", EMPTY_REPLY_TEXT.other],
  ] as const)("replies with a fallback when the turn ends with finishReason %s and no output", async (reason, text) => {
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ doStream: scripted([emptyStep(reason)]) }),
      prompt: "make a cube",
      worker: fakeWorker(),
      requestId: "empty",
    });
    const uiChunks: unknown[] = [];
    for await (const chunk of stream.toUIMessageStream()) uiChunks.push(chunk);

    expect(await stream.text).toBe(text);
    expect((await stream.steps)[0].finishReason).toBe(reason);
    expect(uiChunks).toContainEqual(expect.objectContaining({ type: "text-delta", delta: text }));
    expect(isEmptyReplyFallback(await stream.text)).toBe(true);
  });

  it("says the design was updated when an earlier step rendered", async () => {
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ doStream: scripted([toolStep("c1"), emptyStep("length")]) }),
      prompt: "make a cube",
      worker: fakeWorker(),
      requestId: "empty-after-render",
    });
    expect(await stream.text).toBe(EMPTY_REPLY_TEXT.rendered);
  });

  it("keeps the no-design text when the earlier render failed", async () => {
    const render = vi.fn<AgentWorker["render"]>(async () => {
      throw Object.assign(new Error("CAD Rendering Failed: NameError"), { workerStatus: 400 });
    });
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ doStream: scripted([toolStep("c1"), emptyStep("other")]) }),
      prompt: "make a cube",
      worker: fakeWorker({ render }),
      requestId: "empty-after-failure",
    });
    expect(await stream.text).toBe(EMPTY_REPLY_TEXT.other);
  });

  it("ends with the fallback text, not an error, when the model calls the tool on the tools-off last step", async () => {
    // The SDK refuses a tool call made under toolChoice "none" and fails the
    // step. The earlier renders stand, so the user gets the reply a silent
    // last step gets, and the refused call never reaches the worker.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const render = vi.fn<AgentWorker["render"]>(async () => okRender());
    const worker = fakeWorker({ render });
    const steps = Array.from({ length: MAX_AGENT_STEPS }, (_, i) => toolStep(`c${i}`));
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ doStream: scripted(steps) }),
      prompt: "make a cube",
      worker,
      requestId: "refused-last-call",
    });
    const parts: string[] = [];
    for await (const part of stream.fullStream) parts.push(part.type);
    // The error part is dropped before the SDK's onError, so the turn logs it.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[refused-last-call] model called a tool on a tools-off step"));
    warn.mockRestore();
    // Logged once, as a warning: not also as a failed turn.
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
    expect(parts).not.toContain("error");
    expect(await stream.text).toBe(EMPTY_REPLY_TEXT.rendered);
    expect(render).toHaveBeenCalledTimes(MAX_AGENT_STEPS - 1);
  });

  it("keeps the model's own reply, without the fallback, when it also calls the tool on the last step", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const textAndCall: LanguageModelV4StreamPart[] = [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "Here is your cube." },
      { type: "text-end", id: "t" },
      { type: "tool-call", toolCallId: "last", toolName: "runCadquery", input: JSON.stringify({ code: CUBE }) },
      { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: USAGE },
    ];
    const steps = [...Array.from({ length: MAX_AGENT_STEPS - 1 }, (_, i) => toolStep(`c${i}`)), textAndCall];
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ doStream: scripted(steps) }),
      prompt: "make a cube",
      worker: fakeWorker(),
      requestId: "text-and-refused-call",
    });
    expect(await stream.text).toBe("Here is your cube.");
    warn.mockRestore();
  });

  it("adds no fallback to a step that ended in error", async () => {
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ doStream: scripted([emptyStep("error")]) }),
      prompt: "make a cube",
      worker: fakeWorker(),
      requestId: "empty-error",
    });
    expect(await stream.text).toBe("");
    expect(isEmptyReplyFallback("Done.")).toBe(false);
  });

  it("adds no fallback when the final step has text", async () => {
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ doStream: scripted([toolStep("c1"), textStep()]) }),
      prompt: "make a cube",
      worker: fakeWorker(),
      requestId: "not-empty",
    });
    expect(await stream.text).toBe("Done.");
  });

  it("logs the turn's usage and OpenRouter's reported cost", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const withCost = (step: LanguageModelV4StreamPart[], cost: number) =>
        step.map((p) => (p.type === "finish" ? { ...p, usage: { ...USAGE, raw: { cost } } } : p));
      const stream = await startedTurn({
        model: new MockLanguageModelV4({ doStream: scripted([withCost(toolStep("c1"), 0.001), withCost(textStep(), 0.002)]) }),
        prompt: "make a cube",
        worker: fakeWorker(),
        requestId: "usage",
      });
      await stream.consumeStream();
      await vi.waitFor(() => expect(info).toHaveBeenCalled());
      const line = String(info.mock.calls[0][0]);
      expect(line).toContain("[usage]");
      expect(line).toContain("steps=2");
      expect(line).toContain("tokens=2/2");
      expect(line).toContain("cost=$0.0030");
    } finally {
      info.mockRestore();
    }
  });

  it("logs the usage of an aborted turn's completed steps", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { render, started } = hangingRender();
      const controller = new AbortController();
      const stream = await startedTurn({
        model: new MockLanguageModelV4({ doStream: scripted([toolStep("c1")]) }),
        prompt: "make a cube",
        worker: fakeWorker({ render }),
        requestId: "usage-abort",
        abortSignal: controller.signal,
      });
      const consumed = stream.consumeStream();
      await started;
      controller.abort();
      await consumed;
      await vi.waitFor(() => expect(info).toHaveBeenCalled());
      const line = String(info.mock.calls[0][0]);
      expect(line).toContain("[usage-abort] agent turn aborted");
      expect(line).toContain("tokens=");
    } finally {
      info.mockRestore();
    }
  });

  it("streams the STL to the caller but never sends it back to the model", async () => {
    const doStream = scripted([toolStep("c1"), textStep()]);
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ doStream }),
      prompt: "make a cube",
      worker: fakeWorker(),
      requestId: "stl",
    });
    await stream.consumeStream();

    const steps = await stream.steps;
    expect(steps[0].toolResults[0]?.output).toMatchObject({ success: true, stlBase64: STL });
    const secondPrompt = JSON.stringify(doStream.mock.calls[1][0].prompt);
    expect(secondPrompt).toContain("Render OK. Bounding box: 10.0x10.0x10.0mm.");
    expect(secondPrompt).not.toContain(STL);
  });

  describe("preview images", () => {
    const VIEWS = [
      { name: "iso", png_base64: "aXNvLXBuZw==" },
      { name: "top", png_base64: "dG9wLXBuZw==" },
      { name: "front", png_base64: "ZnJvbnQtcG5n" },
    ];
    const withViews = vi.fn<AgentWorker["render"]>(async (_code, _rid, options) => ({
      ...okRender(),
      ...(options?.views ? { views: VIEWS } : {}),
    }));

    type PromptMessage = { role: string; content: unknown };
    const imagesIn = (prompt: PromptMessage[]) =>
      prompt.flatMap((m) =>
        m.role === "user" && Array.isArray(m.content)
          ? (m.content as Array<{ type: string; data?: unknown }>).filter((p) => p.type === "file")
          : [],
      );

    it("shows a vision model the views of its last render, once, after the tool result", async () => {
      withViews.mockClear();
      // render, render again, then text: images after each render step only.
      const doStream = scripted([toolStep("c1"), toolStep("c2"), textStep()]);
      const stream = await startedTurn({
        model: new MockLanguageModelV4({ modelId: "anthropic/claude-sonnet-5.6", doStream }),
        prompt: "make a cube",
        worker: fakeWorker({ render: withViews }),
        requestId: "views",
      });
      await stream.consumeStream();

      expect(withViews.mock.calls.every(([, , o]) => o?.views === true)).toBe(true);
      const prompts = doStream.mock.calls.map(([o]) => o.prompt as PromptMessage[]);
      expect(imagesIn(prompts[0])).toHaveLength(0);
      for (const prompt of prompts.slice(1)) {
        // Exactly one set of three images, in the last message, after the tool result.
        expect(imagesIn(prompt)).toHaveLength(3);
        const last = prompt.at(-1)!;
        expect(last.role).toBe("user");
        expect(prompt.at(-2)!.role).toBe("tool");
        expect(JSON.stringify(last.content)).toContain("generated by the tool");
      }
      // The images never enter the tool result the UI receives.
      const steps = await stream.steps;
      expect(JSON.stringify(steps[0].toolResults[0]?.output)).not.toContain("aXNvLXBuZw");
    });

    it("sends no images to a model without image input, and does not ask the worker for them", async () => {
      withViews.mockClear();
      const doStream = scripted([toolStep("c1"), textStep()]);
      const stream = await startedTurn({
        model: new MockLanguageModelV4({ modelId: "example/text-only", doStream }),
        prompt: "make a cube",
        worker: fakeWorker({ render: withViews }),
        requestId: "no-views",
      });
      await stream.consumeStream();
      expect(withViews.mock.calls[0][2]?.views).toBeUndefined();
      expect(imagesIn(doStream.mock.calls[1][0].prompt as PromptMessage[])).toHaveLength(0);
    });

    it("reaches OpenRouter as image_url parts in a user message, not as JSON in the tool message", async () => {
      // The OpenAI-compatible adapter stringifies tool-result content parts,
      // which would put the base64 into the tool message as text.
      const sse = (delta: object, finish: string) =>
        new Response(
          `data: ${JSON.stringify({ id: "g", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n` +
            `data: ${JSON.stringify({ id: "g", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n` +
            "data: [DONE]\n\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: unknown, init?: RequestInit) => {
          bodies.push(JSON.parse(String(init?.body)));
          return bodies.length === 1
            ? sse(
                {
                  role: "assistant",
                  tool_calls: [
                    { index: 0, id: "call-1", type: "function", function: { name: "runCadquery", arguments: JSON.stringify({ code: CUBE }) } },
                  ],
                },
                "tool_calls",
              )
            : sse({ role: "assistant", content: "Done." }, "stop");
        }),
      );
      try {
        const stream = await startedTurn({
          model: openRouterModel("anthropic/claude-sonnet-5.6", "test-key"),
          prompt: "make a cube",
          worker: fakeWorker({ render: withViews }),
          requestId: "views-http",
        });
        await stream.consumeStream();
      } finally {
        vi.unstubAllGlobals();
      }
      const messages = bodies[1].messages;
      const tool = messages.find((m) => m.role === "tool")!;
      expect(String(tool.content)).not.toContain("aXNvLXBuZw");
      const last = messages.at(-1)!;
      expect(last.role).toBe("user");
      expect(last.content).toEqual(
        expect.arrayContaining([
          { type: "image_url", image_url: { url: "data:image/png;base64,aXNvLXBuZw==" } },
          { type: "image_url", image_url: { url: "data:image/png;base64,ZnJvbnQtcG5n" } },
        ]),
      );
    });

    it("sends no images after a failed render", async () => {
      const failing = vi.fn<AgentWorker["render"]>(async () => {
        throw new Error("CAD Rendering Failed: boom");
      });
      const doStream = scripted([toolStep("c1"), textStep()]);
      const stream = await startedTurn({
        model: new MockLanguageModelV4({ modelId: "anthropic/claude-sonnet-5.6", doStream }),
        prompt: "make a cube",
        worker: fakeWorker({ render: failing }),
        requestId: "views-fail",
      });
      await stream.consumeStream();
      expect(imagesIn(doStream.mock.calls[1][0].prompt as PromptMessage[])).toHaveLength(0);
    });
  });

  it("aborts an in-flight worker call when the caller aborts", async () => {
    const { render, started } = hangingRender();
    const controller = new AbortController();
    const onSettled = vi.fn();
    const stream = await startedTurn({
      model: new MockLanguageModelV4({ doStream: scripted([toolStep("c1")]) }),
      prompt: "make a cube",
      worker: fakeWorker({ render }),
      requestId: "abort",
      abortSignal: controller.signal,
      onSettled,
    });
    const consumed = stream.consumeStream();

    const workerSignal = await started;
    expect(workerSignal?.aborted).toBe(false);
    expect(onSettled).not.toHaveBeenCalled();
    controller.abort();
    expect(workerSignal?.aborted).toBe(true);
    expect(onSettled).toHaveBeenCalledOnce();

    await consumed;
    expect(onSettled).toHaveBeenCalledOnce();
  });

  it("aborts the worker call and settles when the turn timeout elapses", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { render, started } = hangingRender();
      const onSettled = vi.fn();
      const stream = await startedTurn({
        model: new MockLanguageModelV4({ doStream: scripted([toolStep("c1")]) }),
        prompt: "make a cube",
        worker: fakeWorker({ render }),
        requestId: "timeout",
        onSettled,
      });
      const consumed = stream.consumeStream();

      const workerSignal = await started;
      vi.advanceTimersByTime(AGENT_TURN_TIMEOUT_MS - 1);
      expect(workerSignal?.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(workerSignal?.aborted).toBe(true);
      expect((workerSignal?.reason as DOMException).name).toBe("TimeoutError");

      await consumed;
      expect(onSettled).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still enforces the turn timeout after an error part", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { render, started } = hangingRender();
      const onSettled = vi.fn();
      const stepWithError: LanguageModelV4StreamPart[] = [
        { type: "stream-start", warnings: [] },
        { type: "error", error: new Error("transient provider hiccup") },
        ...toolStep("c1").slice(1),
      ];
      const stream = await startedTurn({
        model: new MockLanguageModelV4({ doStream: scripted([stepWithError]) }),
        prompt: "make a cube",
        worker: fakeWorker({ render }),
        requestId: "timeout-after-error",
        onSettled,
      });
      const consumed = stream.consumeStream();

      const workerSignal = await started;
      expect(errorSpy).toHaveBeenCalled(); // the error part went by
      expect(onSettled).not.toHaveBeenCalled();
      vi.advanceTimersByTime(AGENT_TURN_TIMEOUT_MS);
      expect(workerSignal?.aborted).toBe(true);
      expect(onSettled).toHaveBeenCalledOnce();

      await consumed;
      expect(onSettled).toHaveBeenCalledOnce();
    } finally {
      errorSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  describe("onSettled fires exactly once", () => {
    it("when the turn finishes", async () => {
      const onSettled = vi.fn();
      const stream = await startedTurn({
        model: new MockLanguageModelV4({ doStream: scripted([toolStep("c1"), textStep()]) }),
        prompt: "make a cube",
        worker: fakeWorker(),
        requestId: "finish",
        onSettled,
      });
      await stream.consumeStream();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onSettled).toHaveBeenCalledOnce();
    });

    it("when the caller aborts and nobody reads the stream any more, aborting the model call", async () => {
      const controller = new AbortController();
      const onSettled = vi.fn();
      // A model call that never completes on its own.
      const doStream = vi.fn<DoStream>(async () => ({ stream: new ReadableStream<LanguageModelV4StreamPart>() }));
      await startedTurn({
        model: new MockLanguageModelV4({ doStream }),
        prompt: "make a cube",
        worker: fakeWorker(),
        requestId: "abort-unread",
        abortSignal: controller.signal,
        onSettled,
      });
      await vi.waitFor(() => expect(doStream).toHaveBeenCalledOnce());
      const modelSignal = doStream.mock.calls[0][0].abortSignal;
      expect(modelSignal?.aborted).toBe(false);
      expect(onSettled).not.toHaveBeenCalled();

      controller.abort();
      controller.abort();
      expect(modelSignal?.aborted).toBe(true);
      expect(onSettled).toHaveBeenCalledOnce();
    });

    it("at the real end of a turn that streams an error part and then recovers", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const onSettled = vi.fn();
        const render = vi.fn<AgentWorker["render"]>(async () => okRender());
        const stepWithError: LanguageModelV4StreamPart[] = [
          { type: "stream-start", warnings: [] },
          { type: "error", error: new Error("transient provider hiccup") },
          ...toolStep("c1").slice(1),
        ];
        const stream = await startedTurn({
          model: new MockLanguageModelV4({ doStream: scripted([stepWithError, textStep()]) }),
          prompt: "make a cube",
          worker: fakeWorker({ render }),
          requestId: "error-part",
          onSettled,
        });

        const seen: string[] = [];
        for await (const part of stream.fullStream) {
          seen.push(part.type);
          // The error part does not end the turn.
          if (part.type === "error") expect(onSettled).not.toHaveBeenCalled();
        }
        expect(seen).toContain("error");
        expect(render).toHaveBeenCalledOnce(); // the tool call after the error still ran
        expect(seen).toContain("text-delta"); // and the next step still streamed
        expect(onSettled).toHaveBeenCalledOnce();
        expect(errorSpy).toHaveBeenCalledOnce(); // logged once, by the turn
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("when the model stream errors", async () => {
      const onSettled = vi.fn();
      const stream = await startedTurn({
        model: new MockLanguageModelV4({
          doStream: async () => {
            throw new Error("provider exploded");
          },
        }),
        prompt: "make a cube",
        worker: fakeWorker(),
        requestId: "stream-error",
        onSettled,
      });
      vi.spyOn(console, "error").mockImplementation(() => {});
      const errors: unknown[] = [];
      for await (const part of stream.fullStream) if (part.type === "error") errors.push(part.error);
      vi.mocked(console.error).mockRestore();

      expect(errors).toHaveLength(1);
      expect(onSettled).toHaveBeenCalledOnce();
    });

    it("when the model stream itself errors mid-turn (connection dropped), logging it once", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const onSettled = vi.fn();
        let pulls = 0;
        const doStream = vi.fn<DoStream>(async () => ({
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            pull(controller) {
              if (pulls++ === 0) {
                controller.enqueue({ type: "stream-start", warnings: [] });
                controller.enqueue({ type: "text-start", id: "t" });
                controller.enqueue({ type: "text-delta", id: "t", delta: "Half a rep" });
              } else {
                controller.error(new Error("connection dropped"));
              }
            },
          }),
        }));
        const stream = await startedTurn({
          model: new MockLanguageModelV4({ doStream }),
          prompt: "make a cube",
          worker: fakeWorker(),
          requestId: "stream-dropped",
          onSettled,
        });

        const seen: string[] = [];
        await expect(
          (async () => {
            for await (const part of stream.fullStream) seen.push(part.type);
          })(),
        ).rejects.toThrow("connection dropped");

        expect(seen).toContain("text-delta"); // the chunk before the drop went through
        // Ended right away, not by the 120s turn timeout.
        expect(onSettled).toHaveBeenCalledOnce();
        expect(errorSpy).toHaveBeenCalledOnce();
        expect(String(errorSpy.mock.calls[0][0])).toContain("[stream-dropped]");
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("when starting the turn throws synchronously, and rethrows", async () => {
      const onSettled = vi.fn();
      const model = new MockLanguageModelV4({ doStream: scripted([]) });
      Object.defineProperty(model, "modelId", {
        get: () => {
          throw new Error("broken model adapter");
        },
      });
      await expect(
        runAgentTurn({ model, prompt: "make a cube", worker: fakeWorker(), requestId: "throw", onSettled }),
      ).rejects.toThrow("broken model adapter");
      expect(onSettled).toHaveBeenCalledOnce();
    });

    it("when the worker ping throws, and rethrows", async () => {
      const onSettled = vi.fn();
      const worker = fakeWorker({
        ping: async () => {
          throw new Error("ping exploded");
        },
      });
      await expect(
        runAgentTurn({ model: new MockLanguageModelV4(), prompt: "x", worker, requestId: "ping-throw", onSettled }),
      ).rejects.toThrow("ping exploded");
      expect(onSettled).toHaveBeenCalledOnce();
    });

    it("when the worker is down, without calling the model", async () => {
      const onSettled = vi.fn();
      const doStream = scripted([toolStep("c1")]);
      const turn = await runAgentTurn({
        model: new MockLanguageModelV4({ doStream }),
        prompt: "make a cube",
        worker: fakeWorker({ ping: async () => false }),
        requestId: "worker-down",
        onSettled,
      });
      expect(turn).toEqual({ ok: false, reason: "worker-unavailable" });
      expect(doStream).not.toHaveBeenCalled();
      expect(onSettled).toHaveBeenCalledOnce();
    });
  });
});

describe("openRouterModel", () => {
  it("builds exactly the requested model id, including ids outside the allowlist", () => {
    const model = openRouterModel("google/gemini-2.5-flash", "test-key");
    expect(model.modelId).toBe("google/gemini-2.5-flash");
    expect(model.provider).toMatch(/^openrouter/);
  });

  it("asks OpenRouter to report usage on streamed responses", async () => {
    let body: Record<string, unknown> | undefined;
    const fetchStub = vi.fn(async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    });
    vi.stubGlobal("fetch", fetchStub);
    try {
      const model = openRouterModel("deepseek/deepseek-v4.1-flash-1214", "test-key");
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      });
      await stream.pipeTo(new WritableStream());
      expect(fetchStub).toHaveBeenCalledOnce();
      expect(body?.stream).toBe(true);
      expect(body?.stream_options).toEqual({ include_usage: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses to build a model without an API key", () => {
    expect(() => openRouterModel("deepseek/deepseek-v4.1-flash-1214", undefined)).toThrow(
      "OPENROUTER_API_KEY is not configured",
    );
  });
});

describe("allowedModelId", () => {
  it("keeps an allowlisted model and falls back to the default otherwise", () => {
    expect(allowedModelId(ALLOWED_MODEL_IDS[1])).toBe(ALLOWED_MODEL_IDS[1]);
    expect(allowedModelId("someone/unlisted-model")).toBe(ALLOWED_MODEL_IDS[0]);
    expect(allowedModelId(undefined)).toBe(ALLOWED_MODEL_IDS[0]);
  });
});
