# Privacy policy: YouTube Vocal Remover

YouTube Vocal Remover does not collect, store or transmit any personal data.

- **Everything runs on your device.** The audio of the video you are watching is decoded and
  processed in your browser's memory, and the separation model runs locally. Nothing about you,
  the videos you watch or the audio itself leaves your computer.
- **No traffic of its own.** The extension makes no network requests to its developer or to any
  third party. The only network traffic is YouTube's own player loading the video, including a
  hidden, muted helper player of the same video that the extension opens on YouTube's cookieless
  `youtube-nocookie.com` domain so that the whole track can be processed ahead of playback.
- **Local storage only.** Your settings (on/off, vocals level, transpose, model, quality) are kept
  in the browser's extension storage, with a note of which way of fetching a video's audio in
  the background last worked on this computer. Processed audio is cached in the browser's
  IndexedDB so a video does not have to be processed twice; the cache is capped at 2 GB, least
  recently used videos first, and is emptied (together with what the extension holds in memory)
  by the panel's "Clear cache" button, or by removing the extension.
- **A debug log that stays in your browser.** While it runs, the extension keeps a short record
  in memory of what it did: events, timings, your settings, the ids of the videos it handled and
  the status messages its panel showed. It holds no audio, is not written to disk, and is gone
  when the browser closes. It leaves the browser only if you press "Copy debug log" or "Save
  debug log" in the extension's popup and then pass the text on yourself.
- **No analytics, no accounts, no identifiers.**

Questions: https://github.com/jessicayzt/youtube-vocal-remover/issues

Last updated: 2026-12-24
