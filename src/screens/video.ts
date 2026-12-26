import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { jpegSize } from "../browser/recording.ts";

function encoder() {
  return spawn("ffmpeg", [
    "-loglevel",
    "quiet",
    "-probesize",
    "32",
    "-fpsprobesize",
    "0",
    "-threads",
    "1",
    "-f",
    "mpjpeg",
    "-i",
    "pipe:0",
    "-vf",
    "pad=ceil(iw/2)*2:ceil(ih/2)*2,format=yuv420p",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-tune",
    "zerolatency",
    "-stats_mux_pre",
    "pipe:2",
    "-stats_mux_pre_fmt",
    "{size}",
    "-flush_packets",
    "1",
    "-f",
    "h264",
    "pipe:1",
  ]);
}

class Encoder {
  private readonly child = encoder();
  private pending?: ReturnType<typeof Promise.withResolvers<Buffer<ArrayBuffer>>>;
  private readonly chunks: Buffer[] = [];
  private received = 0;
  private size?: number;
  private ended = false;

  constructor() {
    const { child } = this;
    child.once("error", this.close);
    child.once("exit", this.close);
    child.stdin.on("error", this.close);
    child.stdout.on("error", this.close);
    child.stderr.on("error", this.close);
    child.stdout.on("data", (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.received += chunk.length;
      this.complete();
    });
    createInterface({ input: child.stderr }).on("line", (line) => {
      this.size = Number(line);
      this.complete();
    });
  }

  private complete() {
    if (this.received !== this.size) return;
    this.pending?.resolve(Buffer.concat(this.chunks));
    this.pending = undefined;
    this.size = undefined;
    this.received = 0;
    this.chunks.length = 0;
  }

  encode(jpeg: Buffer) {
    if (this.ended) throw new Error("The video encoder ended.");
    const frame = Promise.withResolvers<Buffer<ArrayBuffer>>();
    this.pending = frame;
    const { stdin } = this.child;
    stdin.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`);
    stdin.write(jpeg);
    stdin.write("\r\n");
    return frame.promise;
  }

  readonly close = () => {
    if (this.ended) return;
    this.ended = true;
    this.pending?.reject(new Error("The video encoder ended."));
    this.child.stdin.end();
  };
}

export class Video {
  private stream?: Encoder;
  private size?: { width: number; height: number };

  close() {
    this.stream?.close();
    this.stream = undefined;
  }

  async encode(jpeg: Buffer, whole: boolean) {
    const size = jpegSize(jpeg);
    if (!size) throw new Error("No JPEG picture.");
    const { width, height } = size;
    if (whole || width !== this.size?.width || height !== this.size.height) this.close();
    this.size = size;
    this.stream ??= new Encoder();
    const bytes = await this.stream.encode(jpeg);
    const sps = bytes.indexOf(Buffer.from([0, 0, 1, 0x67]));
    const codec = sps < 0 ? null : "avc1." + bytes.toString("hex", sps + 4, sps + 7);
    return {
      format: "h264",
      bytes,
      whole: codec !== null,
      codec,
      width: width + (width % 2),
      height: height + (height % 2),
    } as const;
  }
}
