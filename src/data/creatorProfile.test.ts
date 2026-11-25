import { describe, expect, it } from "vitest";
import { HANDLE_RE, hueFor, profileToCreator, profileToStream, streamCategory, validateProfile } from "./creatorProfile";
import type { CreatorProfile } from "./types";

const base = { name: "Nova", handle: "nova_tv", kind: "IRL" as const };
const profile: CreatorProfile = { name: "Nova", handle: "nova_tv", kind: "Game show", hue: "#ff4f1a", createdAt: 1 };

describe("validateProfile", () => {
  it("accepts a valid profile", () => {
    expect(validateProfile(base)).toEqual({ ok: true, errors: {} });
  });

  it("trims the name before checking its length", () => {
    expect(validateProfile({ ...base, name: "  Al  " }).ok).toBe(true);
    expect(validateProfile({ ...base, name: " A " }).errors.name).toBeDefined();
  });

  it("rejects names outside 2 to 32 characters", () => {
    expect(validateProfile({ ...base, name: "A" }).errors.name).toBeDefined();
    expect(validateProfile({ ...base, name: "x".repeat(33) }).errors.name).toBeDefined();
    expect(validateProfile({ ...base, name: "x".repeat(32) }).errors.name).toBeUndefined();
  });

  it("rejects handles that are too short, too long, or have spaces or capitals", () => {
    for (const handle of ["Ab", "a b", "x".repeat(21), "Nova", "nova-tv"]) {
      expect(validateProfile({ ...base, handle }).errors.handle, handle).toBeDefined();
    }
    expect(validateProfile({ ...base, handle: "abc" }).errors.handle).toBeUndefined();
    expect(validateProfile({ ...base, handle: "x".repeat(20) }).errors.handle).toBeUndefined();
    expect(HANDLE_RE.test("a_1")).toBe(true);
  });

  it("rejects an unknown kind", () => {
    expect(validateProfile({ ...base, kind: "Podcast" as never }).errors.kind).toBeDefined();
  });

  it("accepts an image data URL under the size limit and rejects the rest", () => {
    expect(validateProfile({ ...base, avatar: "data:image/png;base64,AAAA" }).ok).toBe(true);
    expect(validateProfile({ ...base, avatar: "data:image/png;base64," + "A".repeat(24_600) }).errors.avatar).toBeDefined();
    expect(validateProfile({ ...base, avatar: "https://example.com/a.png" }).errors.avatar).toBeDefined();
  });
});

describe("hueFor", () => {
  it("is stable for a handle and returns a hex colour", () => {
    expect(hueFor("nova_tv")).toBe(hueFor("nova_tv"));
    expect(hueFor("nova_tv")).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe("streamCategory", () => {
  it("maps each creator kind to a category", () => {
    expect(streamCategory("IRL")).toBe("IRL");
    expect(streamCategory("Game show")).toBe("Game Shows");
    expect(streamCategory("Game stream")).toBe("Gaming");
  });
});

describe("profileToStream and profileToCreator", () => {
  it("builds a creator stream with the profile's fields", () => {
    const s = profileToStream(profile);
    expect(s.kind).toBe("creator");
    expect(s.id).toBe("me-nova_tv");
    expect(s.creatorId).toBe("me-nova_tv");
    expect(s.renderer).toBe("livekit");
    expect(s.category).toBe("Game Shows");
    expect(s.title).toBe("Nova live");
    expect(s.viewers).toBe(0);
    expect(s.markets).toBe(0);
    expect(s.coin).toBeUndefined();
  });

  it("grades a stream by its kind", () => {
    expect(profileToStream({ ...profile, kind: "IRL" }).grade).toBe("M");
    expect(profileToStream({ ...profile, kind: "Game show" }).grade).toBe("C");
    expect(profileToStream({ ...profile, kind: "Game stream" }).grade).toBe("F");
  });

  it("builds a creator with the given bond numbers and no demo flag unless the profile has one", () => {
    const c = profileToCreator(profile, 1000, 200, 800);
    expect(c.id).toBe("me-nova_tv");
    expect(c.bond).toBe(1000);
    expect(c.exposure).toBe(200);
    expect(c.exposureCap).toBe(800);
    expect(c.demo).toBeUndefined();
    expect(profileToCreator({ ...profile, demo: true }, 0, 0, 0).demo).toBe(true);
  });
});
