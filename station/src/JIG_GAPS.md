# JIG gaps found while building station models

Batch 1 was rebuilt on jig2 master f01fc06 (D-88..D-103); jig2 b832cf5 (D-104..D-106) closed gaps 1–4 and 6:
the stove door and piano panel are bevelled, the stove plinth and armchair use `squircle` sections, armchair buttons
and palm leaflets are placed with `on`, and the bookstall books and awning and the notice-board papers take their
colour per copy. With no helpers left, `tools/make_armchair1.mjs` was dropped: every model's `.jig` is the source (jig2 D-342).

## Gaps and bugs

| # | Gap / bug | Models | Wished-for JSON / note | In jig2 GAPS.md? |
|---|---|---|---|---|
| 59 | `"levels": true` (D-599) refuses a level that moves a node, and nodes placed `on` a surface move when that surface is reduced: part_head's features sit `on` the head, so its main mesh (most of its 30k triangles) cannot take `reduce` per level; only the hair could (30k → 24k), not worth it | part_head, prop_passenger, prop_staff | `on` (and `drop`) worked out at level 0 and kept for every level, so a level changes shapes only | no |
| 58 | An extrude outline whose last point repeats its first fails with a bevel ("cannot be triangulated (its edges cross)"), bakes without one (jig2 f91+). Fixed in the models (kit_door, prop_bench_upholstered); lint now flags it | prop_bench_upholstered, kit_door | the reader drops a closing point equal to the first, or says so plainly | no |
| 57 | f95 D-591 gives every live parameter a track, and the reader counts `seed`, `wear`, `rust` and `lit` live where they only reach placed stubs' `values` (per-copy colours) or placed lamps, which change the number of materials or lights, so the track can't be baked: 23 models broke until `"track": false` (D-596's way out). A per-copy parameter (`seed`) has no use as a slider track | 20 kits/props with `seed`; kit_weighbridge `wear`, prop_stove `rust`, bld_terrace and bld_warehouse `glow`, `lit` on veh_tram, veh_horse_tram, scn_hotel, scn_refreshment, scn_street_1890; `seed` off in all 126 models that have it (an int 0..999 seed track took prop_wine_rack from 3 to 22 s) | no track for `seed` (a well-known name meaning per copy), or a parameter the track can't follow gets none instead of an error | no |
| 56 | (Gaps 47–56: what the spec needs so `tools/features.mjs`, `tools/plan.mjs` and `tools/tables/*.mjs` can go; 2026-11-26. Densities, live hints, round shapes and the `stand`/`clear`/`support`/`hinge`/`smooth` helpers need no spec: their results are already in the models, so the model file can be the source.) No collider rule on a material: features.mjs sets `collider: false` on every node whose mesh uses `haze`/`ember` or a material named `ember*`/`haze*`/`flame*`/`soot*` | every model with flames or halos | `"physics": { "collider": false }` on a material (set once on mat_station's haze and ember) | no |
| 55 | A placed document's root body is ignored, so the scene restates each placed model's motion and mass (`SCENE_MOTION` in features.mjs) | scn_station | a placed document's `physics` motion and mass become the placing node's default `body` | no |
| 54 | A moving root body needs one scene root, and a joint needs a parent node, so features.mjs wraps the roots of every model with `motion`, `joints` or `wheels` in a new node (`wrap()`) | every moving or jointed model | the root body is the scene: any number of roots, and a joint on a root node joins to it | no |
| 53 | Lights are an index into the root `KHR_lights_punctual` list plus a recipe on the light, so features.mjs keeps that list by hand (`lamp`, `fire`, `candle` helpers; 22 tables) | lamps, stoves, fireplaces, vehicles, signals | `"light": { "type": "point", "color", "intensity", "range" }` written on the node's `JIG_recipe`; the bake builds the KHR list | no |
| 52 | No stroked or dashed outline: plan symbols build frames, rings, arc bands and dashes out of filled outlines and repeated boxes (`frame`, `ring`, `arcLine`, `dashed`, `dashedBox` in plan.mjs; bld_train_shed has its own dashes because plan.mjs's 0.025 m dashes vanish at 200 m) | all plan symbols (gap 23) | `line: w` on any extrude outline, open or closed (as a projection's `line`), and `dash: [on, off]` | no |
| 51 | Plan drawings have no place in the model's floor frame: plan.mjs hangs each under the root and undoes every parent's height and y scale by hand (`lift()`, a `shortcut:` that breaks under x/z turns) | every model with a `symbol` table (23) | a recipe `plan.draw` list, laid on the floor in the root frame: `{ "extrude", "at": [u, v], "repeat", "scale" }` (the tables' symbol row as the format) | no |
| 50 | No default footprint: plan.mjs adds a projection node (`OUTLINE()`) to every model, and a root above several roots so it has one node to project | every model | in the plan view, the reader draws the root's filled projection as a line, unless the model says `"outline": false` | partly: §5.10 projection |
| 49 | Placement items "make no geometry", so plan.mjs builds a frame or arrow mesh per clearance, opening, support and use point, with a `plan_<purpose>` material each, and must re-run whenever an item is added or removed | every model with items | in the plan view, the reader draws items in a standard colour per purpose (it already returns them with world matrices) | no |
| 49 | Putting a model on another's support means copying the support's height by hand (counter top 1.075, desk 1.05, trolley deck 0.455), so it goes stale when the host changes | scenes (booking hall, hotel, parcels) | a placed node `"on": { "support": "counter_top", "at": [u, v] }` resolved against the host's support item | no |
| 48 | No plan view in the spec: plan.mjs adds a `plan` param to every model and rewrites every body node's `visible` to `(…) * (plan == 0)` and `visible_for: ["plan"]`, so it must re-run after any change to root nodes; placed parts can't draw their own plan (gap 29) | every model | a well-known `plan` (§3.3): the reader hides the body and shows only plan drawings (gaps 49–51), placed documents' plans included | no |
| 48 | A clip on a live int that switches which lens glows fails the bake ("changes the number of nodes, materials or lights"), so a colour-light signal has no aspect clip and no point light | prop_signal_colour | clips over choice/int params that only swap material twins and light intensity | no |
| 47 | Plan colours don't reach placed models, and a model with its own materials gets duplicate plain plan materials (the `own` case in plan.mjs) | scene, models with own materials | a look over a subtree (gap 14) | yes: "A look over a subtree" |
| 47 | A kit can't carry loose loads: churns on `kit_milk_platform` are props, and a `kit_` may not place a `prop_`, so the scene places them on the `milk_deck` support | kit_milk_platform | a level exception for contents/loads, or leave it to scenes (done) | — (library rule) |
| 46 | Text `{expression}` can't format numbers (no zero padding, no fixed decimals): times are written `{floor(mm / 10)}{mod(mm, 10)}`, a fare can't show as 1.25 | prop_departure_board, prop_ticket_machine | a format in the braces (`{mm:02}`, `{fare:.2f}`) | no |
| 45 | No live placement along a path: escalator steps are placed on straight runs, so they don't round the curves where the incline meets the landings | kit_escalator | a repeat placed along a path by distance, live (`"along": { "path": …, "at": "travel + i * pitch" }`) | partly: 0.19 §7.5 `path_distances(step)` |
| 44 | No boolean / clip: a hole through a repeated floor finish (stair or lift opening) means splitting every board or flag round it by hand | kit_floor, bld_bike_garage (stairs pass through the deck above) | a node `"clip": box` or a boolean subtract on a subtree | no |
| 43 | No linkage or aim: a pantograph's arms are posed by trigonometry in `vars` (each arm's angle from the head height), not by saying which points they join | veh_electric_loco, veh_emu | a node that aims at another node (`"aim": "head"`) or a two-bar linkage helper | no (0.19 INDEX has none) |
| 42 | The bake is slow where a stub material differs per copy (`hash(i, seed)` in a stub's `values`): on bld_roundhouse (turntable + 13 kit_tracks) ~95 s of 400 s in `strip` + `structuredClone` under `finished` < `stubAt` < `meshAt`, 18 s cloning placed records in `place`; bld_turntable 64 s with per-plank colours, 36 s without. The roundhouse bakes in 5–6 min | bld_roundhouse, bld_turntable, kit_track | cache a stub's finished material by its evaluated values; clone placed records lazily | no |
| 41 | A clearance is a box: the turntable deck's sweep is a circle (the joint's inferred movement clearance is a box too) | bld_turntable | `"clearance": { "cylinder": { "radius", "height" } }` | partly: 0.19 §7.23.1 clearances had a `shape` key |
| 40 | A sunk model can't say it cuts the ground: the game's ground plane covers the turntable, traverser and ash pits (below y = 0) | bld_turntable, bld_traverser, kit_ash_pit, bld_metro_entrance | a placement item for a hole in the floor (`"opening": { …, "floor": true }`); scn_depot cuts its ground holes at the turntable and ash pit default sizes by hand | no |
| 39 | A unit placed in a row can't tell whether a neighbour brings the shared part: the steel and glass canopy-bay arms sit on the columns the bay places, so a row given `columns` 0 (a scene placing its own columns) gets no arms | kit_canopy_bay | the row passing its index and count to the unit, or an `ends` param on the bay for arms apart from columns | no |
| 38 | A repeat's copy 0 is checked even at count 0, so a part switched off by a count still needs valid sizes (shop window beside an end door clamped `max(0.4, x1 - x0)`) | kit_shopfront | skip size checks for copies a count of 0 leaves out | not checked |
| 37 | Nothing can sink below the model floor out of sight: the gasholder bell sinks only to ground level, not into its tank (no clip or cut below y 0) | bld_gasworks | a model `floor` cut / hide below a plane (like `cut`, but from below) | no |
| 36 | No `round()` in expressions: counts are written `floor(x + 0.5)` (DESIGN §3 says bays `round(length / bay)`) | prop_lockers, prop_lamp_rack, prop_oil_store and others | `round(x)` | yes: 0.19 §7.2.6 had `round` |
| 35 | Setts and cobbles are rows of courses with grooves for the joints, not single stones: real stones need textures or instancing (like brick courses and slates) | kit_road, kit_paving | textures, or cheap instancing of small shapes | — |
| 34 | A path `spiral` stays in its plane: a path can't rise as it turns (no helix), so curved stair rails are polylines | veh_horse_tram (stair) | a `rise` on `arc`/`spiral` (`"rise": h` over the turn) | no |
| 33 | (Hit again by roads: two models came out mis-wired by an off-by-one in `children`; the depot group wrote nested trees and flattened them, wished: a recipe `"tree"` of nested nodes.) Recipes refer to meshes, materials and nodes by index, so agents wrote them with a scratch helper that names them and numbers on save (offices, hotel and track groups each did) | Batch 7 props | refer to a mesh, material or child node by `name` | no |
| 32 | A choice can't switch a part between library materials (brass vs enamel): one mesh copy per finish, gated by count | prop_spittoon | a node or mesh `material` taking an expression or a per-option list | partly: 0.19 §7.21.6 `choose` / `index` picked one of several assets |
| 31 | A loft can't end on a node that moves (a live joint), so the wall telephone has no cord and the lifted receiver floats | prop_telephone | a loft end bound to a node (`"to": "receiver"`) and kept live | partly: 0.19 §7.16.1 `chain_loft` followed the bones of a chain of parts |
| 30 | `placement` can't change with a `kind`: the telephone mounts on `wall` and `surface` whatever its kind; tags too (workbench tagged lamp_room for both kinds) | prop_telephone | expressions in `placement` (`"mounts": "kind == 0 ? ..."`) or placement per option | not found in 0.19 §7.23 |
| 29 | plan.mjs hides every root child without items, so a `bld_` that places walls can't show their wall, window and door symbols (only `kit_wall` and `kit_canopy` are `PLACERS`); the house shows its projected outline only | bld_stationmaster_house | a table-row flag "placed parts draw their own plan" (plan.mjs: pass `plan` through, don't hide) — a station tool fix, not spec | n/a (tooling) |
| 28 | A copy hidden by `visible` 0 under a `visible_for` still counts in the plan projection, so pieces hidden by an expression must stay inside the footprint (kit_floor clamps its board and flag ends) | kit_floor; also parts gated by `visible: "kind == …"` (town buildings, worked round with counts) | hidden copies left out of projections unless `visible_for` names the key on them | no |
| 27 | Minimal repro `repros/bug27_visible.gltf` (2026-11-26): four boxes, `visible: max(mod(i, 2) == 0, show)`; the bake marks copies 1 and 3 hidden, `render.mjs --doc ../station/repros/bug27_visible.gltf` draws none of the four (without `visible` it draws all four). Expected: copies 0 and 2. **Bug** in jig2 `render.mjs` (three cases). (a) It ignores per-copy `visible` on repeated nodes: at baked values every copy shows, with `--set` every copy takes copy 0's visibility (bake and `jig.read` are right); repro `node tools/look.mjs prop_wine_rack --set fill=0.5 --set width=0.4 --set height=0.6` shows no bottles; sorting table and wardrobe use counts instead. (b) It frames hidden meshes, so `prop_lamp_ceiling` in plan renders as a speck. (c) `look.mjs kit_wall_section --set finish=render` draws the hidden string course. (c2) A `visible` testing a repeat `vars` value (`pick == k`) renders row 0's value on every row (departure board; testing the repeat's own index renders right). (e) Renders of prop_brochure_rack and prop_parcel_trolley show every leaflet and parcel that `stock` / `fill` hide in the bake; the rack's low rail shows in its plan render though `jig.read` doesn't draw it. (f) `look.mjs prop_tpo_apparatus --set arm=1` draws the arms folded; a bake with `arm=1` turns them. (d) Nodes the bake marks hidden (`KHR_node_visibility` false) inside placed documents are still drawn: `render.mjs --doc models/bld_stationmaster_house.gltf --set cut=2` shows ground-floor string courses and curtain rods above the cut; `kit_wall` alone renders right. Also a `visible` expression inside a nested repeat (halt shelter brackets, worked round with counts) | bld_stationmaster_house, bld_halt_shelter, prop_wine_rack, prop_lamp_ceiling | render and viewer honour hidden nodes at every depth | n/a (tooling) |
| 26 | A loft path `arc` places points 15° apart and the smooth curve through them bows off the circle: chairs set on the true circle missed a curved rail by ~0.1 m; worked round by writing each curve as 8 shorter arcs | kit_track, kit_points | a path arc that follows the true circle (or a `step` on the arc) | partly: 0.19 §7.5 `path_distances(step)` placed things along a host path |
| 25 | A path `arc` can't have radius 0 (straight), so track that is straight or curved by a param needs two meshes per part, switched by `count` | kit_track, kit_points | an arc with radius 0 (or ∞) is a straight piece of the same length | no |
| 24 | No value per choice option: a param that differs by `kind` is a nested `mix(mix(a, b, kind == 1), c, kind == 2)`; veh_loco writes about 20 of them | veh_loco, veh_carriage, motor vehicles (`(kind == 'a') * 1.2 + …` sums) | `pick(kind, a, b, c)` or a var table by kind | no (not in 0.19 INDEX) |
| 23 | Worked around in `tools/plan.mjs` (2026-11-26): no drawing symbols. Elements with a standard plan symbol draw it instead of (or beside) their projection, written as `SYMBOLS` in `plan.mjs`: wall section solid (poche) with the opening as a gap, window sill lines and glazing, door leaf at 90° with its swing arc, track as two rails, canopy column solid, roof and canopy bay dashed (above the cut), lamps as the IEC 60617 lamp, footbridge treads and walking arrow. No dashed or hidden line style, so dashes are repeated boxes | wall section, window, door, track, canopy column/bay, roof, lamps, footbridge | a line style on a projection (`"project": { …, "dash": [0.24, 0.21] }`), and a node's plan symbol as a variant the projection uses in place of its body | no |
| 22 | **Fixed in jig2** (2026-11-26, uncommitted at the time): the viewer keeps a `memo` across reads, skips `read()` when document and values are unchanged, and a selection swaps materials instead of rebuilding; `massOf` integrates each geometry once in its own frame; `geometry()` finds an evaluated shape's triangles across reads by its JSON. Scene: edit re-read 3.4 s → 0.22 s, click no read, load 3.6 s → 2.8 s. Was: The viewer is slow on the scene: loading takes ~3.6 s in `read()` alone, and **every click** (a selection) runs the full `update()` → `read()` of the whole scene with all its placed documents, then `draw()` disposes and rebuilds all 1979 geometries / 8059 meshes. Measured in Node on `scn_station` (2026-11-26): re-read 3.4 s; with a `memo` kept across reads 1.7 s; that 1.7 s is almost all physics (`massOf`'s per-triangle integrals, `jig.js` ~1196–1206, run for every collider of every placed body on every read); without physics and with a kept `memo`, 134 ms | scene (any document that places many) | (a) viewer: keep one `memo` Map while `files` are unchanged and pass it to `read` (placed docs are already memoized by doc + values, `jig.js:268`, but `memo` is new per call); (b) `select()` shouldn't re-read or rebuild: swap the selection material on the picked meshes; (c) physics: cache a mesh's mass properties in its own frame (transform them per collider), skip the integrals when the body states its mass and only volume > 0 is checked, or let the viewer read with physics off until a physics view needs it | no |
| 21 | **Closed** by jig2 §5.10 (D-186..D-196): each model's outline is a projection of its root (`visible_for` lets the hidden body count, keeps the plan drawings out), worked out at read time, so it follows every parameter and edit; `plan.mjs` only adds the node. Was: the outline traced once by `plan.mjs` and written in as numbers | every model (`plan`) | — | f39 |
| 20 | **Not reproduced** on jig2 as of 2026-11-26: `repros/bug20_orphan.gltf` (node 1 orphaned) bakes to valid JSON with node 1 written out; lint still flags orphans. Drop once confirmed on clock_wall. A node no scene or node refers to bakes as `"mesh": undefined`, which is not JSON, so the file can't be read back (lint catches the orphan first; the bake should refuse it or skip it) | found on clock_wall | an error at the orphan node's path, or leave it out | no |
| 19 | A text mesh's `{expression}` gives numbers only, so a word that changes per copy or per choice needs one mesh per word, each on its own node (gated by `count: "words == k"`): sign `words` (7 meshes), clock_wall Roman numerals (12 meshes and nodes), fire_buckets FIRE (one mesh per letter, to bend round the bucket) | prop_sign, prop_clock_wall, prop_fire_buckets | let `{}` take a row's text or a choice parameter's option name (`"text": "{words}"`), and a string-valued row key | no |
| 18 | Minimal repro `repros/bug18_stub_name.gltf` (2026-11-26): a stub `mantle` into mat_station `ember`; after `bake.mjs` the mesh uses a baked material named `ember`, the stub `mantle` is left unused. Expected: the finished material is named `mantle`. A baked stub material takes the library material's name, not the stub's: `prop_lamp_post`'s `mantle` stub (into `ember`) bakes as `"ember"` / `"ember (out)"`, so a game can't find the material by the name the model gives it (D-165 says the stub adds `name`) | every stubbed model (see `LIBRARY.md`) | the bake keeps the stub's `name` on the finished material and its variant copies | no |
| 17 | (Batch 7: sets on stubbed models can only change colours, so `kind`/count presets were dropped: prop_bed `single`, departure board `platform`, offices kind presets.) A stub material can't take a set's variant when the set changes which shapes are drawn (`sets/…: changes which shapes are drawn, so a stub material cannot take its variant`); own materials can. So these keep own materials instead of stubs into `mat_station`: chimney (`single`), roof (`both_ends`), wall_section (`door`), passenger (`lady`), sign (`bench`), carriage (`first`), wagon (`van`), clock_tower (`short`) | kit_chimney, kit_roof, kit_wall_section, prop_passenger, prop_sign, veh_carriage, veh_wagon, bld_clock_tower (`OWN_MATERIALS` in `tools/lint.mjs`) | map stub variants per stub material, as own materials are (D-60), not per shape matched in tree order | no |
| 16 | **Worked around in the models** (2026-11-24): each model draws its own plan under `plan` (gap 21 for the outline). Was: A model has no plan look of its own: `wall_section`, `window` and `door` can't carry their blueprint symbol, so the scene hides the window and door models, turns window sections plain (`"opening": "bo * (1 - bp * (bo == 1))"`) and adds symbol nodes (dark patch over the wall top, white frame, glass line; door leaf and swing arc on the floor) under every section, with the opening width (1.1 m), wall thickness (0.38 m) and hinge side copied in as numbers | scene | a model's own `plan` variant (a param or set the placing document can switch, e.g. `"values": { "look": "plan" }`), so each model draws its symbol from its own sizes | no |
| 15 | **Worked around in the models** (2026-11-24): each model draws its own plan under `plan` (gap 21 for the outline). Was: A placed model's footprint can't be asked for: the scene's blueprint footprints are bounds of each baked model worked out by a one-off script (and stretched by a `width`/`length` value), written in as numbers, so they go stale when a model changes; each placed node also has to be split into a model child and a footprint child to swap them | scene | a bounds built-in for a placed model, e.g. `"vars": { "fw": "bounds(model).w" }`, or a node `"proxy": "footprint"` that draws a model's bounds instead of it | no |
| 14 | **Worked around in the models** (2026-11-24): each model draws its own plan under `plan` (gap 21 for the outline). Was: A whole-document look (blueprint) has no material override: the scene switches its palette vars with `mix(colour, bp_…, view == 2)`, which reaches only colours passed in `values`; placed models' own colours (palm leaves, bookstall awning, fire buckets, piano stool) stay coloured in the blueprint, and there are no room labels or dimension lines (no text) | scene | a placed document's material tint/override, e.g. `"look": { "baseColorFactor": "bp_pale", "unlit": true }` on a node, applying to its subtree | no |
| 13 | (Hit again by bld_stationmaster_house: upper-storey walls are hidden by `visible: storeys > 1` instead of not built.) Showing or hiding a node by a param needs a `repeat` with `count: "view == 0"` on a group, and a node with `each` rows can't take a count too: the scene adds groups (`outside_only`, `not_on_plan`, `platform_wall`) and folds the end-wall choice into its child's count (`2 * max(e == 0, view != 1)`) | scene | `"shown": "view == 0"` on any node | no |
| 12 | Row text (D-112) is only a placed choice value, so it can't be compared: the scene's wall rows pick the section's `opening` and also gate the window and door placed in it (`count: "bo == 1"`), so they stay numbers. The wagon and passenger rows use option names | scene (back/front wall sections) | compare text with `==` / `!=` (`"bo == 'window'"`), or let a choice value in a row be used as its index in expressions | — |
| 11 | **Closed** by D-114 (jig2 f65d9c7); the wagon gable lost its middle point. Was: an outline of a straight edge and one arc piece (≤ 90°) whose ends land on the two corners merges to 2 points and fails "needs at least 3 points", though it encloses a D-shaped area | wagon (van gable: `[[-w,0],[w,0],{arc ra..180-ra}]`, worked round with a middle point `[0,0]`) | count the area, not the points, or keep a merged arc piece as 2 points | — |
| 10 | **Closed** by jig2 966cb5b (straight edges between arc ends are one edge); the wheel weight is bevelled again. Was: an extrude with `bevel` whose outline is two arc items (a crescent: `{arc r 0.52, 238..302}`, `{arc r 0.286, 302..238}`, bevel 0.01) fails with "cannot be triangulated (its edges cross)" at some sizes (wheel radius 0.6, 0.7) and bakes at others (0.55, 0.95); without the bevel it always bakes. The inset is far thinner than the shape | wheel (balance weight, bevel dropped) | repro: `node ../jig2/tools/bake.mjs models/wheel.gltf --set radius=0.6 --set weight=true` with `meshes.3.extrude.bevel=0.01` | — |
| 9 | **Closed** by D-109 (repeat `vars`), used by loco coupling rods. Was: no per-copy variables: a value derived from the copy index (a pot height `0.5 + 0.3 * hash(i, seed)`) used in several meshes and nodes has to be written out each time, or bound by a one-row `each` repeat under the copy (`{ "each": [{ "ph": "..." }] }`) | chimney | `"vars"` on a repeated node, seen in its subtree like a row key | — |
| 8 | **Closed** by D-107 (choice parameters, comparisons), used by passenger (outfit, hat, prop, pose), wall_section (`opening`) and forecourt_lamp (`pedestal >= 0.4`); the horse legs keep their `hind` row value. Was: no choice parameter: picking one of several hole layouts (wall: none / window / door) needs one mesh per layout, each gated by a repeat count built from `step()` (`step(0.5, opening) - step(1.5, opening)`). Same for picking a mesh per row: the horse legs draw the front or hind leg by two child nodes with counts `1 - hind` and `hind`; the forecourt lamp gates its pedestal with `step(0.4, pedestal)` | wall_section, horse, forecourt_lamp | an enum param, e.g. `{ "type": "choice", "options": ["plain", "window", "door"] }`, read as 0, 1, 2 in expressions, or comparison operators | — |
| 7 | A hole can't touch the outline, so an opening that reaches the bottom edge (fireplace arch) has to be drawn as a U-shaped outline instead of outline + hole | fireplace, clock_tower (door surround) | fine as is; jig2 says it already covers it (f21) | — |
| 5 | A loft with flutes can't blend into a plain circle of another point count, so a fluted shaft needs a separate collar mesh | lamp_post | documented (fade to depth 0); jig2 says it already covers it (f21) | — |

## Proposed spec additions and tools

1. **Closed** by D-108 (`arc` outline items, `center` on `circle`/`ellipse`/`squircle`); new models use them, the older hand-written arches still bake and stay. Was: **Arch / half-ellipse outline shorthand**: the arch handles (r × 0.5523, signed by direction) were worked out by hand
   six times (stove door, counter windows, fireplace opening and clock, piano panel, bookstall scallop), and three of
   the six were written with the wrong sign. E.g. an outline item `{ "arch": { "center": [x, y], "radius": [rx, ry], "from": 0, "to": 180 } }`, like the path arc. Batch 3 added nine more by hand (wall, window and door heads, door fanlight), plus off-centre round holes written as four smooth points (column spandrel, valance boards): `{ "circle": r }` has no centre, so a `"circle": { "center": [x, y], "r": r }` outline item would cover those. Batch 4 added more: dormer window, clock tower door and slit windows (arches); roof gable oculus (an off-centre circle hole).
2. **Closed** by `jig2/tools/strip.mjs`; `station/tools/recipe.mjs` stays for its one-item-per-line view. Was: **A `strip` command-line tool in jig2**: `jig.strip()` exists but there is no CLI for it, so reading a model's
   recipe needs a script (`station/tools/recipe.mjs` does it for now).
3. **Closed** by D-110, D-111 (cache arrays last; nodes and materials added after the cache are moved in front); every model rebaked. `station/tools/set.mjs` stays for path edits with lint and rebake. Was: **Recipe and cache in one file**: a baked `.gltf` is thousands of cache lines around a short recipe, and the bake
   reformats it, so `sed`-style edits break (stove: a silent no-op). `station/tools/set.mjs` works round it. Options:
   bake to `--bin` by default, or write the recipe first in the file. The station `scene.gltf` bakes to 37 MB of cache (35 placed models), which makes this pressing. Adding a node to a baked file also fails (baked items must come last): the cache has to be stripped first (`jig.strip`).

## Proposed model fixes

Done on 2026-11-22 with jig2 3e22594 (`text`, `dents`, round shapes, `visible`):

- **bench3**: quatrefoil arm window (four arc lobes); `middle_arms` (bool) picks armed or armless middle ends on long benches.
- **armchair1**: a dent under each button (same rows as the buttons).
- **lamp_wall**: brass smoke bell on a swan-neck stalk over the globe; flared globe rim crimped by 12 lathe dents.
- **churn**: local knock dents (lower body and shoulder, turned by `seed`) instead of an elliptical squash.
- **counter**: lettered TICKETS board over each window, raised panels beside the arch where the bay is wide enough.
- **clock_wall**: Roman numerals (text, IIII for four, read radially); ogee bracket with rosettes.
- **bookstall**: shelves lowered so the top row clears the awning; BOOKS & PAPERS in gilt text.
- **telegraph_desk**: operator's spindle-back chair (`chair`, bool).
- **canopy_bay**: places `kit_canopy_column` itself (`columns` 0 / 1 / 2); the scene sets 0, as it places its own row.
- **sign**: real lettering: `words` (choice) replaces the `letters` count; sets `platform` / `bench` pick a word.
- **chimney**: pots bored 0.34 m deep with a soot lining.
- **clock_tower**: louvred belfry openings high on each face of the shaft (when the shaft is over 4.5 m).
- **horse**: longer neck; traces from the hames back along the flanks; `stride` (live) swings diagonal leg pairs, `trot` clip.
- **hansom_cab**: `reins` (bool) from the perch to the bit of a horse placed at z = 2.85; the scene turns it on.
- **loco**: brass stanchions on the handrails; CANWELL nameplate on the driving splashers.
- **tender**: 60 seeded dents break up the fluted coal (new `seed`).
- **carriage**: `class` (int) numeral on every door, mirrored back on the far side so it reads; sets carry it.
- **track**: a steel running band on each rail head.
- **platform**: flags in stretcher bond (odd rows offset, half flags at the ends).
- **signal**: balance lever and weight on the post, down rod, operating wire over a pulley toward the box.
- **signal_box**: CANWELL on the nameboard; a second stair handrail; newel posts at both ends of each rail.
- **wagon**: drawhooks and three-link chains, W-irons round the axleboxes, brake levers with racks and blocks; the sheet sags between four ropes.
- **scales**: kilogram numerals every 30 kg.
- **fire_buckets**: FIRE in text, a letter per node round the bucket; bails pivot on side lugs and swing about x.

Still open (need a feature the spec or the library lacks, or a rebuild):

- **platform** brick courses: the library has a `brick` texture now; not used there yet.
- **roof**: cresting one piece repeated. (Slates: done, a `slate` texture staggered per course by `shift`.)
- **passenger**: rigid limbs, skirt and knees when sitting, hair, faces: wants the skin work (D-143..D-147).
- **hansom_cab**: solid body: an open front with a seat inside is a rebuild of the body.
- **carriage**: no interior behind the lit windows (the body is one closed loft; windows would need openings); tumblehome doors stop at the waist.
- **footbridge**: no half landing or roof; the lattice is ~1 m panels scaled to fit the span.
- **track**: straight only (no curves or points).
- **telegraph_desk**: instruments true to size, so small at diorama scale.
- **scales**: no seat (a sit-down weighing chair is a different machine).
- **loco**: inside cylinders, so coupling rods only; the nameplate's brass letters are faint against the red in renders.
- Notes, not faults: **dormer** `on_roof` set for placing on `roof`; **window**/**door** glowing glass wants a darkened base colour; **window** curtain pleats are squashed flutes.


Scene (`scene.gltf`): places 35 models by `uri`; hand-written.

- **view** param (outside / inside / blueprint), as the Station Builder mockup's three modes. Inside leaves out the roof, chimneys, canopy glass, footbridge, the platform-side wall with its fittings and the -x end wall, and shows the furnished rooms: booking hall (counter, clock, palm), first class (fireplace, armchairs, tea table, piano), third class (benches, stove, tea bar, notice board), partitions with doors. Blueprint, as the mockup: walls squashed to low white stubs (`scale` y 0.12), a see-through tint per room and on the platform, blueprint palette, a tile grid; every other placed object (furniture, platform fittings, signal box, clock tower) is drawn as its footprint, a see-through rectangle with a white edge; windows and doors are plan symbols (gap 16); no trains, cab, people, wall-hung lamps or clock, or lamp light. Works in the top view and in iso. Shots: `render.mjs --set view=inside --views iso --yaw 152 --zoom 1.9 --bg "#0a080e" --rig 0.35 --exposure 1.3`; `--set view=blueprint --views iso --yaw 152 --zoom 1.9 --bg "#123a5c" --rig 1.1 --exposure 1.1` (3d) or `--views top --zoom 1.15 --bg "#123a5c" --rig 1.2 --exposure 1.1`.
- Partitions are full-height wall sections (`wall_section` height min 3 m), not low cutaway walls; the telegraph desk and battery cabinet are still left out (the mockup's telegraph office is a planned room).
- The booking-hall counter was cut from 4.8 m to 3.6 m wide after the blueprint showed it in the swing of the third-class partition door. More model fixes from the plan are left for later.
- The blueprint grid floats at platform height (ph + 6 mm), so over the track and the ground it is a plane in the air, offset in iso.
- **Closed** by D-112: wagon kinds and passenger outfits, hats and props are rows of option names; the wall rows stay numbers (gap 12).
- **Closed** by D-113: `turn` is gone, `render.mjs --yaw/--zoom` turn and enlarge the view (`look.mjs` passes them on). `tools/crop.mjs` stays for cutting out a detail.
- **Closed** by D-113: the lamp post and wall lamp carry a `KHR_lights_punctual` point light (lamp post gated by `lit`); the gaslit look is `node tools/look.mjs scene --views iso --size 900 --bg "#0a080e" --rig 0.15 --exposure 1.4`. Light colour is static, so the lamps' `light_color` param tints the glass, not the light.
- **Closed** (f23 bugs): a colour expression in a core material slot is now an error; a var may be a colour list.

Found applying placement, physics, clips (`tools/features.mjs`, 2026-11-24):

- **Closed** by D-185 (jig2 f38): clips may drive every material twin in an extension (emissive strength included); stove and fireplace `flicker` on `glow` again, their fire lights flicker with it.
- **hollow shapes as solid hulls**: a churn, bucket or trunk hull is solid, so density × volume gives 5–20× the real mass; moving props state `mass` instead. A shell collider (or `thickness` counted in the volume) would let density work.
- **mirrored joint frames**: the battery cabinet doors and hansom cab wheels mirror with `scale` -1; their joints sit in a reflected frame, which engines may not take.
- **kits on a building** (roof, dormer, chimney): no `mounts` value fits a part stacked on another kit, so they have no `placement`.

## Decisions (2026-11-26)

How each open gap should be done, as asked one by one. Spec items are proposals for jig2 (not edited from here);
"station" items are ours to do.

- **48, 50** Plan view stays in tooling: `plan.mjs` keeps the `plan` param and the `OUTLINE()` node.
- **51** A node `"floor": true`: drops its parents' height and y scale and lies on y = 0 (replaces `lift()`). Items stay model meshes (49).
- **52** `line: w` on any extrude outline (open or closed) and `dash: [on, off]`.
- **47** A look over a subtree (already in jig2 GAPS.md).
- **28** A copy whose `visible` is 0 is left out of projections unless `visible_for` names the key on it.
- **29** Done. Station: a table-row flag "placed parts draw their own plan"; `plan.mjs` passes `plan` through. Replaces `PLACERS`.
- **56** `"physics": { "collider": false }` on a material; set on mat_station's haze and ember.
- **55** A placed document's root motion and mass are the placing node's default `body` (the node may override).
- **54** The scene is the root body: any number of roots, a joint on a root joins to it. `wrap()` goes.
- **53** Library light presets: lights live in mat_station (`gas_mantle`, `fire`, `candle`), nodes name one, with overrides.
- **41** `"clearance": { "cylinder": { radius, height } }`; revolute joints infer a cylinder sweep.
- **40** Placement item `"opening": { …, "floor": true }` cuts the ground.
- **46** Python-style formats in text braces: `{mm:02}`, `{fare:.2f}` (width, zero pad, fixed decimals).
- **36, 24** `round(x)` and `pick(kind, a, b, c)`.
- **32, 30** Expressions (or `pick`) in node/mesh `material` and in placement `mounts` / `tags`.
- **19, 12** Expressions may yield strings (`{pick(words, "WAITING", "BOOKING")}`, `{roman(i + 1)}`); row text compares with `==`.
- **13, 38** A node `"if": expr` leaves the subtree out (not built, checked or projected); size checks skip copies a count of 0 leaves out.
- **17** A set may change any param on a stubbed model; stub material values re-evaluate per variant.
- **33** Refer to a mesh, material or child node by `name`; the bake resolves indices.
- **44, 37** A node `"clip": { box | plane, "keep": "inside" | "outside" }` cuts its subtree. No general CSG.
- **26, 25, 34** True circular arcs; radius 0 is a straight of the same length; `rise: h` on arc / spiral.
- **45, 43, 31** All three: `along` path repeat (live), `"aim": "<node>"`, loft end bound to a node.
- **39** Done. Station: an `ends` param on kit_canopy_bay for arms apart from `columns`. No spec change.
- **27, 20, 18** Bugs: a minimal repro and expected result each, here, for jig2; station workarounds stay. Done: `repros/` (20 no longer reproduces).
- **42** Cache a stub's finished material by its evaluated values; clone placed records lazily.
- **Hollow shapes** A collider / volume `thickness` so density works; drop the stated masses once it lands.
- **Mirrored joints** Done: lint flags a joint in a mirrored frame; the 19 models (wheels, cabinet and range doors) moved the mirror scale and mesh/model onto a `<name>_mirror` child (exact, no 180° turn needed). Was: Station lint: no `scale` -1 on jointed nodes; mirror by a 180° turn or write the second part.
- **Kits on a building** A `roof` mount (or `on: <kit tag>`) for parts stacked on a kit.
- **35 and brick / slate / rust** Tiling textures in mat_station with a scale in `values`; geometry stays coarse.

## Status after jig2 f42 (2026-11-26)

jig2 built every decision above (draft f42, D-199..D-225; merged up to e3dd73f) and the station moved onto them
(tools 9be5cec, 5ed2765; models 5b67ab4, 1277bbd; tables 426914f).

**Closed**, with what replaced the workaround:

| Gap | Now |
|---|---|
| 12, 19, 46 | text values in expressions (`pick`, `name(choice)`, `roman`), `{mm:02}` / `{fare:.2f}`: sign, clock, fire buckets, departure board, ticket machine |
| 13 | `if: "storeys > 1"` on the house's upper storey |
| 17 | every model stubbed; sets restored (bed `single`, desk kinds, departure board `platform`); `OWN_MATERIALS` gone from lint |
| 18 | the finished material takes the stub's name |
| 20 | not reproduced: an orphan bakes to valid JSON (a later `mesh: undefined` bug, jig2 536f298, is fixed too) |
| 24, 36 | `pick(kind, …)` (veh_loco, veh_carriage, …), `round(x)` in 59 models |
| 25, 26 | kit_track / kit_points: one exact arc per rail, `length` with radius 0 for straight |
| 27 | render.mjs hides by the baked node visibility (all cases from one cause) |
| 28 | kit_floor's hidden-board clamps dropped (D-202), tiles cut by `clip` |
| 29 | `plan` table row (`'own'` or `{ parts }`) instead of `PLACERS` |
| 30 | telephone mounts and workbench tags by kind |
| 31 | telephone cord: a loft `to` the receiver |
| 32 | spittoon `material: "pick(finish, 'brass', 'enamel')"` |
| 33 | names may stand for indices (D-215); no model rewrite needed |
| 34 | horse tram stair rail: an arc with `rise` |
| 38 | kit_shopfront clamp dropped (count 0 checks no copy) |
| 39 | kit_canopy_bay `ends` |
| 40, 41 | floor-pit openings (turntable, traverser, ash pit); the turntable's sweep a cylinder clearance |
| 42 | stubs made once per values (jig2), clip keys bake the clean recipe; long clips keyed at 2–15 fps (roundhouse 105 → 21 s) |
| 43 | pantographs with `aim` |
| 44 | kit_floor opening by a `clip` box |
| 45 | escalator steps `along` the step chain |
| 47 | `materials` over a subtree exists (D-201); plan.mjs's `own` case kept, as it is no simpler with it |
| 51, 52 | plan drawings `floor: true`; lines and dashes with `line` / `dash` |
| 53 | light presets in mat_station |
| 54, 55, 56 | no `wrap()`, no `SCENE_MOTION`, `collider: false` on haze and ember |
| hollow shapes, mirrored joints, kits on a building | `thickness`; `<name>_mirror` children (lint); `roof` mount |

**Status after jig2 f47 (2026-11-29).** Every gap above is closed; nothing is open in jig2 for the station.

| Gap | Closed by |
|---|---|
| a placed model's stubs resolved from the placing document's folder (`repros/bug_stub_folder.gltf`) | D-258: a relative uri resolves next to the document that names it (glTF's rule) |
| a clip did not drive a stub's values (`repros/bug_stub_clip.gltf`) | jig2 1b78169: a clip key's bake writes the finished stub materials; lens and ember glow animate |
| a material named in an expression was ambiguous in a baked, placed model | jig2 f148d87: names skip the cache; prop_passenger's collar picks by name again |
| 35a, a texture a value turns off | D-259: a twin on a texture slot (`"/normalTexture": "tile > 0"`) leaves it out at 0 |
| 35b, a normal map's strength as a twin | already f46: any number at a pointer is a twin (`"/normalTexture/scale"`) |
| 37, a cut that follows live moves | D-261, D-263, D-264: a clip a live parameter moves under is written as `JIG_clip` and cut at run time (the gasholder keeps its tall tank) |
| an opening that is a cylinder | D-260 |
| `on` a loft with `to` | D-262 |
| 48 (colour-light signal), 49 (support heights) | the aspect clip bakes; `drop` (f45) in five scenes |
| 48, 50 plan view | stays in station tooling (decided) |

Station work these open (in `TODO.md`): the turntable's pit opening as a cylinder; the tiled finishes turn their
texture off by a slot twin, and make_textures.mjs drops the white texel. Tooling note: once a headless render in
check.mjs hung to the 10-minute timeout (bld_train_shed; alone it takes 6 s).

New (2026-11-29): **`drop` is too slow for a whole vehicle.** Dropping veh_horse_tram (with two prop_horses) onto
kit_tram_track, or a bus onto kit_road, ran over 20 minutes and was stopped: contact casts every vertex of the dropped
shapes at the target's triangles, and a scene bake repeats it per clip key. Station: the buses sit at the road's
surface height measured once (0.064 at z -2.6 on a 9 m road, 0.068 at z -1.8 on 7.3 m); light props (bell, bag, churns,
kettle, display case, machines) drop fine. Wished: contact against a coarse proxy (bounds, or the lowest points only),
or a drop that is worked out once per bake rather than per clip key.

