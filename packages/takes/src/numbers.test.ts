import { describe, expect, it } from "vitest";
import { extractNames, extractNumbers } from "./numbers";

function numbers(text: string, language?: string): number[] {
  return extractNumbers(text, language);
}

describe("extractNumbers Arabic digits", () => {
  it("reads digits, thousands separators and one decimal point", () => {
    expect(numbers("The fee is 5000 baht", "en")).toEqual([5000]);
    expect(numbers("The fee is 5,000 baht", "en")).toEqual([5000]);
    expect(numbers("The weight is 3.5 kg", "en")).toEqual([3.5]);
  });

  it("ignores a separator in the wrong place", () => {
    expect(numbers("code 5,00 here", "en")).toEqual([]);
  });
});

describe("extractNumbers Thai digits", () => {
  it("reads Thai digits", () => {
    expect(numbers("ราคา ๕๐๐๐ บาท", "th")).toEqual([5000]);
  });

  it("reads Thai digits with separators", () => {
    expect(numbers("ราคา ๕,๐๐๐ บาท", "th")).toEqual([5000]);
  });
});

describe("extractNumbers Thai words", () => {
  it("reads a digit and a multiplier", () => {
    expect(numbers("ห้าพัน", "th")).toEqual([5000]);
  });

  it("reads several places", () => {
    expect(numbers("สามพันห้าร้อย", "th")).toEqual([3500]);
  });

  it("reads ยี่สิบเอ็ด", () => {
    expect(numbers("ยี่สิบเอ็ด", "th")).toEqual([21]);
  });

  it("reads a bare multiplier", () => {
    expect(numbers("สิบ", "th")).toEqual([10]);
  });

  it("reads a million", () => {
    expect(numbers("หนึ่งล้านสองแสน", "th")).toEqual([1200000]);
  });

  it("reads zero", () => {
    expect(numbers("ศูนย์", "th")).toEqual([0]);
  });

  it("joins number words across tokens", () => {
    expect(numbers("ประมาณห้าพันบาทต่อคน", "th")).toEqual([5000]);
  });

  it("reads a number word next to a different word", () => {
    expect(numbers("หกโมงเช้า", "th")).toEqual([6]);
  });

  it("skips a number syllable inside an ordinary word", () => {
    expect(numbers("เก้าอี้", "th")).toEqual([]);
  });
});

describe("extractNumbers English words", () => {
  it("reads a thousands and hundreds expression", () => {
    expect(numbers("five thousand two hundred", "en")).toEqual([5200]);
  });

  it("reads a hyphenated expression", () => {
    expect(numbers("twenty-five", "en")).toEqual([25]);
  });

  it("reads an expression with and", () => {
    expect(numbers("two hundred and five", "en")).toEqual([205]);
  });

  it("reads a million", () => {
    expect(numbers("one million", "en")).toEqual([1000000]);
  });

  it("reads one hundred one as 101", () => {
    expect(numbers("one hundred one", "en")).toEqual([101]);
  });

  it("gives no value for an unsupported run of number words", () => {
    expect(numbers("two fourteen", "en")).toEqual([]);
    expect(numbers("nineteen ninety-eight", "en")).toEqual([]);
  });

  it("gives no value for two numbers joined by and", () => {
    expect(numbers("five and three", "en")).toEqual([]);
  });
});

describe("extractNumbers unsupported runs", () => {
  it("gives no value for a digit-by-digit Thai run", () => {
    expect(numbers("หนึ่ง เก้า เก้า แปด", "th")).toEqual([]);
  });
});

describe("extractNumbers order and forms", () => {
  it("keeps values in text order", () => {
    expect(numbers("5 apples and 3.5 kg", "en")).toEqual([5, 3.5]);
    expect(numbers("ราคา 5,000 บาท และ ๓๐๐ บาท", "th")).toEqual([5000, 300]);
  });

  it("skips a clock form", () => {
    expect(numbers("at 2:14", "en")).toEqual([]);
  });

  it("returns nothing for text without a number", () => {
    expect(numbers("hello there", "en")).toEqual([]);
  });
});

describe("extractNumbers punctuation and English composition", () => {
  it("ends a number expression at punctuation", () => {
    expect(numbers("five, three", "en")).toEqual([5, 3]);
  });

  it("reads scales in descending order", () => {
    expect(numbers("one million two thousand", "en")).toEqual([1002000]);
    expect(numbers("one hundred thousand", "en")).toEqual([100000]);
  });

  it("gives no value for scales out of order", () => {
    expect(numbers("one thousand two million", "en")).toEqual([]);
    expect(numbers("one million one million", "en")).toEqual([]);
  });
});

describe("extractNumbers Thai composition", () => {
  it("reads a multiplier before ล้าน", () => {
    expect(numbers("หนึ่งร้อยล้าน", "th")).toEqual([100000000]);
  });

  it("reads ล้านล้าน", () => {
    expect(numbers("หนึ่งล้านล้าน", "th")).toEqual([1000000000000]);
  });

  it("gives no value for a bare digit before a multiplier", () => {
    expect(numbers("ห้าหนึ่งร้อย", "th")).toEqual([]);
  });

  it("gives no value for เอ็ด without สิบ", () => {
    expect(numbers("เอ็ด", "th")).toEqual([]);
  });
});

describe("extractNumbers Thai units digit เอ็ด", () => {
  it("reads เอ็ด after any higher place", () => {
    expect(numbers("สิบเอ็ด", "th")).toEqual([11]);
    expect(numbers("ยี่สิบเอ็ด", "th")).toEqual([21]);
    expect(numbers("หนึ่งร้อยเอ็ด", "th")).toEqual([101]);
    expect(numbers("หนึ่งพันเอ็ด", "th")).toEqual([1001]);
  });
});

describe("extractNumbers Thai tens digit", () => {
  it("reads ยี่สิบ and สามสิบ", () => {
    expect(numbers("ยี่สิบ", "th")).toEqual([20]);
    expect(numbers("สามสิบ", "th")).toEqual([30]);
  });

  it("gives no value for สองสิบ", () => {
    expect(numbers("สองสิบ", "th")).toEqual([]);
  });

  it("gives no value for หนึ่งสิบ", () => {
    expect(numbers("หนึ่งสิบ", "th")).toEqual([]);
  });

  it("gives no value for หนึ่งสิบเอ็ด", () => {
    expect(numbers("หนึ่งสิบเอ็ด", "th")).toEqual([]);
  });
});

describe("extractNumbers Thai implicit ten", () => {
  it("reads สิบ after a higher place as ten", () => {
    expect(numbers("หนึ่งร้อยสิบ", "th")).toEqual([110]);
    expect(numbers("สองพันสิบ", "th")).toEqual([2010]);
  });

  it("reads สิบ with a units digit after a higher place", () => {
    expect(numbers("หนึ่งร้อยสิบเอ็ด", "th")).toEqual([111]);
    expect(numbers("หนึ่งพันสิบห้า", "th")).toEqual([1015]);
  });
});

describe("extractNames", () => {
  it("returns a name with a capital first letter", () => {
    expect(extractNames("we fly to Bangkok today", "en")).toEqual(["bangkok"]);
  });

  it("skips the first word of a sentence", () => {
    expect(extractNames("Today we start. We fly to Bangkok.", "en")).toEqual(["bangkok"]);
  });

  it("returns no name for Thai", () => {
    expect(extractNames("เราไปเชียงใหม่", "th")).toEqual([]);
  });

  it("returns names in order without duplicates", () => {
    expect(extractNames("we met Anna and Anna", "en")).toEqual(["anna"]);
  });
});
