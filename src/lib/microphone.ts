// One use, including the time spent waiting for browser permission.
export class Microphone {
  private stream?: MediaStream;
  private readonly unsubscribe?: () => void;
  closed = false;

  constructor(readonly interrupted: () => void, use: "recording" | "call" = "recording") {
    if (typeof window === "undefined") return;
    window.addEventListener?.("pagehide", interrupted);
    // Closing to the tray ends short recordings, but the call stays live.
    this.unsubscribe = window.muragebox?.startup?.onChange(state => {
      if (state.quitting || (state.windowClosing && use === "recording")) interrupted();
    });
  }

  async open(audio: MediaTrackConstraints | true = true) {
    if (this.closed) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    this.stream = stream;
    for (const track of stream.getTracks()) track.onended = this.interrupted;
    if (this.closed) this.close();
    else if (stream.getTracks().some(track => track.readyState === "ended")) this.interrupted();
    else return stream;
  }

  close() {
    if (!this.closed) this.unsubscribe?.();
    this.closed = true;
    if (typeof window !== "undefined") window.removeEventListener?.("pagehide", this.interrupted);
    for (const track of this.stream?.getTracks() ?? []) {
      track.onended = null;
      track.stop();
    }
    this.stream = undefined;
  }
}
