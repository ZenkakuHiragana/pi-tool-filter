# pi-tool-filter

A permission filter for [Pi](https://pi.dev). It inspects every `read`, `find`, `grep`, `ls`, `edit`, `write`, and `bash` tool call before it runs and blocks the ones your rules do not allow. The filter never asks; each call is either allowed or blocked.

For `bash`, it parses the command with tree-sitter instead of matching the raw text. It follows common wrappers (`sudo`, `env`, `timeout`, `xargs`, `find -exec`, ...), `cd`, redirections, the remote command of `ssh`, and inline or heredoc scripts for bash, Python, Node.js, and PowerShell. It matches each command it finds against the command patterns, and checks the files that redirections and the common forms of known commands (`cp`, `mv`, `cat`, `touch`, `rm`, `git clone`, ...) read or write against the path rules.

When a bash command matches a deny pattern, the reason returned to the model says the denial is an authorization decision and that it must not reach the same effect another way.

> [!IMPORTANT]
> This is a guard against mistakes, not a sandbox. It reads the command statically and allows what it cannot read. For example, it does not check:
>
> - paths that contain values known only at run time, such as `$VAR` or `$(...)`; after a `cd` to such a value, relative paths are judged from the previous directory,
> - files read or written by commands it does not know, by forms of known commands it does not parse (such as `sed -i`), or by programs and script files it does not open,
> - script bodies passed with interpreter options it does not parse, and commands nested more than a few levels deep,
> - paths on the remote side of `ssh`.
>
> When the tree-sitter dependencies are missing or the command does not parse, it falls back to matching the command text and its redirections, without the file checks of known commands.

## Installation

```bash
pi install git:github.com/ZenkakuHiragana/pi-tool-filter
```

## Configuration

The filter reads `pi-tool-filter.jsonc` from Pi's agent directory (`~/.pi/agent/pi-tool-filter.jsonc`, or `$PI_CODING_AGENT_DIR/pi-tool-filter.jsonc`) once, when the extension loads. Run `/reload` after editing it.

The rules live in their own file rather than in Pi's `settings.json`, because a project's `.pi/settings.json` can override `settings.json`, and an agent could loosen the rules by writing to it. A trusted project can still change which packages load, so review project package declarations before granting project trust.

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
- Modes whose write targets cannot be known in advance (`tar -P`, `7z -spf`, `unzip -:`, ...) are blocked, except on the remote side of `ssh`.
- In a command pattern, a trailing ` *` also matches the command without arguments: `git push *` matches `git push`.

> [!WARNING]
> If the file is missing, is not valid JSONC, or has no `write.outsideDefault` of `"allow"` or `"deny"`, the filter allows everything. A rule list that is not an array is silently treated as empty, and entries that are not strings are dropped.

## Development

```bash
npm install
npm test
```

The tests load `index.ts` through Pi's real extension loader from the `@earendil-works/pi-coding-agent` dev dependency. They use a temporary agent directory and the rules in `tests/config.jsonc`, so they do not touch your real configuration. The tests assume Windows with Git Bash paths and need `pwsh` or `powershell`.
