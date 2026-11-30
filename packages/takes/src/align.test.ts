import { describe, expect, it } from "vitest";
import { alignScriptTokens, alignTake, normalizeToken, type TakeWord } from "./align";
import { splitBeats } from "./beats";

const beats = splitBeats("Hello world. This is a test. Goodbye now.");

function words(...texts: string[]): { text: string; start: number; end: number }[] {
  return texts.map((text, index) => ({ text, start: index, end: index + 1 }));
}

describe("normalizeToken", () => {
  it("lowercases, drops punctuation, and keeps digits", () => {
    expect(normalizeToken("Hello,")).toBe("hello");
    expect(normalizeToken("don’t")).toBe("dont");
    expect(normalizeToken("2026")).toBe("2026");
  });
});

describe("alignTake", () => {
  it("marks fully spoken beats good", () => {
    const alignment = alignTake(
      beats,
      words("hello", "world", "this", "is", "a", "test", "goodbye", "now"),
    );

    expect(alignment.beats.map((beat) => beat.status)).toEqual(["good", "good", "good"]);
    expect(alignment.beats[0]?.coverage).toBe(1);
    expect(alignment.beats[0]?.startSeconds).toBe(0);
    expect(alignment.beats[0]?.endSeconds).toBe(2);
  });

  it("marks a misheard word bungled", () => {
    const alignment = alignTake(
      beats,
      words("hello", "word", "this", "is", "a", "test", "goodbye", "now"),
    );

    expect(alignment.beats[0]?.status).toBe("bungled");
    expect(alignment.beats[0]?.coverage).toBe(0.5);
  });

  it("marks unspoken beats skipped", () => {
    const alignment = alignTake(beats, words("hello", "world"));

    expect(alignment.beats.map((beat) => beat.status)).toEqual([
      "good",
      "skipped",
      "skipped",
    ]);
  });

  it("marks extra words between beats improvised", () => {
    const alignment = alignTake(beats, words("hello", "world", "blah", "blah"));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[1]?.status).toBe("improvised");
    expect(alignment.beats[1]?.spokeText).toBe("blah blah");
    expect(alignment.beats[2]?.status).toBe("skipped");
  });

  it("handles an empty take", () => {
    const alignment = alignTake(beats, []);

    expect(alignment.beats.map((beat) => beat.status)).toEqual([
      "skipped",
      "skipped",
      "skipped",
    ]);
    expect(alignment.beats.every((beat) => beat.startSeconds === null)).toBe(true);
  });

  it("matches take words that split one script token", () => {
    const alignment = alignTake(splitBeats("Hello world."), words("he", "llo", "world"));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[0]?.coverage).toBe(1);
    expect(alignment.beats[0]?.startSeconds).toBe(0);
    expect(alignment.beats[0]?.endSeconds).toBe(3);
  });

  it("matches one take word that joins two script tokens and counts both", () => {
    const alignment = alignTake(splitBeats("Blue sky now."), words("bluesky", "now"));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[0]?.coverage).toBe(1);
    expect(alignment.beats[0]?.spokeText).toBe("bluesky now");
  });

  it("keeps word-based spans when take words split", () => {
    const alignment = alignTake(splitBeats("Hello world. Goodbye now."), words("he", "llo", "world", "goodbye", "now"));

    expect(alignment.beats[0]?.spokeText).toBe("he llo world");
    expect(alignment.beats[1]?.startSeconds).toBe(3);
    expect(alignment.beats[1]?.endSeconds).toBe(5);
  });

  it("gives a punctuation-only take word no alignment slot", () => {
    const alignment = alignTake(splitBeats("Hello world."), words("hello", "—", "world"));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[0]?.coverage).toBe(1);
    expect(alignment.beats[0]?.endSeconds).toBe(3);
  });

  it("accepts an optional language", () => {
    const alignment = alignTake(splitBeats("Hello world."), words("hello", "world"), { language: "en" });

    expect(alignment.beats[0]?.status).toBe("good");
  });

  it("keeps an exact one-to-one match when a take word joins two beats' tokens", () => {
    const alignment = alignTake(splitBeats("Ice. Cream. Icecream."), words("ice", "cream", "icecream"));

    expect(alignment.beats.map((beat) => beat.status)).toEqual(["good", "good", "good"]);
    expect(alignment.beats.map((beat) => beat.coverage)).toEqual([1, 1, 1]);
  });

  it("gives a take word that holds two beats to the later beat", () => {
    const alignment = alignTake(splitBeats("Hello. World."), words("Hello world"));
    const [first, second] = alignment.beats;

    expect(first?.status).toBe("skipped");
    expect(first?.startSeconds).toBeNull();
    expect(second?.status).toBe("good");
    expect(second?.startSeconds).toBe(0);
    expect(second?.endSeconds).toBe(1);
  });

  it("joins up to four take words into one script token", () => {
    const alignment = alignTake(splitBeats("Alpha beta gamma delta."), words("alphabetagammadelta"));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[0]?.coverage).toBe(1);
  });

  it("does not join five take words into one script token", () => {
    const alignment = alignTake(
      splitBeats("Alpha beta gamma delta epsilon."),
      words("alpha", "beta", "gamma", "delta", "epsilon"),
    );
    const joined = alignTake(splitBeats("Alpha beta gamma delta epsilon."), words("alphabetagammadeltaepsilon"));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(joined.beats[0]?.coverage).toBe(0);
    expect(joined.beats[0]?.status).not.toBe("good");
  });

  it("reads a take word that is only the repeat mark as a repeat of the last token", () => {
    const alignment = alignTake(
      splitBeats("วันนี้อากาศดีๆ", "th"),
      [
        { text: "วันนี้", start: 0, end: 0.5 },
        { text: "อากาศ", start: 0.5, end: 1 },
        { text: "ดี", start: 1, end: 1.5 },
        { text: "ๆ", start: 1.5, end: 2 },
      ],
      { language: "th" },
    );

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[0]?.endSeconds).toBe(2);
  });

  it("aligns a long take with its script", () => {
    const texts = Array.from({ length: 2000 }, (_, index) => `word${index}`);
    const alignment = alignTake(splitBeats(`${texts.join(" ")}.`), words(...texts));

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[0]?.coverage).toBe(1);
  });

  it("refuses an alignment above 25,000,000 score cells", () => {
    const script = Array.from({ length: 5001 }, (_, index) => `w${index}`).join(" ");
    const spoken = Array.from({ length: 5000 }, (_, index) => `x${index}`);

    expect(() => alignTake(splitBeats(script), words(...spoken))).toThrow(/25,000,000/);
  });
});

/** Aligns one script sentence with one spoken sentence. Each space starts a new word. */
function beatFor(script: string, spoken: string, language: string) {
  return alignTake(splitBeats(script, language), words(...spoken.split(" ")), { language }).beats[0]!;
}

describe("alignTake number and name checks", () => {
  it("marks a different Thai number bungled with a number reason", () => {
    const beat = beatFor(
      "ทริปนี้เราใช้เงินทั้งหมดประมาณห้าพันบาทต่อคนทุกคน",
      "ทริปนี้ เราใช้เงินทั้งหมดประมาณ สามพัน บาทต่อคน ทุกคน",
      "th",
    );

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["number"]);
  });

  it("matches a Thai number word against digits", () => {
    const beat = beatFor(
      "ทริปนี้เราใช้เงินทั้งหมดประมาณห้าพันบาทต่อคนทุกคน",
      "ทริปนี้ เราใช้เงินทั้งหมดประมาณ 5,000 บาท ต่อคน ทุกคน",
      "th",
    );

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("matches Thai digits against Arabic digits", () => {
    const beat = beatFor(
      "ทริปนี้เราใช้เงินทั้งหมดประมาณ๕๐๐๐บาทต่อคนทุกคน",
      "ทริปนี้ เราใช้เงินทั้งหมดประมาณ 5000 บาท ต่อคน ทุกคน",
      "th",
    );

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("marks a different English number bungled with a number reason", () => {
    const beat = beatFor(
      "the budget for the whole trip is five thousand baht for each person",
      "the budget for the whole trip is three thousand baht for each person",
      "en",
    );

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["number"]);
  });

  it("matches an English number expression against digits", () => {
    const beat = beatFor(
      "the budget for the whole trip is about five thousand baht for each person here",
      "the budget for the whole trip is about 5000 baht for each person here",
      "en",
    );

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("matches a short beat of only number words against digits", () => {
    const beat = beatFor("Five thousand baht.", "5000 baht", "en");

    expect(beat.status).toBe("good");
    expect(beat.coverage).toBe(1);
    expect(beat.reasons).toBeUndefined();
  });

  it("marks a missing number bungled with a number reason", () => {
    const beat = beatFor(
      "the budget for the whole trip is 5,000 baht per person",
      "the budget for the whole trip is baht per person",
      "en",
    );

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["number"]);
  });

  it("marks exchanged quantities bungled with a number reason", () => {
    const beat = beatFor(
      "We bought 5 tickets and 3 meals for the whole group of friends on the trip today.",
      "We bought 3 tickets and 5 meals for the whole group of friends on the trip today.",
      "en",
    );

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["number"]);
  });

  it("marks a different name bungled with a name reason", () => {
    const beat = beatFor(
      "we went to Bangkok for the meeting today with our team",
      "we went to Chiang Mai for the meeting today with our team",
      "en",
    );

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["name"]);
  });

  it("matches a name spoken without a capital", () => {
    const beat = beatFor(
      "we fly to Bangkok early with our team",
      "we fly to bangkok early with our team",
      "en",
    );

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("skips a sentence-initial capital", () => {
    const beat = beatFor("Today we start", "today we start", "en");

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("skips the name check for Thai text", () => {
    const script = "ทริปนี้เราไป Bangkok กับเพื่อนสนิททุกคน";
    const spoken = "ทริปนี้ เราไป กับ เพื่อนสนิท ทุกคน";

    expect(beatFor(script, spoken, "th").reasons).toBeUndefined();
    expect(
      alignTake(splitBeats(script), words(...spoken.split(" "))).beats[0]?.reasons,
    ).toBeUndefined();
  });

  it("gives no number reason for a clock form", () => {
    const beat = beatFor(
      "we met at the station near the market at 2:14 in the afternoon today",
      "we met at the station near the market at two fourteen in the afternoon today",
      "en",
    );

    expect(beat.status).toBe("good");
    expect(beat.reasons).toBeUndefined();
  });

  it("gives no number reason for a dotted clock time", () => {
    const beat = beatFor("two fourteen A.M.", "2.14 a.m.", "en");

    expect(beat.reasons ?? []).not.toContain("number");
  });

  it("gives no number reason for a year read in two parts", () => {
    const beat = beatFor("in nineteen ninety-eight", "in 1998", "en");

    expect(beat.reasons ?? []).not.toContain("number");
  });

  it("gives no number reason for a Thai digit-by-digit year", () => {
    const beat = beatFor("ปี หนึ่ง เก้า เก้า แปด", "ปี 1998", "th");

    expect(beat.reasons ?? []).not.toContain("number");
  });

  it("marks a decimal spoken as a whole number bungled with a number reason", () => {
    const beat = beatFor("The weight is 3.5 kg", "The weight is 35 kg", "en");

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["number"]);
  });

  it("marks a number that is only part of a spoken larger number bungled", () => {
    const beat = beatFor("We need five tickets", "We need five thousand tickets", "en");

    expect(beat.status).toBe("bungled");
    expect(beat.reasons).toEqual(["number"]);
  });

  it("marks a number-only beat with a wrong spoken number bungled", () => {
    const alignment = alignTake(splitBeats("5000"), words("3000"), { language: "en" });

    expect(alignment.beats[0]?.status).toBe("bungled");
    expect(alignment.beats[0]?.reasons).toEqual(["number"]);
  });

  it("marks a Thai number-only beat with a wrong spoken number bungled", () => {
    const alignment = alignTake(splitBeats("ห้าพัน", "th"), words("สามพัน"), { language: "th" });

    expect(alignment.beats[0]?.status).toBe("bungled");
    expect(alignment.beats[0]?.reasons).toEqual(["number"]);
  });

  it("marks a Thai number-only beat with no shared word bungled", () => {
    const alignment = alignTake(splitBeats("ห้าพัน", "th"), words("สามร้อย"), { language: "th" });

    expect(alignment.beats[0]?.status).toBe("bungled");
    expect(alignment.beats[0]?.reasons).toEqual(["number"]);
  });

  it("marks an implicit-ten Thai number bungled when the take says another ten", () => {
    const alignment = alignTake(splitBeats("หนึ่งร้อยสิบ", "th"), words("หนึ่งร้อยยี่สิบ"), { language: "th" });

    expect(alignment.beats[0]?.status).toBe("bungled");
    expect(alignment.beats[0]?.reasons).toEqual(["number"]);
  });

  it("marks exchanged values in a number-only beat bungled", () => {
    const alignment = alignTake(splitBeats("5000 3000."), words("3000", "5000"), { language: "en" });

    expect(alignment.beats[0]?.status).toBe("bungled");
    expect(alignment.beats[0]?.reasons).toEqual(["number"]);
  });

  it("leaves a number-only beat with no speech skipped", () => {
    const alignment = alignTake(splitBeats("5000"), [], { language: "en" });

    expect(alignment.beats[0]?.status).toBe("skipped");
    expect(alignment.beats[0]?.reasons).toBeUndefined();
  });

  it("reads a take word that ends with a comma and a space as a separator", () => {
    const alignment = alignTake(
      splitBeats("We have five, three bags"),
      [
        { text: "We", start: 0, end: 1 },
        { text: "have", start: 1, end: 2 },
        { text: "five, ", start: 2, end: 3 },
        { text: "three", start: 3, end: 4 },
        { text: "bags", start: 4, end: 5 },
      ],
      { language: "en" },
    );

    expect(alignment.beats[0]?.status).toBe("good");
    expect(alignment.beats[0]?.reasons).toBeUndefined();
  });
});

function timedWords(...texts: string[]): TakeWord[] {
  return texts.map((text, index) => ({
    id: `w${index}`,
    text,
    start: index,
    end: index + 1,
  }));
}

describe("alignScriptTokens", () => {
  it("maps one token to one take word with zero-based indexes", () => {
    const map = alignScriptTokens(splitBeats("Hello world."), timedWords("hello", "world"), {
      language: "en",
    });

    expect(map).toHaveLength(1);
    expect(map[0]).toEqual([
      { tokenIndex: 0, takeWordIds: ["w0"], startSeconds: 0, endSeconds: 1, matched: true },
      { tokenIndex: 1, takeWordIds: ["w1"], startSeconds: 1, endSeconds: 2, matched: true },
    ]);
  });

  it("gives two script tokens that join one take word the same span", () => {
    const map = alignScriptTokens(splitBeats("Blue sky now."), timedWords("bluesky", "now"), {
      language: "en",
    });

    expect(map[0]?.map((step) => step.takeWordIds)).toEqual([["w0"], ["w0"], ["w1"]]);
    expect(map[0]?.every((step) => step.matched)).toBe(true);
  });

  it("gives four script tokens that join one take word the same span", () => {
    const map = alignScriptTokens(
      splitBeats("Alpha beta gamma delta."),
      timedWords("alphabetagammadelta"),
      { language: "en" },
    );

    expect(map[0]?.map((step) => [step.tokenIndex, step.takeWordIds])).toEqual([
      [0, ["w0"]],
      [1, ["w0"]],
      [2, ["w0"]],
      [3, ["w0"]],
    ]);
  });

  it("gives one script token that joins two take words both ids", () => {
    const map = alignScriptTokens(splitBeats("Hello."), timedWords("he", "llo"), {
      language: "en",
    });

    expect(map[0]).toEqual([
      { tokenIndex: 0, takeWordIds: ["w0", "w1"], startSeconds: 0, endSeconds: 2, matched: true },
    ]);
  });

  it("gives one script token that joins four take words all four ids", () => {
    const map = alignScriptTokens(
      splitBeats("Alphabetagammadelta."),
      timedWords("alpha", "beta", "gamma", "delta"),
      { language: "en" },
    );

    expect(map[0]).toEqual([
      {
        tokenIndex: 0,
        takeWordIds: ["w0", "w1", "w2", "w3"],
        startSeconds: 0,
        endSeconds: 4,
        matched: true,
      },
    ]);
  });

  it("maps both tokens of a number expression to the take word that spells it", () => {
    const map = alignScriptTokens(splitBeats("Five thousand baht."), timedWords("5000", "baht"), {
      language: "en",
    });

    expect(map[0]?.slice(0, 2).map((step) => step.takeWordIds)).toEqual([["w0"], ["w0"]]);
    expect(map[0]?.[2]?.takeWordIds).toEqual(["w1"]);
    expect(map[0]?.every((step) => step.matched)).toBe(true);
  });

  it("records the take word of a name mismatch without marking it matched", () => {
    const map = alignScriptTokens(
      splitBeats("We like Bangkok."),
      timedWords("we", "like", "chiang"),
      { language: "en" },
    );

    expect(map[0]?.[2]).toEqual({
      tokenIndex: 2,
      takeWordIds: ["w2"],
      startSeconds: 2,
      endSeconds: 3,
      matched: false,
    });
  });

  it("gives a repeated script token one step per occurrence in order", () => {
    const map = alignScriptTokens(splitBeats("Go go now."), timedWords("go", "go", "now"), {
      language: "en",
    });

    expect(map[0]?.map((step) => [step.tokenIndex, step.takeWordIds[0], step.matched])).toEqual([
      [0, "w0", true],
      [1, "w1", true],
      [2, "w2", true],
    ]);
  });

  it("leaves a missing token unmatched with no take word ids", () => {
    const map = alignScriptTokens(splitBeats("Hello world."), timedWords("hello"), {
      language: "en",
    });

    expect(map[0]?.[1]).toEqual({
      tokenIndex: 1,
      takeWordIds: [],
      startSeconds: null,
      endSeconds: null,
      matched: false,
    });
  });

  it("returns every token of a skipped beat unmatched with empty ids", () => {
    const map = alignScriptTokens(splitBeats("Hello. World."), timedWords("hello"), {
      language: "en",
    });

    expect(map[1]).toEqual([
      { tokenIndex: 0, takeWordIds: [], startSeconds: null, endSeconds: null, matched: false },
    ]);
  });

  it("does not make a step for an extra take word", () => {
    const map = alignScriptTokens(splitBeats("Hello."), timedWords("hello", "extra"), {
      language: "en",
    });

    expect(map[0]).toEqual([
      { tokenIndex: 0, takeWordIds: ["w0"], startSeconds: 0, endSeconds: 1, matched: true },
    ]);
  });

  it("does not join a token across a beat boundary", () => {
    const map = alignScriptTokens(splitBeats("Ice. Cream."), timedWords("icecream"), {
      language: "en",
    });

    expect(map[0]?.[0]?.matched).toBe(false);
    expect(map[0]?.[0]?.takeWordIds).toEqual([]);
    expect(map[1]?.[0]?.matched).toBe(false);
    expect(map).toHaveLength(2);
  });

  it("keeps the own times of overlapping take words", () => {
    const words: TakeWord[] = [
      { id: "a", text: "hello", start: 0, end: 1 },
      { id: "b", text: "world", start: 0.5, end: 0.75 },
    ];
    const map = alignScriptTokens(splitBeats("Hello world."), words, { language: "en" });

    expect(map[0]?.map((step) => [step.startSeconds, step.endSeconds])).toEqual([
      [0, 1],
      [0.5, 0.75],
    ]);
  });

  it("returns an empty map for an empty beat", () => {
    expect(alignScriptTokens([{ id: "empty", text: "" }], timedWords("hello"))).toEqual([[]]);
  });

  it("uses the word index as the id when a take word has no id", () => {
    const map = alignScriptTokens(
      splitBeats("Hello."),
      [{ text: "hello", start: 0, end: 1 }],
      { language: "en" },
    );

    expect(map[0]?.[0]?.takeWordIds).toEqual(["0"]);
  });
});
