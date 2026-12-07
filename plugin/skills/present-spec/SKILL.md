---
name: present-spec
description: Present a design, spec, architecture or plan on a live whiteboard the user watches, hears narrated, and can interrupt with questions. Use when the user asks to present, walk through, explain or review a design visually, or mentions specboard.
---

# Present on specboard

Use the specboard MCP tools (`board_open`, `board_draw`, `board_present`, `board_say`, `board_cue`, `board_get`, `board_events`, `board_snapshot`). Their server instructions hold the full guide; `specboard guide` prints it too.

## The flow

1. `board_open` a board named for the topic. It opens the user's browser only if nobody is viewing it yet. If its result has `voice_setup`, the board will use the browser's robotic voice: ask the user once whether to install the natural local voice (Kokoro), following the `setup-voice` skill. Never install it without a yes, and do not hold up the presentation for it.
2. Draw the high level first: one section with the main parts and how they connect. Then one section per low-level topic. Name nodes and edges; never give coordinates, the board lays them out.
3. Draw one section per `board_draw` call where you can. It keeps each call small, and the board shows it as it arrives.
4. Check the drawing with `board_snapshot` before you present (see "Layout that reads well").
5. `board_present` a script: one step per idea, each with a short spoken line, what to reveal (`show`) and cues (`pulse`, `point` at a phrase, `focus`).
6. Listen with `board_events`; questions and suggestions also arrive attached to any tool result as `user_events`. Handle them as "When the user gives feedback" says.

The user picks the narration speed (0.75x to 2x) in the page's header; you do not need to shorten lines for it.

## Layout that reads well

The board sizes every box to fit its label and spaces columns to fit edge labels, but it can only do so much. Text that spills over boxes, or labels stacked on top of each other, nearly always comes from too much text or too many things in one section.

- **Node labels are names, not sentences.** 1 to 4 words, about 30 characters at most: "Payments queue", not "Queue that holds payment events until the worker picks them up". Say the rest in the narration, or put it in the node's `detail`.
- **Edge labels are 1 to 3 words**, usually a verb: "publishes", "reads", "HTTPS". Leave an edge unlabelled when the arrow says it all. A long edge label pushes the columns far apart.
- **Avoid very long single words** (`AuthenticationServiceGatewayController`): split them into words ("Auth gateway").
- **Section titles are short**: up to about 40 characters.
- **At most 6 to 8 nodes per section.** More than that, split it into two sections (for example "Write path" and "Read path").
- **Prefer chains and simple grids over dense webs.** Every edge that crosses another makes both labels harder to read. If a node connects to everything, it probably belongs in its own section, or the edges can go.
- **Use `kind` consistently** (service, store, queue, actor, external, note), so colours mean the same thing on every section.
- **Look before you present.** Call `board_snapshot` after drawing and check the image: text running outside a box, an edge label sitting on a box, overlapping sections, or a tangle of crossings. Fix it with `board_draw` (shorter labels, fewer edges, another section), then look again.

## When the user gives feedback

A suggestion ("move retries into the gateway", "add a cache", "that should be async") is a change to the design. Change the board, not just the transcript. A design that only changes in speech leaves the board showing the old design, and the next step narrates something that is no longer true.

Do it in this order:

1. **Acknowledge in one short sentence** with `board_say`: "Good call. Moving retries into the gateway." Not a paragraph: the board is the answer.
2. **Edit the existing design in place** with `board_draw`. Re-send the same node ids with new labels, `update` them, `remove` what goes away, and add edges between the existing nodes. Do not draw a second, parallel version next to the old one, and do not start a new section for a fix to an existing one.
3. **Rewrite the script from here** with `board_present` `mode: "replace_from"` and `from` set to the current step, so every later step matches the new design. Start the replaced part with a step that shows the change: `pulse` the nodes and edges that changed, and say what changed and why in one or two sentences.
4. **Resume** with `board_cue {cue: "play"}`, or `goto` the new step.
5. **If you are presenting from a spec file** (a design doc in the repo), apply the agreed change to that file too, so the written spec and the board agree, and tell the user which file you changed. If you are not sure the user wants the file changed, ask.

For a **question** (not a change), answer with `board_say` in 1 to 3 sentences, `point` or `pulse` at what you are talking about, and resume. If the answer needs more than that, it belongs on the board: add a `note` node or a small section, and narrate it.

If the user pressed **Stop**, wait for their question before continuing.

Keep spoken lines short and plain.
