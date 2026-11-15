# pi-tool-filter

A permission filter for [Pi](https://pi.dev). It inspects every `read`, `find`, `grep`, `ls`, `edit`, `write`, and `bash` tool call before it runs and blocks the ones your rules do not allow.

For `bash`, it parses the command with tree-sitter instead of matching the raw text. It follows wrappers (`sudo`, `env`, `timeout`, `xargs`, `find -exec`, `ssh`, ...), `cd`, redirections, and inline or heredoc scripts for bash, Python, Node.js, and PowerShell. It then checks both the command and the files the command reads or writes.

A blocked call returns a reason to the model saying the denial is an authorization decision and that it must not reach the same effect another way. The filter never asks; each call is either allowed or blocked.

## Installation

```bash
pi install git:github.com/ZenkakuHiragana/pi-tool-filter
```

## Configuration

The filter reads `pi-tool-filter.jsonc` from Pi's agent directory (`~/.pi/agent/pi-tool-filter.jsonc`, or `$PI_CODING_AGENT_DIR/pi-tool-filter.jsonc`) once, when the extension loads. Run `/reload` after editing it.

The rules live in their own file rather than in Pi's `settings.json`, because a project's `.pi/settings.json` can override `settings.json`. That would let the agent loosen its own restrictions.

```jsonc
{
  // Paths the read-only tools (read, find, grep, ls) and bash commands may read.
  "read": {
    "allow": [],
    "deny": ["~/.ssh", "~/.ssh/**", "~/.aws/**"]
  },
  // Paths edit, write, and bash commands may write.
  "write": {
    "allow": ["/tmp/pi/**"],
    "deny": [".git", ".git/**"],
    // What to do with a write outside the working directory that matches no rule: "allow" or "deny".
    "outsideDefault": "deny"
  },
  // Glob patterns matched against bash commands, including commands nested in wrappers and scripts.
  "bash": {
    "allow": [],
    "deny": ["git push *", "docker push *"]
  }
}
```

- Path patterns support `~`, `*`, and `**`. Matching is case-insensitive. A pattern is matched against the absolute path, the path under `~`, and the path relative to the working directory.
- `read` and `bash`: `allow` wins over `deny`. Anything that matches neither is allowed. A bash command that passes its own patterns is still blocked if a file it reads or writes is not allowed.
- `write`: `deny` wins over `allow`. A path that matches neither is allowed inside the working directory, and follows `outsideDefault` outside it. A `dir/**` allow pattern also allows creating and deleting `dir` itself.
- In a command pattern, a trailing ` *` also matches the command without arguments: `git push *` matches `git push`.

> [!WARNING]
> If the file is missing or invalid (`write.outsideDefault` must be `"allow"` or `"deny"`), the filter allows everything.

## Development

```bash
npm install
npm test
```

The tests load `index.ts` through Pi's real extension loader from the `@earendil-works/pi-coding-agent` dev dependency. They use a temporary agent directory and the rules in `tests/config.jsonc`, so they do not touch your real configuration. Some cases need `pwsh` or `powershell`, and some run only on Windows.
