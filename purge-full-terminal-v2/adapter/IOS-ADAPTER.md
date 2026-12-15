# iOS adapter (DSH Go packaging)

Upstream: kingcharleslzy-ai/dsh-purge 1.8.2, commit 092653e9a79edc3114e01ec37f1df4a09ff019fe (MIT).

Added `lib/ios-host.mjs` and two single-line call-site edits:

- `lib/core.js` `findAiBase()`: try `iosAiBase()` before the web/desktop lookup.
  It reads `DSH_PURGE_AI_BASE`, else scans `$DSH_HOME/dsh-runtime*/files` for
  `node_modules/@deepseek-ai/dsh/package.json`. Returns null when absent, so
  non-iOS layouts behave exactly as upstream.
- `lib/web.js` `scheduleRestart()`: when `DSH_PURGE_IOS=1`, return
  `{restarting:false, manual:true, message}` instead of spawning a helper
  (iOS has no child processes); the user reopens the app.

No patch table, prompt, preset, redteam, or maintenance logic is modified.
