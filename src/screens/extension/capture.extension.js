const captures = new Map();

globalThis.startSound = async (id, targetId) => {
  const streamId = await chrome.runtime.sendMessage({ targetId });
  if (!streamId) throw new Error("Cannot capture this tab.");
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
  });
  const [track] = stream.getAudioTracks();
  let encoder;
  function stop() {
    if (!captures.delete(id)) return;
    track.stop();
    globalThis.pounceSound(JSON.stringify({ id, data: null }));
    if (encoder && encoder.state !== "closed") encoder.close();
  }
  captures.set(id, stop);
  try {
    const { readable } = new MediaStreamTrackProcessor({ track });
    encoder = new AudioEncoder({
      output(packet) {
        const bytes = new Uint8Array(packet.byteLength);
        packet.copyTo(bytes);
        globalThis.pounceSound(JSON.stringify({ id, data: bytes.toBase64() }));
      },
      error: stop,
    });
    encoder.configure({
      codec: "opus",
      sampleRate: track.getSettings().sampleRate,
      numberOfChannels: 2,
    });
    const input = new WritableStream({
      write(frame) {
        try {
          encoder.encode(frame);
        } finally {
          frame.close();
        }
      },
    });
    void readable.pipeTo(input).then(stop, stop);
  } catch (error) {
    stop();
    throw error;
  }
};

globalThis.stopSound = (id) => captures.get(id)?.();
