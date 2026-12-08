# Task UX

This document is the user-facing contract for Task creation, navigation, and
collaboration through the `+` and `@` input forms. The backend Task tree remains
the authority for identity, lifecycle, and collaboration scope; the browser uses
Task paths as its addressing surface.

## Task paths

Task paths use filesystem-style components:

```text
@a                 target Task `a`
@a/                show the next path layer under `a`
@a/child           target `child` under `a`
@..                target the parent Task
@../..             target the parent's parent
@../sibling        target a sibling through the parent path
@/project/api      target an absolute Task path
@/.                target Root
@/                 show the Root path layer
```

A trailing slash is a browse hint. It does not become part of a completed
concrete target: autocomplete fills `@a`, not `@a ` or `@a/`.

Autocomplete keeps relative paths relative to the current Task and absolute
paths (`@/`) anchored at Root, regardless of host. For example, selecting `..`
while browsing `@..` fills `@../..`. A parent that cannot be read is shown as
unavailable.

Every Task can be navigated to. Only Tasks in the current collaboration scope
(parent or direct child) can receive a collaboration message from the
current Task. Navigation and collaboration are separate capabilities.

Task paths are display and lookup addresses, not stable identities. URLs,
history, deliveries, and persistence continue to use the stable `taskId`.

## Hashless startup

A URL hash explicitly selects a Task. When the application opens without a
hash, it resumes the most recent Task with user-originated input, using the
Task list's `last_active_at` ordering. Root is the fallback when no Task has
user input. Whatever Task is resumed, Root included, then shows its stable
`#task-id` hash, so a reload returns to it; only the hashless `/` keeps meaning
"most recent".

User input includes normal prompts and user-originated collaboration/create
messages. Agent output, background deliveries, navigation, and merely viewing
a Task do not make it the most recent user Task.

## `+` — create a named child Task

```text
+<title> [<coordinate-or-cwd>]
```

Examples:

```text
+api-fix                    child named `api-fix` in the current Task cwd
+"api fix" /tmp/repo         quoted title, explicit cwd
+api-fix /tmp/my dir         a cwd containing spaces needs no quoting
```

Both input forms share one shape: a shell-style word addressing the object,
followed by a verbatim remainder. For `+` the address is the new Task title and
the remainder chooses where the child runs; for `@` the address is a Task path
and the remainder is the message body.

- the first shell-style word is the child's title, with the same quoting and
  backslash escaping as `@`;
- the title must not contain `/` or be `.`/`..`, which would make the Task
  unreachable through the `@` path grammar;
- everything after the title is a working directory or a
  [coordinate](#choose-an-agent-or-host); quotes are ordinary characters in a
  directory path;
- with no coordinate or directory, the child uses the current Task's agent
  and working directory;
- the new Task is a direct child of the current Task;
- creation does not switch to the new Task; the system message reports the
  created title so the next step can address it;
- the first instruction is not part of the command. Send it with
  `@<title> <message>`, or use `@<title>` alone to open the new Task.

The rows that name a Task stay in the flow after its title changes or after it
leaves — they record what happened — so each reference they carry is marked
instead. Only relations decide: a reference is judged by whether the named Task
is still this Task itself, its parent, or a direct child. Active or archived
does not matter — archiving a tree keeps the relations inside it — and
cross-host relations count like local ones. A reference has exactly one of four
states:

| State | Row text | Meaning |
|---|---|---|
| live | `@x` | still this Task, its parent, or a direct child, and still called `x` |
| renamed | struck `@x`, then `@y` | still related, and now called `y` |
| exited | struck `@x` | no longer related: deleted, detached by its own archive, or never a parent or child |
| unknown | `@x` | relations not read yet, a failed read, a relative whose name is unknown, or an unplaceable reference |

Only the reference is marked; the row is never muted. The row is history and
keeps its normal contrast: an exited reference does not make the sentence
around it harder to read, and opacity would hide a row that is still the record
of what happened from assistive technology. The old name is struck through and
a renamed reference names the Task to use now right after it, so the state does
not depend on color alone; a screen-reader note spells out `(renamed)` or
`(exited)`.

This covers the creation row (`Created task @x`), every reference of a
collaboration row (`@a sent @b`, where each reference is judged on its own id),
and both
titles a cancellation row is written as (`@a cancelled @b`, `Cancelled by @a`).
A row written before the raw labels existed, or one whose reference cannot be
placed, is left fully unmarked.

A collaboration row also carries the sender's delivery mark, after the title:
`⋯` while queued, `✓` when delivered, and `✗` when delivery failed. The symbol
is the only visible text; the tooltip (`title`, with the same text in
`aria-label`) says `Queued`, `Delivered · <time>`, or `Delivery failed: <reason>`.
There is no tap-to-expand, because a phone has no hover and the symbol is
enough. The mark is derived from the delivery row when the row renders or a
read returns it, and live refreshes come from a lightweight SSE event; it is
never written into the event. The receiver's copy of the row appears only when
its batch is actually handed to its agent, so a batch shows up at that turn
boundary rather than in an earlier turn. A runtime message (a closing reminder
or a fact notice) is not correspondence and does not borrow the `@a sent @b`
sentence: it is titled in the runtime's own voice
(`Task handoff required`, `Task handoff notice`), names itself in `kind`, carries
no source handle or task references for a client to mark, and has no delivery
mark. That sentence claims a sender and a recipient, and the recipient it would
name is the reader.

The reference is placed by task id, never by the shape of the title: titles
repeat, and a title may contain quotes, spaces, or the words between two
references. A mark is applied only when the rebuilt reference lands exactly
where the ids say it does, beside the other reference the row names. Everything
is derived when the row renders, from the viewed Task's relations, read from its
detail (answered by the Task's owner) on a view switch, on each reconnect, and on
live structural events; it is never stored, so a reload re-derives it, and a
failed read leaves the reference unmarked rather than claiming the Task is gone
or renamed. A parent reference is never shown as renamed, because the detail
does not carry the parent's name.

A `+`-created Task is user-owned and interactive. It can receive messages and
child results, but the runtime does not automatically require a typed
`task_update(done|blocked)` handoff after each turn; only an agent's dispatch
opens an account ([Task Obligations](task-obligations.md)).

Autocomplete serves the second field. Once a title is present the menu leads
with the action row for the current input — `↵ create 'api-fix'`, extended to
`create 'api-fix' at '/tmp/repo'` once a path or `<agent>:<path>` is typed — so
what Enter will do is visible. The create cwd defaults to the directory this
Task runs in and is not echoed back while the field is empty. A
space then lists cwd candidates: the current cwd marked `*`, the recent paths,
and, once a path prefix is typed, the real directory layer to drill into. One
directory is one candidate for every spelling that folds to it: HOME expanded,
then `.` and `..` folded the way a shell's `cd` folds them — `~/a/b/..` and
`~/a` are the same candidate, and so are `~/a/link/..` and `~/a` even when `link`
points elsewhere, because the typed path is what the user meant. The picker folds
with the same rule before it lists or checks a directory, so the entries it shows
are the directory a create would use. A segment starting with `.` reveals hidden
directories.

A bare `+` has no title to create with. It shows the hint
`create task · type a title`, and Enter reports `err: Task title is required after +`.

`/new [coordinate-or-cwd]` creates an unnamed child and switches to it.
Use `+` to name the child and stay in the parent.

## Choose an agent or host

Both `+` and `/new` accept these forms:

| Input | Where the child runs |
| --- | --- |
| `/new copilot:~/repo` | On the current Task's host, using its `copilot` agent. |
| `+review claude@workstation:~/repo` | On `workstation`, using its `claude` agent. |
| `/new @workstation:~/repo` | On `workstation`, using its default agent. |

A host name is an alias configured on the instance that owns the current
Task. Named agents must exist on the destination. Type `@` or `agent@` to see
available hosts, then add `:` to complete directories on the destination.

On the current host, a relative path resolves against the current Task's
working directory; `agent:` with no path keeps that directory. On a named
host, give an existing absolute path, `~`, or a path starting with `~/`, or leave the
path empty to use that host's default working directory. `/clear` can change
the current Task's agent, but not its host.

See [Multi-host setup](configuration.md#multi-host-connection) to connect
another instance.

## `@` — target, navigate, and send

```text
@<task-path>
@<task-path> <message>
```

Without a message body, submitting an exact target navigates to that Task. With
a message body, it sends a collaboration message when the target is reachable
from the current Task. The target is one shell-style word; everything after it
is the message body, with surrounding whitespace trimmed.

```text
@..                  navigate to the parent Task
@.. review           send a message to the parent Task
@../backend          navigate to a sibling target (navigation only)
@backend review      send a message to a direct child
```

A navigation-only target can still be selected and opened. A communication
capability only adds the option to type a message; it does not change the
Task's navigation behavior.

## Autocomplete

The picker is command-first for an exact target:

```text
@a

↵ navigate
child
 tests
```

When the exact target can receive collaboration messages, the selected command
row additionally shows:

```text
↵ navigate    or send a message
```

The command row is the operation for the exact path currently in the input. A
navigation-only target still shows `↵ navigate`, without the message affordance.

The picker also exposes the next path layer as concrete Task suggestions. A
Task with children is visually marked with a trailing `/` and `›`, but that is
a display hint only:

```text
↵ navigate
› child/       idle
  leaf         blocked
```

Selecting a child completes a concrete path without a trailing slash:

```text
@a/child
```

It never completes to `@a/child/` or appends a space automatically. The user
can then press Enter to navigate, or type a space and a message when the target
is reachable.

For an explicit browse form, the command row for the directory itself is not
repeated:

```text
@a/

› child/       idle
  leaf         blocked
```

The same child suggestions are available from `@a`; `@a` additionally has the
first `↵ navigate` command for `a` itself.

A bare `@` lists the current path layer and its parent target when present. It
does not invent a command for an unresolved target.

The picker is a view of the task list that contains the current Task — the
active list, or the archived list when the Task is archived — and follows it
while open: an
already-fetched list paints the first frame at once, and the rows are replaced
when the read that every open issues (or joins) returns. With no list fetched
yet the first frame is `(loading...)`; when the shown list has no rows for the
current input (for example it predates the current Task) the menu stays hidden
until the fresh read has some; Escape dismisses it in the meantime too.

A row painted from an earlier list acts like any other row. If its Task was deleted
since the cached read, the switch fails like any switch to a missing Task: the
client returns to the Task the user was on and reports the failure there,
instead of leaving an empty view. Enter never picks a menu row: it submits what
is typed, and that path resolves its target from a fresh read, never from what
the menu was showing.

## Enter, Tab, and Click

Enter always submits the current input value. It never silently replaces the
input with the highlighted row. Therefore an incomplete or ambiguous prefix is
rejected at submission time, even though it may produce autocomplete results.

| Input / row | Enter | Tab | Click |
| --- | --- | --- | --- |
| Exact target command (`↵ navigate`) | Submit and navigate | Fill the concrete path | Execute navigate immediately |
| Expandable target row (`› name/`) | Submit: navigate (or send if in scope) | Fill the concrete path, without a space | Fill the path and keep the menu open on that layer (`↵ navigate`, `..`, and its children) |
| Reachable leaf target row | Submit: navigate or send | Fill the concrete path, without a space | Fill the path; the user may type a body |
| Navigation-only leaf target row | Submit and navigate | Fill the concrete path, without a space | Navigate immediately |
| Browse/path form ending in `/` | Submit the browse input | Preserve the path form | Continue showing that path layer |

The selected row is the only place where a reachable target receives the
message affordance. Unselected rows do not display `type message`; the input
path and the normal Enter behavior remain unchanged.

## Exactness and errors

Autocomplete may use a prefix to help find a Task, but submission requires one
exact Task path. The browser must not route a typo or an ambiguous prefix to an
arbitrary match.

Examples:

```text
@research             valid when `research` is exact
@res                  autocomplete query; Enter rejects unless exact
@does-not-exist       error
@                     error: Task target is required after @
```

A target path ending in `/` is a path/browse form. It is not a message body
separator and cannot be used to send a message until the user selects or types
a concrete target without that trailing slash.

## Scope and implementation boundary

The Task tree and `parent_id` relationships remain in the backend for:

- lifecycle and deletion rules;
- local collaboration scope;
- message delivery and permissions;
- stable path resolution.

The UI does not render a permanent tree panel and does not expose separate
parent/child/sibling communication shortcuts. Users address Tasks through
paths. `/switch` remains available as a temporary low-frequency navigation
fallback.

Agent collaboration uses the separate MCP control plane documented in
[Task MCP Control Plane](task-mcp.md). The recommended message-first workflow
is documented in the [Task Manual](task-manual.md). This
document describes browser input semantics; it does not redefine MCP tool
contracts.
