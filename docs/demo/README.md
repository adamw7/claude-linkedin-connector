# Demo video

[`claude-linkedin-connector-demo.mp4`](claude-linkedin-connector-demo.mp4) (75 seconds, 1080p, English narration) shows
setting the connector up, searching connections, publishing a post with approval, editing it, and other kinds of posts.
[`claude-linkedin-connector-demo.srt`](claude-linkedin-connector-demo.srt) has the subtitles, which are also in the video
as a track that is off by default.

What the connector says in it is recorded from a real run against the tests' fake LinkedIn, and shortened. The people are
made up, Claude's replies are scripted and the voice is synthetic, as the last scene says.

## Making it again

With Node.js 24, after `npm ci`, from the root of the repository:

```sh
node docs/demo/assets.mjs   # the files the demo posts -> assets/ (needs Playwright with Chromium)
node docs/demo/record.mjs   # runs the connector -> recording.json (Linux)
python docs/demo/voice.py <kokoro.onnx> <voices folder> docs/demo/build/voice   # speaks narration.json
node docs/demo/render.mjs   # draws video.html frame by frame -> build/demo.mp4 and build/demo.srt (needs ffmpeg)
```

- `node docs/demo/render.mjs 12.5 40` only draws those seconds, as `build/still-<seconds>.png`.
- The scenes follow the narration: they are timed from the words in `build/voice/voice.json`, so after changing
  `narration.json`, run `voice.py` and check the cues in `video.html` that name the words you changed.
- The voice is `af_heart` of [Kokoro-82M](https://huggingface.co/hexgrad/Kokoro-82M) (Apache-2.0), in its quantized ONNX
  version; the voices (`*.bin`) are in the npm package `kokoro-js`. `voice.py` lists the Python packages it needs.
- The fonts are Inter and JetBrains Mono, which have to be installed.
