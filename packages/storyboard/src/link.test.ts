import { describe, expect, it } from "vitest";
import { formatLink, parseLink, type VerbalLink } from "./link";

const root = "/projects/demo";

function timeLink(seconds: number): string {
  return `verbal:${encodeURIComponent(root)}#t=${String(seconds)}`;
}

describe("parseLink", () => {
  it("parses a time link", () => {
    expect(parseLink(timeLink(12.5))).toEqual({
      root,
      target: { kind: "time", seconds: 12.5 },
    });
  });

  it("parses a scene link", () => {
    expect(parseLink(`verbal:${encodeURIComponent(root)}#scene=s1`)).toEqual({
      root,
      target: { kind: "scene", sceneId: "s1" },
    });
  });

  it("parses a word link", () => {
    expect(parseLink(`verbal:${encodeURIComponent(root)}#word=w3`)).toEqual({
      root,
      target: { kind: "word", wordId: "w3" },
    });
  });

  it("parses an unencoded absolute root", () => {
    expect(parseLink("verbal:/projects/demo#t=0")).toEqual({
      root,
      target: { kind: "time", seconds: 0 },
    });
  });

  it("parses a Windows absolute root", () => {
    const windowsRoot = "C:\\projects\\demo";

    expect(parseLink(`verbal:${encodeURIComponent(windowsRoot)}#t=1`)).toEqual({
      root: windowsRoot,
      target: { kind: "time", seconds: 1 },
    });
  });

  it("parses geometry", () => {
    expect(parseLink(`${timeLink(1)}&xywh=10,20,1920,1080`)).toEqual({
      root,
      target: { kind: "time", seconds: 1 },
      geometry: { x: 10, y: 20, width: 1920, height: 1080 },
    });
  });

  it("parses fractional geometry", () => {
    expect(parseLink(`${timeLink(1)}&xywh=0.5,1.25,640.5,360`)).toEqual({
      root,
      target: { kind: "time", seconds: 1 },
      geometry: { x: 0.5, y: 1.25, width: 640.5, height: 360 },
    });
  });

  it("parses the plain form of a tiny time", () => {
    expect(parseLink(`verbal:${encodeURIComponent(root)}#t=0.0000001`)).toEqual({
      root,
      target: { kind: "time", seconds: 1e-7 },
    });
  });

  it("parses the plain form of a large time", () => {
    expect(parseLink(`verbal:${encodeURIComponent(root)}#t=1000000000000000000000`)).toEqual({
      root,
      target: { kind: "time", seconds: 1e21 },
    });
  });

  it("rejects a nonzero time that underflows to zero", () => {
    const underflow = `0.${"0".repeat(400)}1`;

    expect(() => parseLink(`verbal:${encodeURIComponent(root)}#t=${underflow}`)).toThrow(
      /underflow/i,
    );
  });

  it("decodes an escaped root", () => {
    const escaped = "/p#a&b%c d";

    expect(parseLink(`verbal:${encodeURIComponent(escaped)}#t=2`)).toEqual({
      root: escaped,
      target: { kind: "time", seconds: 2 },
    });
  });

  it("decodes an escaped scene id", () => {
    const sceneId = "s#1&2=3%";

    expect(
      parseLink(`verbal:${encodeURIComponent(root)}#scene=${encodeURIComponent(sceneId)}`),
    ).toEqual({
      root,
      target: { kind: "scene", sceneId },
    });
  });

  it("decodes an escaped word id", () => {
    const wordId = "w#1&2=3%";

    expect(
      parseLink(`verbal:${encodeURIComponent(root)}#word=${encodeURIComponent(wordId)}`),
    ).toEqual({
      root,
      target: { kind: "word", wordId },
    });
  });

  it("rejects a missing scheme", () => {
    expect(() => parseLink("https://example.com#t=1")).toThrow(/invalid link/i);
  });

  it("rejects a missing fragment", () => {
    expect(() => parseLink(`verbal:${encodeURIComponent(root)}`)).toThrow(/invalid link/i);
  });

  it("rejects an empty fragment", () => {
    expect(() => parseLink(`verbal:${encodeURIComponent(root)}#`)).toThrow(/invalid link/i);
  });

  it("rejects an empty root", () => {
    expect(() => parseLink("verbal:#t=1")).toThrow(/invalid link/i);
  });

  it("rejects a relative root", () => {
    expect(() => parseLink("verbal:demo#t=1")).toThrow(/invalid link/i);
  });

  it("rejects a root with a null byte", () => {
    expect(() => parseLink(`verbal:${encodeURIComponent("/p\0q")}#t=1`)).toThrow(/invalid link/i);
  });

  it("rejects a missing target selector", () => {
    expect(() => parseLink(`verbal:${encodeURIComponent(root)}#xywh=0,0,10,10`)).toThrow(
      /invalid link/i,
    );
  });

  it("rejects an unknown selector", () => {
    expect(() => parseLink(`verbal:${encodeURIComponent(root)}#frame=3`)).toThrow(/invalid link/i);
  });

  it("rejects two target selectors as ambiguous", () => {
    expect(() => parseLink(`${timeLink(1)}&scene=s1`)).toThrow(/ambiguous/i);
  });

  it("rejects a repeated target selector as ambiguous", () => {
    expect(() => parseLink(`${timeLink(1)}&t=2`)).toThrow(/ambiguous/i);
  });

  it("rejects repeated geometry as ambiguous", () => {
    expect(() => parseLink(`${timeLink(1)}&xywh=0,0,10,10&xywh=0,0,20,20`)).toThrow(/ambiguous/i);
  });

  it("rejects an empty selector segment", () => {
    expect(() => parseLink(`${timeLink(1)}&&xywh=0,0,10,10`)).toThrow(/invalid link/i);
  });

  it("rejects a selector without a value", () => {
    expect(() => parseLink(`verbal:${encodeURIComponent(root)}#t`)).toThrow(/invalid link/i);
  });

  it("rejects a raw second hash", () => {
    expect(() => parseLink(`verbal:${encodeURIComponent(root)}#scene=s1#word=w1`)).toThrow(
      /invalid link/i,
    );
  });

  it("rejects an empty scene id", () => {
    expect(() => parseLink(`verbal:${encodeURIComponent(root)}#scene=`)).toThrow(/invalid link/i);
  });

  it("rejects a whitespace-only word id", () => {
    expect(() => parseLink(`verbal:${encodeURIComponent(root)}#word=%20`)).toThrow(/invalid link/i);
  });

  it("rejects a malformed percent escape in the root", () => {
    expect(() => parseLink("verbal:%ZZ#t=1")).toThrow(/invalid link/i);
  });

  it("rejects a malformed percent escape in an id", () => {
    expect(() => parseLink(`verbal:${encodeURIComponent(root)}#scene=%ZZ`)).toThrow(
      /invalid link/i,
    );
  });

  it.each(["abc", "", "-1", "Infinity", "NaN"])("rejects an invalid time %j", (value) => {
    expect(() => parseLink(`verbal:${encodeURIComponent(root)}#t=${value}`)).toThrow(
      /invalid link/i,
    );
  });

  it("rejects geometry with the wrong number of values", () => {
    expect(() => parseLink(`${timeLink(1)}&xywh=10,20,1920`)).toThrow(/invalid link/i);
  });

  it("rejects an empty geometry value", () => {
    expect(() => parseLink(`${timeLink(1)}&xywh=10,,1920,1080`)).toThrow(/invalid link/i);
  });

  it("rejects a zero width", () => {
    expect(() => parseLink(`${timeLink(1)}&xywh=0,0,0,1080`)).toThrow(/invalid link/i);
  });

  it("rejects a negative height", () => {
    expect(() => parseLink(`${timeLink(1)}&xywh=0,0,1920,-1`)).toThrow(/invalid link/i);
  });

  it("rejects a negative x", () => {
    expect(() => parseLink(`${timeLink(1)}&xywh=-1,0,1920,1080`)).toThrow(/invalid link/i);
  });

  it("rejects an infinite geometry value", () => {
    expect(() => parseLink(`${timeLink(1)}&xywh=0,0,Infinity,1080`)).toThrow(/invalid link/i);
  });
});

describe("formatLink", () => {
  it("formats a canonical time link", () => {
    expect(formatLink({ root, target: { kind: "time", seconds: 12.5 } })).toBe(
      "verbal:%2Fprojects%2Fdemo#t=12.5",
    );
  });

  it("formats a canonical scene link", () => {
    expect(formatLink({ root, target: { kind: "scene", sceneId: "s1" } })).toBe(
      "verbal:%2Fprojects%2Fdemo#scene=s1",
    );
  });

  it("formats a canonical word link", () => {
    expect(formatLink({ root, target: { kind: "word", wordId: "w3" } })).toBe(
      "verbal:%2Fprojects%2Fdemo#word=w3",
    );
  });

  it("formats a tiny time as a plain decimal", () => {
    expect(formatLink({ root, target: { kind: "time", seconds: 1e-7 } })).toBe(
      "verbal:%2Fprojects%2Fdemo#t=0.0000001",
    );
  });

  it("formats a large time as a plain decimal", () => {
    expect(formatLink({ root, target: { kind: "time", seconds: 1e21 } })).toBe(
      "verbal:%2Fprojects%2Fdemo#t=1000000000000000000000",
    );
  });

  it("formats a small positive dimension as a plain decimal", () => {
    expect(
      formatLink({
        root,
        target: { kind: "time", seconds: 0 },
        geometry: { x: 0, y: 0, width: 1e-7, height: 10 },
      }),
    ).toBe("verbal:%2Fprojects%2Fdemo#t=0&xywh=0,0,0.0000001,10");
  });

  it("formats geometry", () => {
    expect(
      formatLink({
        root,
        target: { kind: "time", seconds: 1 },
        geometry: { x: 10, y: 20, width: 1920, height: 1080 },
      }),
    ).toBe("verbal:%2Fprojects%2Fdemo#t=1&xywh=10,20,1920,1080");
  });

  it("escapes the root and the id", () => {
    const link: VerbalLink = {
      root: "/p#a&b%c d",
      target: { kind: "scene", sceneId: "s#1&2=3%" },
    };

    expect(formatLink(link)).toBe("verbal:%2Fp%23a%26b%25c%20d#scene=s%231%262%3D3%25");
  });

  it("rejects a relative root", () => {
    expect(() => formatLink({ root: "demo", target: { kind: "time", seconds: 0 } })).toThrow(
      /invalid link/i,
    );
  });

  it("rejects a negative time", () => {
    expect(() => formatLink({ root, target: { kind: "time", seconds: -1 } })).toThrow(
      /invalid link/i,
    );
  });

  it("rejects geometry with a zero dimension", () => {
    expect(() =>
      formatLink({
        root,
        target: { kind: "time", seconds: 0 },
        geometry: { x: 0, y: 0, width: 0, height: 10 },
      }),
    ).toThrow(/invalid link/i);
  });
});

describe("round trips", () => {
  const links: VerbalLink[] = [
    { root, target: { kind: "time", seconds: 0 } },
    { root, target: { kind: "time", seconds: 12.5 } },
    { root, target: { kind: "scene", sceneId: "s#1&2=3%" } },
    { root, target: { kind: "word", wordId: "w#1&2=3%" } },
    {
      root: "/p#a&b%c d",
      target: { kind: "word", wordId: "w 1" },
      geometry: { x: 0, y: 1.5, width: 1920, height: 1080 },
    },
  ];

  it.each(links)("parse(format(link)) returns the same fields", (link) => {
    expect(parseLink(formatLink(link))).toEqual(link);
  });

  it("format(parse(canonical)) returns the same string", () => {
    const canonical = "verbal:%2Fp%23a%26b%25c%20d#word=w%201&xywh=0,1.5,1920,1080";

    expect(formatLink(parseLink(canonical))).toBe(canonical);
  });

  it("round-trips tiny and large finite times exactly", () => {
    for (const seconds of [1e-7, 1e21]) {
      const link: VerbalLink = { root, target: { kind: "time", seconds } };

      expect(parseLink(formatLink(link))).toEqual(link);
    }
  });

  it("round-trips a small positive dimension exactly", () => {
    const link: VerbalLink = {
      root,
      target: { kind: "time", seconds: 0 },
      geometry: { x: 0, y: 0, width: 1e-7, height: 10 },
    };

    expect(parseLink(formatLink(link))).toEqual(link);
  });
});
