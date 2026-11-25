import { lookup as dnsLookup } from "node:dns";
import { request } from "node:https";
import { describe, expect, it } from "vitest";
import { httpsGet, isBlockedIp, makeCheckedLookup, MetadataError, parseIpv6 } from "../src/screening/metadata.js";

describe("isBlockedIp: every IPv6 form of a private v4 is refused", () => {
  const blocked = [
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::FFFF:A9FE:A9FE", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:c0a8:1", "::ffff:10.0.0.1",
    "::127.0.0.1", "::7f00:1", "::", "::1", "0:0:0:0:0:0:0:1",
    "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "64:ff9b::10.1.2.3", "64:ff9b:1::1",
    "2002:7f00:1::", "2002:a9fe:a9fe::1", "2002:c0a8:101::", "2002:0a00:0001::",
    "fe80::1", "febf::1", "fc00::1", "fd12:3456::1", "ff02::1", "2001:db8::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "100.64.0.1", "169.254.169.254", "192.0.2.1", "198.51.100.5", "203.0.113.9", "224.0.0.1", "0.0.0.0",
  ];
  for (const ip of blocked) it(`refuses ${ip}`, () => expect(isBlockedIp(ip)).toBe(true));
  const allowed = ["8.8.8.8", "93.184.216.34", "::ffff:808:808", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:0808:0808::1", "2606:4700:4700::1111", "2a00:1450:4001::200e"];
  for (const ip of allowed) it(`allows ${ip}`, () => expect(isBlockedIp(ip)).toBe(false));
  it("parses odd forms and rejects garbage", () => {
    expect(parseIpv6("::ffff:1.2.3.4")![15]).toBe(4);
    expect(parseIpv6("1:2:3:4:5:6:7:8:9")).toBeNull();
    expect(parseIpv6("fe80::1%eth0")).toBeNull();
  });
});

describe("the connect-time lookup, with the REAL dns.lookup shapes (OFFAI-6)", () => {
  const real = makeCheckedLookup();
  it("refuses localhost with {all:true} (what Node 22 https passes) and says 'not public', not '[object Object]'", async () => {
    const e = await new Promise<Error>((res) => real("localhost", { all: true, hints: 32 }, (err) => res(err as Error)));
    expect(e).toBeInstanceOf(MetadataError);
    expect(e.message).toMatch(/is not public/);
    expect(e.message).not.toMatch(/object Object/);
  });
  it("refuses localhost with a single-address lookup too", async () => {
    const e = await new Promise<Error>((res) => real("localhost", {}, (err) => res(err as Error)));
    expect(e).toBeInstanceOf(MetadataError);
  });
  it("returns an ARRAY for all:true and (address, family) otherwise, when the answer is public", async () => {
    const fake = ((h: string, o: any, cb: any) => cb(null, [{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }])) as unknown as typeof dnsLookup;
    const l = makeCheckedLookup(fake);
    const arr = await new Promise<any>((res) => l("example.test", { all: true }, (err, a) => res(a)));
    expect(arr).toEqual([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }]);
    const single = await new Promise<any[]>((res) => l("example.test", {}, (err, a, f) => res([a, f])));
    expect(single).toEqual(["93.184.216.34", 4]);
  });
  it("refuses a name when ANY answer is private", async () => {
    const fake = ((h: string, o: any, cb: any) => cb(null, [{ address: "93.184.216.34", family: 4 }, { address: "::ffff:7f00:1", family: 6 }])) as unknown as typeof dnsLookup;
    const e = await new Promise<Error>((res) => makeCheckedLookup(fake)("x.test", { all: true }, (err) => res(err as Error)));
    expect(e.message).toMatch(/not public/);
  });
  it("a real https.request to localhost never connects (refused by the lookup)", async () => {
    const e = await new Promise<Error>((res) => {
      const r = request({ hostname: "localhost", port: 9, lookup: real as never, timeout: 2000 }, () => res(new Error("connected")));
      r.on("error", res);
      r.end();
    });
    expect(e.message).toMatch(/is not public/);
  });
  it("httpsGet refuses hex-form mapped literals before any socket", async () => {
    for (const u of ["https://[::ffff:7f00:1]/", "https://[::ffff:a9fe:a9fe]/x", "https://[::ffff:127.0.0.1]/", "https://[64:ff9b::7f00:1]/", "https://[2002:7f00:1::]/"]) {
      await expect(httpsGet(new URL(u), "application/json", 1000, 1000)).rejects.toThrow(/not public/);
    }
  });
});
