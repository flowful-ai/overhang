import { describe, expect, it } from "vitest";
import { stripCitations } from "@/components/chat/strip-citations";

describe("stripCitations", () => {
  it("removes a marker and the space before it", () => {
    expect(stripCitations("Source: drawing. \uE200cite\uE202turn162182view0\uE201 Next.")).toBe("Source: drawing. Next.");
  });

  it("removes several markers, including multi-source ones", () => {
    expect(stripCitations("A\uE200cite\uE202turn0view0\uE202turn1view2\uE201, B \uE200cite\uE202turn2view0\uE201.")).toBe("A, B.");
  });

  it("hides a marker that is still streaming", () => {
    expect(stripCitations("Source. \uE200cite\uE202turn16")).toBe("Source.");
  });

  it("keeps the text after a marker that never closes", () => {
    expect(stripCitations("Source \uE200cite\uE202turn0view0. The walls are 3 mm.")).toBe("Source. The walls are 3 mm.");
  });

  it("leaves ordinary text alone", () => {
    expect(stripCitations("cite turn0view0, 85 × 56 mm")).toBe("cite turn0view0, 85 × 56 mm");
  });
});
