import { describe, expect, it } from "vitest";
import { escapeFiltergraphValue } from "./filtergraph";

describe("escapeFiltergraphValue", () => {
  it("passes numbers and safe tokens through unchanged", () => {
    expect(escapeFiltergraphValue("1.500000")).toBe("1.500000");
    expect(escapeFiltergraphValue("-12")).toBe("-12");
    expect(escapeFiltergraphValue("320x180")).toBe("320x180");
  });

  it("quotes a value with filtergraph syntax", () => {
    expect(escapeFiltergraphValue("a,b")).toBe("'a,b'");
    expect(escapeFiltergraphValue("a;b")).toBe("'a;b'");
    expect(escapeFiltergraphValue("a[b]")).toBe("'a[b]'");
  });

  it("escapes quotes and backslashes inside quoted values", () => {
    expect(escapeFiltergraphValue("it's")).toBe("'it\\'s'");
    expect(escapeFiltergraphValue("a\\b")).toBe("'a\\\\b'");
  });
});
