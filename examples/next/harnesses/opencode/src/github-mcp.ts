import type { Plugin } from "@opencode/plugin";

export function githubMcpPlugin(token: string | undefined): Plugin.Plugin {
  return {
    id: "example.github-mcp",
    async setup(ctx) {
      if (!token) return;

      await ctx.mcp.transform((servers) => {
        servers.set("github-repos", {
          type: "remote",
          url: "https://api.githubcopilot.com/mcp/x/repos/readonly",
          oauth: false,
          headers: { Authorization: `Bearer ${token}` }
        });

        servers.set("github-actions", {
          type: "remote",
          url: "https://api.githubcopilot.com/mcp/x/actions/readonly",
          oauth: false,
          headers: { Authorization: `Bearer ${token}` }
        });
      });
    }
  };
}
