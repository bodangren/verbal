import { describe, expect, it } from "vitest";
import { loopbackViolations } from "./local-boundary.mjs";

const TCP_HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const TCP6_HEADER =
  "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

describe("local-boundary listen row parser (S5a)", () => {
  it("accepts loopback IPv4 LISTEN rows", () => {
    const tcp = [
      TCP_HEADER,
      "   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0",
      "   1: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 99999 1 0000000000000000 20 4 30 10 -1",
    ].join("\n");

    expect(loopbackViolations(tcp, "tcp")).toEqual([]);
  });

  it("rejects a non-loopback IPv4 LISTEN row (0.0.0.0)", () => {
    const tcp = [
      TCP_HEADER,
      "   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0",
    ].join("\n");

    expect(loopbackViolations(tcp, "tcp")).toEqual(["0.0.0.0:3000"]);
  });

  it("accepts loopback IPv6 LISTEN rows", () => {
    const tcp6 = [
      TCP6_HEADER,
      "   0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0",
    ].join("\n");

    expect(loopbackViolations(tcp6, "tcp6")).toEqual([]);
  });

  it("rejects a non-loopback IPv6 LISTEN row (::)", () => {
    const tcp6 = [
      TCP6_HEADER,
      "   0: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0",
    ].join("\n");

    expect(loopbackViolations(tcp6, "tcp6")).toEqual(["[::]:3000"]);
  });

  it("ignores non-LISTEN rows", () => {
    const tcp = [
      TCP_HEADER,
      "   0: 00000000:0BB8 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0",
    ].join("\n");

    expect(loopbackViolations(tcp, "tcp")).toEqual([]);
  });

  it("rejects a private IPv4 LISTEN row (192.168.1.5)", () => {
    const tcp = [
      TCP_HEADER,
      "   0: 0501A8C0:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0",
    ].join("\n");

    expect(loopbackViolations(tcp, "tcp")).toEqual(["192.168.1.5:3000"]);
  });

  it("rejects a private IPv4 address in its IPv6-mapped form (::ffff:192.168.1.5)", () => {
    const tcp6 = [
      TCP6_HEADER,
      "   0: 0000000000000000ffff00000501A8C0:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0",
    ].join("\n");

    expect(loopbackViolations(tcp6, "tcp6")).toEqual(["[::ffff:c0a8:105]:3000"]);
  });
});
