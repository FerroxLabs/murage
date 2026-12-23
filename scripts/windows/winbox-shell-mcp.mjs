// The packaged MCP child. Modules run in import order: the shell proof finishes, or fails this process, before the echo server starts.
import './winbox-shell-proof.mjs';
import './echo-mcp.mjs';
