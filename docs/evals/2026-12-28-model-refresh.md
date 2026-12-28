# Model refresh, 2026-12-28

Live evals of the four models now in `MODELS`, on the 8 cases of `evals/cases.ts`,
web search off, one run per case unless stated. Passing means the part renders,
is watertight and has the expected bounding box and geometry. Total spend: about $1.26.

| Model | Passed | Cost per design | Notes |
|---|---|---|---|
| openai/gpt-6-luna (default) | 8/8 | $0.003 | cheapest per design |
| anthropic/claude-sonnet-5.6 | 8/8 | $0.07 | |
| google/gemini-helium | 4/4 | $0.15 | stopped by the cost cap; 4 cases not run ($0.05 to $0.24 each) |
| deepseek/deepseek-v4.1-flash-1214 | 10/11 runs | $0.005 | 8 cases, 11 runs, with reasoning effort `low` |

## Findings

**GPT-6 Luna stays the default.** It passed everything and cost the least per design.
DeepSeek has lower token prices but reasons for longer, so a design costs more.

**DeepSeek needs its reasoning limited.** With OpenRouter's default effort it passed
6/8: `phone-stand` and `cable-clip` spent all 16k output tokens reasoning and never
called the tool. A `max_tokens: 2048` reasoning budget, which Claude models get, did
not hold (`cable-clip` still used 16k). `effort: "low"` fixed `phone-stand` (2/2) and
helped `cable-clip` (2/3), so it is what `providerOptionsForModel` sends.

**Gemini Helium is expensive for this task.** It is the only model here whose designs
cost more than ten cents on average.

One run per case is a small sample: treat a one-case difference as noise.
