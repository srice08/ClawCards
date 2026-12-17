// The slice of OpenClaw's plugin API this plugin uses, transcribed from the
// OpenClaw source (2026.12.10) so the plugin carries no runtime dependency on
// the `openclaw` package: the gateway hands us `api`, and a plain object with
// `register` is a valid entry (src/plugins/module-export.ts). Keep these
// narrow: only what we call, each pointing at its source.
export {};
