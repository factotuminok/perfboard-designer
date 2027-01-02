# Perfboard Designer MCP server

An [MCP](https://modelcontextprotocol.io) server that lets an AI agent (Claude, or any MCP
client) draw schematics and design perfboard and stripboard layouts for
[Perfboard Designer](https://perfboarddesigner.com). The agent looks up parts, writes the board
as a project file, checks the wiring,
and gives you a **share link**. Clicking the link opens the board in the editor, where you can look
at it and change it.

> "Lay out a 555 LED blinker on a small perfboard and send me the link."

It runs on your computer (stdio), needs no account and saves nothing to disk; or it can be hosted
on Cloudflare Workers ([below](#hosting-it-on-cloudflare-workers)). While it runs it keeps the projects an agent is working on in memory, each under a `projectId`, so the agent sends
a project at most once and then changes it with small edits. The project file stays the source of
truth: `get_project` returns it, and every tool also takes a whole file instead of an id.

## Setup

Node.js 22 or newer. It's on npm as
[`perfboard-designer-mcp`](https://www.npmjs.com/package/perfboard-designer-mcp), which `npx`
downloads the first time.

**Claude Code:**

```bash
claude mcp add --scope user perfboard -- npx -y perfboard-designer-mcp
```

**Claude Desktop** (`claude_desktop_config.json`, Settings → Developer → Edit Config) and other
clients that take a command:

```json
{
  "mcpServers": {
    "perfboard": {
      "command": "npx",
      "args": ["-y", "perfboard-designer-mcp"]
    }
  }
}
```

To run it from this repo instead, build it and use `node /path/to/perfboard-designer/mcp/dist/server.js`
as the command:

```bash
cd mcp
npm install
npm run build
```

Links open the public editor, https://perfboarddesigner.com/app/. To point them at another copy (a
local dev server, say), set `PERFBOARD_EDITOR_URL` in the server's environment:

```json
{
  "mcpServers": {
    "perfboard": {
      "command": "npx",
      "args": ["-y", "perfboard-designer-mcp"],
      "env": {"PERFBOARD_EDITOR_URL": "http://localhost:3000/app/"}
    }
  }
}
```

The server works on its own, without the [hosted Worker](#hosting-it-on-cloudflare-workers). It
only points at it for two extras, each set in the server's environment like `PERFBOARD_EDITOR_URL`,
public unless set, and `off` to do without (agents are then not offered it):

| Setting | Extra | Default |
| --- | --- | --- |
| `PERFBOARD_IMAGE_URL` | `make_share_link`'s `image`, a picture of the board (`render_board`'s PNGs are drawn here and need nothing) | `https://mcp.perfboarddesigner.com/render.svg` |
| `PERFBOARD_PROJECTS_URL` | `make_share_link` can publish snapshots. `read_share_link` opens public snapshot and live links. | `https://projects.perfboarddesigner.com` |

Point them at a local Worker with `http://localhost:8787/render.svg` and `http://localhost:8787`.

### Saving into your own project storage

If you run the [project storage server](../server/README.md), point the MCP server at it and the agent can
list, open and save your projects (`list_server_projects`, `load_from_server`, `server_project_history`,
`save_to_server`). Without accounts, `PERFBOARD_SERVER_URL` is all it takes.

With accounts (`AUTH=on`), make an API key in the editor's account dialog (API keys), *read and write* to let
the agent save, and set it beside the address, which is then the editor's with `/api`:

```bash
claude mcp add \
  --env PERFBOARD_SERVER_URL=https://boards.example/api \
  --env PERFBOARD_API_KEY=pbd_… \
  --scope user perfboard -- node /path/to/perfboard-designer/mcp/dist/server.js
```

or, in a client's JSON configuration, `"env": {"PERFBOARD_SERVER_URL": "…", "PERFBOARD_API_KEY": "pbd_…"}`.
The key is a password for your projects: keep the configuration file private, and delete the key in the editor
if it gets out. It's sent to that address and nowhere else, so use `https` unless the server is on your own
computer. A key that doesn't look like one stops the server at start. With a *read* key the agent isn't offered
`save_to_server`.

## Start with a schematic

Call `create_circuit` with parts and nets. The editor places the symbols and draws connections.
This example creates a project with an LED, a current-limiting resistor and a power connector.

```json
{
  "components": {"J1": "screw-terminal-2", "R1": "resistor 1k", "D1": "red LED"},
  "nets": {"VCC": ["J1.1", "R1.1"], "OUT": ["R1.2", "D1.A"], "GND": ["D1.K", "J1.2"]}
}
```

Pass its `projectId` to `get_schematic` and to `render_board` with `view: "schematic"`. Use
`format: "spec"` on `get_schematic` for the circuit with numbered pins or `format: "drawing"`
for positions, locks, pin ends, wires, labels and notes. Keep the original project for custom
part definitions and manual layout. To change it, send an `edit_project` batch with that
`projectId` and an `ops` list like this one. If any op fails the entire batch rolls back.

```json
[
  {"op": "update_part", "ref": "R1", "value": "470Ω"},
  {"op": "add_symbol", "ref": "C1", "part": "ceramic-capacitor", "value": "100n"},
  {"op": "connect", "name": "VCC", "pins": ["C1.1"]},
  {"op": "connect", "name": "GND", "pins": ["C1.2"]},
  {"op": "update_symbol", "ref": "J1", "locked": true},
  {"op": "auto_layout", "layout": {"groups": {"Input": ["J1", "C1"], "Indicator": ["R1", "D1"]}}}
]
```

Incremental edits keep the rest of the drawing. `disconnect` detaches pins, `rename_net`
changes matching labels, `set_unused` toggles unused pins and `remove_symbols` removes
symbols from the drawing only. Use `update_symbol` for position, rotation, mirroring or a lock
and `set_schematic_text` for notes. `auto_layout` keeps locked parts fixed and accepts
`layout.preservePositions` to rewire in place. The same layout settings on `create_circuit`
allow groups, direction (`left-to-right` or `top-to-bottom`) and connection style (`auto`,
`prefer-wires` or `labels`). To draw inside an existing project, use `set_schematic` with the
circuit, `fromRequirements: true` or `fromBoard: true`. Explicit `replace: true` is required
to overwrite a drawing or change the project's intended connections with `set_schematic`.

A successful edit can still report board errors for unplaced parts. To build the board, use
`set_board`, then `autoplace` (or `add_part` by ref to place parts yourself), then run `autoroute`
with the saved connections.

## Run the circuit

**Experimental and disabled by default.** The stdio server and Cloudflare Worker only register
`simulate` when the server setting `PERFBOARD_MCP_SIMULATION` is exactly `1`. The same setting
controls the instructions and guide sent to clients. Wiring checks with `validate_project` and
the browser's **Simulate** mode remain available.

To test locally after building, run `PERFBOARD_MCP_SIMULATION=1 npm start` from `mcp/`.
For a local Worker, run `npm run worker:dev -- --var PERFBOARD_MCP_SIMULATION:1`.
Restart without the setting to disable the tool and reconnect the client to refresh its tool list.

`simulate` runs a project's circuit in the editor's own simulator and answers in words, the verdict
first, so the agent finds a mistake before you solder it:

> Doesn't work: D1 gets 240 mA: over 30 mA it burns out. Make R3 390 Ω or more.

It needs only the `projectId`: it finds the supplies, runs until the circuit settles or repeats
itself, works its buttons, switches and knobs, and runs a board that isn't wired as its schematic
beside that schematic, to say what it does otherwise and which wire is missing. Then the agent can
ask for one thing more:

```json
{"projectId": "…", "expect": [{"of": "D1", "what": "hertz", "least": 0.9, "most": 1.1}]}
{"projectId": "…", "actions": [{"set": "SW1"}, {"set": "RV1", "to": 0.2}], "measure": ["U1.3", "D1"]}
{"projectId": "…", "sweep": {"set": "R2", "from": "10k", "to": "220k"}}
{"projectId": "…", "signals": [{"into": "J1.1", "hertz": 1000, "volts": 0.05}], "measure": ["U1.5"], "sweep": {"set": "hertz", "from": 20, "to": 20000}}
{"projectId": "…", "plot": {"of": ["U1.3", "U1.2", "D1"]}}
```

It uses models of typical parts, so real ones come out a little otherwise. Microcontrollers run no
program: `actions` sets their pins as one would.

## Match the physical board

Pass `appearance` to `new_project`, `create_circuit` (perfboard) or `edit_project`’s `set_board`.
For example, start with a black 5 × 7 cm perfboard and mark every fifth intersection with a square pad.

```json
{"cols":18,"rows":24,"appearance":{"preset":"Black & gold","pads":"locator"}}
```

Perfboard presets are Green FR-4 (default), Phenolic, Black & gold, Blue FR-4, Red FR-4 and White FR-4.
Stripboard offers Phenolic (default), Tinned and Green FR-4. A preset replaces the whole look before
applying overrides. Without a preset, an edit changes only the supplied fields.

```json
{"op":"set_board","appearance":{"color":"purple","finish":"tin","silk":"white","rounded":false}}
```

Use a named color from the schema or `#RRGGBB`. Choose `tin`, `copper` or `gold` for the metal finish
and `auto`, `white`, `black` or `none` for the printed labels. Perfboard also accepts `sides` (single
or double), `pads` (round, square or locator) and `edgePads` (visual undrilled pads on the two
short edges). Set `mounting` to true for 3 mm corner drills on any perfboard or stripboard.
The border grows as needed without moving the grid. Resizing keeps these choices. Set `appearance` to `null` to restore
the default for that board type. Files without appearance settings use the same defaults. Appearance leaves the wiring unchanged.

For an M3 spacer, `cornerMount: true` on `add_part` or `update_part` selects the separate drill
at the grid corner given by `at`. On an axis with only one hole, use index 0 for the near end
and 1 for the far end of that axis. For example, on an 18 × 24 board with mounting holes enabled,
this puts a spacer in the bottom right drill and leaves the nearby electrical pad free.

```json
{"op":"add_part","part":"spacer-brass-m3-10mm","at":[17,23],"cornerMount":true}
```

## Build it on breadboards

To try a circuit before it's soldered, build it on solderless breadboards (format version 16, the file's
`breadboard`). The quick way is three calls:

1. `create_circuit` with the parts and nets ([above](#start-with-a-schematic)).
2. `autoplace` with `layout: "breadboard"`: it adds [more breadboards](#several-breadboards) when one won't do.
3. `autoroute`: jumpers from strip to strip, the supply along the rails.

To place parts by hand, start with `new_project` (`type: "breadboard"`), or pass `layout: "breadboard"` to
`edit_project` on a project you have:

```json
{"projectId": "p-…", "layout": "breadboard", "ops": [
  {"op": "add_part", "part": "ne555", "ref": "U1", "at": "e10"},
  {"op": "add_part", "part": "resistor", "ref": "R1", "value": "10k", "from": "U1.7", "to": "top +11"},
  {"op": "add_wire", "from": "U1.8", "to": "top +"}
]}
```

- **Holes go by the names printed on the breadboard**: `"a12"`, `"top +3"`, `"bottom -5"`. Replies name them
  the same way. `[column, row]` works too; `render_board` says how it counts them.
- **A pin or a whole rail will do** for a wire's end or a two-lead part's lead: it goes in the nearest empty
  hole of that pin's strip, or of the rail. A hole takes one lead or wire end, and one that's taken is
  refused with the strip's empty ones.
- **A chip lies across the channel** with `rotation` left out, `at` being pin 1's hole. Other parts are
  turned to fit too.
- **Both builds have the same parts**, checked against the same schematic or required connections.
  `add_part` with a ref the schematic (or the board) has places that part here too, and a ref, value or
  pin names changed on one follow on the other.
- **`layout` says which build a tool works on**, `"board"` or `"breadboard"`. Left out, it's the one with
  something on it, so you needn't repeat it while the circuit is only on breadboards.
- `set_breadboard` sizes it: `"half"` (400 holes, the default), `"full"` (830) or `"mini"` (170, no rails).
- `set_breadboard` refuses a resize if a part, wire end or note would lose its hole. Move or remove
  those items first. A hole on an adjacent board cannot take its place.
- `autoroute` returns the build name in `layout` for both previews and applied changes. When it adds
  wires, `routeStats` gives their `bends`, `crossings` and `wireLength`.
- Where a dev board leaves a strip no other hole, `autoroute` ends a jumper under it, and `underParts` in
  the reply says so: it has to be plugged in first.

### Several breadboards

A circuit can take up to four breadboards of one size (format version 17), below one another, beside one
another or both, each with strips and rails of its own, so only jumpers join them. `arrangement`, on
`set_breadboard` or `new_project`, draws them as they stand, a string for each row of boards: `["A", "B"]`
puts B below A, `["AB"]` to the right of it, and `["AB", "CD"]` is two by two. A letter is a board's name:
it keeps what's on it wherever you put it, a new letter adds an empty board, and one left out takes its
board away. A hole's name then starts with its board's: `"B:a12"`, `"B:top +5"`.
You can use any distinct letters A–Z. `autoplace` accepts those letters in `boards` and assigns new
boards the first unused letters starting at A. For example, with `["XY"]` it can add A and B.

A dev board 0.9″ wide or more covers all but one hole by its pins on one breadboard, or all of them. It
goes across a breadboard and the one below it instead, a row of its pins in A's row a and the other in B's
row j, with four free holes by every pin. `gap` is the empty rows between the two (2 for a 0.9″ one, 3 for
1.0″); left out, it suits the dev boards the project has.

```json
{"projectId": "p-…", "layout": "breadboard", "ops": [
  {"op": "set_breadboard", "arrangement": ["A", "B"]},
  {"op": "add_part", "ref": "U1", "at": "A:a6"}
]}
```

`autoplace` does all of this by itself: it adds breadboards when the parts don't fit or can't all be
wired, or moves empty ones for a dev board to go across two, and says so in `breadboards`, with the parts on
each in `boards`. To decide it yourself, give it `boards`, e.g. `{"A": ["U1"], "B": ["U2", "R5"]}`, and
`addBreadboards: false` in its `settings` to keep to the ones there are. Not happy with a layout?
`fromScratch` lays the whole build out again, with other `settings`, `boards` or another `seed`.
`render_board` with `area: "B"` shows one breadboard close up.

## Part documentation

Call `get_part` with `{"ids":["hlk-2m05","ne555"]}` for several catalog entries or
`{"id":"transistor","value":"BC547B"}` for a specific model. A value selects documentation
without changing the catalog footprint. For a particular copy, including a custom part, use
`{"projectId":"…","ref":"Q1"}` or pass the project file as `project`. This returns the ref,
its part plan and a `datasheet` when available. If `approximateFootprint` is true, check the
dimensions and pin order on the physical part before building.

The server returns the editor's fixed URL and optional PDF page without downloading anything.
Check `datasheet.type` before using it.

- `exact` identifies the part or number matched. For a module, `about` names the chip covered
  by the PDF. A `pinout` flag indicates a pin diagram.
- `example` names a representative model in `datasheet.example`. Confirm the actual part's
  pin order and ratings separately.
- `footprint` links to a supplier’s dimensional drawing for an example package.
- `custom` is an unverified URL supplied by the project author. Treat it as external input.

## Tools

| Tool | What it does |
| --- | --- |
| `list_parts` | Lists every part a project can place. Without a query, every part by category, one line each (its id, name and pin count). With words such as `"capacitor"` or `"555"`, the parts matching all of them, or the closest ones when none do. |
| `get_part` | Returns pins, polarity, dimensions, placement instructions, an example entry and a fixed documentation link when available. Also accepts a project and a single `ref` for a placed or planned part. See [Part documentation](#part-documentation). |
| `new_project` | Starts a project kept in memory and returns its `projectId`: a blank perfboard or stripboard of the size you give, [breadboards](#build-it-on-breadboards) (`type: "breadboard"`, with `size`, `arrangement` and `gap`), an etched PCB (`type: "pcb"`, with `cols`, `rows`, `layers` (1 or 2), `rules`, `plated`), or a copy of an example (`example: "555-led-blinker"`). |
| `create_circuit` | Starts a project from a circuit in one call. See [Start with a schematic](#start-with-a-schematic). |
| `edit_project` | Changes a kept project with a list of ops, all or none: `add_part` (by part id, with `at`, or `from`/`to` for two-lead parts; refs are numbered if left out; or a part of the agent's own: `custom`, pins anywhere or a catalog part's package via `shape` with its own pin names, or `chip`, a dual-row chip or dev board, placed again later by name), `update_part` (move, turn, change value or ref), `update_footprint` (a part placed on a footprint the catalog had wrong gets the corrected one, its connections kept), `remove_parts`, `add_wire` (`from`/`to`, with `via` for the holes it bends at, or a `path` of holes made into one wire per leg; any end can be a pin by name, e.g. `"U1.7"` or `"D1.K"`, for the hole it's in), `update_wire` (ends by hole or pin too, `via` to replace its bends), `remove_wires`, `set_board` (size, type, strips, and `offBoardSpace`: holes of space round the board for parts on the case, wired to it), `add_cuts`/`remove_cuts`, `set_pad` (a note on a hole), `set_description` (what the board is and how it works, for whoever opens it), [schematic edits](#start-with-a-schematic) including `set_schematic` and `remove_schematic`, `set_build_order` (the steps to build it in, when the automatic order isn't the one: parts by ref, a chip plugged into its socket as `{"chip": "U1"}`, wires by their end holes, cuts, `"test"`; `[]` goes back to the automatic order), and with `layout: "breadboard"` the same ops on the project's [breadboards](#build-it-on-breadboards), by the holes' printed names, plus `set_breadboard` (their size, how several stand, and the gap below them), and with `layout: "pcb"` the same ops on the etched PCB, plus `set_pcb` (its size, sides, rules and plating), `add_trace`/`remove_trace` (copper between grid points in whole or half steps, or pins by name) and `add_via`/`remove_via`. Returns what changed, where the new or moved parts' pins landed, and the board checked as `validate_project` does; when it has no errors, also its nets. |
| `autoplace` | Places the parts the project plans but hasn't placed yet (the schematic's symbols, an imported netlist's parts, the other build's) with the editor's own auto-placer (the one behind To place's Auto-place): chips and modules first, each other part near the pins it's to be joined to, a part with a `front` (screw terminals, jacks, USB sockets) at the board's edge facing out, decoupling capacitors beside their chip's supply pins; on a stripboard pins of one net along a strip, with the cuts that keep nets apart, and on a breadboard (`layout: "breadboard"`) chips across the channel and each net sharing strips, with [breadboards added](#several-breadboards) when the circuit needs them. It never moves a part already there and checks what it places with the board's own checks. `settings` are the editor's Auto-place settings (`spacing`: `"auto"` lays it out compact, normal and roomy and keeps the one the autorouter wires best; connectors at the edges, decoupling capacitors by their chips, `addBreadboards`, and `effort`: `"thorough"` by default, `"fast"` on the hosted server), `refs` places just some parts, `boards` says which of several breadboards parts go on, `fromScratch` lays the whole build out again, `seed` gives another layout and `dryRun` only reports where they'd go. Each part goes on as `add_part` by its ref would place it. Returns how many it placed and how, how the autorouter did on it, the parts it found no room for and why, where the placed parts' pins are, and the board checked as `edit_project` does. |
| `autoroute` | Wires the board (or with `layout: "breadboard"`, the breadboard) with the editor's own autorouter (the one behind its Autoroute button): the nets in `expectNets` (given or remembered), which it saves in the project as its required connections, so the editor shows the user them, ticked off as they're wired, and can autoroute them again; else the project's saved required connections (`requirements.nets`). On a perfboard it adds solder paths and jumpers, on a stripboard links and strip cuts, and leads to parts off the board; it keeps the wires there and wires only what's missing, never joins a net to anything else, and checks what it lays with the board's own checks, leaving a net unwired rather than wired wrong. `settings` are the editor's Autoroute settings (wire kinds, few bends or short wires, crossings, diagonals, jumpers under parts or on the solder side, cuts, colours, effort). `fromScratch` takes every wire (and a stripboard's cuts) off first and wires every net again, `dryRun` only reports what it would do, so settings can be compared, and `only` wires just the nets holding some pins. Returns what it added and took off, each net it couldn't wire with why, and the board checked as `edit_project` does. |
| `get_project` | The whole project file of a kept project. |
| `get_pin_positions` | Where every placed part's pins land on the board after rotation, e.g. `U1 pin 8 (VCC) at [9, 3]`, so wires can be routed to the right holes. |
| `get_build_steps` | The order to build the board in, a step at a time, as the editor's build mode, the shared board's page and the project PDF walk a builder through it: the board's own build order, else the automatic one (the parts first, lowest first, then the wire links and the copper side's wiring, a test before the chips and the parts on female headers go in). Each thing with what it is, where it goes and how `set_build_order` names it, and each wire with its `length`: the piece to cut and how much to strip off each end. |
| `render_board` | Draws the board as text, one cell per hole with column and row numbers: pins by part key and number (`a1`), holes under a body, wire ends, holes a wire runs over without joining them, strip cuts and holes with notes, then which part each key is and every wire with its net. `area` draws only part of the board, between two corner holes, or one of several breadboards by its letter (needed above 6000 holes). `format: "png"` draws a picture instead, as the editor draws it (holes 50 px apart, scaled down to fit 1000 px; `area` crops it), for an agent to look at; `view: "schematic"` draws the project's schematic instead. |
| `export_gerber` | Exports an etched PCB's fabrication files as a base64 ZIP (`perfboard-gerber.zip`): Gerber X2 copper, solder mask, legend and outline layers and metric Excellon drills, the files the editor's Export Fabrication Files makes. `plated` (default true) says whether the board house plates the through-holes. It doesn't edit or reroute the project; the reply counts the board's errors and lists the files and any warnings, and it fails for a project with no PCB or with entries it can't read. |
| `get_schematic` | Reports the parts, IDs, nets, unused or unconnected pins, problems and board progress. Use `format: "spec"` to get reusable circuit inputs or `format: "drawing"` for geometry. |
| `get_nets` | Which pins the board connects: each net with its name (e.g. `GND`), its pins (`U1.8 VCC` for a chip pin, `D1.K` or `C1.+` for a polarized lead, `R1.1` otherwise) and its wires, plus pins connected to nothing, junctions (holes where three or more things join) and crossings (where a wire goes over another wire or a hole without joining it). |
| `validate_project` | Lists every problem, with where it is: unreadable entries, unknown parts, pins off the board, two parts' pins in one hole (but a part plugged into female headers, every pin in a socket; two parts' leads are only a warning), overlapping parts, wires that connect nothing (a loose end, or no pins on their net), a two-lead part shorted out (both leads on one net or strip), IC pins and two-lead parts' leads connected to nothing, supply rails shorted together (VCC with 5V is one rail, VCC with GND a short), LEDs, electrolytic capacitors and + and − pins in backwards or a diode conducting straight across the supply (judged by the rails: pins named like VCC, GND or 5V, battery holders' terminals and holes noted `+9V`), and on a stripboard, pins or wire ends in a cut hole. Notes list what's worth a look but often meant: a wire passing over a pin without ending there, a strip joining a chip's own pins, wires crossing. The editor's Nets panel shows the same problems at the same levels: both use the editor's shared checker. Pass `expectNets` (the netlist you meant, e.g. `[["U1.8", "U1.4", "R1.1", "J1.1"], ["U1.2", "U1.6", "C1.+"]]`) and every missing or extra connection is an error; for a kept project it's remembered, so `edit_project` and `make_share_link` check against it too, and saved in it as its required connections (`requirements`, which the editor shows the user), replacing any saved before (`[]` forgets it and takes them out). A whole project sent here is kept, and the reply gives its `projectId`. |
| `simulate` | [Experimental, disabled by default](#run-the-circuit). Tests the board, breadboard or schematic. Supports measurements, comparisons, sweeps and plots. |
| `make_share_link` | Validates the project (with `expectNets`, given or remembered, which the link carries as the project's required connections) and returns the link that opens it, and `image`: the address of an SVG picture of the board, drawn as the editor draws it (served by the hosted Worker, below). A project with a description also gets `page`: the same link opening a page to read, with the board, its description, parts and nets. It refuses a project with errors unless `allowErrors` is set. `editorUrl` points it at another copy of the editor, e.g. `http://localhost:3000/app/`; it defaults to `PERFBOARD_EDITOR_URL`. Use `store: true` or `storeAs: "led-blinker"` to also publish a public snapshot without signing in. `stored` contains the snapshot link, file and pictures. If storage fails, `storeError` explains why and the self-contained link still works. |
| `save_to_server` | Only where a [project storage server](../server/README.md) is set (`PERFBOARD_SERVER_URL`; the hosted Worker never has it), and not with a read-only API key. It saves only over the version the board was loaded from or last saved as: a project changed on the server since, or a `serverId` the board never read, needs `overwrite: true` (or `asNew: true` for a new project; see [the save rule](../docs/server-storage.md#saving-from-the-mcp-server)). Saves the project into it, so it shows up in the user's editor project list (File > Projects) within about a minute, or when the editor tab is next focused, with no link to open. Returns `serverId`, `name`, `revision` and `saved` (`new`, `updated` or `unchanged`). Saving the same `projectId` again updates that project (the earlier version stays in File > Restore Earlier Version), and `serverId` updates one saved before. A board with errors is saved anyway, the reply counts them. `name` defaults to the project's name here; an update with no name keeps the one the project has on the server, and a new project with none is called "Untitled (from MCP)". |
| `list_server_projects` | Only where a [project storage server](../server/README.md) is set (`PERFBOARD_SERVER_URL`), like `save_to_server`. Lists what the server holds, most recently changed first: the boards the user drew in the editor (`source` `editor`) and the ones agents saved (`agent`, ids starting `mcp-`). Returns `projects` (`serverId`, `name`, `revision`, `updatedAt`, `sizeKB`, `source`, `deleted` for a deleted one), `total` and `shown`. `query` keeps names containing that text, `includeDeleted` adds deleted projects, `limit` (default 50, at most 200) cuts the list, and the reply says so when it did. Read-only. |
| `load_from_server` | Only where a project storage server is set. Opens a saved project by `serverId` as a project kept here under a new `projectId`, read as `read_share_link` reads a link (`skipped` counts entries that couldn't be kept), ready for `edit_project`. `save_to_server` with that `projectId` then updates the same server project, unless it changed there meanwhile. `revision` (from `server_project_history`) opens an earlier version instead; saving it puts it back as the newest and the later versions stay in the history. Returns `serverId`, `name`, `revision`, `loadedRevision`, `head` and a `note`. A deleted project can't be opened, but its earlier versions can. Read-only on the server. |
| `server_project_history` | Only where a project storage server is set. Lists the versions the server keeps of one saved project, newest first: `revision`, `name`, `updatedAt`, `sizeKB` and `current`, with `head`. The server keeps the newest 20, one per hour for 48 hours and one per day for 30 days. A deleted project's are listed too (`deleted`), for 90 days. Read-only. |
| `show_board` | Shows the user a picture of the board (or, with `view: "schematic"`, its schematic) right in the chat, as the editor draws it, with a button that opens it in the editor: an [MCP App](https://modelcontextprotocol.io/docs/extensions/apps), for clients that show them (e.g. Claude, ChatGPT), which don't load Markdown images from links. The picture travels in the result's `_meta`, to the page and not to the agent; the page is the `ui://perfboard/board-view.html` resource. Clients without MCP Apps show nothing. |
| `read_share_link` | Reads the project out of a link you share with the agent (`z=`, `json=` or `src=`, snapshot `p=` or live `live=` links) and keeps it under a `projectId`, so the agent can change an existing board. |

Every tool that reads a project takes either `projectId` or the whole file as `project`. Kept
projects last as long as the server process (the 200 most recently used); on Cloudflare, 30 days
after they were last used.

Its instructions to agents are kept short (clients cut them off at about 2 KB); the full guide is
the resource `perfboard://docs/guide` (`src/guide.ts`).

It also serves the format as **resources**: `perfboard://docs/project-file` (the project file
format, field by field), `perfboard://docs/share-links` (the link format), `perfboard://parts`
(the whole parts catalog as JSON), and example projects: `perfboard://examples/555-led-blinker` (a
555 LED blinker with its schematic, wired perfboard and 400-hole breadboard) and
`perfboard://examples/555-led-blinker-stripboard` (the same circuit on a stripboard), read from
`../examples/`.

## Self-hosting over HTTP

`src/http.ts` runs the same server as plain Node, for a private deployment such as a container behind
an ingress. It serves stateless Streamable HTTP at `POST /mcp` and speaks plain HTTP, so put it behind a
TLS-terminating proxy. Who may call it is one of two things:

| Mode | Set | Callers send | Projects in progress and saved |
| --- | --- | --- | --- |
| **Each person's own key** | `PERFBOARD_SERVER_URL` to a [storage server](../server/README.md) with accounts (`AUTH=on`), and no `MCP_API_KEY` | the API key they made in the editor's account dialog | each person's own |
| **One shared key** | `MCP_API_KEY` | that key | shared by everyone who has it; a storage server, if set, must be without accounts |

With neither, it doesn't start.

From this repo, with Node 22 or newer:

```bash
cd mcp
npm install
npm run build
# each person's own key
PERFBOARD_SERVER_URL=http://127.0.0.1:8081 npm run start:http
# or one shared key
MCP_API_KEY="$(openssl rand -base64 32)" npm run start:http
```

Or as a container, from the repo root (the image is built on `node:26-alpine`):

```bash
docker build -f mcp/Dockerfile -t perfboard-mcp .
docker run -e PERFBOARD_SERVER_URL=http://perfboard-designer-server:8081 -p 8090:8090 perfboard-mcp
# or
docker run -e MCP_API_KEY=<at least 32 characters> -p 8090:8090 perfboard-mcp
```

BuildKit reads `mcp/Dockerfile.dockerignore` for `-f mcp/Dockerfile`. A remote podman build needs
`--ignorefile mcp/Dockerfile.dockerignore` as well.

Settings are environment variables:

| Setting | What it does | Default |
| --- | --- | --- |
| `MCP_API_KEY` | The shared key, at least 32 characters; the server exits at start if it's shorter. Unset, people use their own keys (needs `PERFBOARD_SERVER_URL`). | none |
| `PORT` | Listen port, an integer from 0 to 65535 | `8090` |
| `HOST` | Listen address | `0.0.0.0` |
| `PERFBOARD_EDITOR_URL` | Where share links open | the public editor |
| `PERFBOARD_MCP_SIMULATION` | `1` turns simulation on, as `create-server.ts` reads it | off |
| `PERFBOARD_IMAGE_URL` | `make_share_link`'s `image` | off |
| `PERFBOARD_PROJECTS_URL` | Stored projects (`make_share_link`'s `store`, `read_share_link`'s snapshot links) | off |
| `PERFBOARD_SERVER_URL` | The [project storage server](../server/README.md) (e.g. `http://perfboard-designer-server:8081`) that `save_to_server` saves boards to and the three tools below read from, so they show up in the editor's project list. With `MCP_API_KEY` unset it must have accounts. A server without accounts belongs on a private network. The stdio server reads it too. | off |

Unlike the stdio server, `PERFBOARD_IMAGE_URL` and `PERFBOARD_PROJECTS_URL` are off unless set here, and
an empty value or `off` does the same. Kept projects are in memory, so they're lost when the process
restarts.

Clients send the key with each request, as `Authorization: Bearer <key>` or `X-API-Key: <key>`, to
`/mcp` at the server's address. Requests without a good one get a 401. The other responses:

- `GET /healthz` answers `ok` without a key, for probes.
- Any other path is a 404, and a request to `/mcp` that isn't a POST is a 405.
- A body that isn't JSON is a 400; a body over 4 MiB is a 413.
- Each `/mcp` call writes one JSON log line with the tools it called, its size, its status and its time, and
  with people's own keys the username. Arguments and keys are never logged.
- On SIGTERM or SIGINT the server stops accepting connections, lets requests in flight finish for up to
  10 seconds, and exits 0.

### Connecting a client

The client has to be able to send a header with each request. **Claude Code:**

```bash
claude mcp add --transport http --scope user perfboard https://mcp.example/mcp \
  --header "Authorization: Bearer pbd_…"
```

Clients configured with JSON (Cursor, for one) take the address and the header:

```json
{
  "mcpServers": {
    "perfboard": {
      "url": "https://mcp.example/mcp",
      "headers": {"Authorization": "Bearer pbd_…"}
    }
  }
}
```

Clients that only sign in with OAuth and can't send a header (the claude.ai and ChatGPT connector settings,
for one) don't work with this server.

### People's own keys

- The storage server is asked whose a key is on every request, so a deleted key, and a blocked or removed
  account, stop at once. A *read* key isn't offered `save_to_server`.
- It lets nobody in when it can't be sure: 401 for a key that isn't one, 403 for a blocked account, 503 when the
  storage server can't be reached, has no accounts or answers oddly.
- Each person's projects in progress are their own: another's `projectId` is unknown. They're kept apart by the
  key's scope too, so a read key doesn't see, or push out, what was made with a read and write one. At most 50
  of them and 32 MiB for each, the least recently used going first, and all are dropped after a day unused.
- At most 4 requests at once per person (429 beyond). A request is one message: a JSON-RPC batch is refused.
- Keys being checked: 4 at once for an address and 32 in all (429, 503), and an address that has sent 30 bad keys
  in 15 minutes gets 429 for the rest of them. A key accepted in the last 24 hours is held by none of that, only by
  8 checks at once of its person's (429), so neither a stranger nor a neighbour behind the same address can hold it
  back; it's still checked every time. Behind a proxy set `TRUST_PROXY`, or everyone is one address.
- A board that's too big is refused: over 3000 wires or 1000 parts, wires that cross, touch or lie along each other
  more than 50,000 times or pass over more than 200,000 holes, parts piled into one another's holes, or another
  list (pads, labels, nets and so on) far past any real board's (`src/board-limit.ts`). So is an answer over 16 MiB.
- `make_share_link` takes no `editorUrl`: links open at `PERFBOARD_EDITOR_URL`, as a link carries the whole board
  to wherever it points.
- The server fetches nothing from an address a caller names, so nobody can use it to reach your network:
  `read_share_link` doesn't open `src=` links (the agent downloads the file and passes it as `project`), and
  `p=` and `live=` links only ever go to `PERFBOARD_PROJECTS_URL`. Links that carry the project in themselves
  (`z=`, `json=`) work as anywhere.

#### Processes, memory and limits

Each person's requests are served one at a time in a child process of their own (`dist/person-worker.js`, beside
`dist/http.js`), whichever of their keys they come with, so one person's board, however slow or big, holds up nobody
else. A process that takes longer than the deadline or more memory than its limit is ended: that request gets an
error saying so, the person's boards in progress are kept, and their next request starts a new one.

That contains a call that is slow, too big or crashes. It is no sandbox: the processes run as the same user as the
server, so code that got to run in one could do what the server can. They get none of the server's environment but
a few of Node's own settings (`PASSED_ON` in `src/person-pool.ts`).

| Setting | What it does | Default |
| --- | --- | --- |
| `TRUST_PROXY` | How many proxies are in front, each adding to `X-Forwarded-For` (behind one Caddy or nginx: `1`) | `0` |
| `MCP_WORKERS` | Child processes at once, so people being served at once. Past it the longest idle one ends; with all busy, 503. One idle for 5 minutes ends anyway. | `16` |
| `MCP_WORKER_MEMORY_MB` | Each process's JavaScript heap, at least 128 | `256` |
| `MCP_REQUEST_SECONDS` | A request's deadline | `60` |

The largest honest boards fit well inside the defaults: at the limits the auto-placer takes about 15 s.

Memory: the server itself is about 120 MB, an idle child process about 65 MB more, and one that has worked on a big
board up to about 420 MB with the default heap. Give the container a memory limit, and count
`200 MB + MCP_WORKERS × (MCP_WORKER_MEMORY_MB + 150 MB)` for the worst case. Past the limit Linux kills one of the
child processes first; should it kill the server, everyone's boards in progress are lost. For a few friends:

```yaml
    environment:
      MCP_WORKERS: "4"
    mem_limit: 2g
```

A small tool call costs about 1.8 ms this way, key check included (1.2 ms with the shared key, which serves
everything in one process), and a person's first call about 0.2 s more, to start their process.

There are no CORS headers, since nothing calls it from a web page.

## Hosting it on Cloudflare Workers

The public copy runs at `https://mcp.perfboarddesigner.com/mcp`; how to add it to Claude Code,
claude.ai, ChatGPT, Cursor and other clients is on https://perfboarddesigner.com/mcp-server/
(`../mcp-server/index.html`).

The same server also runs as a [Cloudflare Worker](https://developers.cloudflare.com/workers/),
so an MCP client can reach it over the web with nothing installed: Streamable HTTP at `/mcp`
(`src/worker.ts`). It's stateless, every request getting a fresh server, so kept projects can't
live in memory: each is kept in its own Durable Object (`ProjectHolder`), named by its
`projectId`, and forgotten after 30 days unused. Project ids are random, so they can't be guessed.
There's no sign-in: anyone with the address can use it.

The same Worker also serves two extras for the website, each off unless it's set up: accounts
([docs/accounts.md](../docs/accounts.md)) and the builds site, `https://builds.perfboarddesigner.com`
([docs/build-posts.md](../docs/build-posts.md)). `wrangler.toml` lists the D1 database and the R2 bucket the
builds site keeps its posts in. The first deploy makes both, but R2 has to be turned on for the Cloudflare
account before that. To host a copy without the builds site, remove those two bindings and the `builds.` route.

### Watching AI edits

The hosted MCP returns a read-only `previewUrl` from `new_project`, `create_circuit`,
`read_share_link` and `get_project`. You also get one when you start from a whole file in
`edit_project`, `validate_project` or `autoroute`. Ask the assistant to give you this link before it starts
editing and to keep using the same `projectId`. Anyone with the link can see the full file and
future updates until the working project expires after 30 days of MCP inactivity. Viewing alone
doesn't extend its lifetime. Keep the `projectId` private because it allows editing.

The viewer follows the latest layout and highlights changed parts and wiring. Select a view to
stay on it, or enable **Follow AI view** to switch automatically. **3D view** follows the physical
board or breadboard as it changes, keeping your camera angle, pan and zoom. Each saved batch appears together.
The recent edits list starts when you open the page. **Open a copy in the editor** takes a snapshot
you can edit independently. Use `make_share_link` for a finished project.

The website opens a WebSocket at `/watch` on its configured projects domain. `ProjectHolder`
keeps the viewing key separately from the project, sends a snapshot on connection and broadcasts
updates after saving. Hibernation lets the object sleep between edits. Reconnecting fetches the
latest state. The local stdio server keeps projects in memory and has no preview endpoint.

To try it locally, run these commands in separate terminals at the repo root, then connect an MCP
client to `http://localhost:8787/mcp`.

```sh
npm --prefix mcp run worker:dev -- --var PERFBOARD_EDITOR_URL:http://localhost:3000/app/
PERFBOARD_PROJECTS_URL=http://localhost:8787 npm start
```

### Board pictures

It also draws boards: `/render.svg?` followed by a share link's part after the `#` (`name=…&z=…`
or `json=…`; `src=` links aren't fetched) answers with an SVG picture of that board, drawn by the
editor's own board renderer (`../src/board-render/`) with the part icons baked in. `/render.png?`
with the same parameters answers with a PNG of it instead, for places that don't show SVG, such as
chat apps and link previews. An address says everything in its picture, so it's cached for good
(`src/image-requests.ts`).

The PNGs, from `/render.png` and `render_board`, are drawn from the same SVG by
[resvg](https://github.com/linebender/resvg), compiled to WebAssembly (`@resvg/resvg-wasm`,
MPL-2.0), so they come out the same from the Worker and from stdio (`src/board-png.ts`).
Drawing one takes around a tenth of a second of CPU for a small board, far more than the Workers
Free plan's 10 ms a request, so the hosted server needs a paid plan to draw them. So does
`autoroute`: the autorouter takes tens of milliseconds for a small board and up to a few seconds
for a big one; and `autoplace`, about half a second on its quick setting and two on its thorough one
(it has the autorouter judge each layout it tries). On Workers the clock stands still while code
runs, so the autorouter's time budget never cuts a thorough run short there: it always makes all its
tries, well within the paid plan's 30 s a request. The auto-placer's search, which would otherwise
never end there, also stops after a set number of steps (`STEPS_PER_MS` in
`../src/project-file/autoplace/search.ts`), about as many as a desktop PC takes in its time. The
hosted server makes quick layouts unless an agent asks for a thorough one (`autoplaceEffort` in
`src/worker.ts`), as its CPU time is paid for. When enabled, `simulate` takes hundredths of a second for a
beginner's circuit and tenths for a big one. A call may work out only so much (`SIMULATION_WORK` in
`src/tools/simulate-tool.ts`, counted in solved equations, not in time): a second or three at the
most on the hosted server, four times that on your computer. One that's cut short says so.

The Worker caches rendered pictures using the [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/)
for a year for `/render.*` and a day for snapshot pictures. Each snapshot request checks
the storage object before looking up any cached picture. The client receives `no-store`
for snapshot files and pictures so it sees deletions immediately. After a change to how boards are
drawn, old pictures stay until they expire or the zone's cache is purged in the Cloudflare
dashboard. The cache does nothing on the `workers.dev` address, only on the custom domains.

To find slow and failing requests, the Worker has Workers Logs on (`wrangler.toml`'s
`[observability]`), which Cloudflare keeps for 7 days: each request's path, CPU time and outcome,
with query strings left out (a picture's address carries the whole board), and for `/mcp` a line
naming the tools it called (`src/request-log.ts`, never their arguments). They keep each visitor's
IP address and rough location too, which the site's privacy policy says. Look in the dashboard's
Observability: `$workers.cpuTimeMs > 10000`, say, finds the requests that took over 10 s of CPU,
and each one's log line says which tool it was.

### Stored projects

A share link carries the whole project, so it works without any server, but it gets long. The
Worker can also store a project under a short id and serve it, at
`https://projects.perfboarddesigner.com` (the same Worker, at its own address so the storage could
move to a Worker of its own without breaking links). The editor requires sign-in to publish snapshots.
MCP clients can publish without signing in. The stdio server calls the hosted
`make_share_link` tool at `PERFBOARD_PROJECTS_URL/mcp` only when storage is requested. See [the share link formats](../docs/share-links.md).

| Request | Answer |
| --- | --- |
| `POST /projects` with `{"project": {…}, "id": "led-blinker", "name": "LED blinker"}` (`id` and `name` optional) | `{id, link, file, image, png}`: the id it got, a short editor link, the file and its pictures |
| `GET /projects?q=blinker&limit=20` | Stored projects matching the id or name, newest first, with links and a pagination cursor |
| `GET /<id>.json` | the project file |
| `GET /<id>.png`, `GET /<id>.svg` | pictures of it |

- **Ids** are lowercase letters, digits and dashes, made from the wanted id or else the name
  (`"Mágneses kapcsoló!"` → `magneses-kapcsolo`), at most 40 characters, ignoring case. If another
  board has that id, a few characters of the board's SHA-256 are added (`led-blinker-08196a`);
  matching boards can reuse an id only under the same ownership. With neither, the id is
  the hash. Ids shorter than 3 characters or naming the server's own addresses (`mcp`, `render`,
  `projects`…) always get the hash added.
- A snapshot is fixed. It expires after a year unopened. The owner of a website snapshot
  can also delete it from **My shared links**. MCP and legacy snapshots have no owner.
- Only valid project files are stored, as the editor reads them, up to 1 MB.
- The snapshot link is a `p=` share link (`…/app/#name=LED%20blinker&p=led-blinker`), which the
  editor opens from this storage without asking. Stored anywhere else (`PERFBOARD_PROJECTS_URL`),
  it's a `src=` link to the file instead, which any editor opens. Anyone with a link can read the
  board.
- Each stored project is a Durable Object (`StoredProjectHolder`) named by its id, so two boards
  stored at once can't both get an id (`src/stored-projects.ts`, `src/project-requests.ts`).
- `POST /projects` requires an allowed editor origin and a valid account session cookie.

#### Querying stored projects

The listing is public and requires no token. Deploy from `mcp/`:

```bash
npm run worker:deploy
```

Then query it:

```bash
curl 'https://projects.perfboarddesigner.com/projects?q=blinker&limit=20'
```

Omit `q` to list all indexed projects. Search matches a literal substring of the id or name
(ASCII case-insensitive). `limit` defaults to 20 and accepts 1–100. The response is
`{projects: [{id, name?, storedAt, link, file, image, png}], nextCursor}`; `storedAt` is the
original save time in Unix milliseconds. Pass `nextCursor` as the URL-encoded `cursor` query
parameter with the same `q` to get the next page; `null` means there are no more results.
Listings are not cached and do not extend projects' lifetimes.

The `StoredProjectIndex` Durable Object tracks new saves and removes expired projects. Existing
projects from before this index was deployed appear when saved again or read from their storage
object. This is not a complete historical inventory:
there was no central index before. Temporary MCP working projects are not included.

For local use, run `npm run worker:dev` and query `http://localhost:8787/projects`.

Try it locally (at http://localhost:8787/mcp):

```bash
npm run worker:dev
```

Publish it to your Cloudflare account (`npx wrangler login` once first):

```bash
npm run worker:deploy
```

Both build first; `worker:dev` serves stored projects at http://localhost:8787 too. `wrangler.toml`
is the Worker's config: its name, its domains, the Durable Object bindings and, in `[vars]`,
`PERFBOARD_EDITOR_URL` for where links open and `PERFBOARD_PROJECTS_URL` for where stored projects
are served. Then add it to a client by its
address:

```bash
claude mcp add --transport http perfboard https://perfboard-designer-mcp.<your-subdomain>.workers.dev/mcp
```

On the Workers Free plan a request gets 10 ms of CPU time, which checking a big board can run
over, and drawing PNGs and autorouting always do; the Paid plan allows far more.

## Publishing a release

The package is on npm as `perfboard-designer-mcp`, and the server is listed in the
[MCP Registry](https://registry.modelcontextprotocol.io) as `com.perfboarddesigner/mcp`, described
by `server.json`: the hosted address (`remotes`) and the npm package (`packages`). The registry
checks that `package.json`'s `mcpName` is that name, and that you own `perfboarddesigner.com`, by a
DNS TXT record on the apex domain holding a public key.

With Node.js 22+ and the MCP dependencies installed (`npm ci --prefix mcp` from the repo root),
run these commands from the repo root or `mcp/`:

```bash
npm run release:check  # optional local preview of the next patch
npm run release        # preview, then ask before publishing to npm
```

For a feature release use `npm run release -- minor`. For a breaking change use
`npm run release -- major`. Keep the space between `--` and the version type.
The same options work with `release:check`. The preview type-checks, builds and packs your current
working files in a temporary directory, then lists what will ship. It leaves `dist/` alone.

For a real release, the script checks `npm whoami` and the published version before building.
If npm returns `E401`, run `npm login` with a package maintainer account and retry.
Check the account, package, version and registry at the prompt. Press Enter to cancel.
Answer `y` to publish the tarball shown and complete npm's 2FA prompt if requested. Only after
npm succeeds does the script update `mcp/package.json`, `mcp/package-lock.json` and both versions
in `mcp/server.json`. It never commits, tags or pushes.

The hosted Worker and MCP Registry are separate. After an npm release, follow these steps.

1. Wait until `npm view perfboard-designer-mcp version` shows the new version.
2. If the server changed, preview the Worker with `npm run worker:check` from the repo root.
   Run `npm run worker:deploy` from the root or `mcp/` to deploy using `mcp/wrangler.toml`.
3. Run `npm run registry:check` from the repo root or `mcp/` to validate `server.json`, check
   the public npm package and test DNS login. Run `npm run registry:publish` to repeat these
   checks and immediately publish the listing. Both commands require
   [`mcp-publisher`](https://github.com/modelcontextprotocol/registry/releases) for validation.

Each command signs a timestamp using `~/.config/mcp-registry/key.pem` and gets a fresh
MCP Registry token for that run. It keeps the token in memory and leaves the CLI's cached
login alone. An expired token does not require a new key or a DNS change.

The key pair is made once with OpenSSL 3, its public half added as a TXT record on
`perfboarddesigner.com` (Cloudflare DNS); keep `key.pem` outside the repo:

```bash
openssl genpkey -algorithm Ed25519 -out ~/.config/mcp-registry/key.pem
echo "v=MCPv1; k=ed25519; p=$(openssl pkey -in ~/.config/mcp-registry/key.pem -pubout -outform DER | tail -c 32 | base64)"
```

## How things connect

Wires are insulated jumpers: a wire joins only the holes at its two ends. Running over a hole
doesn't connect it, and two wires crossing aren't shorted, so a crossing is fine (the editor marks
it so it doesn't pass for a joint, and the 3D view arches the upper wire). A hole takes one part's
pin or lead at most (a second part there is an error, as on a real board) plus any number of wire
ends, and everything in a hole is joined: to connect two parts, run a wire between their pins.
The exception is a part plugged into a female header (`female-header`), a module on headers say: with
every pin in one of its sockets it stands on the header, the 3D view shows it on top and the build
guide plugs it in after the test.

For `header-pins` and `female-header`, `add_part` and `update_part` accept `mounting: "bottom"`
to face the pins or sockets down on a perfboard or stripboard. Use `mounting: "top"` to return
to the component side (the default). Pin numbers and holes stay fixed. Only upward-facing
female headers accept parts placed above them. For these two header types, you can also use
`side` as an alias for `mounting`. If you provide both, they must match. The project stores
only `mounting` and omits it for the default top side.

A jumper can lie on the solder side (`side: "bottom"`, format version 9): it joins its end holes the same way but never crosses a top wire.
On a stripboard, every hole along a strip is joined up to the next cut, and a cut hole connects to
nothing. `get_nets` and `validate_project` work this out with the same code as the
editor's Nets panel, so they agree with what you see there.

## How it's built

`src/` is the server: `create-server.ts` puts it together, `server.ts` runs it over stdio, `http.ts` over HTTP and
`worker.ts` on Cloudflare (`request-log.ts` what it logs about each `/mcp` request), `tools/` holds the tools by group, `resources.ts`
the documents it serves, `project-handles.ts` the kept projects (and where they're stored; `people-store.ts` each person's over HTTP), `edit-ops.ts` and
`edit-project.ts` `edit_project`'s ops, `op-holes.ts` the holes they name, `layout-source.ts` which build a tool works on (the board or the breadboards), `tools/autoplace-tool.ts` `autoplace` (the editor's auto-placer, `../src/project-file/autoplace/`, placing what it finds as `edit_project`'s `add_part` by ref), `tools/autoroute-tool.ts` `autoroute` (the editor's autorouter, `../src/project-file/autoroute/`, with only its words here), `validate.ts` the checks (the board's own from the editor's shared checker, `src/project-file/board-checks.ts`, worded for agents by `problem-messages.ts`), `guide.ts` its instructions and
guide, `board-view/` the page `show_board` shows the board in (an MCP App; `view.ts` runs in the
client's frame and speaks the few MCP Apps messages it needs itself, so the page stays a few KB). Only the
Worker has `accounts/` and `build-posts/`, the website's two extras, which no tool uses. It builds on the editor's own pure code, all of it taken through `editor.ts`, the one file
that imports from `../src/`: the project file reader, share-link code, pin positions, nets
(`nets.ts`), wire crossings (`wire-crossings.ts`), the auto-placer (`autoplace/`) and the autorouter (`autoroute/`) in `../src/project-file/`, the part
definitions and part geometry in `../src/parts/`, and the board renderer (`../src/board-render/`)
for pictures of a board. That way it always agrees with the editor about the format, the parts and what's
connected. The editor never imports anything from here. `npm run build` bundles that code and the MCP SDK into
a single `dist/server.js` (and `dist/worker.js` for Cloudflare) with no runtime dependencies,
and bakes in the docs and examples it serves, the part icons its pictures embed and
`show_board`'s page (`board-view/view.html` with `view.ts` bundled for the browser into it). PNG pictures
also need resvg's WebAssembly, which the build copies beside them as `dist/resvg.wasm` (uploaded
with the Worker), and fonts, since resvg can't use the system's: Noto Sans and Noto Sans Mono,
cut down to the characters boards use, in `fonts/` (SIL Open Font License; `fonts/README.md`
says how to remake them). The Worker's bundle also has the builds site's style, script and fonts
(`../src/build-page/fonts/`), so it serves them itself.

| Command | What it does |
| --- | --- |
| `npm run build` | Bundle `dist/server.js` and `dist/worker.js` |
| `npm run typecheck` | Type-check the server and the editor code it imports |
| `npm run worker:dev` | Run the Cloudflare Worker locally, at http://localhost:8787/mcp |
| `npm run worker:deploy` | Publish the Worker to Cloudflare |
| `npm run release:check` | Preview the next npm package locally |
| `npm run release` | Preview and confirm an npm release (defaults to patch) |
| `npm run registry:check` | Validate the listing, npm version and MCP Registry login |
| `npm run registry:publish` | Run the checks and publish the MCP Registry listing |
| `npm run inspect` | Open the server in the [MCP Inspector](https://github.com/modelcontextprotocol/inspector) to try the tools by hand |

### Requirements and component identities

The shared reader supports files through format 15. Format 8 added optional `requirements`
and format 7 added project-scoped component `instanceId` fields. `edit_project` preserves all intended nets,
gives new parts fresh identities, and includes them in the requirement inventory without
assigning connections. Removed required parts remain reportable by identity, even if another
part reuses their reference name. The reader skips unrelated legacy `schematic` shapes.

The optional `schematic` introduced in format 15 does not raise a project's minimum format
version. It holds symbols, wires and net labels, each symbol sharing its part's `instanceId` (`src/project-file/schematic/`). While a project has one,
its connections are the project's requirements (`schematicRequirements()`), and `edit_project`
keeps the two in step after every change (`schematicInStep()`: symbols follow their parts' refs and
values); `expectNets` then only say what a call checks or routes, never replacing them.
`set_schematic` (`schematic-spec.ts`) reads the circuit an agent gives into the editor's own layout
(`layoutSchematic()`), so it needs no coordinates; pins are read as `expectNets` reads them, and by
the names a symbol gives them (a transistor's B, C and E). Its parts not on the board wait to be
placed: `add_part` with one's ref (and no `part`) places it as drawn, and the refs of parts still to
place are kept for them. Without a schematic, the same goes for the parts an imported netlist's
requirements plan. `get_schematic` reports it, `render_board`/`show_board` with `view: "schematic"`
draw it with the editor's schematic renderer.

When `requirements.validate` is true, checks also compare the board with the saved requirements:
missing components/pins, missing connections and unexpected joins are errors; incomplete coverage
is a warning and never described as a full requirement match. Unspecified pins remain unchecked.
`expectNets` given for a kept project are saved as its requirements (`withExpectedNets()` in
`project-source.ts`: each listed net a required net, every other pin required unused, as
`expectNets` means; checking stays as the project had it), replacing any saved before, so the
user's editor lists the nets the agent meant, ticks them off and can autoroute them; `[]` forgets
them and takes them out. While `expectNets` are given, checks go by them alone: the requirements
made from them would say the same again. A part whose two leads are alike (a resistor) is right either
way round, whichever lead `expectNets` name; a two-pin connector is held to its pins.
The project-format resource includes the requirement and schematic types.

Deploy this shared reader with the frontend before sharing version-8 files through hosted
storage. Embedded links remain usable without hosted storage.
