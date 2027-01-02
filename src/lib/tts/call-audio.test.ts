import { describe, expect, it, vi } from "vitest";
import { callAudioClips } from "./call-audio";
const stream = (text: string, cancel?: () => void) => new ReadableStream<Uint8Array>({
  start(controller) { for (const char of text) controller.enqueue(new TextEncoder().encode(char)); if (!cancel) controller.close(); },
  cancel,
});
const clip = JSON.stringify({ type: "clip", mime: "audio/mpeg", data: "AQID", text: "Hello there." }) + "\n";
describe("D24 framed call audio", () => {
  it("plays complete clips across arbitrary frame partitions and cancels when playback stops early", async () => {
    const release = vi.fn();
    const cancel = vi.fn();
    for (const early of [false, true]) {
      const body = early ? stream(clip, cancel) : stream(clip + '{"type":"complete"}\n');
      const getReader = body.getReader.bind(body);
      vi.spyOn(body, "getReader").mockImplementation(() => {
        const reader = getReader();
        vi.spyOn(reader, "releaseLock").mockImplementation(release);
        return reader;
      });
      const clips = [], captions = [];
      for await (const played of callAudioClips(body)) {
        clips.push(new Uint8Array(await played.audio.arrayBuffer()));
        captions.push(played.text);
        if (early) break;
      }
      expect(clips).toEqual([new Uint8Array([1, 2, 3])]);
      expect(captions).toEqual(["Hello there."]);
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
  });
  it("keeps a long caption with no spaces whole, as the server releases it", async () => {
    const long = "x".repeat(10_000), captions = [];
    for await (const played of callAudioClips(stream(JSON.stringify({ type: "clip", mime: "audio/mpeg", data: "AQID", text: long }) + '\n{"type":"complete"}\n'))) captions.push(played.text);
    expect(captions).toEqual([long]);
  });
  it.each(['{"type":"clip","mime":"audio/mpeg","data":"AQID"}\n{"type":"complete"}\n', JSON.stringify({ type: "clip", mime: "audio/mpeg", data: "AQID", text: 7 }) + '\n{"type":"complete"}\n'])("fails a clip without a caption", async text => {
    await expect((async () => { for await (const _clip of callAudioClips(stream(text))) { /* consume */ } })()).rejects.toThrow();
  });
  it.each([clip, clip + '{"type":"failed"}\n', '{"type":"complete"}\n' + clip, '{"type":"complete"}', '{"type":"clip","mime":"text/html","data":"AQID"}\n'])("fails an incomplete or malformed stream", async text => {
    await expect((async () => { for await (const _clip of callAudioClips(stream(text))) { /* consume */ } })()).rejects.toThrow();
  });
});
