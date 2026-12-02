// Flags for every `bun build --compile` of agentops (release binaries and the
// recorder smoke). By default a compiled Bun binary looks for `.env` files and
// `bunfig.toml` in its working directory at startup. agentops reads neither,
// and as a Claude Code hook it starts in whatever directory the session is in:
// listing a large directory for `.env` files added ~30 ms to every hook call
// (#157), and a repository's own `.env` or `bunfig.toml` should not configure
// the recorder.
export const COMPILE_FLAGS = ["--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"] as const;
