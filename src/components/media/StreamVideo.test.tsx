import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// hls.js is loaded lazily in the browser; here the loader is a mock (nothing is attached during a server render anyway).
const { loadHls } = vi.hoisted(() => ({ loadHls: vi.fn() }));
vi.mock("@/lib/hlsLoader", () => ({ loadHls }));

const { StreamVideo } = await import("./StreamVideo");

describe("StreamVideo", () => {
  it("renders a creator's HLS stream as a live player (no loop, poster under it) and the sample MP4s as looping video", () => {
    const live = renderToStaticMarkup(<StreamVideo src="https://box.test/hls/3aDoXVVpFcmS5ApSEPZNnai4Q3d6RuRKxSghs78Q8Pn7/index.m3u8" poster="/media/p.jpg" />);
    expect(live).toContain('aria-label="Live stream"');
    expect(live).not.toMatch(/\bloop\b/);
    expect(live).toContain('src="/media/p.jpg"');
    expect(live).not.toContain("index.m3u8"); // attached by the player once on screen, never as a plain src
    expect(live).toContain('preload="auto"'); // harmless before a src is attached; lets Safari buffer once the player starts it
    const loop = renderToStaticMarkup(<StreamVideo src="/media/clip.mp4" poster="/media/p.jpg" />);
    expect(loop).toMatch(/\bloop\b/);
    expect(loadHls).not.toHaveBeenCalled();
  });
});
