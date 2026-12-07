---
name: present-spec
description: Present a design, spec, architecture or plan on a live whiteboard the user watches, hears narrated, and can interrupt with questions. Use when the user asks to present, walk through, explain or review a design visually, or mentions specboard.
---

# Present on specboard

Use the specboard MCP tools (`board_open`, `board_draw`, `board_present`, `board_say`, `board_cue`, `board_get`, `board_events`, `board_snapshot`). Their server instructions hold the full guide; `specboard guide` prints it too.

1. `board_open` a board named for the topic. It opens the user's browser only if nobody is viewing it yet.
2. Draw the high level first: one section with the main parts and how they connect. Then one section per low-level topic. Name nodes and edges; never give coordinates, the board lays them out.
3. Draw one section per `board_draw` call where you can. It keeps each call small, and the board shows it as it arrives.
4. `board_present` a script: one step per idea, each with a short spoken line, what to reveal (`show`) and cues (`pulse`, `point` at a phrase, `focus`).
5. Questions arrive attached to tool results, or wait for them with `board_events`. Answer with `board_say` (spoken in one tab and logged), change the board with `board_draw`, and rewrite the rest of the script with `board_present` `mode: replace_from` if the plan changed.

Keep spoken lines short and plain. Prefer chains and simple grids over dense webs: crossing edge labels are hard to read.
