import type { UIMessage } from "ai";

// OpenAI models with native web search mark sources inline with private-use
// characters: U+E200 "cite" U+E202 "turn0view0" U+E201. The ids mean nothing
// outside the provider, so they would show up in the chat as garbage. A marker
// still streaming in (no U+E201 yet) is dropped too, so it never flashes; only
// its id characters are, so a marker that never closes cannot hide the reply.
const CITATION_MARKER = /[ \t]*\uE200(?:[^\uE200\uE201\n]*\uE201|[\w\uE202-]*)/g;

/** Remove inline citation markers from assistant text. Pure; unit-tested. */
export function stripCitations(text: string): string {
  return text.replace(CITATION_MARKER, "");
}

/** The same for the assistant text sent back to the model, which may be another one that would copy them. */
export function stripCitationsFromMessages<M extends UIMessage>(messages: M[]): M[] {
  return messages.map((m) =>
    m.role === "assistant" && Array.isArray(m.parts)
      ? { ...m, parts: m.parts.map((p) => (p.type === "text" ? { ...p, text: stripCitations(p.text) } : p)) }
      : m,
  );
}
