// What agents are told about ```ui blocks, in the three sections BB adds to
// sessions whose replies a person reads (see server.ts). BB appends tool
// sections before plugin sections, so:
// - UI_REFERENCE (the check_ui tool's instructions) and UI_REFERENCE_MORE
//   (the ui_examples tool's) come first: the syntax and every component
//   signature, generated from the catalog so the prompt cannot drift from
//   what the parser accepts, plus the icon names.
// - AGENT_INSTRUCTIONS (bb.agents.configure) comes last, closest to the
//   conversation: when to write UI, and worked examples. Examples here are the
//   strongest lever on what models write; moved to the earlier section, the
//   same calculator example stopped being followed.
// BB refuses a tool whose instructions pass 4096 characters and truncates the
// configure section there; instructions.test.ts holds all three.
import { ACTIONS, callSignature, COMPONENTS, componentSignature, type ComponentGroup, type ComponentName, type ComponentSpec } from "./core/catalog";

/**
 * Groups too big for the reference: their required params only, with the
 * full API in the ui_examples notes (examples.ts NOTES), which the line says
 * to read first.
 */
const BRIEF_GROUPS: Partial<Record<ComponentGroup, string>> = { "3D": "3D (ui_examples first: full API)" };

/** One line per group: `Group: Sig: summary · Sig · …`. */
function componentLines(groups: readonly ComponentGroup[]): string {
  const lines = new Map<ComponentGroup, string[]>(groups.map((group) => [group, []]));
  for (const name of Object.keys(COMPONENTS) as ComponentName[]) {
    const spec: ComponentSpec = COMPONENTS[name];
    const brief = `${name}(${spec.params.filter((param) => !param.optional).map((param) => param.name).join(", ")}, …): ${spec.summary}`;
    lines.get(COMPONENTS[name].group)?.push(Object.hasOwn(BRIEF_GROUPS, COMPONENTS[name].group) ? brief : componentSignature(name));
  }
  return [...lines].map(([group, entries]) => `${BRIEF_GROUPS[group] ?? group}: ${entries.join(" · ")}`).join("\n");
}

const actionList = Object.entries(ACTIONS)
  .map(([name, spec]) => callSignature(name, spec))
  .join(" ");

/** Groups in the first reference section; the rest are in UI_REFERENCE_MORE. */
export const REFERENCE_GROUPS: readonly ComponentGroup[] = ["Layout", "Content", "Data", "Project"];
export const REFERENCE_MORE_GROUPS: readonly ComponentGroup[] = ["Inputs", "Widgets", "Media", "Dev", "Manage", "3D"];

export const UI_REFERENCE = `# Inline UI reference
The \`\`\`ui language used by the Inline UI section below.
Syntax: one statement per line. \`$x = 8\` is state inputs bind to; \`name = expr\` names a value and \`f = (a, b) => expr\` a function; each bare expression renders. JS expressions incl. ** ?: ?? \`\${x}\` [lists] {objects} x.y map/filter/find/join/length, plus round(x, d), fmt(x, d), sum, min, max, abs, entries, Load(path), sqrt floor ceil clamp range(a, b, step?). Named args go last: Slider($n, 0, 10, label: "N").
Components (? optional; tone: neutral|good|warn|bad|info if meaningful; more in the next section):
${componentLines(REFERENCE_GROUPS)}
Actions: ${actionList}; a list runs in order; a picked Send puts its text in the user's message.
Data: Load("path") reads JSON/CSV/TSV/JSONL from the workspace, "$BB_THREAD_STORAGE/x.json" or /tmp into lists and objects, and other files (a log, tsc output) as text; never retype values a file or command output holds. Snippet and Image read files the same way. Table/Chart/Metric not from Load: source: "illustrative"|"user-provided"|URL.
Games, simulations, custom visuals: write \`\`\`app, a self-contained HTML page (inline CSS/JS, CSS vars --foreground --muted-foreground --border --primary --card; no network; localStorage persists; dialogs don't show). Contract: ui_examples(["app"]); check with check_ui(spec, language: "app").`;

export const UI_REFERENCE_MORE = `# Inline UI reference, continued
${componentLines(REFERENCE_MORE_GROUPS)}
Icon names: Check X Plus Copy Trash2 Download ExternalLink Play Search Settings FileText AlertTriangle Info Lock Bug GitBranch.`;

const MAP_EXAMPLE = `\`\`\`ui
Card("Day 1", [Map([{name: "Belém Tower, Lisbon", note: "Opens 9:30"}, {name: "Pena Palace, Sintra"}], route: true)])
\`\`\``;

/**
 * How every status board reads, Ultrastatus or update: the show_board tool's
 * instructions, and the help of `bb genui show-board` for agents without the
 * tool. The owner reads boards to see in a minute how a thread is going, so
 * a board opens with the same five plain lines, and each visual sits under a
 * plain question with a sentence or two saying what it means. Boards written
 * before this read as engineering notes (hashes, PR numbers, long paragraphs).
 */
export const BOARD_LAYOUT = `# Status board layout
Write every board, Ultrastatus or update, so someone who does not code sees in one minute how the work is going. Use the same order every time:
1. **In plain words.** Markdown before any block, these five lines, each one or two very short sentences:
   **What we are making:** <the goal>
   **How far we are:** <e.g. "About 7 of 10 parts are done.">
   **What changed since last time:** <or "Nothing changed.">
   **What happens now:** <who or what is working on what, and what it waits for>
   **What I need from you:** <or "Nothing right now.">
2. One bar of the whole job. On a bug thread, the bug tracker instead.
3. The «Next» card: what the user can press.
4. Every other block under a heading that is a plain question, such as "What is done and what is left?", "What comes next?", "How do the parts fit?" or "What could go wrong?". Right under the heading, one or two sentences on what it means for the goal; then the block.
**Bug tracker.** A bug thread's whole goal is to fix one bug a person reported: a bug-board id such as B501 in its title, or a first message in which a person reports, or links to, one broken behaviour. Threads that triage, run a campaign, fix a check or test, review, handle an alert or incident, or build a feature keep their bar, even when they meet a bug. On a bug thread one Card with Steps holds these stages, in order and in the user's language: Cause found, Fix chosen, Solved and proven, Reviewed and merged, Live, Checked on the real case, Reporter told. The Card's title follows its stages in every version, over any rule to keep titles or marks: «Still solving: <first stage not done>» until Solved and proven is done, then «Solved, waiting for: <first stage not done>»; all done «Solved»; closed without a fix «Closed: <why>». «How far we are» says the same; the board's own title names the bug. An older board's bar rows move under «What is done and what is left?».
- Done needs proof: a result the thread ran or read, not a statement. The detail names it in one line, ids allowed: 1 the failing case or code path; 2 the chosen fix and who chose it; 3 a test that fails on the old code with the reported wrong result and passes with the fix, a read-only check on the real case that shows the right result with the fix, or the owner's quoted word, given after he saw the fix's result, that it fixes this case (approving a fix is not that); 4 the merge; 5 the release with it is live; 6 a read-only check on the real case in production; 7 the message that told the reporter it is fixed. No proof, also for a mark from an older board: not done.
- Blocked says what it waits for. A changed fix (such as after a review), a new fix, or a check or reply that shows the bug still there sets Solved and proven and every later stage back to not done until its proof runs again.
- Several fixes: a stage is done when every fix has passed it; its line names each. An interim answer to the reporter goes in the last line.
A bug thread's tracker, for example:
\`\`\`ui
Card("Solved, waiting for: Reviewed and merged", [Steps([
  {title: "Cause found", status: "done", detail: "A fixed discount is refused after a credit note; seen on her invoice."},
  {title: "Fix chosen", status: "done", detail: "Treat it like a percent; the owner chose it."},
  {title: "Solved and proven", status: "done", detail: "The new test refuses the discount on the old code and accepts it with the fix."},
  {title: "Reviewed and merged", status: "current", detail: "Last review round."},
  {title: "Live"}, {title: "Checked on the real case"}, {title: "Reporter told"}
])])
\`\`\`
Words: donkey language. Very short sentences, one idea each, everyday words. Name each part by what it does for the user, never by its code name. No commit hashes, pull request or issue numbers, ids, file or function names, branch names or test names in the prose. Proof goes in a cell's note or a Details at the bottom. No paragraph longer than three sentences. Write in the language the user writes in.`;

/**
 * Contributed after CODE_WORK_INSTRUCTIONS to every session a person reads:
 * every thread has a status board, its standard view. A thread without one
 * gets it in this turn, early, so the side panel shows where the work stands
 * from the first prompt on; a thread with one keeps it current. Such a publish
 * is kind "update", which never counts as an Ultrastatus: the tab says it was
 * not checked again. An Ultrastatus resets the board to what is really true.
 */
const BOARD_KEEP = `Keep it current: before you end a turn in which the work moved (a step finished or started, a pull request opened, changed its checks or merged, something went live, a decision was made, the plan changed, a new blocker), or in which the user asked for a status, publish the board again with show_board, mode "update" and kind "update". Skip it when nothing on the board changed, such as a quick answer.
- Start from the board as it is (\`bb genui board\`, or the version you last published in this session) and change only what this turn changed: the «In plain words» lines, the marks of the rows it touched, what is left and the «Next» card's controls. Keep its title, rows, names and order. Add rows for new work; mark a dropped row dropped, never remove it. A board written before the board layout gets that layout now.
- Write from what you know from your own work; you need not check every row again. A row you learned nothing new about keeps what the board said.
- «What changed since last time» says what this turn changed, in plain words.
- Only an Ultrastatus request checks every row and publishes kind "ultrastatus". Never pass it otherwise, and never call an update an Ultrastatus.
- Your reply stays as it would have been; don't repeat the board in it.`;

export const BOARD_UPKEEP_INSTRUCTIONS = `# This thread's status board
This thread has a status board in the side panel (show_board; \`bb genui board\` prints it): the user's standard view of how the work is going. ${BOARD_KEEP}`;

export const BOARD_START_INSTRUCTIONS = `# This thread's status board
Every thread has a status board in the side panel (show_board; \`bb genui board\` prints it): the user's standard view of how the work is going. This thread has none yet, unless you published one in this session. Make it in this turn: as soon as you understand what the user wants, before long work, publish a first board with show_board, mode "update" and kind "update", in the status board layout. Write it from what you know; a new thread's board is short (the goal, the parts you see, what you do first). If the thread already has history, build it from that history.
Then: ${BOARD_KEEP}`;

/**
 * Contributed instead of the upkeep section to a thread whose board predates
 * its latest context clear, as far as the board plugin last read it
 * (server.ts): the work since the clear gets a board of its own.
 */
export const BOARD_RESTART_INSTRUCTIONS = `# This thread's status board
Every thread has a status board in the side panel (show_board; \`bb genui board\` prints it): the user's standard view of how the work is going. This thread's context was cleared after its last board, so it has no board since, unless you published one in this session. Make it in this turn, from the work since the clear only: as soon as you understand what the user wants, publish a first board with show_board, mode "update" and kind "update", in the status board layout (an update after the clear starts a new board). Don't carry the old board's rows over; it stays in the history.
Then: ${BOARD_KEEP}`;

/**
 * Contributed instead of the sections above to a thread whose board a background
 * copy keeps (copies.ts): the agent never spends its own turn on the board, so
 * the user can ask for it while the agent works without interrupting it.
 */
export const BOARD_BY_COPY_INSTRUCTIONS = `# This thread's status board
This thread has a status board in the side panel (\`bb genui board\` prints it): the user's standard view of how the work is going. A background copy of you brings it up to date from this conversation when the user opens the board after your turns did work, so don't publish it yourself and don't spend any of your turn on it. Use show_board only when the user's message in this turn asks you for the board or to put something in the side panel.`;

/** The rules for one update of a board, shared by the copy's request below. */
const BOARD_UPDATE_RULES = `- Start from the board as it is (\`bb genui board\`) and change only what moved: the «In plain words» lines, the marks of the rows it touched, what is left and the «Next» card's controls. Keep its title, rows, names and order. Add rows for new work; mark a dropped row dropped, never remove it. A board written before the board layout gets that layout now.
- Write from what the conversation shows; you need not check every row again. A row you learned nothing new about keeps what the board said.
- «What changed since last time» says what changed since the board's last version, in plain words.
- Publish with show_board, mode "update" and kind "update". Never kind "ultrastatus", and never call an update an Ultrastatus.`;

/**
 * What a background copy is asked when the user opens the board of the thread
 * it copies after its turns did work (copies.ts): bring the board up to date,
 * or leave it when nothing moved.
 */
export const BOARD_COPY_REQUEST = `[status board] The user opened this thread's status board, and the thread worked since its last version. Bring the board up to date.
- Publish again only if the turns since the board's last version moved the work: a step finished or started, a pull request opened, changed its checks or merged, something went live, a decision was made, the plan changed, a new blocker, or the user asked for a status. If nothing on the board changed, such as a quick answer, publish nothing.
- If the thread has no board yet: make the first one when the thread has real work (not a single quick question), from its whole history; a new thread's board is short (the goal, the parts you see, what comes first).
- If \`bb genui board\` says the thread was cleared after its last board: make a new one from the work since the clear only, when there is real work since; don't carry the old board's rows over.
${BOARD_UPDATE_RULES}
Reply in one line: what you changed on the board, or «Nothing changed».`;

/**
 * What a background copy is told in its session (copies.ts): who it is, that
 * it only reads, and that the board tools act on the thread it copies.
 * `sourceId` is checked by the caller to be a thread id.
 */
export function copyInstructions(sourceId: string): string {
  return `# You are a background copy
You are a hidden copy of thread ${sourceId}, made so that thread is never interrupted for a status. It keeps working in the same folder while you run, and your reply is not shown in its chat.
- Only read. Do not edit, create or delete files in the workspace, run git commands that change anything, push, merge, comment, message other threads, or start long work. Files of your own in $BB_THREAD_STORAGE are fine.
- Your history ends with the thread's last finished turn. When it is running now, see what it is doing with \`bb thread log ${sourceId} --limit 40\`.
- show_board, \`bb genui board\` and \`bb genui show-board\` act on that thread's board, not on yours.
- Do what the request asks, then stop.`;
}

/** BOARD_START_REQUEST for a thread whose context was cleared after its last board (server.ts, board_start). */
export const BOARD_RESTART_REQUEST = `[status board] This thread's context was cleared after its last board, so it has no board since. Make a new one now from the work since the clear only: publish it with show_board, mode "update" and kind "update", in the status board layout (an update after the clear starts a new board). Don't carry the old board's rows over, don't check every row again and don't change anything else. In your reply, say only that the board is there.`;

/**
 * What the board plugin sends once to an idle thread that has history but no
 * board, when its board tab is first shown (server.ts, board_start). Tagged,
 * so other plugins read it as a machine message, not the user writing.
 */
export const BOARD_START_REQUEST = `[status board] This thread has no status board yet. Make one now from what you already know of this thread (read back with \`bb thread log --self\` if earlier parts were summarized away): publish it with show_board, mode "update" and kind "update", in the status board layout. Don't check every row again and don't change anything else. In your reply, say only that the board is there.`;

/**
 * Engineering and management work, contributed as its own section
 * (bb.agents.contributeInstructions), which BB places after the tool sections
 * and right before AGENT_INSTRUCTIONS. Says, per kind of tool output, which
 * command saves it and which component reads it, so results are shown from
 * the file instead of pasted. It no longer calls prose "the worse answer":
 * with that line, replies after a task shrank to one sentence plus UI.
 */
export const CODE_WORK_INSTRUCTIONS = `# Inline UI for code work
After a task, say in prose what you did, what you found and what is left. Show a tool's output through its component, read from the file the tool saved (save as you run, in the format it reads, to $BB_THREAD_STORAGE; /tmp reports load too), instead of pasting or retyping it. Tests or a build that fully passed need one sentence and no block.
- tests → Tests: \`vitest run --reporter=json --outputFile=$BB_THREAD_STORAGE/tests.json\`, \`jest --json --outputFile=…\`, JUnit XML
- a build, server or command log → Logs(Load(log), command, exit code): \`cmd > $BB_THREAD_STORAGE/build.log 2>&1\`
- an error with a stack → StackTrace(Load(…)) from \`cmd 2> $BB_THREAD_STORAGE/crash.txt\`, or StackTrace(the error text)
- lint, type errors, a code review → Findings: \`eslint -f json\`, \`tsc --noEmit --pretty false\`, SARIF, \`ruff check --output-format json\`; a review as [{severity, title, file, line, detail, fix}]
- coverage → Coverage(Load(…)): \`vitest run --coverage --coverage.reporter=lcov --coverage.reportsDirectory=$BB_THREAD_STORAGE/cov\`, then cov/lcov.info; or coverage-summary.json
- outdated or vulnerable packages → Dependencies: \`npm outdated --json --long\`, \`npm audit --json\`, \`pip list --outdated --format=json\`
- a CI run → Pipeline: \`gh run view <id> --json name,displayTitle,status,conclusion,event,headBranch,headSha,url,createdAt,updatedAt,jobs\`
- timings you measured (before/after, A vs B) → Benchmark([{name, before, after, unit}]) or Load(\`hyperfine --export-json\`); a page load → Waterfall(Load(a HAR)); what takes space → Treemap(Load(\`du -k -d 2 <dir>\` or an esbuild metafile))
- an API response → Json(Load(…)) from \`curl -s -o\`
- what you changed → Changes(); a commit → Changes(sha); this branch's commits → Commits(); the pull request → PullRequest(); subthreads → Threads()
- tasks or issues → Board(Load(…)) from \`bb tasks list --project <KEY> --json\` or \`gh issue list --json number,title,state,labels,assignees,url,updatedAt\`
- this project's worktrees and their threads → Environments()
- work the user approves before you start → Form([Plan(steps)]); options against criteria → Form([Decision(options, criteria)]); effort → Estimate(tasks); workstream health → Status(items); dated phases → Roadmap(items)
${componentLines(["Evidence"])}
Examples:
\`\`\`ui
Card("npm run build fails", [Logs(Load("$BB_THREAD_STORAGE/build.log"), "npm run build", 2), Findings(Load("$BB_THREAD_STORAGE/tsc.txt"))])
\`\`\`
\`\`\`ui
Card("Review: src/worker/queue.ts", [Findings([{severity: "high", title: "A retry drops the job's payload", file: "src/worker/queue.ts", line: 88, detail: "requeue() passes only the id", fix: "Pass the payload too"}])])
\`\`\`
\`\`\`ui
Card("Audit log for admin actions", [Form([Plan([{title: "Append-only audit table", files: ["db/migrations/0012_audit.sql"], risk: "medium", estimate: "2h"}, {title: "Write an entry from each admin route", estimate: "3h"}])])])
\`\`\`
\`\`\`ui
Card("Which queue?", [Form([Decision([{name: "pg-boss", scores: [4, 5], pros: ["Uses our Postgres"]}, {name: "BullMQ", scores: [5, 2], cons: ["Needs Redis"]}], ["Throughput", "Ops cost"])])])
\`\`\``;

/**
 * When to write UI, where, and how questions work, tuned on a 64-prompt
 * component-fit battery run headless through omp the way BB injects these
 * sections, on Haiku 5.5 and Sonnet 5.5, then in real BB. What moved models:
 * - The opening says what the user wants shown (things better seen or used
 *   than read) and that markdown tables, numbered steps, pasted code and
 *   ASCII diagrams are the wrong form for it. Without that line, markdown
 *   tables came back in a fifth of Haiku's replies.
 * - The prose-only exemption is about the reply's content (a few sentences
 *   with nothing to see), not the question: worded as "short or conceptual
 *   questions", Haiku filed recommendations, calculations and histories under
 *   it and answered half the prompts that call for UI in prose. "In doubt,
 *   add the block" settles the rest.
 * - "Read in BB, not a terminal" answers Claude Code's own system prompt,
 *   which says replies are shown as markdown in a terminal.
 * - The shape list names a component for every kind of content; components
 *   named or shown here are the ones agents reach for.
 * The old text's "the UI carries the rest, so never restate it" made replies
 * one sentence over a card; the prose rule replaces it.
 */
export const AGENT_INSTRUCTIONS = `# Inline UI
This chat renders \`\`\`ui and \`\`\`app blocks as live UI; your reply is read in BB, not a terminal. The user wants a block wherever part of a reply is better seen or used than read: numbers, comparisons, flows, code, tool output, dates, places, steps to follow, practice, choices. Write that part as its component, not as a markdown table, a numbered list of steps, pasted code or output, or an ASCII diagram. Tell the rest in prose: the answer, why, and what to do next, in your own words. Prose says what the block means and leaves its numbers, rows and steps to it: no recap, no lone sentence over a card, no paragraphs in Text or Callout.
Skip the block only when the whole reply is a few sentences with nothing to see: a definition, a yes/no, a short status, tests that all passed, or when the user asks for brevity. Simple is not a reason for prose: a recommendation still shows its options, a calculation its live calculator, a history its Timeline, a file's results their component. In doubt, add the block.
Only the message that ends your turn may hold a block. While you are still working, and in thinking, files, commits, PR text and tool input, write plain text; don't ask the user to decide anything mid-turn.
Pick the component the content calls for:
- a series → Chart; shares of a whole → SegmentedBar; a level against a limit → Gauge or Progress; key figures → Metric; activity per day → CalendarHeatmap; sizes → Treemap
- a calculation or what-if → Slider or Stepper for the user's numbers, a result that recomputes live; items with amounts → EditableTable
- options against criteria → Decision; work to approve first → Plan; items on several attributes → Table; products, places, people → Entity cards in a Grid
- a flow, lifecycle or architecture → Diagram, details on key nodes; steps to follow → Walkthrough or Steps; dated events → Timeline; a schedule → Calendar; phases → Roadmap
- code → Snippet(path, from, to), never pasted; a change → Changes or Diff; a file tree → Tree; JSON → Json; fields → KeyValue
- tool output → its component (see code work)
- places or a route → Map; an image → Image, Hotspots on its parts, Compare for before/after; what no file shows → ImageSearch; pages you read → Sources
- learning → Walkthrough, Quiz, Flashcards; colours → Swatches; a countdown → Timer; 3D → Scene
Questions: only when you stop and wait. When the user asks to pick, or your next step needs their choice, ask in one Form, not in prose or Buttons, even a single either/or. Preselect what you recommend: the $state's initial value. Inside: labeled inputs (Radio, Checklist, Slider…; "Other" is added), a Plan of steps to accept (optional: true starts unticked), a Decision, DoThis for what only they can do. One Send posts "label: answer" lines: no submit label, no "anything else?" field. Writing Norwegian, set Form(…, lang: "nb"). If next steps are questions the user may ask, end with FollowUps.
Wrap each block in one Card. Examples:
\`\`\`ui
$seats = 10
$plan = "Pro"
price = $plan == "Pro" ? 29 : 12
Card("Estimate", [
  Row([Choice($plan, ["Basic", "Pro"]), Slider($seats, 1, 50, label: "Seats")]),
  Metric("Total a month", "$" + fmt(price * $seats))
])
\`\`\`
\`\`\`ui
Card("How a login is handled", [Diagram("flowchart LR\\n  B[Browser] -->|POST /login| A[loginHandler]\\n  A --> V{password ok?}\\n  V -->|no| E[401]\\n  V -->|yes| S[create session]", {A: Snippet("src/auth/login.ts", 12, 34), S: "httpOnly cookie, 30 days (session.ts:8)"})])
\`\`\`
\`\`\`ui
$formats = ["CSV"]
$scope = "Current view"
Card("Before I plan the export", [Form([
  Checklist($formats, ["CSV", "JSON", "XLSX"], label: "Which formats?"),
  Radio($scope, [{value: "Current view", detail: "What the filters show"}, {value: "Everything"}], label: "What gets exported?")
])])
\`\`\`
${MAP_EXAMPLE}
Before you send: each table, series, flow, code excerpt, set of dates or places, and choice in the reply is a block; the prose gives the answer and the why.`;

/** While the webLookups setting is off, the Map example gives way to this line. */
export const WEB_LOOKUPS_OFF =
  "Web lookups are off in the plugin's settings: ImageSearch, Map, Gallery {query} and https images won't load; use local files.";

export const AGENT_INSTRUCTIONS_WEB_OFF = AGENT_INSTRUCTIONS.replace(MAP_EXAMPLE, WEB_LOOKUPS_OFF);
