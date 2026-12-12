<!-- Written by hive-kit (`plugins/hive/lib/pack.py repo-files`) from standards/HOW-IT-WORKS.md. Don't edit here: change the kit and re-run it. -->

# How the hive works

The hive is the owner's set of AI agents that work on his GitHub repos. This file tells every agent (and every
person) what is going on in this repo: who does what, how work and reviews start, where the rules live and how to
check them. It is written by hive-kit from one source, so it reads the same in every repo.

## Who does what
| Who | What it does here | How it starts | Reads |
|---|---|---|---|
| Owner | Approves issues, decides, and merges whatever this repo's `merge:` setting leaves to him. | — | — |
| Claude (hive job) | Plans, features, hard bugs, hotfixes; reviews pull requests | the hive dispatcher | `HIVE.md` brief + `CLAUDE.md` + `.claude/rules/` |
| Local model (hive job) | Small fixes, `steps` jobs, summaries, triage, overnight coding, through the Pi agent | the hive dispatcher | the same brief as Claude, via `AGENTS.md` |
| Codex | Reviews pull requests on GitHub by itself; comments only | its own GitHub integration | `AGENTS.md` (Code Review Rules) |
| Grok Build Bugbot | Reviews pull requests on GitHub by itself; comments and a neutral check | its own GitHub integration | `.cursor/BUGBOT.md` |
| ChatGPT (Dot, art) | Graphics, icons, pictures; video only when a brief asks | a `dot-art` pull request the hive opens | the brief in that pull request |

No reviewer and no agent approves, merges or pushes fixes. Only the dispatcher merges, as the repo's `merge:`
setting says (see How merging works). Bugbot's Autofix stays off.

## How work starts
- The dispatcher runs on the owner's always-on machine and checks GitHub every minute.
- It takes an issue only when the owner's account adds the `approved` label.
- Every issue needs one kind label, which picks the kind of job: `feature`, `small`, `steps`, `hotfix`, `rebase`,
  `diagnose`, `onboarding`, `plan` or `art`. There is no default. An approved issue with no kind label doesn't
  start: the hive says so on the issue and asks the owner once in #hive, and his one-word reply in that thread
  (`small`, `feature`, ...) adds the label. Adding the label on GitHub works too. A plan's tracking issue is the one
  exception: it takes no kind label and is never approved, because its plan is already written. Each step's sub-issue
  gets its owner's kind (`small`, `feature` or `art`), and approving it starts that step.
- `small` (and summaries and triage) go to the local model first: 2 runs, then 2 Claude runs, then back to the owner.
  `steps` also runs on the local model, as the next point says, and `art` goes to ChatGPT (Dot), as below.
  Every other kind goes to Claude: 2 runs with different approaches, then back to the owner.
- `steps` is for a bigger job the local model should do, like a restyle. Its 64K-token context can't hold the whole
  job, so Claude first splits it into steps that each read only a few hundred lines, with notes (colors, fonts, names)
  every step follows. The local model then does one step per run on one branch (`hive/steps-<n>`): it reads only its
  lines, edits them, adds a line to the notes and commits its change, and the project's check must pass before the
  next step starts. The notes are `.hive/notes.md` in each checkout; the hive lists them in each checkout's
  `.git/info/exclude` and the commit check blocks them, so they never land in a commit. A step that fails twice gets 2 Claude runs, then goes back to the owner. When every step is done,
  Claude checks the whole change against the notes and fixes what drifted, and the job opens one pull request.
- `art` issues are not hive jobs. The hive opens one pull request labeled `dot-art` in the vault repo, with the brief
  and one asset path, and links it on the issue and in #hive. ChatGPT (Dot) commits that one file and comments; an
  image the owner posts in the #hive thread goes in too. The owner merges.
- A job works on its own branch, `hive/<kind>-<number>`, in its own checkout. The repo's test command decides pass
  or fail. The hive pushes the branch and opens the pull request.
- Every job stops at 2 review rounds, 24 hours of work or its spend cap, and comes back to the owner with what was
  tried. Outages and rate limits never count as failed runs.

## How reviews happen
- **Hive review (Claude):** every open, non-draft pull request in this repo from the owner or the hive's own bot gets
  one review per new commit. It posts a commit status named `hive`.
- **Codex:** reviews automatically when the owner has turned on automatic review for this repo in Codex's
  settings. Anyone with access can also comment `@codex review` on a pull request.
- **Grok Build Bugbot:** reviews when a pull request opens or changes, if the repo is on in Bugbot's settings.
  Comment `bugbot run` to run it again.
- The three run side by side; nothing waits on Codex or Bugbot. One exception: when Bugbot's GitHub review of the
  latest commit of a hive pull request has a **High** finding, the dispatcher sends the job back for a fix (one review
  round); after two rounds it goes to the owner. That's in hive-infra, `dispatcher/hive/listener.py`.

## How merging works
- Each hive project's `.hive/project.yml` has a `merge:` line. It covers the hive's own pull requests only.
  - `auto`: the hive merges (squash) once its own review passed, Bugbot's post on the latest commit has no findings
    at all, and every check is green. It says so in #hive.
  - `small`: the same, but only for `small` jobs; everything else asks.
  - `ask`: the hive asks the owner once in #hive. His reply `merge` in that thread merges it, on the same commit and
    after the same checks. Only his own reply counts, never a bot's or a Bugbot post.
- With no `merge:` line, building and demo projects default to `auto` and live projects to `ask`. A missing or broken
  stage file always means `ask`.
- It asks instead when Bugbot has a Medium or Low finding, Bugbot hasn't posted after 45 minutes, or GitHub says the
  pull request can't merge yet (a branch rule or a required approval). A High finding first goes back to the job for a
  fix (see above). The hive never bypasses a branch rule.
- A frozen demo runs no job without the owner's `demo-ok` label, so nothing merges there without his yes either.
- Onboarding and plan pull requests (and any job on a plan step) always ask, because they change rule files or a plan. Art (`dot-art`) pull
  requests and the owner's own pull requests are always his to merge.
- That's in hive-infra, `dispatcher/hive/merger.py`.

## Security checks
- Every pull request runs `hive-security` (`.github/workflows/hive-security.yml`), three free tools pinned to exact
  versions:
  - **secrets (gitleaks):** fails if a commit the pull request adds holds a key, token or password. Values are hidden
    in the log. A real one has to come out of the branch's history and be rotated; deleting it in a later commit isn't
    enough.
  - **dependencies (OSV-Scanner):** fails if the pull request adds a dependency version with a known vulnerability.
    Ones already on the base branch are listed, not failed.
  - **workflows (zizmor):** fails if a workflow or action file the pull request changes has a Medium or High
    problem, such as an action not pinned to a commit or a value that could inject code.
- A pull request is judged by the base branch's settings (`.gitleaks.toml`, `.gitleaksignore`, `osv-scanner.toml`,
  `zizmor.yml`), and a `gitleaks:allow` comment hides nothing from the check, so a pull request can't loosen the
  checks through their settings. Only an edit to the workflow file itself could, and hive jobs can't make one (the
  commit check blocks `.github/workflows/`). Accepting a false alarm is the owner's own pull request to one of the
  settings files.
- On the default branch the same workflow reports what is already there, using that branch's own settings, and never
  fails.

## Where the rules live
- One source: `standards/STANDARDS.md` and this file, in the owner's hive-kit repo. Each repo gets copies, written by
  the kit and stamped with the kit version:
  - `.claude/rules/hive-standards.md`: Claude Code and the Grok Build agent
  - the hive block in `AGENTS.md`: Codex and the local model (the rest of `AGENTS.md` is the repo's own)
  - `.cursor/BUGBOT.md`: Bugbot
  - `.hive/README.md`: this file
  - `.github/workflows/hive-security.yml`: the security checks above
- Don't edit those copies. Change the kit, then rewrite them:
  `python3 -I <kit>/plugins/hive/lib/pack.py repo-files --write .`
- The repo's own `CLAUDE.md` holds its conventions (names, layout, commands). Where it is stricter, it wins.
- In a hive job, each agent also gets the owner's own rules and the project's state from his private vault repo,
  the hive's skills, and guard hooks that block secrets, rule files and anything outside the checkout.
- Agents never change these rule files themselves; a change is the owner's own pull request.

## How to check things
- Are this repo's rule files current? `python3 -I <kit>/plugins/hive/lib/pack.py check-repo .`
- This repo's test command and stage (building, demo, live, paused) are in `.hive/project.yml` when the repo is a
  hive project. Run the test command before calling any change done.
- On the hive machine, `tools/hive-doctor.sh` (in the hive-infra repo) checks every agent: the kit, the guard
  hooks, the Pi agent, the local model's tool calls, and these files on each project's main branch.
- What the hive is doing right now: the heartbeat issue in the owner's vault repo and the owner's hive Slack channel.

## Setting up a new repo
1. The `new-project` skill opens one `onboarding` pull request with `CLAUDE.md`, `.hive/project.yml`, the
   plan-check and hive-security workflows and these rule files. The owner merges it.
2. The owner turns on Codex review for the repo (Codex settings, Code review) and adds the repo to Bugbot (Grok Build
   dashboard, Bugbot), with Autofix off.

<!-- hive-standards: kit 0.5.0 standards 7b896f716260 -->
