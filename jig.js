// JIG 0.1 reader and baker. Pure: a glTF document with the JIG_recipe extension + parameter values in, a plain
// shape description (read) or the baked glTF (bake) out. No three.js here.

import * as JM from './jmath.js?v=e1e3225'; // D-357: the same bits in every engine
export const VERSION = '0.1';
export const EXT = 'JIG_recipe';
export const UNITS = ['m', 'deg', '%', 's']; // draft f25: a value is stored in its unit; % is a 0..1 fraction shown as 0..100
export const LIMITS = { copies: 100000 }; // draft f52 (D-297): copies one read may build, an error at the slot that crosses it; no triangle cap

// Read a document. `values` overrides parameter values by name (over baked_values, over defaults).
// Returns { params, vars, floor, meshes, nodes, instances, tree, skins } or throws an Error whose message starts with
// the JSON path. `meshes` are the evaluated recipe meshes, then those of placed documents (draft f10);
// `instances` are { node, mesh, matrix, rec, model } for every shape drawn in the default scene, matrix = world
// transform, column-major as in glTF; `node` is the node of this document that draws or places it.
// `files` (draft f10): file name -> document, for a model's relative `uri`; names are relative to the outermost
// document's folder, and `dir` is this document's folder in those terms ('' for the outermost, '../models/' for one
// placed from there), so a placed document's own uris resolve next to it (loadFiles names them the same way).
export function read(doc, values = {}, { files = {}, stack = [], rest = false, memo = new Map(), dir = '', physics: withPhysics = true } = {}) {
  need(isObj(doc), '', 'document must be an object');
  need(isObj(doc.asset) && doc.asset.version === '2.0', '/asset/version', 'must be "2.0" (a glTF 2.0 document)');
  need(Array.isArray(doc.extensionsUsed) && doc.extensionsUsed.includes(EXT), '/extensionsUsed', `must list "${EXT}"`);
  need(!(Array.isArray(doc.extensionsRequired) && doc.extensionsRequired.includes(EXT)), '/extensionsRequired',
    `must not list "${EXT}", so a baked file loads in every glTF tool`);
  const self = doc; // draft f42 (D-215): names become indices here; the document as given is the one a model may not place
  doc = byName(doc);
  const rat = `/extensions/${EXT}`;
  const r = doc.extensions?.[EXT];
  need(isObj(r), rat, 'must be an object');
  only(r, ['version', 'params', 'sets', 'vars', 'functions', 'floor', 'meshes', 'models', 'skins', 'clips', 'poses', 'expressions', 'placement', 'physics', 'baked_values', 'baked_set'], rat);
  need(r.version === VERSION, `${rat}/version`, `must be "${VERSION}"`);

  need(r.params === undefined || isObj(r.params), `${rat}/params`, 'must be an object');
  const baked = r.baked_values;
  need(baked === undefined || isObj(baked), `${rat}/baked_values`, 'must be an object');
  for (const name of Object.keys(baked ?? {})) {
    if (!name.startsWith('//')) need(Object.hasOwn(r.params ?? {}, name), `${rat}/baked_values/${name}`, 'is not a parameter');
  }
  const params = {};
  for (const [name, p] of Object.entries(r.params ?? {})) {
    const at = `${rat}/params/${name}`;
    need(/^[a-z_][a-z0-9_]*$/.test(name), at, 'name must be lower_snake_case');
    need(isObj(p), at, 'must be an object');
    need(p.type === undefined || ['int', 'bool', 'color', 'choice'].includes(p.type), `${at}/type`, 'must be "int", "bool", "color" or "choice" (leave it out for a number)');
    need(p.doc === undefined || typeof p.doc === 'string', `${at}/doc`, 'must be a string'); // draft f25: hints, no effect on the model
    for (const k of ['label', 'group']) need(p[k] === undefined || (typeof p[k] === 'string' && p[k].trim() !== ''), `${at}/${k}`, 'must be a non-empty string'); // draft f54 (D-307, D-309)
    need(p.live === undefined || p.live === true, `${at}/live`, 'must be true, or left out'); // draft f26 (D-131): checked below
    if (p.type === 'choice') { // draft f21: one of named options, its index 0, 1, ... in expressions
      only(p, ['type', 'options', 'default', 'doc', 'label', 'group', 'live'], at);
      need(Array.isArray(p.options) && p.options.length >= 2 && p.options.every((o) => typeof o === 'string' && o !== ''), `${at}/options`, 'must be a list of at least 2 non-empty strings');
      need(new Set(p.options).size === p.options.length, `${at}/options`, 'must not repeat an option');
      need(p.options.includes(p.default), `${at}/default`, `must be one of ${JSON.stringify(p.options)}`);
      if (baked) need(p.options.includes(baked[name]), `${rat}/baked_values/${name}`, `must be one of ${JSON.stringify(p.options)} (baked_values holds every parameter)`);
      const v = values[name] ?? baked?.[name] ?? p.default;
      need(p.options.includes(v), `${rat}/params/${name}`, `value must be one of ${JSON.stringify(p.options)}, is ${JSON.stringify(v)}`);
      params[name] = { ...p, value: v };
      continue;
    }
    if (p.type === 'color') { // draft f6: linear [r, g, b, a] in 0..1, as glTF's baseColorFactor; a vec4 in expressions (D-91)
      only(p, ['type', 'default', 'doc', 'label', 'group', 'live'], at);
      need(isColor(p.default), `${at}/default`, 'must be a color: linear [r, g, b, a], numbers 0..1');
      if (baked) need(isColor(baked[name]), `${rat}/baked_values/${name}`, 'must be a color: linear [r, g, b, a], numbers 0..1 (baked_values holds every parameter)');
      const v = values[name] ?? baked?.[name] ?? p.default;
      need(isColor(v), `${rat}/params/${name}`, `value must be a color: linear [r, g, b, a], numbers 0..1, is ${JSON.stringify(v)}`);
      params[name] = { ...p, value: [...v] };
      continue;
    }
    if (p.type === 'bool') { // D-47: true/false, 1/0 in expressions
      only(p, ['type', 'default', 'doc', 'label', 'group', 'live', 'track'], at);
      need(p.track === undefined || p.track === false, `${at}/track`, 'must be false, or left out (a bool track has one step)'); // D-356
      need(typeof p.default === 'boolean', `${at}/default`, 'must be true or false');
      if (baked) need(typeof baked[name] === 'boolean', `${rat}/baked_values/${name}`, 'must be true or false (baked_values holds every parameter)');
      params[name] = { ...p, value: !!(values[name] ?? baked?.[name] ?? p.default) };
      continue;
    }
    only(p, ['type', 'default', 'min', 'max', 'step', 'unit', 'doc', 'label', 'group', 'live', 'track', ...(p.type === undefined ? ['morph'] : [])], at);
    need(p.morph === undefined || p.morph === true, `${at}/morph`, 'must be true, or left out'); // D-252: checked by the bake
    need(p.track === undefined || p.track === false || (p.type === undefined && Number.isInteger(p.track) && p.track >= 1 && p.track <= 1024), `${at}/track`,
      p.type === 'int' ? 'must be false, or left out (an int track keys each whole value)' : 'must be a whole number of segments 1..1024, or false'); // D-356
    const int = p.type === 'int'; // draft f25: whole numbers, rounded half away from zero
    for (const k of ['default', 'min', 'max']) need(int ? Number.isInteger(p[k]) : typeof p[k] === 'number', `${at}/${k}`, int ? 'must be a whole number' : 'must be a number');
    need(p.min <= p.default && p.default <= p.max, at, 'needs min <= default <= max');
    need(p.step === undefined || (typeof p.step === 'number' && p.step > 0), `${at}/step`, 'must be a number > 0');
    need(p.unit === undefined || UNITS.includes(p.unit), `${at}/unit`, `must be one of ${JSON.stringify(UNITS)}`);
    if (baked) need(typeof baked[name] === 'number', `${rat}/baked_values/${name}`, 'must be a number (baked_values holds every parameter)');
    const v = values[name] ?? baked?.[name] ?? p.default;
    params[name] = { ...p, value: Math.min(p.max, Math.max(p.min, int ? Math.sign(v) * Math.round(Math.abs(v)) : v)) };
  }
  // D-96: well-known parameters a host may set by name; the reader checks their kind only, not what the model does.
  for (const k of ['seed', 'width', 'height', 'depth', 'wall', 'lod']) { // wall: draft f36, the thickness of the wall a model is mounted on
    const p = params[k], at = `${rat}/params/${k}`;
    if (!p) continue;
    if (k === 'lod') { // draft f25: 0 is full detail, higher is coarser; the model picks max
      need(p.type === 'int', `${at}/type`, 'is a well-known parameter (§3.3): must be an int parameter');
      need(p.min === 0, `${at}/min`, 'is a level of detail (§3.3): must be 0');
    } else if (k === 'seed') need(p.type === undefined || p.type === 'int', `${at}/type`, 'is a well-known parameter (§3.3): must be a number or int parameter');
    else {
      need(p.type === undefined, `${at}/type`, 'is a well-known parameter (§3.3): must be a number parameter');
      need(p.min > 0, `${at}/min`, 'is an extent in metres (§3.3): must be > 0');
    }
  }
  // Draft f8: named sets of parameter values, as OpenSCAD's parameterSets. A host applies one by passing its
  // values; the reader only checks them. A set may name some parameters only.
  need(r.sets === undefined || isObj(r.sets), `${rat}/sets`, 'must be an object');
  const sets = {};
  for (const [name, set] of Object.entries(r.sets ?? {})) {
    const at = `${rat}/sets/${name}`;
    need(name.trim() !== '', at, 'name must not be empty');
    need(isObj(set), at, 'must be an object of parameter values');
    for (const [k, v] of Object.entries(set)) {
      const p = params[k];
      need(p !== undefined, `${at}/${k}`, 'is not a parameter');
      need(p.type === 'bool' ? typeof v === 'boolean' : p.type === 'color' ? isColor(v) : p.type === 'choice' ? p.options.includes(v) : typeof v === 'number', `${at}/${k}`,
        p.type === 'bool' ? 'must be true or false' : p.type === 'color' ? 'must be a color: linear [r, g, b, a], numbers 0..1' : p.type === 'choice' ? `must be one of ${JSON.stringify(p.options)}` : 'must be a number');
    }
    sets[name] = set;
  }
  need(r.baked_set === undefined || Object.hasOwn(sets, r.baked_set), `${rat}/baked_set`, 'must name a set');
  const scope = Object.fromEntries(Object.entries(params).map(([k, p]) => [k, p.type === 'color' ? [...p.value] : p.type === 'choice' ? p.options.indexOf(p.value) : +p.value]));
  const choices = Object.entries(params).filter(([, p]) => p.type === 'choice').map(([k, p]) => [k, p.options]);
  if (choices.length) scope[CHOICES] = Object.fromEntries(choices); // draft f24 (D-115): for `opening == 'window'`

  // Sketch (draft f2): named expressions, in order; each sees the params and the vars before it. A var may hold a
  // color (vec4, D-91).
  need(r.vars === undefined || isObj(r.vars), `${rat}/vars`, 'must be an object');
  scope[USER] = functionsOf(r, params, `${rat}/functions`);
  scope[ROOT] = scope;
  // Draft f43 Q-1: hit(mesh, ...) builds recipe mesh `mesh` (index or name) at the parameters and vars, once.
  const hitMeshes = Array.isArray(r.meshes) ? r.meshes : [], hitGeo = new Map(), hitting = new Set();
  scope[HIT] = (ref, o, d) => {
    const i = typeof ref === 'string' ? hitMeshes.findIndex((m) => m?.name === ref) : ref;
    if (typeof ref === 'string') { if (i < 0 || hitMeshes.findIndex((m, k) => k > i && m?.name === ref) >= 0) throw new Error(`hit: "${ref}" must name exactly one recipe mesh`); }
    else if (!(Number.isInteger(i) && i >= 0 && i < hitMeshes.length)) throw new Error(`hit: ${JSON.stringify(ref)} is not a recipe mesh index 0..${hitMeshes.length - 1} or name`);
    if (!hitGeo.has(i)) {
      if (hitting.has(i)) throw new Error(`hit: mesh ${i} hits itself, directly or through other meshes`);
      hitting.add(i);
      try {
        const m = mesh({ ...hitMeshes[i], material: undefined }, scope, `${rat}/meshes/${i}`);
        if (m.to !== undefined || m.project) throw new Error(`hit: mesh ${i} depends on the scene (a loft's "to" or a projection)`);
        hitGeo.set(i, hitPrep(geometry(m)));
      } finally { hitting.delete(i); }
    }
    return rayHit(hitGeo.get(i), o, d);
  };
  const vars = {};
  for (const [name, e] of Object.entries(r.vars ?? {})) {
    if (name.startsWith('//')) continue;
    const at = `${rat}/vars/${name}`;
    need(/^[a-z_][a-z0-9_]*$/.test(name), at, 'name must be lower_snake_case');
    need(!(name in params), at, 'name is already a parameter');
    need(!Object.hasOwn(FUNCS, name), at, 'name is a built-in function');
    need(!scope[USER][name], at, 'name is a function');
    vars[name] = scope[name] = typeof e === 'number' ? e : Array.isArray(e) ? color(e, 4, scope, at) : value(e, scope, at); // a list: linear channels, as a color slot
  }

  // Draft f6: a core glTF material's JIG_recipe sets its color and factor slots; the core slots are the bake's
  // cache. A color is an expression giving a vec4 (D-91) or a list of linear channels, clamped to 0..1.
  need(doc.materials === undefined || Array.isArray(doc.materials), '/materials', 'must be a list');
  const materialAt = (m, i, scope) => {
    const x = m?.extensions?.[EXT], at = `/materials/${i}/extensions/${EXT}`;
    if (isObj(m)) noCoreExpr(m, `/materials/${i}`);
    if (x === undefined || isBaked(m)) return null;
    need(isObj(x), at, 'must be an object');
    return twinsOf(x, m, scope, at, ['physics']); // D-242: twins by pointer; physics: draft f37, read by physicsOf
  };
  // Draft f20 (D-104): a material is evaluated in the scope of each copy whose mesh uses it, as a mesh is (D-92).
  // materials[i] is material i at the first copy that uses it (at the parameters when none does); a copy where it
  // evaluates otherwise draws a finished material of its own (`placed`). `pending` holds the error of a material
  // that fails at the parameters, as it may need a copy's names.
  const pending = new Map();
  // Draft f34 (D-162): a stub takes its material from a library document; it draws as a finished material (stubAt).
  const isStub = (m) => isObj(m?.extensions?.[EXT]) && m.extensions[EXT].from !== undefined, stubUsed = new Set();
  const materials = (doc.materials ?? []).map((m, i) => {
    if (isStub(m)) return null;
    try { return materialAt(m, i, scope); } catch (e) { pending.set(i, e); return null; }
  });
  // D-243: a camera's twins, at the parameters (a camera belongs to no copy).
  need(doc.cameras === undefined || Array.isArray(doc.cameras), '/cameras', 'must be a list');
  const cameras = (doc.cameras ?? []).map((c, i) => {
    const x = c?.extensions?.[EXT], at = `/cameras/${i}/extensions/${EXT}`;
    if (isObj(c)) noCoreExpr(c, `/cameras/${i}`);
    if (x === undefined || isBaked(c)) return null;
    need(isObj(x), at, 'must be an object');
    return twinsOf(x, c, scope, at);
  });
  // Draft f59 (D-338): an OMI_environment_sky sky's twins, at the parameters (the sky belongs to no copy).
  const sx = doc.extensions?.[OMI_SKY], sat = `/extensions/${OMI_SKY}`;
  need(sx === undefined || (isObj(sx) && Array.isArray(sx.skies)), sat, 'must be { "skies": [...] }');
  const skies = (sx?.skies ?? []).map((k, i) => {
    const x = k?.extensions?.[EXT], at = `${sat}/skies/${i}/extensions/${EXT}`;
    need(isObj(k) && ['gradient', 'panorama', 'physical', 'plain'].includes(k.type), `${sat}/skies/${i}`, 'must be a sky with type "gradient", "panorama", "physical" or "plain"');
    noCoreExpr(k, `${sat}/skies/${i}`);
    if (x === undefined) return null;
    need(isObj(x), at, 'must be an object');
    return twinsOf(x, k, scope, at, [], SKY_RANGE);
  });
  // Draft f15 (D-92): a recipe mesh is evaluated in the scope of each copy that draws it, so it sees that copy's
  // indices and rows. meshes[i] is recipe mesh i at the first copy that draws it (at the parameters when none does);
  // a copy whose evaluated shape differs gets an entry after them. Equal evaluated shapes share one entry.
  const recipeMeshes = r.meshes === undefined ? [] : list(r.meshes, `${rat}/meshes`) /* D-166: a library may have none */, meshes = new Array(recipeMeshes.length), meshKey = new Map();
  const intern = (m, key, slot) => {
    if (!meshKey.has(key)) { meshKey.set(key, slot !== undefined && meshes[slot] === undefined ? (meshes[slot] = m, slot) : meshes.push(m) - 1); SHAPE_KEY.set(m, key); }
    return meshKey.get(key);
  };
  let own;
  const materialNames = (doc.materials ?? []).map((m) => (isBaked(m) ? undefined : m?.name)); // the cache's copies keep a stub's name (D-222)
  // Mesh record m drawn in material j of this document, in scope s: an own material, a copy's finished one, or a stub's.
  const withMaterial = (m, j, s, at) => {
    m.material = j;
    if (isStub(doc.materials[j])) { delete m.material; m.placed = stubAt(j, s); m.stub = j; stubUsed.add(j); } // stub: for the bake's variants (D-167)
    else if (materials[j] || pending.has(j)) {
      const o = materialAt(doc.materials[j], j, s);
      if (pending.has(j)) { pending.delete(j); materials[j] = o; }
      else if (JSON.stringify(o) !== JSON.stringify(materials[j])) {
        own ??= stack.length ? stripOnce(doc) : strip(doc); // the outermost document may be edited between reads
        const { extensions: { [EXT]: _, ...ext } = {}, ...rest } = structuredClone(own.materials[j]);
        const mat = slots({ ...rest, ...(Object.keys(ext).length && { extensions: ext }) }, o);
        delete m.material;
        m.placed = addPlaced(lift(mat, ownTexture(own), dir, at), physMaterial(doc.materials[j], j, s));
      }
    }
    return m;
  };
  // Recipe mesh i in scope s, evaluated once per distinct value of the names it reads: copies that differ only in
  // names it ignores (an `on` loft read by each of 100 copies, a sphere in a repeat) share one evaluation.
  // D-347, the fast live path: kept in `memo` under the document, so a host that passes the same `memo` to its next
  // read of the unchanged document evaluates no mesh again; a live parameter never reaches a mesh (§3.4).
  // Kept by the document's content, not its object: an editor changes its document in place, and a bake's clip and
  // track keys each bake a fresh copy. baked_values and baked_set are left out: no mesh reads them, only the values.
  const { baked_values: _bv, baked_set: _bs, ...recipeOnly } = self.extensions?.[EXT] ?? {};
  const print = `doc ${JSON.stringify([recipeOnly, { ...self.extensions, [EXT]: undefined }, self.nodes, self.materials, self.scenes])}`;
  const readsOf = [];
  let docMemo = memo.get(print);
  if (!docMemo) { // a document's versions: the newest 16 kept, so an editing host does not hold every one
    memo.set(print, (docMemo = new Map()));
    for (const k of [...memo.keys()].filter((k) => typeof k === 'string').slice(0, -16)) memo.delete(k);
  }
  const evaluated = docMemo.get('meshes') ?? docMemo.set('meshes', new Map()).get('meshes');
  // The names a mesh's evaluation can depend on: those its text reads, those the bodies of the recipe functions it
  // calls read (through further calls), and with hit every parameter and variable (hit reads the other meshes), as
  // §3.4's split counts them. The key must hold them all: the memo outlives a read (D-347).
  const fns = isObj(r.functions) ? r.functions : {};
  const readsOfMesh = (i) => {
    const texts = JSON.stringify(withRefs(recipeMeshes, i)).match(/"(?:[^"\\]|\\.)*"/g)?.map((q) => JSON.parse(q)) ?? [];
    const names = new Set(texts.flatMap(namesIn)), called = new Set();
    let hits = false;
    const visit = (src) => (src.match(TOKENS) ?? []).forEach((w, k, t) => {
      if (t[k + 1] !== '(') return;
      if (w === 'hit') hits = true;
      const f = Object.hasOwn(fns, w) && isObj(fns[w]) && typeof fns[w].return === 'string' ? fns[w] : null;
      if (!f || called.has(w)) return;
      called.add(w);
      namesIn(f.return).filter((n) => !(f.args ?? []).includes(n)).forEach((n) => names.add(n));
      visit(f.return);
    });
    texts.forEach(visit);
    if (hits) [...Object.keys(params), ...Object.keys(isObj(r.vars) ? r.vars : {})].forEach((n) => names.add(n));
    return [...names];
  };
  const meshIn = (i, s) => {
    readsOf[i] ??= readsOfMesh(i);
    const key = `${i} ${JSON.stringify(readsOf[i].map((n) => s[n]))}`;
    if (!evaluated.has(key)) evaluated.set(key, mesh(recipeMeshes[i], s, `${rat}/meshes/${i}`, materialNames, undefined, recipeMeshes));
    return evaluated.get(key);
  };
  // D-211: a material a mesh picks by expression may be used at other values, by a copy with names of its own (a
  // repeat's index): what this read uses no copy of is checked in the scope of the first such copy, not the document's.
  let pickScope;
  const meshAt = (i, s) => {
    const rm = recipeMeshes[i]?.material;
    if ((typeof rm === 'string' || (isObj(rm) && Object.values(rm).some((v) => typeof v === 'string'))) && pickScope === undefined) pickScope = s;
    const m = { ...meshIn(i, s) }; // withMaterial sets this copy's material on it
    if (m.material !== undefined) withMaterial(m, m.material, s, `${rat}/meshes/${i}/material`);
    if (m.parts) m.parts = m.parts.map((p) => withMaterial({ faces: p.faces }, p.material, s, `${rat}/meshes/${i}/material`)); // f62
    return intern(m, `${i} ${JSON.stringify(m)}`, i);
  };
  // Draft f42 (D-201): a node's `materials` maps material names, or "*", to a material of this document, for every
  // shape at and below the node, placed documents included; per shape the nearest map naming its material (or "*")
  // decides. `maps` lists the maps above a node, nearest first, each with the scope of its node.
  const mapsOf = (x, s, xat, maps) => {
    if (x?.materials === undefined) return maps;
    need(isObj(x.materials), `${xat}/materials`, 'must be an object: material name (or "*") -> material of this document');
    const map = new Map(Object.entries(x.materials).filter(([k]) => !k.startsWith('//')).map(([k, v]) => [k, materialOf(v, materialNames, s, `${xat}/materials/${k}`, false)]));
    return [{ map, s, at: `${xat}/materials` }, ...maps];
  };
  // Mesh mi drawn in the material the nearest map gives its material's name, or undefined when no map names it. A
  // record a map decided is marked `mapped`, so the maps above it, inside a placed document too, leave it.
  const remat = (mi, maps) => {
    const m = meshes[mi];
    if (!maps.length) return undefined;
    const swap = (x) => { // x's material as the nearest map gives it, or undefined (f62: the shape's and each part's)
      if (x.material === undefined && x.placed === undefined) return undefined;
      const name = x.placed !== undefined ? placed[x.placed].name : materialNames[x.material];
      for (const { map, s, at } of maps) {
        const j = (name === undefined ? undefined : map.get(name)) ?? map.get('*');
        if (j === undefined) continue;
        const { material: _, placed: __, stub: ___, ...shape } = x;
        return withMaterial(shape, j, s, at);
      }
      return undefined;
    };
    const main = swap(m), parts = m.parts?.map((p) => swap(p) ?? p);
    if (!main && !parts?.some((p, k) => p !== m.parts[k])) return undefined;
    const o = { ...(main ?? m), ...(parts && { parts }) };
    return intern(o, `mapped ${JSON.stringify(o)}`);
  };

  // Draft f10 (D-72..D-74): other JIG documents, placed by nodes with their own parameter values. Embedded as
  // `document`, or a `uri` as glTF's: a data: URI or a file name looked up in `files`.
  need(r.models === undefined || Array.isArray(r.models), `${rat}/models`, 'must be a list');
  const valueSinks = new Map(); // draft f26: placed values that reach a bake slot of the placed document, path -> expression
  const skinnedPlaced = new Set(); // draft f26 (D-134): nodes placing a document with skins
  const placed = [], placedKey = new Map(); // draft f10 (D-78): materials of placed documents, as finished glTF materials
  const placedPhys = []; // draft f37: each placed material's physical material (library or placed document's), or null
  // Draft f11: the textures those materials use, each { texture, image, sampler } with the image's uri made relative
  // to the outermost document's folder (`dir`); a placed material's texture slots index this list.
  const placedTextures = [], textureKey = new Map();
  const lift = (mat, lookup, dir, at) => {
    for (const slot of textureSlots(mat)) {
      const { texture, image, sampler } = structuredClone(lookup(slot.index));
      need(typeof image?.uri === 'string', at, "a placed document's image needs a uri");
      if (!/^([a-z][a-z0-9+.-]*:|\/)/i.test(image.uri)) image.uri = dir + image.uri;
      const e = { texture, image, ...(sampler && { sampler }) }, key = JSON.stringify(e);
      if (!textureKey.has(key)) textureKey.set(key, placedTextures.push(e) - 1);
      slot.index = textureKey.get(key);
    }
    return mat;
  };
  const addPlaced = (mat, phys = null) => {
    const key = JSON.stringify([mat, phys]);
    if (!placedKey.has(key)) { placedKey.set(key, placed.push(mat) - 1); placedPhys.push(phys); }
    return placedKey.get(key);
  };
  // Draft f23 (D-113): the document's own KHR_lights_punctual lights (static glTF values), then those of placed
  // documents, equal ones shared. A node's recipe `light` picks one of its own.
  const lx = doc.extensions?.[KHR_LIGHTS], lat = `/extensions/${KHR_LIGHTS}`;
  need(lx === undefined || (isObj(lx) && Array.isArray(lx.lights)), lat, 'must be { "lights": [...] }');
  const lights = (lx?.lights ?? []).filter((l, k) => {
    need(isObj(l) && ['point', 'spot', 'directional'].includes(l.type), `${lat}/lights/${k}`, 'must be a light with type "point", "spot" or "directional"');
    return !isBaked(l);
  }), ownLights = lights.length, lightKey = new Map();
  // Draft f53 (D-303): the document's credit, its asset's KHR_xmp_json_ld packet; placed documents' join `credits`.
  const xp = doc.asset.extensions?.[XMP]?.packet, packets = doc.extensions?.[XMP]?.packets;
  need(xp === undefined || (Array.isArray(packets) && Number.isInteger(xp) && isObj(packets[xp])), `/asset/extensions/${XMP}/packet`, `must be an index into /extensions/${XMP}/packets`);
  const credit = xp === undefined ? undefined : packets[xp], credits = credit ? [credit] : [];
  const addLight = (l) => {
    const key = JSON.stringify(l);
    if (!lightKey.has(key)) lightKey.set(key, lights.push(l) - 1);
    return lightKey.get(key);
  };
  // Draft f24 (D-119, D-242): a light's twins, evaluated in the scope of the node that picks it; the evaluated light
  // is a baked one, equal ones shared.
  const lightOf = (k, s, at) => {
    const l = lights[k], x = l.extensions?.[EXT], xat = `${lat}/lights/${k}/extensions/${EXT}`;
    if (x === undefined) return k;
    need(isObj(x), xat, 'must be an object');
    const { [EXT]: _, ...ext } = l.extensions, o = structuredClone({ ...l, extensions: ext });
    if (!Object.keys(ext).length) delete o.extensions;
    let tw;
    try { tw = twinsOf(x, l, s, xat); } catch (e) { throw new Error(`${e.message} (at ${at})`); }
    return addLight(slots(o, tw));
  };
  // D-246: a node's light from another document, `{ "from": { "uri", "light" } }`: a core light there named by its glTF
  // name, read at that document's own values, as a material stub is (D-162); pointer twins beside it override it in
  // the node's scope. The evaluated light is a baked one, equal ones shared.
  const lightFrom = (x, s, at) => {
    need(isObj(x), at, 'must be a light index or { "from": { "uri", "light" } }');
    const fat = `${at}/from`;
    need(isObj(x.from), fat, 'must be { "uri": …, "light": … }');
    only(x.from, ['uri', 'light'], fat);
    const lib = resolve(x.from.uri, `${fat}/uri`, `${fat}/uri`), name = x.from.light;
    need(lib.doc !== self && !stack.includes(lib.doc) && stack.length < 16, `${fat}/uri`, 'refers to itself, or nests deeper than 16');
    need(typeof name === 'string' && name !== '', `${fat}/light`, 'must be a light name');
    const names = (lib.doc?.extensions?.[KHR_LIGHTS]?.lights ?? []).map((l) => (isBaked(l) ? undefined : l?.name)), k = names.indexOf(name);
    need(k >= 0, `${fat}/light`, `no light "${name}" in ${lib.label}`);
    need(names.indexOf(name, k + 1) < 0, `${fat}/light`, `more than one light "${name}" in ${lib.label}`);
    let sub;
    try { sub = readOnce(lib.doc, {}, { files, stack: [...stack, self], dir: lib.dir ?? dir }); } catch (e) { need(false, fat, `in ${lib.label}: ${e.message}`); }
    const base = structuredClone(sub.ownLight(k));
    return addLight(slots(base, twinsOf(x, base, s, at, ['from'])));
  };
  // A document by `uri` as glTF's: a data: URI holding the JSON, or a file name looked up in `files`.
  const resolve = (uri, at, label) => {
    uriRule(uri, at);
    const data = /^data:[^,]*?(;base64)?,(.*)$/s.exec(uri);
    if (data) {
      try { return { doc: JSON.parse(data[1] ? atob(data[2]) : decodeURIComponent(data[2])), label }; }
      catch (e) { need(false, at, `is not a JSON document: ${e.message}`); }
    }
    const name = joinUri(dir, uri);
    need(Object.hasOwn(files, name), at, `no file "${uri}" next to this document`);
    return { doc: files[name], label: uri, dir: name.slice(0, name.lastIndexOf('/') + 1) };
  };
  // A placed or library document, read once per values within the outermost read: 6820 reads of one library in the
  // station scene. The result is shared, so a caller that changes its records copies them first.
  const readOnce = (d, vals, opts) => {
    const byDoc = memo.get(d) ?? memo.set(d, new Map()).get(d), key = `${opts.stack.length} ${!!opts.rest} ${JSON.stringify(vals)}`;
    if (!byDoc.has(key)) byDoc.set(key, read(d, vals, { ...opts, memo }));
    return byDoc.get(key);
  };
  // D-221: a document stripped once within the outermost read (a library read at 1000 values stripped it 1000 times);
  // callers copy what they change.
  const stripOnce = (d) => {
    const byDoc = memo.get(d) ?? memo.set(d, new Map()).get(d);
    if (!byDoc.has('strip')) byDoc.set('strip', strip(d));
    return byDoc.get('strip');
  };
  const stubKey = new Map(); // stub and its values -> its finished material in `placed`
  // Draft f34 (D-162..D-166): stub material j, in scope s, as the index of a finished material in `placed`: the
  // library's material named `from.material`, whole, read at the stub's `values` over the library's defaults.
  const stubAt = (j, s) => {
    const x = doc.materials[j].extensions[EXT], at = `/materials/${j}/extensions/${EXT}`, fat = `${at}/from`;
    only(x, ['from', 'values'], at);
    need(isObj(x.from), fat, 'must be { "uri": …, "material": … }');
    only(x.from, ['uri', 'material'], fat);
    const lib = resolve(x.from.uri, `${fat}/uri`, `${fat}/uri`), name = x.from.material;
    need(lib.doc !== self && !stack.includes(lib.doc) && stack.length < 16, `${fat}/uri`, 'refers to itself, or nests deeper than 16');
    need(typeof name === 'string' && name !== '', `${fat}/material`, 'must be a material name');
    const names = Array.isArray(lib.doc?.materials) ? lib.doc.materials.map((m) => (isBaked(m) ? undefined : m?.name)) : [], k = names.indexOf(name);
    need(k >= 0, `${fat}/material`, `no material "${name}" in ${lib.label}`);
    need(names.indexOf(name, k + 1) < 0, `${fat}/material`, `more than one material "${name}" in ${lib.label}`);
    const vals = valuesOf(lib, x.values, s, `${at}/values`), key = `${j} ${JSON.stringify(vals)}`;
    if (stubKey.has(key)) return stubKey.get(key); // D-221: made once per evaluated values
    let sub;
    try { sub = readOnce(lib.doc, vals, { files, stack: [...stack, self], dir: lib.dir ?? dir }); } catch (e) { need(false, fat, `in ${lib.label}: ${e.message}`); }
    const mat = lift(sub.finished(k), (i) => sub.placedTextures[i], '', fat); // its textures are named from the outermost folder already
    if (doc.materials[j].name !== undefined) mat.name = doc.materials[j].name; // D-222: the stub's name, not the library's
    stubKey.set(key, addPlaced(mat, sub.materialPhys(k)));
    return stubKey.get(key);
  };
  const models = (r.models ?? []).map((m, k) => {
    const at = `${rat}/models/${k}`;
    need(isObj(m), at, 'must be an object');
    only(m, ['uri', 'document', 'name', 'node'], at);
    need(m.name === undefined || typeof m.name === 'string', `${at}/name`, 'must be a string'); // draft f42 (D-215)
    need((m.uri === undefined) !== (m.document === undefined), at, 'needs one of uri or document');
    const got = m.document !== undefined ? { doc: m.document, label: `models/${k}`, dir } : resolve(m.uri, `${at}/uri`, `models/${k}`);
    if (got.doc?.extensions?.[EXT] !== undefined) { need(m.node === undefined, `${at}/node`, 'is for a plain glTF; a JIG document is placed whole'); return got; }
    // Draft f56 (D-317): a plain glTF, its default scene or the subtree of the node named `node`
    const a = got.doc, ns = Array.isArray(a?.nodes) ? a.nodes : [];
    need(isObj(a) && isObj(a.asset), at, 'is neither a JIG document nor a glTF');
    need(!(a.skins?.length), at, 'a plain glTF with skins is not placed yet'); // shortcut: no skins, until an asset brings one
    let roots;
    if (m.node !== undefined) {
      const hits = ns.flatMap((n, i) => (n?.name === m.node ? [i] : []));
      need(hits.length === 1, `${at}/node`, hits.length ? `more than one node "${m.node}"` : `no node "${m.node}" in ${got.label}`);
      roots = hits;
    } else roots = a.scenes?.[a.scene ?? 0]?.nodes ?? [];
    return { ...got, plain: true, roots };
  });

  for (const k of ['images', 'buffers']) if (Array.isArray(doc[k])) doc[k].forEach((o, i) => { if (o?.uri !== undefined) uriRule(o.uri, `/${k}/${i}/uri`); }); // D-296
  need(doc.nodes === undefined || Array.isArray(doc.nodes), '/nodes', 'must be a list');
  const src = doc.nodes ?? [];

  // The default scene's tree. glTF: a node sits in one tree, at most once. Baked nodes (copies of a repeat) are
  // the bake's cache and are skipped. A node with `repeat`, and every node under it, takes its mesh and
  // transform from JIG_recipe only, so the source subtree draws nothing in a plain glTF tool (D-45).
  need(Array.isArray(doc.scenes) && doc.scenes.length > 0, '/scenes', 'must be a non-empty list');
  need(Number.isInteger(doc.scene) && doc.scene >= 0 && doc.scene < doc.scenes.length, '/scene', 'must be a scene index');
  const all = doc.scenes[doc.scene]?.nodes ?? [];
  need(Array.isArray(all), `/scenes/${doc.scene}/nodes`, 'must be a list');
  const roots = all.filter((i) => !isBaked(src[i])); // baked roots draw skins (draft f10)
  const seen = new Set(), repeated = new Set();
  const check =(i, at, inRepeat) => {
    need(Number.isInteger(i) && i >= 0 && i < src.length, at, 'must be a node index');
    need(!seen.has(i), at, `node ${i} is used twice in the scene`);
    seen.add(i);
    const n = src[i];
    need(isObj(n), `/nodes/${i}`, 'must be an object');
    inRepeat ||= n.extensions?.[EXT]?.repeat !== undefined;
    if (inRepeat) repeated.add(i);
    if (inRepeat) for (const k of ['mesh', 'translation', 'rotation', 'scale', 'matrix']) {
      need(n[k] === undefined, `/nodes/${i}/${k}`, `a node in a repeat takes its mesh and transform from ${EXT} only`);
    }
    need(n.children === undefined || Array.isArray(n.children), `/nodes/${i}/children`, 'must be a list');
    (n.children ?? []).forEach((c, j) => { if (!isBaked(src[c])) check(c, `/nodes/${i}/children/${j}`, inRepeat); });
  };
  roots.forEach((i, j) => check(i, `/scenes/${doc.scene}/nodes/${j}`, false));

  // Draft f10 (D-76, D-77): skins as glTF's; each joint is a node of the scene, and every copy of it a joint.
  need(r.skins === undefined || Array.isArray(r.skins), `${rat}/skins`, 'must be a list');
  const jointOf = new Map();
  (r.skins ?? []).forEach((sk, k) => {
    const at = `${rat}/skins/${k}`;
    need(isObj(sk), at, 'must be an object');
    only(sk, ['joints', 'blend'], at);
    list(sk.joints, `${at}/joints`).forEach((j, m) => {
      need(seen.has(j), `${at}/joints/${m}`, 'must be a node of the default scene');
      need(!jointOf.has(j), `${at}/joints/${m}`, `node ${j} is already a joint`);
      jointOf.set(j, k);
    });
  });
  const skins = (r.skins ?? []).map(() => []);
  // Draft f28 (D-144): a skin's blend width, the default for its shapes; a node's own blend overrides it.
  const skinBlend = (r.skins ?? []).map((sk, k) => {
    if (sk.blend === undefined) return undefined;
    const w = num(sk.blend, scope, `${rat}/skins/${k}/blend`);
    need(w > 0, `${rat}/skins/${k}/blend`, `must be > 0, is ${w}`);
    return w;
  });
  const owner = {}; // marks the records of this document, so a node's blend_joints names its own joints

  // Draft f30 (D-148, D-247): a figure is a VRM 1.0 humanoid when the author writes the root VRMC_vrm (specVersion,
  // meta) as plain glTF; its joints give VRM bone names as `role`, and the bake fills humanoid.humanBones.
  const cat = `/extensions/${VRMC}`;
  let character;
  if (doc.extensions?.[VRMC] !== undefined) {
    need(isObj(doc.extensions[VRMC]), cat, 'must be an object: VRM 1.0, with specVersion and meta');
    character = { scheme: 'vrm1_humanoid', meta: doc.extensions[VRMC].meta, roles: [] };
  }
  src.forEach((n, i) => {
    const role = n?.extensions?.[EXT]?.role, at = `/nodes/${i}/extensions/${EXT}/role`;
    if (role === undefined || isBaked(n)) return;
    need(character, at, `needs the root extensions.${VRMC} (VRM 1.0)`);
    need(typeof role === 'string' && role !== '', at, 'must be a non-empty string');
    need(jointOf.has(i), at, 'must be on a joint (a node listed in a skin, §6.3)');
    need(!repeated.has(i), at, 'a repeated node has several copies; give each its own node');
    const twice = character.roles.find((x) => x.role === role);
    need(!twice, at, `"${role}" is already the role of node ${twice?.node}`);
    need(VRM_BONES.includes(role), at, `"${role}" is not a VRM 1.0 humanoid bone`);
    character.roles.push({ role, node: i });
  });
  if (character) {
    const missing = VRM_REQUIRED.filter((b) => !character.roles.some((x) => x.role === b));
    need(!missing.length, cat, `a VRM humanoid needs the roles ${missing.join(', ')}`);
  }

  // Draft f32 (D-156, D-158, D-159): poses turn named joints by eulers times a weight, after their own rotation; the sum
  // over poses per node, as one euler. node index -> [x, y, z] degrees.
  const turn = posesOf(r.poses, src, repeated, scope, rat);

  // Evaluate the tree with world matrices. A repeated node is evaluated once per copy, its index and row bound
  // for its subtree (D-44, D-46, D-75). `tree` holds one record per copy: { i, node, rep, shown, kids, world, name,
  // mesh, bound }; a repeat of 0 still evaluates copy 0, unshown, so its errors surface. `nodes[i]` is node i's
  // first copy. `bound` is { rec, skin }: the joint a shape is bound to, the nearest joint at or above its node.
  // A placed document's tree hangs under the placing record, marked `foreign`.
  const nodes = [], instances = [], projections = new Map(); // §5.10: projection mesh -> the copy that draws it
  // Draft f44 (D-230): every drawn shape bound to a joint, shown or hidden, in tree order (the same across reads, so the
  // bind pose pairs them); a shown one is the same object as in instances. A shape under a `visible` of this document
  // is marked `toggle`: the bake draws it with a skinned node of its own, under its node, so hiding stays live.
  const skinned = [];
  const clipNames = isObj(r.clips) ? Object.keys(r.clips).filter((k) => !k.startsWith('//')) : [];
  // Draft f20 (D-106): `on` places the node on a loft, taken where the node's parent puts its origin; the node's own
  // transform applies after the placement.
  const nodeAt = (raw, s, at) => {
    const n = node(raw, recipeMeshes.length, s, at), on = n.jig.on, oat = `${at}/extensions/${EXT}/on`;
    need(n.jig.light === undefined || isObj(n.jig.light) || (Number.isInteger(n.jig.light) && n.jig.light >= 0 && n.jig.light < ownLights), `${at}/extensions/${EXT}/light`, // an object: from another document (D-246)
      ownLights ? `must be a light index 0..${ownLights - 1}` : `must be a light index, and the document has no ${KHR_LIGHTS} lights`);
    need(n.jig.aim === undefined || seen.has(n.jig.aim), `${at}/extensions/${EXT}/aim`, 'must be a node of the default scene (its index or name)');
    if (on === undefined) return n;
    need(isObj(on), oat, 'must be { "mesh", "t" or "d", "u" }');
    only(on, ['mesh', 't', 'd', 'u'], oat);
    const m = loftOf(on.mesh, s, `${oat}/mesh`);
    need((on.t === undefined) !== (on.d === undefined), oat, 'needs t or d, not both (D-94)');
    let t;
    if (on.t !== undefined) { t = num(on.t, s, `${oat}/t`); need(t >= 0 && t <= 1, `${oat}/t`, `must be in 0..1, is ${t}`); }
    else { const L = curveLength(loftCurve(m)), d = num(on.d, s, `${oat}/d`); t = Math.min(1, Math.max(0, (d < 0 ? L + d : d) / L)); }
    const u = on.u === undefined ? undefined : num(on.u, s, `${oat}/u`);
    need(u === undefined || (u >= 0 && u <= 1), `${oat}/u`, `must be in 0..1, is ${u}`);
    // D-262: on a loft that ends on a node, placed again on its moved path once the tree is built (onEnds)
    if (recipeMeshes[on.mesh]?.loft?.to !== undefined) n.onEnd = { mi: on.mesh, s, u, ...(on.t !== undefined ? { t } : { d: num(on.d, s, `${oat}/d`) }), own: { translation: [...n.translation], rotation: [...n.rotation] } };
    return placeOn(n, loftPlace(m, t, u));
  };
  const loftOf = (mi, s, mat) => {
    need(Number.isInteger(mi) && mi >= 0 && mi < recipeMeshes.length, mat, `must be a recipe mesh index 0..${recipeMeshes.length - 1}`);
    const m = meshIn(mi, s);
    need(m.type === 'loft', mat, `must be a loft, is a ${m.type}`);
    return m;
  };
  // The node's own transform after the frame f ({ p, x, y, z }) on a loft.
  const placeOn = (n, f) => { // onFrame, own: the placed frame and the node's own translation and rotation in it, for the editor's gizmo
    const q = frameQuat(f.x, f.y, f.z), R = compose([0, 0, 0], q, [1, 1, 1]);
    n.onFrame = compose(f.p, q, [1, 1, 1]); n.own = { translation: [...n.translation], rotation: [...n.rotation] };
    n.translation = [0, 1, 2].map((a) => f.p[a] + R[a] * n.translation[0] + R[4 + a] * n.translation[1] + R[8 + a] * n.translation[2]);
    n.rotation = qmul(q, n.rotation);
    n.matrix = compose(n.translation, n.rotation, n.scale);
    return n;
  };
  // D-216: the clips above a copy, each { world, all, f } in its node's frame; a shape's copy draws its mesh cut by
  // them, in its own frame, as a mesh of its own (a projection's: per copy already, cut once worked out).
  const projClip = new Map();
  const clipMesh = (j, cl, W) => {
    const clip = [...(meshes[j].clip ?? []), ...cl.map((c) => localClip(c, W))];
    if (meshes[j].project) { projClip.set(j, clip); return j; }
    const m = { ...meshes[j], clip };
    let F = faceNamesOf(meshes[j]).length;
    for (const c of cl) if (c.cap) { if (isObj(c.cap)) m.parts = [...(m.parts ?? []), withMaterial({ faces: [F] }, c.cap.material, c.s, c.at)]; F++; } // f64: a cap face each (D-389)
    return intern(m, `clip ${JSON.stringify(m)}`);
  };
  const ends = new Map(); // D-220: a loft mesh with `to` -> the copy that draws it
  // Draft f42 (D-200): a floor node's frame: its parents' place and turn about y, at the floor's height, y straight up
  // and unscaled; the parents' x and z axes laid flat (y part dropped), their length kept.
  const floorFrame = (P) => {
    const flat = (c) => { const l = JM.hypot(P[c], P[c + 1], P[c + 2]), h = JM.hypot(P[c], P[c + 2]); return h > 1e-12 ? [(P[c] * l) / h, 0, (P[c + 2] * l) / h] : null; };
    const x = flat(0), z = flat(8), X = x ?? (z ? [z[2], 0, -z[0]] : [1, 0, 0]), Z = z ?? (x ? [-x[2], 0, x[0]] : [0, 0, 1]); // an upright axis: square to the other
    return [X[0], 0, X[2], 0, 0, 1, 0, 0, Z[0], 0, Z[2], 0, P[12], floor ?? 0, P[14], 1];
  };
  const aims = []; // draft f42 (D-219): copies with `aim`, turned once the tree is built
  const drops = []; // draft f45 (D-233): copies with `drop`, moved once the aims are done
  const onEnds = []; // D-262: copies `on` a loft with `to`, placed again once the loft's end is known
  const dropOf = (v, s, n, xat) => {
    const at = `${xat}/drop`;
    need(isObj(v), at, 'must be { "of", "direction", "align" }');
    only(v, ['of', 'direction', 'align'], at);
    need(n.jig.floor === undefined, at, 'cannot stand next to floor');
    need(seen.has(v.of), `${at}/of`, 'must be a node of the default scene (its index or name)');
    need(v.align === undefined || typeof v.align === 'boolean', `${at}/align`, 'must be true or false');
    const dir = vec(v.direction, 3, s, `${at}/direction`);
    need(JM.hypot(...dir) > 0, `${at}/direction`, 'must not be 0');
    return { of: v.of, dir, align: !!v.align, at };
  };
  let copies = 0; // D-297: records built, placed documents' included
  const count = (recs) => recs.reduce((a, q) => a + 1 + count(q.kids), 0);
  const walk = (i, parent, s, shown, drawn, copy, bone, clips = [], maps = [], toggle = false) => {
    const x = src[i].extensions?.[EXT], at = `/nodes/${i}`, xat = `${at}/extensions/${EXT}`;
    const rep = isObj(x) && x.repeat !== undefined ? repeat(x.repeat, s, `${xat}/repeat`) : null;
    return Array.from({ length: rep ? rep.count : 1 }, (_, k) => { // D-213: a count of 0 builds and checks no copy
      const sk = repeatVars(rep?.vars, rep ? { ...s, [rep.index]: k, ...rep.rows?.[k] } : s, `${xat}/repeat/vars`), c = rep ? [...copy, k] : copy;
      if (x?.if !== undefined && num(x.if, sk, `${xat}/if`) === 0) return []; // draft f42 (D-213): this copy is left out, as if never written
      const n = nodeAt(src[i], sk, at), ri = n.mesh;
      if (turn.has(i)) { n.rotation = qmul(n.rotation, eulerQuat(turn.get(i))); n.matrix = compose(n.translation, n.rotation, n.scale); }
      const vis = shown && (!rep || k < rep.count) && n.visible;
      if (n.mesh !== undefined) n.mesh = meshAt(n.mesh, sk);
      const mm = mapsOf(n.jig, sk, xat, maps), mapped = n.mesh === undefined ? undefined : remat(n.mesh, mm); // D-201
      if (mapped !== undefined) n.mesh = mapped;
      n.light = n.jig.light === undefined ? undefined : isObj(n.jig.light) ? lightFrom(n.jig.light, sk, `${xat}/light`) : lightOf(n.jig.light, sk, `${xat}/light`); // the light it carries
      if (n.mesh !== undefined && meshes[n.mesh].project) { if (projections.has(n.mesh)) n.mesh = meshes.push({ ...meshes[n.mesh] }) - 1; projections.set(n.mesh, null); } // §5.10: one per copy
      const frame = n.jig.floor ? floorFrame(parent) : parent, own = { t: n.translation, r: n.rotation, s: n.scale };
      let world = mul(frame, n.matrix);
      const floorLocal = n.jig.floor ? n.matrix : undefined; // its transform in the level frame, kept for D-280
      if (n.jig.floor) { settle(n, mul(invert(parent), world), `${xat}/floor`); world = mul(parent, n.matrix); } // the bake writes it under its glTF parent
      const co = n.jig.clip === undefined ? null : clipOf(n.jig.clip, sk, `${xat}/clip`, materialNames), cl = co ? [...clips, { world, node: i, all: co.all, f: co.f, ...(co.cap && { cap: co.cap, spec: co.spec, s: sk, at: `${xat}/clip/cap` }) }] : clips;
      nodes[i] ??= { ...n, repeated: repeated.has(i), scope: sk }; // scope: the first copy's, for editor drags
      // drawn: baked, shown or not; hidden: its own visible is 0 (D-130: baked with KHR_node_visibility false)
      need(++copies <= LIMITS.copies, rep ? `${xat}/repeat` : at, `builds more than ${LIMITS.copies} copies in one read (D-297)`);
      const rec = { i, node: n, rep: !!rep, shown: vis, drawn: drawn && (!rep || k < rep.count), hidden: !n.visible, kids: [], world, name: n.name, mesh: n.mesh, light: n.light, ...(rep && { k }) };
      if (mapped !== undefined) rec.mapped = true;
      if (floorLocal) rec.floorLocal = floorLocal;
      if (n.mesh !== undefined && cl.length) rec.cl = cl; // cut once it is known which clips are live (D-264)
      if (co) rec.clipSpec = co.spec;
      if (n.jig.combine !== undefined) rec.combine = nodeCombineOf(n.jig.combine, i, n.mesh, src.length, `${xat}/combine`); // f63 (D-378)
      if (rep) rec.k = k; // its copy, to match records across reads (D-214)
      let b = bone;
      rec.owner = owner;
      if (jointOf.has(i)) { b = { rec, skin: jointOf.get(i) }; if (vis) skins[b.skin].push(rec); }
      const tg = toggle || x?.visible !== undefined;
      if (n.mesh !== undefined && b) { rec.bound = b; if (tg) rec.toggle = true; }
      if (n.jig.aim !== undefined) aims.push({ rec, ...own, at: `${xat}/aim` });
      if (n.jig.drop !== undefined) drops.push({ rec, ...dropOf(n.jig.drop, sk, n, xat) });
      if (n.onEnd) { onEnds.push({ rec, ...n.onEnd }); delete n.onEnd; }
      if (n.jig.blend !== undefined || n.jig.blend_joints !== undefined) rec.blend = blendOf(n.jig, sk, xat, b, rec.bound);
      if (PLACE_KEYS.some((k) => n.jig[k] !== undefined)) rec.place = placeOf(n.jig, sk, xat, clipNames);
      if (n.jig.on_select !== undefined) { // draft f57 (D-318): selecting the node plays a clip of this document
        const o = n.jig.on_select, oat = `${xat}/on_select`;
        need(isObj(o), oat, 'must be { "play": clip name }');
        only(o, ['play'], oat);
        need(clipNames.includes(o.play), `${oat}/play`, `must name a clip of this document (${clipNames.join(', ') || 'none'})`);
        rec.onSelect = o.play;
      }
      if (PHYS_KEYS.some((k) => n.jig[k] !== undefined)) rec.phys = physOf(n.jig, sk, xat);
      if (projections.has(n.mesh)) projections.set(n.mesh, rec);
      if (n.mesh !== undefined && meshes[n.mesh].to !== undefined) { if (ends.has(n.mesh)) n.mesh = rec.mesh = meshes.push({ ...meshes[n.mesh] }) - 1; ends.set(n.mesh, { ri, s: sk, rec }); } // one per copy
      const it = n.mesh === undefined ? undefined : { node: i, mesh: n.mesh, matrix: world, copy: c, rec };
      if (vis && it) instances.push(it);
      if (rec.drawn && it && b) skinned.push(it);
      // Draft f24 (D-118): the placed model first, so the node's children see its bounds.
      const kids = n.children.filter((ch) => !isBaked(src[ch])), p = n.jig.model === undefined ? null : place(n.jig, sk, xat, rec, vis, c, b, kids.length > 0, mm);
      rec.kids = kids.flatMap((ch) => walk(ch, world, p?.bounds ? { ...sk, ...p.bounds } : sk, vis, rec.drawn, c, b, cl, mm, tg));
      if (p && cl.length) { // D-216: placed shapes are cut too
        p.tree.forEach(function cut(r) { if (r.mesh !== undefined) r.cl = [...(r.cl ?? []), ...cl]; r.kids.forEach(cut); });
      }
      if (p) { copies += count(p.tree); need(copies <= LIMITS.copies, `${xat}/model`, `builds more than ${LIMITS.copies} copies in one read (D-297)`); }
      if (p) { rec.kids.push(...p.tree); instances.push(...p.inst); skinned.push(...p.inst.filter((x) => x.rec.bound)); if (p.body) rec.placedBody = p.body; }
      return rec;
    }).flat();
  };
  // Draft f28 (D-143..D-145): a node's blend width (0: rigid) and the joints its shape may follow.
  const blendOf = (x, s, xat, b, bound) => {
    const key = `${xat}/${x.blend !== undefined ? 'blend' : 'blend_joints'}`;
    need(x.mesh !== undefined, key, 'needs mesh');
    need(bound || stack.length > 0, key, 'its shape is bound to no joint (§6.3)'); // a placed document's may be bound by the placing node
    const w = x.blend === undefined ? undefined : num(x.blend, s, `${xat}/blend`);
    need(w === undefined || w >= 0, `${xat}/blend`, `must be >= 0, is ${w}`);
    let only = null;
    if (x.blend_joints !== undefined) {
      only = new Set(list(x.blend_joints, `${xat}/blend_joints`));
      x.blend_joints.forEach((j, m) => {
        need(jointOf.has(j), `${xat}/blend_joints/${m}`, 'must be a joint of a skin (§6.3)');
        need(!b || b.rec.owner !== owner || jointOf.get(j) === b.skin, `${xat}/blend_joints/${m}`, `must be a joint of skin ${b?.skin}, the one its shape is bound to`);
      });
    }
    return { w, only, owner };
  };
  // Draft f10: a node's `model` and `values`. The placed document is read with those values; its shapes, skins
  // and tree join this one under the node. Its skins join the placing node's skin, or are skins of their own.
  const place = (x, s, xat, rec, vis, c, bone, wantBounds, maps) => {
    need(Number.isInteger(x.model) && x.model >= 0 && x.model < models.length, `${xat}/model`, `must be a model index 0..${models.length - 1}`);
    const m = models[x.model];
    if (m.plain) return placeAsset(m, x, xat, rec, vis, maps);
    need(m.doc !== self && !stack.includes(m.doc) && stack.length < 16, `${xat}/model`, 'places itself, or nests deeper than 16');
    const vals = valuesOf(m, x.values, s, `${xat}/values`);
    let sub;
    try { sub = readOnce(m.doc, vals, { files, stack: [...stack, self], rest, dir: m.dir ?? dir }); } catch (e) { need(false, `${xat}/model`, `in ${m.label}: ${e.message}`); }
    // draft f26: reaches a bake slot there; D-231: under a joint, also one moving a node there that is no joint
    for (const k of Object.keys(vals)) if (!sub.params[k].live || (bone && sub.params[k].moves)) valueSinks.set(`${xat}/values/${k}`, x.values[k]);
    if (sub.skins.length) skinnedPlaced.add(rec.i);
    if (sub.credit) rec.credit = sub.credit; // D-303: the bake points the placing node to it
    for (const c of sub.credits) if (!credits.some((o) => JSON.stringify(o) === JSON.stringify(c))) credits.push(c);
    // Its materials come along (D-78): each one a shape uses, at this copy's values, as a finished glTF material.
    m.stripped ??= stripOnce(m.doc);
    const mdir = m.dir ?? dir, sd = m.stripped;
    const own = ownTexture(sd, `${xat}/model`, `in ${m.label}: `); // a texture of the placed document itself
    // Its shapes join this document's, shared with equal shapes placed before (D-92).
    const bring = ({ material, placed: pm, stub: _, ...mesh }) => { // a shape's material, or a part's (f62), finished here
      if (pm !== undefined) mesh.placed = addPlaced(lift(structuredClone(sub.placed[pm]), (i) => sub.placedTextures[i], '', `${xat}/model`), sub.placedPhys[pm]); // named from the outermost folder already
      else if (material !== undefined) {
        const { extensions: { [EXT]: _, ...ext } = {}, ...rest } = structuredClone(sd.materials[material]);
        const mat = slots({ ...rest, ...(Object.keys(ext).length && { extensions: ext }) }, sub.materials[material] ?? {});
        mesh.placed = addPlaced(lift(mat, own, mdir, `${xat}/model`), sub.materialPhys(material));
      }
      return mesh;
    };
    const remap = sub.meshes.map((x) => { const mesh = bring(x); if (mesh.parts) mesh.parts = mesh.parts.map(bring); return intern(mesh, `placed ${JSON.stringify(mesh)}`); });
    const skinAt = sub.skins.map((_, k) => (bone ? bone.skin : (skinBlend.push(sub.skinBlend[k]), skins.push([]) - 1)));
    const lightAt = sub.lights.map(addLight);
    // The read is shared (readOnce): this copy's records are shallow copies (D-221: structuredClone of every record per
    // copy was most of a big scene's read); what relink changes is replaced, never changed in place.
    const twin = new Map(), dup = (r) => { const t = { ...r }; twin.set(r, t); t.kids = r.kids.map(dup); return t; };
    const copy = { tree: sub.tree.map(dup) };
    copy.tree.forEach((t) => { t.top = true; }); // a placed document's root, to match records across reads (D-214)
    copy.instances = sub.instances.map((si) => ({ ...si, rec: twin.get(si.rec) }));
    copy.skins = sub.skins.map((js) => js.map((j) => twin.get(j)));
    if (vis) copy.skins.forEach((js, k) => skins[skinAt[k]].push(...js));
    const relink = (r) => {
      r.foreign = true; r.world = mul(rec.world, r.world);
      if (rec.name !== undefined && r.name !== undefined) r.name = `${rec.name}/${r.name}`; // D-79: the placing copy's name first
      if (r.light !== undefined) r.light = lightAt[r.light];
      if (r.mesh !== undefined) {
        r.mesh = remap[r.mesh]; r.bound = r.bound ? { rec: twin.get(r.bound.rec) ?? r.bound.rec, skin: skinAt[r.bound.skin] } : bone ?? undefined;
        const mapped = r.mapped ? undefined : remat(r.mesh, maps); // D-201: the placing document's maps
        if (mapped !== undefined) { r.mesh = mapped; r.mapped = true; }
      }
      r.kids.forEach(relink);
    };
    copy.tree.forEach(relink);
    if (!vis) copy.tree.forEach(function hide(r) { r.shown = false; r.kids.forEach(hide); });
    if (!rec.drawn) copy.tree.forEach(function drop(r) { r.drawn = false; r.kids.forEach(drop); });
    const inst = vis ? copy.instances.map((si) => ({ node: rec.i, mesh: si.rec.mesh, matrix: mul(rec.world, si.matrix), copy: [...c, ...si.copy], rec: si.rec, model: true })) : [];
    return { tree: copy.tree, inst, bounds: wantBounds ? modelBounds(sub) : null, body: sub.body };
  };
  // Draft f56 (D-317, D-324, D-325): a plain glTF placed whole; the bake copies it. Its materials stay its own unless a
  // map above names one (D-201); bounds from its POSITION accessors' min and max under its nodes' transforms.
  const assets = [];
  const placeAsset = (m, x, xat, rec, vis, maps) => {
    need(x.values === undefined, `${xat}/values`, 'a plain glTF has no parameters');
    const a = m.doc, swap = new Map();
    (a.materials ?? []).forEach((mat, i) => {
      for (const { map, s, at } of maps) {
        const j = (mat?.name === undefined ? undefined : map.get(mat.name)) ?? map.get('*');
        if (j !== undefined) { swap.set(i, withMaterial({}, j, s, at)); break; }
      }
    });
    if (vis && rec.drawn) assets.push({ rec, model: x.model, swap });
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    const local = (n) => n.matrix ?? compose(n.translation ?? [0, 0, 0], n.rotation ?? [0, 0, 0, 1], n.scale ?? [1, 1, 1]);
    (function visit(is, parent) {
      for (const i of is) {
        const n = a.nodes[i], w = mul(parent, local(n));
        for (const p of a.meshes?.[n.mesh]?.primitives ?? []) {
          const acc = a.accessors?.[p.attributes?.POSITION];
          if (!acc?.min || !acc?.max) continue;
          for (let k = 0; k < 8; k++) {
            const v = [0, 1, 2].map((ax) => ((k >> ax) & 1 ? acc.max[ax] : acc.min[ax]));
            for (let ax = 0; ax < 3; ax++) { const q = w[ax] * v[0] + w[4 + ax] * v[1] + w[8 + ax] * v[2] + w[12 + ax]; lo[ax] = Math.min(lo[ax], q); hi[ax] = Math.max(hi[ax], q); }
          }
        }
        visit(n.children ?? [], w);
      }
    })(m.roots, IDENTITY);
    const f = (q) => (Number.isFinite(q) ? q : 0);
    return { tree: [], inst: [], bounds: Object.fromEntries(['x', 'y', 'z'].flatMap((ax, k) => [[`model_${ax}0`, f(lo[k])], [`model_${ax}1`, f(hi[k])]])) };
  };
  const floor = r.floor === undefined ? undefined : num(r.floor, scope, `${rat}/floor`);
  const tree = roots.flatMap((i) => walk(i, IDENTITY, scope, true, true, [], null));
  (doc.materials ?? []).forEach((m, i) => { const x = m?.extensions?.[EXT]; if (isObj(x)) for (const [k, v] of Object.entries(x)) if (slotTwin(m, x, k)) valueSinks.set(`/materials/${i}/extensions/${EXT}/${esc(k)}`, v); }); // D-259: on or off is baked
  const slotsKey = `slots ${JSON.stringify([[...valueSinks], [...jointOf], [...skinnedPlaced]])}`; // D-347: worked out from the document, so kept with it
  const slotsOf = docMemo.get(slotsKey) ?? docMemo.set(slotsKey, bakeSlots(r, src, valueSinks, Object.keys(params), jointOf, skinnedPlaced)).get(slotsKey);
  for (const [k, at] of slotsOf) {
    params[k].live = false;
    need(!r.params[k].live, `${rat}/params/${k}/live`, `is live, but reaches ${at}, which changes the baked meshes`);
  }
  for (const k of slotsOf.moves) Object.defineProperty(params[k], 'moves', { value: true }); // not enumerable: not part of the parameter's record
  for (const p of Object.values(params)) p.live ??= true;
  // D-269: a node under a joint that a live parameter moves draws its shapes, and those under it bound to a joint
  // above it, as plain meshes on their nodes (rigid), so its transform stays live in the baked glTF
  (function rigidAll(recs) {
    for (const r of recs) {
      if (!r.foreign && [...(slotsOf.rigidReads.get(r.i) ?? [])].some((p) => params[p].live)) {
        const inside = new Set();
        (function mark(q) { inside.add(q); q.kids.forEach(mark); })(r);
        for (const q of inside) if (q.bound && !inside.has(q.bound.rec)) {
          need(!q.blend, `/nodes/${q.i}/extensions/${EXT}/blend`, 'is blended, but a live parameter moves a node above it under its joint, which draws it rigid (D-269)');
          delete q.bound; delete q.toggle;
        }
      } else rigidAll(r.kids);
    }
  })(tree);
  for (let k = skinned.length - 1; k >= 0; k--) if (!skinned[k].rec.bound) skinned.splice(k, 1);
  // D-216, D-264: shapes under a clip are cut now, before aims and drops, by the clips no live parameter moves
  // anything under; a live clip leaves them whole, and the bake writes it as JIG_clip on its node (D-263).
  const liveClip = (i) => [...(slotsOf.clipReads.get(i) ?? [])].some((p) => params[p].live);
  (function cutAll(recs) {
    for (const r of recs) {
      if (r.clipSpec && liveClip(r.i)) r.liveClip = true;
      if (r.cl) {
        const keep = r.cl.filter((c) => !liveClip(c.node)), live = r.cl.filter((c) => liveClip(c.node)), old = r.mesh;
        if (keep.length) { r.mesh = clipMesh(r.mesh, keep, r.world); if (!r.foreign && !r.rep && nodes[r.i]) nodes[r.i].mesh = r.mesh; }
        if (ends.has(old) && r.mesh !== old) { ends.set(r.mesh, ends.get(old)); ends.delete(old); }
        if (live.length) r.liveClips = live;
        delete r.cl;
      }
      cutAll(r.kids);
    }
  })(tree);
  combineAll(tree, meshes, nodes, instances); // f63 (D-378, D-382): after the clips, before aims and drops, as a clip
  for (const x of instances) x.mesh = x.rec.mesh;
  // Draft f42 (D-219): each aiming copy turns its +z toward its target's origin, +y as near its frame's +y as it can,
  // then its own rotation; its subtree moves along. Again until nothing moves, as one aim may move another's target.
  // The target's copy is the one nearest the aiming copy: under its nearest ancestor that holds one.
  const find = (recs, i) => { for (const r of recs) { if (r.i === i && !r.foreign) return r; const f = find(r.kids, i); if (f) return f; } return null; };
  const path = (recs, want, up = []) => { for (const r of recs) { if (r === want) return up; const p = path(r.kids, want, [...up, r]); if (p) return p; } return null; };
  for (let pass = 0, moved = aims.length > 0; moved; pass++) {
    need(pass <= aims.length, aims[0].at, 'aims in a loop: turning one node moves the target of another');
    moved = false;
    for (const a of aims) {
      const n = a.rec.node, to = n.jig.aim, up = path(tree, a.rec), t = [...[...up].reverse().map((r) => [r]), tree].reduce((f, recs) => f ?? find(recs, to), null);
      need(!find([a.rec], to), a.at, 'is this node or a node under it, which turning it would move');
      if (!t) continue; // no copy of the target is built: the node keeps its own rotation
      const P = up.at(-1)?.world ?? IDENTITY, frame = n.jig.floor ? floorFrame(P) : P, F = invert(frame);
      const d = [0, 1, 2].map((k) => t.world[12 + k] - a.rec.world[12 + k]), z = [0, 1, 2].map((k) => F[k] * d[0] + F[4 + k] * d[1] + F[8 + k] * d[2]);
      if (JM.hypot(...z) < 1e-12) continue;
      const zn = norm(z), x = cross([0, 1, 0], zn), xn = JM.hypot(...x) < 1e-9 ? [1, 0, 0] : norm(x); // straight up or down: x stays
      const rotation = qmul(frameQuat(xn, cross(zn, xn), zn), a.r), M = compose(a.t, rotation, a.s);
      let world = mul(frame, M);
      if (n.jig.floor) { settle(n, mul(invert(P), world), a.at.replace(/aim$/, 'floor')); world = mul(P, n.matrix); } else Object.assign(n, { rotation, matrix: M });
      if (world.every((v, k) => Math.abs(v - a.rec.world[k]) < 1e-9)) continue;
      moved = true;
      const under = new Map();
      (function move(r, P, D) { // D-280: a floor node below stays level, its subtree with it
        let w = r === a.rec ? world : mul(D, r.world);
        if (r !== a.rec && r.floorLocal) {
          w = mul(floorFrame(P), r.floorLocal);
          settle(r.node, mul(invert(P), w), `/nodes/${r.i}/extensions/${EXT}/floor`);
          if (!repeated.has(r.i)) Object.assign(nodes[r.i], { translation: r.node.translation, rotation: r.node.rotation, scale: r.node.scale, matrix: r.node.matrix });
        }
        const Dr = mul(w, invert(r.world));
        r.world = w; under.set(r, Dr);
        r.kids.forEach((k) => move(k, w, Dr));
      })(a.rec, P, null);
      for (const x of instances) if (under.has(x.rec)) x.matrix = mul(under.get(x.rec), x.matrix);
      if (!repeated.has(a.rec.i)) Object.assign(nodes[a.rec.i], { translation: n.translation, rotation: n.rotation, scale: n.scale, matrix: n.matrix });
    }
  }
  const worldOf = (i) => { let w; (function find(recs) { for (const r of recs) { if (w) return; if (r.i === i && !r.foreign) w = r.world; else find(r.kids); } })(tree); return w ?? nodes[i]?.matrix ?? IDENTITY; };
  const built = (r) => { // D-281: a projection or a loft ending on a node, as the tree stands
    const m = meshes[r.mesh];
    if (m.to !== undefined) {
      const e = ends.get(r.mesh);
      if (!e || m.to >= src.length) return null;
      const M = mul(invert(e.rec.world), worldOf(m.to)), { material: _, ...g } = mesh(recipeMeshes[e.ri], e.s, `${rat}/meshes/${e.ri}`, materialNames, [M[12], M[13], M[14]]);
      return { ...m, ...g };
    }
    if (rest || m.project.of >= src.length || projections.get(r.mesh) !== r) return null;
    return projectMesh(m, r, tree, meshes, src.length, new Set(meshes.flatMap((x, j) => (x?.project ? [j] : []))));
  };
  const dependsOn = (r) => { // the nodes a built shape reads
    const m = meshes[r.mesh], out = [];
    const at = (i) => (function find(recs) { for (const x of recs) { if (x.i === i && !x.foreign) out.push(x); find(x.kids); } })(tree);
    if (m?.to !== undefined) at(m.to);
    if (m?.project) at(m.project.of);
    return out;
  };
  const misses = dropAll(drops, tree, meshes, instances, path, (i, n) => { if (!repeated.has(i)) Object.assign(nodes[i], { translation: n.translation, rotation: n.rotation, matrix: n.matrix }); }, built, dependsOn);
  src.forEach((n, i) => { if (!nodes[i] && !isBaked(n) && !seen.has(i)) nodes[i] = nodeAt(n, scope, `/nodes/${i}`); }); // D-213: a node of the scene no copy builds is not checked
  const inScene = new Set([...seen].map((i) => src[i].extensions?.[EXT]?.mesh));
  for (let i = 0; i < recipeMeshes.length; i++) if (meshes[i] === undefined) { // drawn by no copy
    if (!inScene.has(i)) meshAt(i, scope);
    else { // D-213: its node builds no copy, so it is not checked: an empty shape stands in
      const rm = recipeMeshes[i]?.material;
      for (const j of isObj(rm) ? Object.values(rm) : [rm]) { pending.delete(j); stubUsed.add(j); }
      meshes[i] = { type: 'extrude', pieces: [], frame: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], depth: 1 };
    }
  }
  for (const [j, e] of pending) { if (!pickScope) throw e; materialAt(doc.materials[j], j, pickScope); } // used by no copy, and wrong at the parameters
  // Draft f42 (D-220): a loft's `to` ends its path on that node's origin (its first copy), in the drawing copy's frame.
  for (const [j, { ri, s, rec }] of ends) {
    const to = meshes[j].to;
    need(to < src.length, `${rat}/meshes/${ri}/loft/to`, `must be a node index 0..${src.length - 1}`);
    let w;
    (function find(recs) { for (const r of recs) { if (w) return; if (r.i === to && !r.foreign) w = r.world; else find(r.kids); } })(tree);
    const M = mul(invert(rec.world), w ?? nodes[to]?.matrix ?? IDENTITY), { material: _, ...geo } = mesh(recipeMeshes[ri], s, `${rat}/meshes/${ri}`, materialNames, [M[12], M[13], M[14]]);
    meshes[j] = { ...meshes[j], ...geo };
  }
  // D-262: a copy `on` a loft that ends on a node, placed again on the moved path (the loft in its parent's frame, as
  // `on` reads it), its subtree and shapes moved with it.
  for (const o of onEnds) {
    const P = path(tree, o.rec).at(-1)?.world ?? IDENTITY, to = recipeMeshes[o.mi].loft.to;
    let w;
    (function find(recs) { for (const r of recs) { if (w) return; if (r.i === to && !r.foreign) w = r.world; else find(r.kids); } })(tree);
    const M = mul(invert(P), w ?? nodes[to]?.matrix ?? IDENTITY), m = mesh(recipeMeshes[o.mi], o.s, `${rat}/meshes/${o.mi}`, materialNames, [M[12], M[13], M[14]]);
    const L = o.t === undefined ? curveLength(loftCurve(m)) : 1, t = o.t ?? Math.min(1, Math.max(0, (o.d < 0 ? L + o.d : o.d) / L));
    const n = o.rec.node;
    Object.assign(n, { translation: [...o.own.translation], rotation: [...o.own.rotation] });
    placeOn(n, loftPlace(m, t, o.u));
    const world = mul(P, n.matrix), D = mul(world, invert(o.rec.world)), under = new Set();
    (function move(r) { r.world = r === o.rec ? world : mul(D, r.world); under.add(r); r.kids.forEach(move); })(o.rec);
    for (const x of instances) if (under.has(x.rec)) x.matrix = mul(D, x.matrix);
    if (!repeated.has(o.rec.i)) Object.assign(nodes[o.rec.i], { translation: n.translation, rotation: n.rotation, matrix: n.matrix, onFrame: n.onFrame, own: n.own });
  }
  // §5.10 (D-195): projected outlines, once every shape is in the tree. Only a shown copy's is worked out (D-197): a
  // hidden one, or one no copy draws, is empty. A rest read (a clip key, a rest or bind pose) draws none either (a clip
  // key bakes no shapes, the poses need frames), but for a projection bound to a skin joint (D-283).
  const pj = new Set(meshes.flatMap((m, j) => (m?.project ? [j] : [])));
  for (const j of pj) need(meshes[j].project.of < src.length, `${meshes[j].project.at}/of`, `must be a node index 0..${src.length - 1}`); // shown or not
  // D-283: a projection bound to a skin joint is built in a rest read too: the skin moves it from the bind pose (skinPose)
  for (const j of pj) meshes[j] = { ...((rest && !projections.get(j)?.bound) || !projections.get(j)?.shown ? { type: 'extrude', pieces: [], frame: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], depth: meshes[j].depth } : projectMesh(meshes[j], projections.get(j), tree, meshes, src.length, pj)), projected: true };
  for (const [j, clip] of projClip) meshes[j] = { ...meshes[j], clip };
  // Draft f34: material i as a finished glTF material whose textures index `placedTextures`, for a referring document.
  const finished = (i) => {
    if (isStub(doc.materials[i])) return structuredClone(placed[stubAt(i, scope)]);
    own ??= stack.length ? stripOnce(doc) : strip(doc); // the outermost document may be edited between reads
    const { extensions: { [EXT]: _, ...ext } = {}, ...rest } = structuredClone(own.materials[i]);
    return lift(slots({ ...rest, ...(Object.keys(ext).length && { extensions: ext }) }, materials[i] ?? {}), ownTexture(own), dir, `/materials/${i}`);
  };
  (doc.materials ?? []).forEach((m, i) => { if (isStub(m) && !stubUsed.has(i)) stubAt(i, pickScope ?? scope); }); // used by no copy: checked at the parameters (D-211: a picking copy's)

  // y of the floor in model space; hosts stand the model there. Default: the lowest point on the vertical line
  // through the origin, or 0 when no shape crosses that line. The default builds geometry, so it is worked out
  // only when asked for: a placed document's floor, which is ignored, never is.
  // Draft f26 (D-129..D-131): a parameter is live unless some value of it can reach a bake slot.
  const clips = stack.length ? [] : clipsOf(r.clips, params, scope, rat); // draft f31: the outermost document's
  const expressions = stack.length ? [] : expressionsOf(r.expressions, params, rat); // draft f55: the outermost document's
  let low;
  // Draft f36: the model's mounts, tags and wall gap (a placed document's are ignored, as its floor), and the
  // placement items of shown nodes, each with its node's world matrix (feet of a use point at its origin, facing +z).
  const items = [];
  (function all(recs) { for (const x of recs) if (x.shown) { if (x.place) items.push({ node: x.i, name: x.name, world: x.world, foreign: !!x.foreign, ...x.place }); all(x.kids); } })(tree);
  const placement = { ...(stack.length ? {} : modelPlacement(r.placement, scope, `${rat}/placement`)), items };
  // Draft f37: bodies, colliders and joints, when the recipe switches physics on; done by the outermost document.
  let physics; // worked out below, after the skins' weights (D-271)
  if (!stack.length && !rest && r.physics === undefined) (function none(recs) { for (const x of recs) { need(!x.phys || x.foreign, `/nodes/${x.i}/extensions/${EXT}`, `${Object.keys(x.phys ?? {})[0]} needs ${rat}/physics`); none(x.kids); } })(tree);
  const materialPhys = (i) => (isStub(doc.materials[i]) ? placedPhys[stubAt(i, scope)] : physMaterial(doc.materials[i], i, scope));
  // Draft f42 (D-204): a placed document's root motion and mass, the placing node's default body; none when it gives neither.
  const rb = stack.length && r.physics !== undefined ? bodySpec(r.physics, scope, `${rat}/physics`, ['motion', 'mass', 'filter', 'lod']) : undefined;
  const body = rb && (rb.motion !== undefined || rb.mass !== undefined) ? { motion: rb.motion ?? 'static', mass: rb.mass } : undefined;
  const out = { params, sets, vars, placement, misses, physics, materialPhys, placedPhys, body, credit, credits, get floor() { return floor ?? (low ??= lowestOnAxis(meshes, instances)); }, materials, cameras, skies, meshes, nodes, instances, skinned, tree, skins, skinBlend, character, clips, expressions, assets, models, placed, placedTextures, lights, finished, ownLight: (k) => lights[lightOf(k, scope, `${lat}/lights/${k}`)] };
  // Draft f28 (D-146): skinned shapes are built and weighted at the bind pose, every live parameter at its default,
  // and follow their joints from there. Done once, by the outermost document.
  if (!stack.length && !rest && skins.some((js) => js.length)) {
    const live = Object.entries(params).filter(([, p]) => p.live && JSON.stringify(p.value) !== JSON.stringify(p.default));
    skinPose(out, live.length ? read(doc, { ...values, ...Object.fromEntries(live.map(([k, p]) => [k, p.default])) }, { files, stack, rest: true, memo, dir }) : out);
  }
  if (!stack.length && !rest && withPhysics && r.physics !== undefined) { // physics: false, for a caller that keeps the baked physics (expression targets)
    const live = Object.entries(params).filter(([, p]) => p.live && JSON.stringify(p.value) !== JSON.stringify(p.default));
    const restTree = live.length ? read(doc, { ...values, ...Object.fromEntries(live.map(([k, p]) => [k, p.default])) }, { files, stack, rest: true, memo, dir }).tree : tree;
    const restWorld = new Map();
    (function pair(a, b) { a.forEach((x, k) => { restWorld.set(x, b[k]?.world ?? x.world); pair(x.kids, b[k]?.kids ?? []); }); })(tree, restTree);
    // Draft f61: colliders and mass from the model read at its physics lod, `physics.lod`, else its coarsest level;
    // nodes are paired across the two reads by node and copy, as D-214's records
    const lp = params.lod, lat2 = `${rat}/physics/lod`;
    need(!isObj(r.physics) || r.physics.lod === undefined || lp, lat2, 'needs a lod parameter (§3.3): a model without one has a single level');
    let coarse = null;
    if (lp) {
      const want = isObj(r.physics) && r.physics.lod !== undefined ? num(r.physics.lod, scope, lat2) : lp.max;
      need(Number.isInteger(want) && want >= lp.min && want <= lp.max, lat2, `must be a whole level in ${lp.min}..${lp.max}, is ${want}`);
      if (want !== lp.value) {
        const c = read(doc, { ...values, lod: want }, { files, stack, rest: true, memo, dir }), by = new Map(), at = new Map();
        const key = (x, up) => `${up}/${x.i}${x.k === undefined ? '' : `.${x.k}`}`;
        (function index(recs, up) { for (const x of recs) { by.set(key(x, up), x); index(x.kids, key(x, up)); } })(c.tree, '');
        (function pair(recs, up) { for (const x of recs) { at.set(x, by.get(key(x, up)) ?? null); pair(x.kids, key(x, up)); } })(tree, '');
        coarse = { meshes: c.meshes, at };
      }
    }
    out.physics = physicsOf(r.physics, tree, meshes, doc, scope, rat, restWorld, placedPhys, out, coarse);
  }
  // D-358: the meshes a live move can change, lofts ending on a node (`to`), for a host with a reader to rebuild when
  // a live value changes; the bake writes them at the baked values. shortcut: every `to` loft of this document, moved
  // or not, and none of a placed document's; narrow it when a host rebuilds too many.
  out.follows = [...ends.keys()];
  return out;
}

// Draft f32 (D-156, D-158, D-159): `poses`: name -> { weight, joints: { node name: euler } }. A joint is a node of this
// document by its name (recipe template text, else glTF name), once, not repeated, with a recipe euler or rotation
// (its core rotation is then the bake's cache); weight and eulers are expressions over the parameters and variables.
function posesOf(ps, src, repeated, scope, rat) {
  const turn = new Map();
  if (ps === undefined) return turn;
  need(isObj(ps), `${rat}/poses`, 'must be an object: pose name -> { weight, joints }');
  const byName = new Map();
  src.forEach((n, i) => {
    if (isBaked(n)) return;
    const name = n?.extensions?.[EXT]?.name ?? n?.name;
    if (typeof name === 'string') byName.set(name, byName.has(name) ? -1 : i);
  });
  for (const [name, pose] of Object.entries(ps)) {
    if (name.startsWith('//')) continue;
    const at = `${rat}/poses/${name}`;
    need(name !== '' && !name.includes('/'), at, 'a pose name is non-empty text without /');
    need(isObj(pose), at, 'must be an object: { weight, joints }');
    only(pose, ['weight', 'joints'], at);
    need(pose.weight !== undefined, `${at}/weight`, 'is required: an expression over the parameters, 0 for off and 1 for the full pose');
    const w = num(pose.weight, scope, `${at}/weight`);
    need(isObj(pose.joints) && Object.keys(pose.joints).some((k) => !k.startsWith('//')), `${at}/joints`, 'must be an object: node name -> euler [x, y, z] degrees');
    for (const [j, e] of Object.entries(pose.joints)) {
      if (j.startsWith('//')) continue;
      const jat = `${at}/joints/${j}`, i = byName.get(j);
      need(i !== undefined, jat, 'no node has this name');
      need(i !== -1, jat, 'several nodes have this name');
      need(!repeated.has(i), jat, `node ${i} is repeated; a pose turns one node`);
      const x = src[i].extensions?.[EXT];
      need(x?.euler !== undefined, jat, `node ${i} needs a recipe euler: a pose makes its core rotation the bake's`);
      const v = vec(e, 3, scope, jat), t = turn.get(i) ?? [0, 0, 0];
      turn.set(i, t.map((c, a) => c + w * v[a]));
    }
  }
  return turn;
}

// Draft f31 (D-152, D-153): clips drive live parameters over time. Each clip is sampled here, at `fps` (default 30)
// with keys exactly at 0 and `length`: [{ name, length, loop, fps, times, keys: [{ param: value }] }]; each value an
// expression of t (seconds) and u (t / length) over the parameters and variables.
// Draft f55 (D-316, D-319, D-321): expression name -> { number parameter: its value at full expression }, as a set.
function expressionsOf(e, params, rat) {
  if (e === undefined) return [];
  const at = `${rat}/expressions`;
  need(isObj(e), at, 'must be an object: expression name -> { number parameter: value }');
  return Object.entries(e).filter(([k]) => !k.startsWith('//')).map(([name, vs]) => {
    const en = `${at}/${name}`;
    need(name !== '' && !Object.hasOwn(params, name), en, 'must be a non-empty name that is not a parameter (both name morph targets)');
    need(isObj(vs) && Object.keys(vs).length > 0, en, 'must be an object: number parameter -> value, at least one');
    for (const [k, v] of Object.entries(vs)) {
      const p = params[k];
      need(p !== undefined && p.type === undefined, `${en}/${k}`, 'is not a number parameter');
      need(typeof v === 'number' && Number.isFinite(v), `${en}/${k}`, `must be a number, is ${JSON.stringify(v)}`); // clamped when read, as a set's (D-334)
    }
    return { name, values: vs };
  });
}

function clipsOf(c, params, scope, rat) {
  if (c === undefined) return [];
  need(isObj(c), `${rat}/clips`, 'must be an object: clip name -> { length, loop, fps, values }');
  return Object.entries(c).filter(([name]) => !name.startsWith('//')).map(([name, clip]) => {
    const at = `${rat}/clips/${name}`;
    need(name !== '' && !name.includes('/'), at, 'a clip name is non-empty text without /');
    need(!name.startsWith('param '), at, 'a clip name may not start with "param ": the bake names parameter tracks so (D-356)');
    need(isObj(clip), at, 'must be an object');
    only(clip, ['length', 'loop', 'fps', 'values'], at);
    need(!('t' in scope) && !('u' in scope), at, 'a parameter or variable named t or u hides the clip time');
    const length = num(clip.length, scope, `${at}/length`), fps = clip.fps === undefined ? 30 : num(clip.fps, scope, `${at}/fps`);
    need(length > 0, `${at}/length`, `must be > 0 seconds, is ${length}`);
    need(fps > 0, `${at}/fps`, `must be > 0, is ${fps}`);
    need(clip.loop === undefined || typeof clip.loop === 'boolean', `${at}/loop`, 'must be true or false');
    need(isObj(clip.values) && Object.keys(clip.values).some((k) => !k.startsWith('//')), `${at}/values`, 'must be an object: live parameter -> expression of t and u');
    const vals = Object.entries(clip.values).filter(([k]) => !k.startsWith('//'));
    for (const [k] of vals) {
      need(Object.hasOwn(params, k), `${at}/values/${k}`, 'is not a parameter');
      need(params[k].live, `${at}/values/${k}`, 'is a bake parameter: a clip changes no mesh (§3.4)');
      need(params[k].type !== 'choice', `${at}/values/${k}`, 'a choice parameter cannot follow a clip');
    }
    const n = Math.max(1, Math.round(length * fps)), times = Array.from({ length: n + 1 }, (_, k) => (k === n ? length : (k * length) / n));
    const keys = times.map((t) => Object.fromEntries(vals.map(([k, e]) => {
      const sc = { ...scope, t, u: t / length }, kat = `${at}/values/${k}`, p = params[k];
      if (p.type === 'color') return [k, color(e, 4, sc, kat)];
      const v = num(e, sc, kat);
      return [k, p.type === 'bool' ? v !== 0 : v];
    })));
    return { name, length, loop: clip.loop ?? false, fps, times, keys };
  });
}

// Draft f28 (D-143..D-146): each skinned instance gets `rest`, its matrix at the bind pose; a rigid one is moved by
// its joint's motion from the bind pose, a blended one gets per-vertex `weights` (the 4 nearest bones by distance at
// the bind pose, over its blend width) and `restGeo` / `deformed`: its vertices in model space at the bind pose and
// at the values read. A joint's bone is the segments from its origin to its child joints' origins (a point when it
// has none). `out.restJoints[s]`: the joints' world matrices at the bind pose.
function skinPose(out, rest) {
  const cur = out.skinned, was = rest.skinned;
  need(cur.length === was.length && out.skins.every((js, s) => js.length === rest.skins[s].length), '', 'the bind pose has other skinned shapes than the values read');
  out.restJoints = rest.skins.map((js) => js.map((j) => j.world));
  const motion = out.skins.map((js, s) => js.map((j, k) => mul(j.world, invert(out.restJoints[s][k]))));
  const at = (m) => [m[12], m[13], m[14]];
  const bones = rest.skins.map((js) => {
    const idx = new Map(js.map((j, k) => [j, k])), kids = js.map(() => []);
    (function walk(recs, up) { for (const r of recs) { const k = idx.get(r); if (k !== undefined && up !== undefined) kids[up].push(k); walk(r.kids, k ?? up); } })(rest.tree, undefined);
    return js.map((j, k) => ({ o: at(j.world), ends: kids[k].map((c) => at(js[c].world)) }));
  });
  const geoms = new Map();
  cur.forEach((x, n) => {
    if (out.meshes[x.mesh].projected && rest !== out) out.meshes[x.mesh] = rest.meshes[was[n].mesh]; // D-283: as projected at the bind pose
    const s = x.rec.bound.skin, js = out.skins[s], B = was[n].matrix;
    x.rest = B;
    const w = x.rec.blend?.w ?? out.skinBlend[s] ?? 0;
    if (!(w > 0)) { x.matrix = mul(motion[s][js.indexOf(x.rec.bound.rec)], B); return; }
    if (!geoms.has(x.mesh)) geoms.set(x.mesh, geometry(out.meshes[x.mesh]));
    const g = geoms.get(x.mesh), count = g.positions.length / 3, only = x.rec.blend?.only;
    const ks = js.map((_, k) => k).filter((k) => !only || (js[k].owner === x.rec.blend.owner && only.has(js[k].i)));
    const nm = inverse3([0, 1, 2].map((r) => [0, 1, 2].map((c) => B[c * 4 + r]))) ?? [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const P = new Float32Array(3 * count), N = new Float32Array(3 * count), dp = new Float32Array(3 * count), dn = new Float32Array(3 * count);
    const joints = new Uint16Array(4 * count), weights = new Float32Array(4 * count);
    for (let v = 0; v < count; v++) {
      const [px, py, pz] = g.positions.subarray(3 * v, 3 * v + 3), [qx, qy, qz] = g.normals.subarray(3 * v, 3 * v + 3);
      const p = [0, 1, 2].map((a) => B[a] * px + B[4 + a] * py + B[8 + a] * pz + B[12 + a]);
      const q = [0, 1, 2].map((a) => nm[0][a] * qx + nm[1][a] * qy + nm[2][a] * qz), ql = JM.hypot(...q) || 1;
      const top = blendWeights(p, ks.map((k) => bones[s][k]), w).map((e) => ({ k: ks[e.k], f: e.f }));
      const dv = [0, 0, 0], nv = [0, 0, 0];
      top.forEach((e, m) => {
        joints[4 * v + m] = e.k; weights[4 * v + m] = e.f;
        const M = motion[s][e.k];
        for (let a = 0; a < 3; a++) {
          dv[a] += e.f * (M[a] * p[0] + M[4 + a] * p[1] + M[8 + a] * p[2] + M[12 + a]);
          nv[a] += (e.f * (M[a] * q[0] + M[4 + a] * q[1] + M[8 + a] * q[2])) / ql;
        }
      });
      const nl = JM.hypot(...nv) || 1;
      for (let a = 0; a < 3; a++) { P[3 * v + a] = p[a]; N[3 * v + a] = q[a] / ql; dp[3 * v + a] = dv[a]; dn[3 * v + a] = nv[a] / nl; }
    }
    // D-97: a mirroring bind matrix turns faces inside out once baked into vertices; flip winding back
    const det = B[0] * (B[5] * B[10] - B[9] * B[6]) - B[4] * (B[1] * B[10] - B[9] * B[2]) + B[8] * (B[1] * B[6] - B[5] * B[2]);
    const indices = det < 0 ? Uint32Array.from(g.indices, (_, i) => g.indices[i - (i % 3) + [0, 2, 1][i % 3]]) : g.indices;
    x.weights = { joints, weights };
    x.restGeo = { positions: P, normals: N, uvs: g.uvs, indices };
    x.deformed = { positions: dp, normals: dn, uvs: g.uvs, indices };
    x.matrix = IDENTITY;
  });
}

// Draft f28 (D-143): a point's weights over bones { o, ends } (segments from o to each end; o alone without ends):
// f(x) = 1 − smoothstep(0, 1, x), x = (d − d_min) / w, d the distance to a bone; the largest 4 (ties to the lower
// index), divided by their sum. Returns [{ k, f }].
export function blendWeights(p, bones, w) {
  const d = bones.map(({ o, ends }) => {
    if (!ends.length) return JM.hypot(p[0] - o[0], p[1] - o[1], p[2] - o[2]);
    let best = Infinity;
    for (const e of ends) {
      const a = [e[0] - o[0], e[1] - o[1], e[2] - o[2]], l2 = a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
      const t = l2 ? Math.max(0, Math.min(1, ((p[0] - o[0]) * a[0] + (p[1] - o[1]) * a[1] + (p[2] - o[2]) * a[2]) / l2)) : 0;
      best = Math.min(best, JM.hypot(p[0] - o[0] - t * a[0], p[1] - o[1] - t * a[1], p[2] - o[2] - t * a[2]));
    }
    return best;
  });
  const dmin = Math.min(...d);
  const top = d.map((dk, k) => { const x = Math.min(1, (dk - dmin) / w); return { k, f: 1 - x * x * (3 - 2 * x) }; })
    .filter((e) => e.f > 0).sort((a, b) => b.f - a.f || a.k - b.k).slice(0, 4);
  const sum = top.reduce((a, e) => a + e.f, 0);
  return top.map((e) => ({ k: e.k, f: e.f / sum }));
}

// Draft f26 (D-129, D-130): parameter -> the first bake slot it can reach, worked out from the document alone,
// without evaluating, in every branch. Bake slots: recipe mesh slots, a repeat's count, and a placed document's
// values that reach one there; and (D-137, D-230) a visible over a joint or a placed document with skins or under a
// joint, and (D-231) a values entry under a joint that moves a node there that is
// no joint (out.moves). Everything else is
// live. Local names (vars, repeat vars, rows, model_*) pass on the parameters they read; they are pooled across the
// document, which only errs towards bake (D-134).
function bakeSlots(r, src, valueSinks, params, jointOf, skinnedPlaced) {
  const deps = new Map(params.map((k) => [k, new Set([k])]));
  // Draft f43: a call of a recipe function reads what its body reads; hit reads what the recipe meshes read (any of them).
  const fns = isObj(r.functions) ? r.functions : {};
  const callsOf = (src) => { const t = src.match(TOKENS) ?? []; return t.filter((w, i) => t[i + 1] === '(' && (Object.hasOwn(fns, w) || w === 'hit')).map((w) => (w === 'hit' ? '#hit' : `#fn ${w}`)); };
  const expr = (src) => [...namesIn(src), ...callsOf(src)];
  const reads = (v, text) => (typeof v !== 'string' ? [] : text ? [...v.matchAll(/\{([^}]*)\}/g)].flatMap((m) => expr(m[1].replace(FORMAT, ''))) : expr(v));
  const from = (names) => new Set(names.flatMap((n) => [...(deps.get(n) ?? [])]));
  const defs = []; // [name, names it reads]
  for (const [k, f] of Object.entries(fns)) if (isObj(f)) defs.push([`#fn ${k}`, reads(String(f.return ?? ''))]);
  defs.push(['#hit', (JSON.stringify(r.meshes ?? []).match(/"(?:[^"\\]|\\.)*"/g) ?? []).flatMap((q) => reads(JSON.parse(q)))]);
  for (const [k, v] of Object.entries(isObj(r.vars) ? r.vars : {})) defs.push([k, reads(v)]);
  for (const n of src) {
    const x = n?.extensions?.[EXT], rp = x?.repeat;
    if (Array.isArray(rp?.each)) for (const row of rp.each) for (const [k, v] of Object.entries(isObj(row) ? row : {})) defs.push([k, reads(v)]);
    for (const [k, v] of Object.entries(isObj(rp?.vars) ? rp.vars : {})) defs.push([k, reads(v)]);
    for (const v of Object.values(isObj(x?.values) ? x.values : {})) for (const a of 'xyz') for (const e of '01') defs.push([`model_${a}${e}`, reads(v)]);
  }
  for (let changed = true; changed;) { // until nothing new passes on
    changed = false;
    for (const [k, names] of defs) {
      const d = deps.get(k) ?? new Set(), size = d.size;
      for (const p of from(names)) d.add(p);
      deps.set(k, d);
      if (d.size > size) changed = true;
    }
  }
  const out = new Map(), sink = (at, names) => { for (const p of from(names)) if (!out.has(p)) out.set(p, at); };
  const SKIP = ['uv', 'blend', 'caps', 'plane', 'falloff', 'name']; // keywords, not expressions (a material may be one, D-211)
  const walk = (v, at, text) => {
    if (typeof v === 'string') return sink(at, reads(v, text));
    if (Array.isArray(v)) return v.forEach((e, i) => walk(e, `${at}/${i}`));
    if (isObj(v)) for (const [k, e] of Object.entries(v)) if (!k.startsWith('//') && !SKIP.includes(k)) walk(e, `${at}/${k}`, k === 'text' && typeof e === 'string');
  };
  (r.meshes ?? []).forEach((m, i) => walk(m, `/extensions/${EXT}/meshes/${i}`));
  src.forEach((n, i) => { const c = n?.extensions?.[EXT]?.repeat?.count; if (c !== undefined) sink(`/nodes/${i}/extensions/${EXT}/repeat/count`, reads(c)); });
  src.forEach((n, i) => { const c = n?.extensions?.[EXT]?.if; if (c !== undefined) sink(`/nodes/${i}/extensions/${EXT}/if`, reads(c)); }); // D-213: builds or not
  for (const [at, v] of valueSinks) sink(at, reads(v));
  const parent = new Map();
  src.forEach((n, i) => (Array.isArray(n?.children) ? n.children : []).forEach((c) => parent.set(c, i)));
  const underJoint = (i) => i !== undefined && (jointOf.has(i) || underJoint(parent.get(i)));
  const underClip = (i) => i !== undefined && (src[i]?.extensions?.[EXT]?.clip !== undefined || underClip(parent.get(i)));
  const skinned = (i, x) => skinnedPlaced.has(i) || (x?.model !== undefined && underJoint(i)); // its placed document
  // D-230: a shape of this document bound to a joint hides live (a skinned node of its own); a joint, or a placed document
  // under a joint or with skins, still bakes (the joints and the placed shapes are worked out among the shown only)
  const carries = (i) => { const x = src[i]?.extensions?.[EXT]; return skinned(i, x) || jointOf.has(i) || (src[i]?.children ?? []).some(carries); };
  // D-197: a projection is worked out only where it is shown, so what shows it changes the baked shape
  const projects = (i) => isObj(r.meshes?.[src[i]?.extensions?.[EXT]?.mesh]?.extrude?.outline?.project) || (src[i]?.children ?? []).some(projects);
  src.forEach((n, i) => {
    const x = n?.extensions?.[EXT], xat = `/nodes/${i}/extensions/${EXT}`;
    if (x?.visible !== undefined && (carries(i) || projects(i))) sink(`${xat}/visible`, reads(x.visible));
    if (x?.blend !== undefined) sink(`${xat}/blend`, reads(x.blend)); // draft f28: weights are baked
    // D-216: a clip's box or plane is a bake slot (the cut it makes); the moves under it are not (D-264)
    for (const k of ['box', 'plane']) if (isObj(x?.clip?.[k])) walk(x.clip[k], `${xat}/clip/${k}`);
  });
  // D-264: the parameters that move a node under each clip; read() makes a clip live when one of them is live
  out.clipReads = new Map();
  const clipsAbove = (i, l = []) => (i === undefined ? l : clipsAbove(parent.get(i), src[i]?.extensions?.[EXT]?.clip !== undefined ? [...l, i] : l));
  const names = (v, acc) => { if (typeof v === 'string') for (const p of from(reads(v))) acc.add(p); else if (Array.isArray(v)) v.forEach((e) => names(e, acc)); else if (isObj(v)) for (const [k, e] of Object.entries(v)) if (!k.startsWith('//')) names(e, acc); return acc; };
  src.forEach((n, i) => {
    const x = n?.extensions?.[EXT], above = clipsAbove(parent.get(i));
    if (!above.length || !x) return;
    const got = names(['translation', 'euler', 'scale', 'on', 'drop', 'values'].map((k) => x[k]), new Set());
    for (const a of above) for (const p of got) (out.clipReads.get(a) ?? out.clipReads.set(a, new Set()).get(a)).add(p);
  });
  // D-269: the parameters that move each node other than a joint under a joint; read() draws its shapes rigid when one is live
  out.rigidReads = new Map();
  src.forEach((n, i) => {
    const x = n?.extensions?.[EXT];
    if (x && !jointOf.has(i) && underJoint(parent.get(i))) out.rigidReads.set(i, names(['translation', 'euler', 'scale', 'on', 'drop'].map((k) => x[k]), new Set()));
  });
  (Array.isArray(r.skins) ? r.skins : []).forEach((sk, k) => { if (sk?.blend !== undefined) sink(`/extensions/${EXT}/skins/${k}/blend`, reads(sk.blend)); });
  // D-231: the parameters that move a node other than a joint (its shapes, drawn by a skin's mesh, would not follow live);
  // a document placed under a joint bakes the values that reach them
  out.moves = new Set();
  const gather = (v) => { if (typeof v === 'string') for (const p of from(reads(v))) out.moves.add(p); else if (Array.isArray(v)) v.forEach(gather); else if (isObj(v)) for (const [k, e] of Object.entries(v)) if (!k.startsWith('//')) gather(e); };
  src.forEach((n, i) => { const x = n?.extensions?.[EXT]; if (x && !jointOf.has(i)) for (const k of ['translation', 'euler', 'scale', 'on', 'drop', 'values', 'repeat']) gather(x[k]); });
  return out;
}

// Draft f24 (D-118): a placed document's shown shapes' axis-aligned bounds in the placing node's frame, as the names
// its children see; all 0 when it shows none.
function modelBounds(sub) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], geo = new Map();
  for (const { mesh: mi, matrix: m } of sub.instances) {
    if (!geo.has(mi)) geo.set(mi, geometry(sub.meshes[mi]).positions);
    const p = geo.get(mi);
    for (let v = 0; v < p.length; v += 3) for (let a = 0; a < 3; a++) {
      const w = m[a] * p[v] + m[4 + a] * p[v + 1] + m[8 + a] * p[v + 2] + m[12 + a];
      if (w < lo[a]) lo[a] = w;
      if (w > hi[a]) hi[a] = w;
    }
  }
  const f = (x) => (Number.isFinite(x) ? x : 0);
  return Object.fromEntries(['x', 'y', 'z'].flatMap((a, k) => [[`model_${a}0`, f(lo[k])], [`model_${a}1`, f(hi[k])]]));
}

// Draft f10: `values` for another document's parameters (a placed model's, draft f34 a library material's),
// each a number, expression, color or option of the referring document in scope s.
function valuesOf(m, values, s, at) {
  need(values === undefined || isObj(values), at, 'must be an object');
  const ps = m.doc?.extensions?.[EXT]?.params ?? {}, vals = {};
  for (const [k, e] of Object.entries(values ?? {})) {
    if (k.startsWith('//')) continue;
    const kat = `${at}/${k}`;
    need(isObj(ps) && Object.hasOwn(ps, k), kat, `is not a parameter of ${m.label}`);
    if (ps[k]?.type === 'color') { vals[k] = color(e, 4, s, kat); continue; } // a color expression or linear channels (D-78, D-91)
    const opts = ps[k]?.type === 'choice' && Array.isArray(ps[k].options) ? ps[k].options : null;
    if (opts?.includes(e)) { vals[k] = e; continue; } // draft f21: an option by name, or an expression giving its index
    if (typeof s[e] === 'string') { // draft f23 (D-112): a row's text names the option
      need(opts?.includes(s[e]), kat, `"${e}" is text ("${s[e]}"); ${opts ? `must be one of ${JSON.stringify(opts)}` : 'only a choice parameter takes text'}`);
      vals[k] = s[e]; continue;
    }
    const v = opts && typeof e === 'string' ? value(e, s, kat) : num(e, s, kat); // a plain number: the option's index
    if (opts && typeof v === 'string') { need(opts.includes(v), kat, `"${e}" gives "${v}"; must be one of ${JSON.stringify(opts)}`); vals[k] = v; continue; } // D-212
    if (opts) need(Number.isInteger(v) && v >= 0 && v < opts.length, kat, `must be one of ${JSON.stringify(opts)} or an index 0..${opts.length - 1}, is ${v}`);
    vals[k] = ps[k]?.type === 'bool' ? v !== 0 : opts ? opts[v] : v;
  }
  return vals;
}

// A texture of a stripped document as { texture, image, sampler }, for `lift`.
const ownTexture = (sd, at = '', pre = '') => (i) => {
  const { source, sampler, ...texture } = sd.textures?.[i] ?? {};
  need(isObj(sd.textures?.[i]) && isObj(sd.images?.[source]), at, `${pre}texture ${i} or its image is missing`);
  let image = sd.images[source];
  if (image.bufferView !== undefined) { // D-266: carried over as a data: uri, so the placing document needs no buffer of the placed one
    const { bufferView: _, mimeType: __, ...rest } = image, uri = imageData(sd, image);
    need(uri !== undefined, at, `${pre}image ${source} in a buffer view needs a mimeType and its buffer, a data: uri or a file loadFiles reads (D-272)`);
    image = { ...rest, uri };
  }
  return { texture, image, sampler: sampler === undefined ? undefined : sd.samplers?.[sampler] };
};

// Draft f48 (D-266): an image kept in a buffer view (glTF's bufferView + mimeType) as a data: uri, when its buffer
// is a data: uri; otherwise undefined (the caller loads the buffer's file).
export function imageData(doc, image) {
  const bv = doc?.bufferViews?.[image?.bufferView], m = doc?.buffers?.[bv?.buffer]?.uri?.match?.(/^data:[^,]*;base64,(.*)$/);
  if (!m || typeof image.mimeType !== 'string') return undefined;
  const all = atob(m[1]), o = bv.byteOffset ?? 0;
  return `data:${image.mimeType};base64,${btoa(all.slice(o, o + bv.byteLength))}`;
}

// Draft f10: the files a document's models, library materials and lights name by relative `uri`, and theirs, as
// { name: document }, for read's `files`. `load(name)` returns a file's text (or a promise of it); every name is
// relative to the first document's folder: a placed document's own uris are resolved next to it (`dir`).
// D-272: a placed document's buffer its images sit in, when a file, is read with `load(name, true)` (its bytes) and
// kept as a data: uri in the loaded copy, so its images come over as D-266 says.
// Draft f56 (D-317): a .glb's JSON, its BIN chunk as the first buffer's data: uri (glTF 2.0 §4.4.3).
function glbJson(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  need(dv.getUint32(0, true) === 0x46546c67, '', 'is not a .glb (no glTF magic)');
  const n = dv.getUint32(12, true), json = JSON.parse(new TextDecoder().decode(b.subarray(20, 20 + n)));
  if (b.length > 28 + n && json.buffers?.[0] && json.buffers[0].uri === undefined) json.buffers[0].uri = `data:application/octet-stream;base64,${base64(b.subarray(28 + n, 28 + n + dv.getUint32(20 + n, true)))}`;
  return json;
}
export async function loadFiles(doc, load, files = {}, dir = '') {
  const add = async (u) => {
    if (typeof u !== 'string' || u.startsWith('data:')) return;
    const name = joinUri(dir, u);
    if (Object.hasOwn(files, name)) return;
    const sd = files[name] = /\.glb$/i.test(name) ? glbJson(new Uint8Array(await load(name, true))) : JSON.parse(await load(name)), at = name.slice(0, name.lastIndexOf('/') + 1);
    const used = new Set((Array.isArray(sd.images) ? sd.images : []).map((im) => sd.bufferViews?.[im?.bufferView]?.buffer));
    for (const b of used) {
      const buf = sd.buffers?.[b];
      if (typeof buf?.uri === 'string' && !buf.uri.startsWith('data:')) buf.uri = `data:application/octet-stream;base64,${base64(new Uint8Array(await load(joinUri(at, buf.uri), true)))}`;
    }
    await loadFiles(sd, load, files, at);
  };
  for (const m of doc?.extensions?.[EXT]?.models ?? []) await add(m?.uri);
  const lightLibs = (Array.isArray(doc?.nodes) ? doc.nodes : []).map((n) => n?.extensions?.[EXT]?.light); // D-246: lights from another document
  for (const m of [...(Array.isArray(doc?.materials) ? doc.materials : []).map((x) => x?.extensions?.[EXT]), ...lightLibs]) await add(m?.from?.uri); // draft f34: library materials
  if (Array.isArray(doc?.extensions?.[EXT]?.models)) for (const m of doc.extensions[EXT].models) if (m?.document) await loadFiles(m.document, load, files, dir);
  return files;
}

// Draft f52 (D-296): a uri is a data: URI or a relative reference as glTF's (RFC 3986): no scheme, no leading /, no
// backslash, so a reader never fetches over a network because a document asks; `..` is allowed, a host keeps every
// file under a root it chooses.
export function uriRule(uri, at) {
  need(typeof uri === 'string' && uri !== '', at, 'must be a non-empty string');
  if (uri.startsWith('data:')) return;
  need(!/^[a-z][a-z0-9+.-]*:/i.test(uri), at, `"${uri}" must be a data: URI or a relative path, not a URL with a scheme (D-296)`);
  need(!uri.startsWith('/') && !uri.includes('\\'), at, `"${uri}" must be a relative path: no leading / and no \\ (D-296)`);
}

// A relative uri resolved against a folder ('' or ending in /), with . and .. folded; a uri with a scheme or a
// leading / is returned as it is.
export function joinUri(dir, uri) {
  if (/^([a-z][a-z0-9+.-]*:|\/)/i.test(uri)) return uri;
  const out = [];
  for (const p of (dir + uri).split('/')) {
    if (p === '.') continue;
    if (p === '..' && out.length && out.at(-1) !== '..') out.pop();
    else out.push(p);
  }
  return out.join('/');
}

// A node's `repeat` (D-44): count rounded and clamped to 0..1024; the index is a fresh lower_snake_case name.
function repeat(r, scope, at) {
  need(isObj(r), at, 'must be an object');
  only(r, ['count', 'index', 'each', 'vars'], at);
  const fresh = (name, nat) => {
    need(typeof name === 'string' && /^[a-z_][a-z0-9_]*$/.test(name), nat, 'must be a lower_snake_case name');
    need(!Object.hasOwn(scope, name) && !Object.hasOwn(FUNCS, name) && !scope[USER]?.[name], nat, `"${name}" is already a parameter, variable, enclosing name or function`);
  };
  fresh(r.index, `${at}/index`);
  if (r.each === undefined) return { count: Math.min(1024, Math.max(0, Math.round(num(r.count, scope, `${at}/count`)))), index: r.index, vars: r.vars };
  // Draft f10 (D-75): one row of named values per copy; a row's values do not see the rows' names.
  need(r.count === undefined, `${at}/count`, 'cannot stand next to each (the rows are the count)');
  const rows = list(r.each, `${at}/each`), keys = isObj(rows[0]) ? Object.keys(rows[0]).filter((k) => !k.startsWith('//')) : [];
  need(rows.length <= 1024, `${at}/each`, 'has more than 1024 rows');
  keys.forEach((k) => { fresh(k, `${at}/each/0/${k}`); need(k !== r.index, `${at}/each/0/${k}`, 'is the index'); });
  return { count: rows.length, index: r.index, vars: r.vars, rows: rows.map((row, j) => {
    need(isObj(row), `${at}/each/${j}`, 'must be an object');
    const ks = Object.keys(row).filter((k) => !k.startsWith('//'));
    need(ks.length === keys.length && ks.every((k) => keys.includes(k)), `${at}/each/${j}`, `must have the keys of row 0: ${keys.join(', ')}`);
    return Object.fromEntries(ks.map((k) => {
      const kat = `${at}/each/${j}/${k}`;
      if (typeof row[k] !== 'string') return [k, num(row[k], scope, kat)];
      try { return [k, num(row[k], scope, kat)]; } catch { return [k, row[k]]; } // draft f23 (D-112): not an expression, so text
    }));
  }) };
}

// Draft f43 Q-2: the recipe's `functions`, name -> { args, body }. A body sees its arguments, the parameters, vars
// and other functions (not repeat names); no function calls itself, directly or through others.
function functionsOf(r, params, at) {
  const fs = r.functions;
  need(fs === undefined || isObj(fs), at, 'must be an object');
  const out = {}, varNames = Object.keys(isObj(r.vars) ? r.vars : {}), names = Object.keys(fs ?? {}).filter((k) => !k.startsWith('//'));
  const taken = (n) => n in params || varNames.includes(n) || Object.hasOwn(FUNCS, n) || names.includes(n);
  for (const name of names) {
    const fat = `${at}/${name}`, f = fs[name];
    need(/^[a-z_][a-z0-9_]*$/.test(name), fat, 'name must be lower_snake_case');
    need(!(name in params) && !varNames.includes(name), fat, 'name is already a parameter or variable');
    need(!Object.hasOwn(FUNCS, name), fat, 'name is a built-in function');
    need(isObj(f), fat, 'must be an object: { "args", "return" }');
    only(f, ['args', 'return', 'doc'], fat);
    need(Array.isArray(f.args), `${fat}/args`, 'must be a list of names');
    f.args.forEach((a, k) => {
      need(typeof a === 'string' && /^[a-z_][a-z0-9_]*$/.test(a), `${fat}/args/${k}`, 'must be a lower_snake_case name');
      need(!taken(a), `${fat}/args/${k}`, `"${a}" is already a parameter, variable or function`);
      need(f.args.indexOf(a) === k, `${fat}/args/${k}`, `repeats "${a}"`);
    });
    need(typeof f.return === 'string' || typeof f.return === 'number', `${fat}/return`, 'must be a number or an expression');
    need(f.doc === undefined || typeof f.doc === 'string', `${fat}/doc`, 'must be a string');
    out[name] = { args: f.args, body: String(f.return) };
  }
  const calls = (n) => { const t = out[n].body.match(TOKENS) ?? []; return t.filter((w, i) => t[i + 1] === '(' && out[w]); };
  const done = new Set(), check = (n, path) => {
    need(!path.includes(n), `${at}/${path[0]}`, `calls itself (${[...path, n].join(' -> ')}); a function may not recurse`);
    if (done.has(n)) return;
    for (const c of calls(n)) check(c, [...path, n]);
    done.add(n);
  };
  for (const n of names) check(n, []);
  return out;
}

// Draft f22 (D-109): a repeat's `vars`, in order, in each copy's scope (after its index and row); seen where the index is.
function repeatVars(v, scope, at) {
  if (v === undefined) return scope;
  need(isObj(v), at, 'must be an object');
  const s = { ...scope };
  for (const [name, e] of Object.entries(v)) {
    if (name.startsWith('//')) continue;
    const nat = `${at}/${name}`;
    need(/^[a-z_][a-z0-9_]*$/.test(name), nat, 'name must be lower_snake_case');
    need(!Object.hasOwn(scope, name) && !Object.hasOwn(FUNCS, name) && !scope[USER]?.[name], nat, `"${name}" is already a parameter, variable, enclosing name or function`);
    s[name] = typeof e === 'number' ? e : Array.isArray(e) ? color(e, 4, s, nat) : value(e, s, nat);
  }
  return s;
}

// A glTF node. Its JIG_recipe may set mesh, translation, rotation and scale; the core slots with a twin there
// are the bake's cache (D-14) and are ignored here. Other core slots are plain glTF.
function node(n, meshCount, scope, at) {
  need(isObj(n), at, 'must be an object');
  const xat = `${at}/extensions/${EXT}`;
  const x = n.extensions?.[EXT] ?? {};
  need(isObj(x), xat, 'must be an object');
  only(x, ['name', 'mesh', 'translation', 'euler', 'scale', 'repeat', 'model', 'values', 'on', 'light', 'materials', 'visible', 'project', 'blend', 'blend_joints', 'role', 'clip', 'combine', 'if', 'floor', 'aim', 'drop', 'on_select', ...PLACE_KEYS, ...PHYS_KEYS], xat);
  need(x.floor === undefined || x.floor === true, `${xat}/floor`, 'must be true, or left out'); // draft f42 (D-200)
  need(x.values === undefined || x.model !== undefined, `${xat}/values`, 'needs model');
  need(x.project === undefined || typeof x.project === 'boolean', `${xat}/project`, 'must be true or false'); // D-254
  if (x.mesh !== undefined) {
    need(Number.isInteger(x.mesh) && x.mesh >= 0 && x.mesh < meshCount, `${xat}/mesh`, `must be a recipe mesh index 0..${meshCount - 1}`);
  }
  if (n.matrix !== undefined) {
    need(x.on === undefined && x.floor === undefined && x.aim === undefined && x.drop === undefined, `${at}/matrix`, `a node placed by ${EXT} on, floor, aim or drop cannot have a matrix`);
    need(['translation', 'euler', 'scale'].every((k) => x[k] === undefined), `${at}/matrix`,
      `a node with a matrix cannot take translation, euler or scale from ${EXT}`);
    need(Array.isArray(n.matrix) && n.matrix.length === 16 && n.matrix.every((c) => typeof c === 'number'), `${at}/matrix`, 'must be a list of 16 numbers');
  }
  const pick = (k, size, dflt) => {
    if (x[k] !== undefined) return vec(x[k], size, scope, `${xat}/${k}`);
    if (n[k] === undefined || twin(x, k) !== undefined) return dflt; // with `on`, `floor` or `aim` they are cache
    need(Array.isArray(n[k]) && n[k].length === size && n[k].every((c) => typeof c === 'number'), `${at}/${k}`, `must be a list of ${size} numbers`);
    return n[k];
  };
  const translation = pick('translation', 3, [0, 0, 0]);
  let rotation = pick('rotation', 4, [0, 0, 0, 1]); // D-251: euler is the only recipe rotation
  if (x.euler !== undefined) rotation = eulerQuat(vec(x.euler, 3, scope, `${xat}/euler`));
  const scale = pick('scale', 3, [1, 1, 1]);
  const children = n.children ?? [];
  need(Array.isArray(children), `${at}/children`, 'must be a list');
  // Draft f10 (D-79): a name template; {expression} is replaced by its value.
  let name = n.name;
  if (x.name !== undefined) {
    need(typeof x.name === 'string', `${xat}/name`, 'must be a string');
    name = x.name.replace(/\{([^{}]*)\}/g, (_, e) => fmt(num(e, scope, `${xat}/name`)));
    need(name !== '' && !/[{}]/.test(name), `${xat}/name`, 'must give a non-empty name without unmatched { or }');
  }
  // Draft f24 (D-116): 0 hides the node and its subtree (KHR_node_visibility).
  const visible = x.visible === undefined || num(x.visible, scope, `${xat}/visible`) !== 0;
  return { name, mesh: x.mesh, translation, rotation, scale, matrix: n.matrix ?? compose(translation, rotation, scale), children, jig: x, visible };
}

// Draft f42 (D-216): a node's clip, in its frame, as half-spaces f = [a, b, c, d] (a·x + b·y + c·z + d): `all` keeps
// where every f <= 0 (inside a box, a plane's inside), else where some f >= 0 (outside a box).
function clipOf(x, s, at, materialNames = []) {
  need(isObj(x), at, 'must be { "box" } or { "plane" }, and "keep", "cap"');
  only(x, ['box', 'plane', 'keep', 'cap'], at);
  let cap; // draft f64 (D-387, D-389): true, or { material }
  if (x.cap !== undefined && x.cap !== false) {
    const cat = `${at}/cap`;
    need(x.cap === true || isObj(x.cap), cat, 'must be true, false or { "material" }');
    if (isObj(x.cap)) { only(x.cap, ['material'], cat); need(x.cap.material !== undefined, cat, 'needs material (true: the material of the shape)'); cap = { material: materialOf(x.cap.material, materialNames, s, `${cat}/material`) }; } else cap = true;
  }
  need((x.box === undefined) !== (x.plane === undefined), at, 'needs box or plane, not both');
  need(x.keep === undefined || x.keep === 'inside' || x.keep === 'outside', `${at}/keep`, 'must be "inside" or "outside"');
  if (x.box !== undefined) {
    const bat = `${at}/box`;
    need(isObj(x.box), bat, 'must be { "size", "center" }');
    only(x.box, ['size', 'center'], bat);
    const size = vec(x.box.size, 3, s, `${bat}/size`), c = x.box.center === undefined ? [0, 0, 0] : vec(x.box.center, 3, s, `${bat}/center`);
    size.forEach((v, a) => need(v > 0, `${bat}/size/${a}`, `must be > 0, is ${v}`));
    const f = [0, 1, 2].flatMap((a) => [1, -1].map((g) => [...[0, 1, 2].map((b) => (b === a ? g : 0)), -g * c[a] - size[a] / 2]));
    return { all: x.keep === 'inside', f, cap, spec: { box: { size, center: c }, keep: x.keep ?? 'outside', ...(cap && { cap }) } };
  }
  const pat = `${at}/plane`;
  need(isObj(x.plane), pat, 'must be { "normal", "offset" }');
  only(x.plane, ['normal', 'offset'], pat);
  const n = vec(x.plane.normal, 3, s, `${pat}/normal`), d = x.plane.offset === undefined ? 0 : num(x.plane.offset, s, `${pat}/offset`);
  need(JM.hypot(...n) > 1e-12, `${pat}/normal`, 'must not be all zero');
  const u = norm(n), g = x.keep === 'outside' ? -1 : 1; // inside: the side the normal points away from
  return { all: true, f: [[...u.map((c) => g * c), -g * d]], cap, spec: { plane: { normal: n, offset: d }, keep: x.keep ?? 'inside', ...(cap && { cap }) } };
}
// A clip { world, all, f } in the frame of a shape at world W: each f taken through W⁻¹·world. Exported for viewers
// that cut a live clip at run time (D-263): W the identity gives the model frame.
export function localClip({ world, all, f, cap, spec }, W) {
  const L = mul(invert(world), W);
  return { all, ...(cap && { cap: true, region: { M: mul(invert(W), world), spec } }), f: f.map((h) => [0, 1, 2, 3].map((col) => (col === 3 ? h[3] : 0) + h[0] * L[4 * col] + h[1] * L[4 * col + 1] + h[2] * L[4 * col + 2])) };
}
// The triangles of g cut by clips (in order); a cut point's normal and uv interpolated along its edge. Cut faces open.
function clipGeometry(g, clips) {
  const P = [...g.positions], N = [...g.normals], T = [...g.uvs], E = 1e-9;
  const val = (h, i) => h[0] * P[3 * i] + h[1] * P[3 * i + 1] + h[2] * P[3 * i + 2] + h[3];
  let polys = [];
  for (let t = 0; t < g.indices.length; t += 3) polys.push(Object.assign([g.indices[t], g.indices[t + 1], g.indices[t + 2]], { face: g.faces[t / 3] }));
  const split = (poly, h, cache) => { // [part with f <= 0, part with f >= 0]; null when empty
    const v = poly.map((i) => val(h, i));
    if (Math.max(...v) <= E) return [poly, null];
    if (Math.min(...v) >= -E) return [null, poly];
    const le = [], ge = [];
    poly.forEach((i, k) => {
      const k1 = (k + 1) % poly.length, j = poly[k1], a = v[k], b = v[k1];
      if (a <= E) le.push(i);
      if (a >= -E) ge.push(i);
      if ((a < -E && b > E) || (a > E && b < -E)) {
        const key = i < j ? `${i} ${j}` : `${j} ${i}`;
        if (!cache.has(key)) {
          const t = a / (a - b), m = P.length / 3, lerp = (A, n) => { for (let c = 0; c < n; c++) A.push(A[n * i + c] + t * (A[n * j + c] - A[n * i + c])); };
          lerp(P, 3); lerp(N, 3); lerp(T, 2);
          const l = JM.hypot(N[3 * m], N[3 * m + 1], N[3 * m + 2]) || 1;
          for (let c = 0; c < 3; c++) N[3 * m + c] /= l;
          cache.set(key, m);
        }
        le.push(cache.get(key)); ge.push(cache.get(key));
      }
    });
    return [le.length >= 3 ? Object.assign(le, { face: poly.face }) : null, ge.length >= 3 ? Object.assign(ge, { face: poly.face }) : null];
  };
  for (const { all, f } of clips) {
    if (all) for (const h of f) { const cache = new Map(); polys = polys.map((q) => split(q, h, cache)[0]).filter(Boolean); }
    else {
      const kept = [];
      for (const h of f) {
        const cache = new Map(), rest = [];
        for (const q of polys) { const [le, ge] = split(q, h, cache); if (ge) kept.push(ge); if (le) rest.push(le); }
        polys = rest;
      }
      polys = kept;
    }
  }
  const at = new Map(), pos = [], nor = [], uv = [], idx = [], faces = []; // only the points still used
  const use = (i) => { if (!at.has(i)) { at.set(i, pos.length / 3); pos.push(P[3 * i], P[3 * i + 1], P[3 * i + 2]); nor.push(N[3 * i], N[3 * i + 1], N[3 * i + 2]); uv.push(T[2 * i], T[2 * i + 1]); } return at.get(i); };
  for (const q of polys) for (let k = 1; k + 1 < q.length; k++) { idx.push(use(q[0]), use(q[k]), use(q[k + 1])); faces.push(q.face); } // convex: a fan
  return { positions: new Float32Array(pos), normals: new Float32Array(nor), uvs: new Float32Array(uv), indices: new Uint32Array(idx), faces: Uint32Array.from(faces) };
}

// Draft f36 (sketch): placement and use points, keys on a node, in its frame.
const PLACE_KEYS = ['use', 'clearance', 'opening', 'support'];
const PURPOSES = ['use', 'movement', 'access', 'maintenance'], LEVELS = ['required', 'recommended'], MOUNTS = ['floor', 'wall', 'ceiling', 'surface', 'roof'];
function placeOf(x, s, xat, clipNames) {
  const o = {}, text = (v, at) => { need(typeof v === 'string' && v !== '', at, 'must be non-empty text'); return v; };
  const box = (v, n, at) => { const b = vec(v, n, s, at); b.forEach((c, a) => need(c > 0, `${at}/${a}`, `must be > 0, is ${c}`)); return b; };
  const pick = (k, keys, f) => {
    const v = x[k], at = `${xat}/${k}`;
    if (v === undefined) return;
    need(isObj(v), at, 'must be an object');
    only(v, keys, at);
    o[k] = f(v, at);
  };
  // A use point: a person's feet at the node's origin, facing its +z (Unreal Smart Object slot, Sims routing slot).
  pick('use', ['role', 'group', 'pose', 'clip', 'seat'], (v, at) => {
    const u = {};
    for (const k of ['role', 'group', 'pose']) if (v[k] !== undefined) u[k] = text(v[k], `${at}/${k}`);
    if (v.clip !== undefined) { u.clip = text(v.clip, `${at}/clip`); need(clipNames.includes(u.clip), `${at}/clip`, `no clip "${u.clip}" in this document's clips`); }
    if (v.seat !== undefined) { // OMI_seat: where the back, knees and feet go, in the node's frame; angle between back and thighs
      const sat = `${at}/seat`;
      need(isObj(v.seat), sat, 'must be { back, knee, foot, angle }');
      only(v.seat, ['back', 'knee', 'foot', 'angle'], sat);
      u.seat = Object.fromEntries(['back', 'knee', 'foot'].map((k) => [k, vec(v.seat[k], 3, s, `${sat}/${k}`)]));
      u.seat.angle = v.seat.angle === undefined ? 90 : num(v.seat.angle, s, `${sat}/angle`);
      need(u.seat.angle > 0 && u.seat.angle < 180, `${sat}/angle`, `must be between 0 and 180 degrees, is ${u.seat.angle}`);
    }
    return u;
  });
  // A box `size` or a `cylinder` { radius, height } along the node's y, centred on the node (D-207, D-260).
  const shapeOf = (v, at) => {
    need((v.size === undefined) !== (v.cylinder === undefined), at, 'needs size (a box) or cylinder, not both');
    if (v.size !== undefined) return { size: box(v.size, 3, `${at}/size`) };
    const cat = `${at}/cylinder`;
    need(isObj(v.cylinder), cat, 'must be { radius, height }');
    only(v.cylinder, ['radius', 'height'], cat);
    const [radius, height] = ['radius', 'height'].map((k) => { const c = num(v.cylinder[k], s, `${cat}/${k}`); need(c > 0, `${cat}/${k}`, `must be > 0, is ${c}`); return c; });
    return { cylinder: { radius, height } };
  };
  // A clearance: space kept free, a box centred on the node (IFC Clearance); may overlap another model's clearance.
  // Draft f42 (D-207): or a cylinder, its axis along the node's y, centred on the node.
  pick('clearance', ['size', 'cylinder', 'purpose', 'level'], (v, at) => {
    need(PURPOSES.includes(v.purpose), `${at}/purpose`, `must be one of ${JSON.stringify(PURPOSES)}`);
    need(v.level === undefined || LEVELS.includes(v.level), `${at}/level`, `must be one of ${JSON.stringify(LEVELS)}`);
    return { ...shapeOf(v, at), purpose: v.purpose, level: v.level ?? 'required' };
  });
  // An opening: a box the host cuts from the wall the model is mounted on (IFC IfcOpeningElement); a passage lets people through.
  // Draft f42 (D-208): `floor: true` cuts it from the host's ground instead. D-260: or a cylinder, as a clearance.
  pick('opening', ['size', 'cylinder', 'passage', 'floor'], (v, at) => {
    need(v.passage === undefined || typeof v.passage === 'boolean', `${at}/passage`, 'must be true or false');
    need(v.floor === undefined || typeof v.floor === 'boolean', `${at}/floor`, 'must be true or false');
    return { ...shapeOf(v, at), passage: v.passage ?? false, ...(v.floor && { floor: true }) };
  });
  // A support: a flat area facing the node's +y that others may stand on, size along x and z.
  pick('support', ['size', 'clear_height'], (v, at) => {
    const h = v.clear_height === undefined ? undefined : num(v.clear_height, s, `${at}/clear_height`);
    need(h === undefined || h > 0, `${at}/clear_height`, `must be > 0, is ${h}`);
    return { size: box(v.size, 2, `${at}/size`), ...(h !== undefined && { clear_height: h }) };
  });
  return o;
}
function modelPlacement(p, s, at) {
  if (p === undefined) return {};
  need(isObj(p), at, 'must be an object');
  only(p, ['mounts', 'tags', 'wall_gap'], at);
  const o = {};
  // D-211: an entry that is a plain lower_snake_case word is that word; any other text is an expression giving text,
  // and '' leaves the entry out
  const words = (l, key) => list(l, `${at}/${key}`).flatMap((e, k) => {
    const eat = `${at}/${key}/${k}`;
    need(typeof e === 'string' && e !== '', eat, 'must be non-empty text');
    const w = /^[a-z_][a-z0-9_]*$/.test(e) ? e : value(e, s, eat);
    need(typeof w === 'string', eat, `"${e}" must give text, gives ${JSON.stringify(w)}`);
    return w === '' ? [] : [[w, eat]];
  });
  if (p.mounts !== undefined) {
    const m = words(p.mounts, 'mounts');
    m.forEach(([w, eat]) => need(MOUNTS.includes(w), eat, `must be one of ${JSON.stringify(MOUNTS)}, is "${w}"`));
    need(new Set(m.map(([w]) => w)).size === m.length, `${at}/mounts`, 'must not repeat a mount');
    need(m.length > 0, `${at}/mounts`, 'must give at least one mount');
    o.mounts = m.map(([w]) => w);
  }
  if (p.tags !== undefined) o.tags = words(p.tags, 'tags').map(([w]) => w);
  if (p.wall_gap !== undefined) { o.wall_gap = num(p.wall_gap, s, `${at}/wall_gap`); need(o.wall_gap >= 0, `${at}/wall_gap`, `must be >= 0, is ${o.wall_gap}`); }
  return o;
}

// Draft f37 (sketch): physics. The recipe's `physics` switches colliders on for every shape (a node opts out with
// `collider: false`); the root is a body, a node with `body` or `joint` starts another, and the colliders below it
// that start none are its (KHR_physics_rigid_bodies' rule). Mass is density × volume, density from the node, else
// its mesh's material, else 600 kg/m³.
const PHYS_KEYS = ['collider', 'body', 'joint', 'density', 'thickness'];
const MOTIONS = ['static', 'dynamic', 'kinematic'], COMBINES = ['average', 'minimum', 'maximum', 'multiply'];
const COLLIDER_SHAPES = ['box', 'sphere', 'cylinder', 'cone', 'capsule'], AXES = ['x', 'y', 'z'];
const PHYS_MATERIAL = { density: 600, static_friction: 0.6, dynamic_friction: 0.6, restitution: 0, friction_combine: 'average', restitution_combine: 'average' };
function filterOf(f, at) {
  need(isObj(f), at, 'must be { systems, collide_with or not_collide_with }');
  only(f, ['systems', 'collide_with', 'not_collide_with'], at);
  need(f.collide_with === undefined || f.not_collide_with === undefined, at, 'takes collide_with or not_collide_with, not both');
  const o = {};
  for (const k of ['systems', 'collide_with', 'not_collide_with']) if (f[k] !== undefined) {
    list(f[k], `${at}/${k}`).forEach((x, i) => need(typeof x === 'string' && x !== '', `${at}/${k}/${i}`, 'must be non-empty text'));
    o[k] = [...f[k]];
  }
  return o;
}
function bodySpec(b, s, at, keys) {
  need(isObj(b), at, `must be an object: { ${keys.join(', ')} }`);
  only(b, keys, at);
  need(b.motion === undefined || MOTIONS.includes(b.motion), `${at}/motion`, `must be one of ${JSON.stringify(MOTIONS)}`);
  const o = { motion: b.motion };
  if (b.mass !== undefined) { o.mass = num(b.mass, s, `${at}/mass`); need(o.mass > 0, `${at}/mass`, `must be > 0 kg, is ${o.mass}`); }
  if (b.filter !== undefined) o.filter = filterOf(b.filter, `${at}/filter`);
  return o;
}
function physOf(x, s, xat) {
  const o = {};
  if (x.density !== undefined) { o.density = num(x.density, s, `${xat}/density`); need(o.density > 0, `${xat}/density`, `must be > 0 kg/m³, is ${o.density}`); }
  if (x.thickness !== undefined) { o.thickness = num(x.thickness, s, `${xat}/thickness`); need(o.thickness > 0, `${xat}/thickness`, `must be > 0 m, is ${o.thickness}`); } // D-223
  if (x.collider !== undefined) {
    const v = x.collider, at = `${xat}/collider`;
    if (v === false || v === 'auto' || v === 'hull' || v === 'box') o.collider = { from: v === false ? 'none' : v };
    else {
      need(isObj(v), at, 'must be false, "auto", "hull", "box", or { box | sphere | cylinder | cone | capsule, trigger, filter }');
      only(v, [...COLLIDER_SHAPES, 'trigger', 'filter'], at);
      const k = COLLIDER_SHAPES.filter((c) => v[c] !== undefined);
      need(k.length <= 1, at, 'has more than one shape');
      need(v.trigger === undefined || typeof v.trigger === 'boolean', `${at}/trigger`, 'must be true or false');
      o.collider = { from: k.length ? 'shape' : 'auto', ...(k.length && { shape: mesh({ [k[0]]: v[k[0]] }, s, at) }), trigger: v.trigger ?? false,
        ...(v.filter !== undefined && { filter: filterOf(v.filter, `${at}/filter`) }) };
    }
  }
  if (x.body !== undefined) o.body = bodySpec(x.body, s, `${xat}/body`, ['motion', 'mass', 'filter']);
  if (x.joint !== undefined) o.joint = jointSpec(x.joint, s, `${xat}/joint`);
  return o;
}
// A joint as per-axis limits: turn (degrees) and slide (metres) about and along the node's x, y, z; each false
// (locked), [min, max] or true (free). hinge, slider, ball and fixed are shorthands for them.
function jointSpec(j, s, at) {
  need(isObj(j), at, 'must be an object: hinge, slider, ball or fixed, or turn and slide');
  only(j, ['hinge', 'slider', 'ball', 'fixed', 'turn', 'slide', 'drive', 'collide'], at);
  const kinds = ['hinge', 'slider', 'ball', 'fixed'].filter((k) => j[k] !== undefined);
  need(kinds.length <= 1 && !(kinds.length && (j.turn !== undefined || j.slide !== undefined)), at, 'takes one of hinge, slider, ball and fixed, or turn and slide');
  const limit = (v, a) => {
    if (v === false || v === true) return v;
    const r = vec(v, 2, s, a);
    need(r[0] <= r[1], a, `needs min <= max, is [${r}]`);
    return r;
  };
  const turn = [false, false, false], slide = [false, false, false], k = kinds[0], kat = `${at}/${k}`;
  if (k === 'fixed') need(j.fixed === true, kat, 'must be true');
  else if (k === 'ball') {
    need(j.ball === true || isObj(j.ball), kat, 'must be true or { limits }');
    if (isObj(j.ball)) only(j.ball, ['limits'], kat);
    turn.fill(j.ball.limits === undefined ? true : limit(j.ball.limits, `${kat}/limits`));
  } else if (k) {
    const h = j[k];
    need(isObj(h), kat, 'must be { axis, limits }');
    only(h, ['axis', 'limits'], kat);
    need(AXES.includes(h.axis), `${kat}/axis`, 'must be "x", "y" or "z"');
    (k === 'hinge' ? turn : slide)[AXES.indexOf(h.axis)] = h.limits === undefined ? true : limit(h.limits, `${kat}/limits`);
  } else for (const [key, arr] of [['turn', turn], ['slide', slide]]) {
    if (j[key] === undefined) continue;
    need(Array.isArray(j[key]) && j[key].length === 3, `${at}/${key}`, 'must be [x, y, z], each false (locked), [min, max] or true (free)');
    j[key].forEach((v, a) => { arr[a] = limit(v, `${at}/${key}/${a}`); });
  }
  // A drive per axis that is not locked (turn_x .. slide_z): pulls it towards target (degrees, metres) or moves it
  // at velocity (degrees or metres per second), with KHR's formula.
  const drives = [];
  if (j.drive !== undefined) {
    const dat = `${at}/drive`, names = ['turn', 'slide'].flatMap((k) => AXES.map((a) => `${k}_${a}`));
    need(isObj(j.drive), dat, `must be an object: axis (${names.join(', ')}) -> { stiffness, damping, target, velocity, max_force, mode }`);
    only(j.drive, names, dat);
    for (const [name, d] of Object.entries(j.drive)) {
      if (name.startsWith('//')) continue;
      const nat = `${dat}/${name}`, [kind, ax] = name.split('_'), a = AXES.indexOf(ax);
      need((kind === 'turn' ? turn : slide)[a] !== false, nat, `the joint locks ${kind} about ${ax}: there is nothing to drive`);
      need(isObj(d), nat, 'must be { stiffness, damping, target, velocity, max_force, mode }');
      only(d, ['stiffness', 'damping', 'target', 'velocity', 'max_force', 'mode'], nat);
      const o = { kind, axis: a };
      for (const key of ['stiffness', 'damping', 'max_force']) if (d[key] !== undefined) { o[key] = num(d[key], s, `${nat}/${key}`); need(o[key] >= 0, `${nat}/${key}`, `must be >= 0, is ${o[key]}`); }
      for (const key of ['target', 'velocity']) if (d[key] !== undefined) o[key] = num(d[key], s, `${nat}/${key}`);
      need(d.mode === undefined || ['force', 'acceleration'].includes(d.mode), `${nat}/mode`, 'must be "force" or "acceleration"');
      o.mode = d.mode ?? 'force';
      drives.push(o);
    }
  }
  need(j.collide === undefined || typeof j.collide === 'boolean', `${at}/collide`, 'must be true or false');
  return { turn, slide, drives, collide: j.collide ?? false };
}
function physMaterial(m, i, scope) {
  const x = m?.extensions?.[EXT]?.physics, at = `/materials/${i}/extensions/${EXT}/physics`;
  if (x === undefined || isBaked(m)) return null;
  need(isObj(x), at, 'must be an object');
  only(x, [...Object.keys(PHYS_MATERIAL), 'thickness', 'collider'], at);
  const o = {};
  for (const k of ['density', 'thickness', 'static_friction', 'dynamic_friction', 'restitution']) if (x[k] !== undefined) {
    o[k] = num(x[k], scope, `${at}/${k}`);
    const pos = k === 'density' || k === 'thickness';
    need(pos ? o[k] > 0 : o[k] >= 0, `${at}/${k}`, `must be ${pos ? '> 0' : '>= 0'}, is ${o[k]}`);
  }
  // Draft f42 (D-203): a shape drawn in it has no collider unless its node declares one.
  if (x.collider !== undefined) { need(typeof x.collider === 'boolean', `${at}/collider`, 'must be true or false'); o.collider = x.collider; }
  for (const k of ['friction_combine', 'restitution_combine']) if (x[k] !== undefined) { need(COMBINES.includes(x[k]), `${at}/${k}`, `must be one of ${JSON.stringify(COMBINES)}`); o[k] = x[k]; }
  return o;
}
// The implicit shape a recipe mesh is, or null: box, cylinder (a cone too), sphere, capsule.
function implicitOf(m) {
  if (m.type === 'box') return { type: 'box', size: [...m.size] };
  if (m.type !== 'lathe' || !m.kind) return null;
  const ys = m.profile.map((q) => q[1]), r = Math.max(...m.profile.map((q) => q[0])), h = Math.max(...ys) - Math.min(...ys);
  if (m.kind === 'sphere') return { type: 'sphere', radius: r };
  if (m.kind === 'capsule') return { type: 'capsule', radius: r, height: h };
  return { type: 'cylinder', height: h, radiusBottom: m.profile[0][0], radiusTop: m.profile[1][0] };
}
function physicsOf(p, tree, meshes, doc, scope, rat, restWorld, placedPhys, out, coarse) {
  const at = `${rat}/physics`, root = bodySpec(p, scope, at, ['motion', 'mass', 'filter', 'lod']);
  const mats = (doc.materials ?? []).map((m, i) => physMaterial(m, i, scope));
  root.motion ??= 'static';
  // Draft f42 (D-205): the scene is the root body, whatever its roots; a single root that starts no body carries it.
  const starts = (rec) => !!(rec.phys?.body || rec.phys?.joint || rec.placedBody), one = tree.length === 1 && !starts(tree[0]) ? tree[0] : null;
  const bodies = [{ node: one ? one.i : null, rec: one, parent: null, world: one ? one.world : IDENTITY, motion: root.motion, mass: root.mass, filter: root.filter, colliders: [], at }];
  const bodyAt = new Map(), skinnedAuto = [];
  (function walk(recs, b, density, thickness, up) {
    for (const rec of recs) {
      if (!rec.drawn) continue; // D-268: a hidden part keeps its collider, on the node KHR_node_visibility turns off with it
      const ph = rec.phys ?? {}, pb = rec.placedBody, xat = `/nodes/${rec.i}/extensions/${EXT}`;
      let body = b;
      if (starts(rec)) { // D-204: a placed document's root motion and mass are the default; the node's own body wins
        const motion = ph.body?.motion ?? pb?.motion ?? 'dynamic', from = ph.body?.motion || !pb ? 'body/motion' : 'model';
        need(!(motion === 'static' && b.motion !== 'static'), `${xat}/${from}`, 'a static body cannot sit inside a moving one');
        body = { node: rec.i, rec, parent: b, up, world: rec.world, motion, mass: ph.body?.mass ?? pb?.mass, filter: ph.body?.filter ?? b.filter, joint: ph.joint, colliders: [], at: `${xat}/${ph.joint ? 'joint' : ph.body ? 'body' : 'model'}` };
        bodies.push(body);
      }
      const dens = ph.density ?? density, thick = ph.thickness ?? thickness, c = ph.collider ?? { from: 'auto' };
      // f61: a piece the physics lod leaves out (missing, not built, or hidden there only) has no collider
      const tw = coarse ? coarse.at.get(rec) : rec;
      if (!tw || !tw.drawn || (rec.shown && !tw.shown) || (tw.mesh === undefined) !== (rec.mesh === undefined)) { bodyAt.set(rec, body); walk(rec.kids, body, dens, thick, rec); continue; }
      const ms = (coarse ? coarse.meshes : meshes)[tw.mesh], own = ms?.material === undefined ? (ms?.placed === undefined ? null : placedPhys[ms.placed]) : mats[ms.material];
      bodyAt.set(rec, body);
      const infer = c.from !== 'none' && rec.mesh !== undefined && !(ph.collider === undefined && own?.collider === false);
      if (infer && rec.bound && c.from !== 'shape') { // D-271: a hull per joint, after the walk
        need(c.from !== 'box', `${xat}/collider`, 'a shape bound to a skin takes a hull per joint; declare a box on the joint node');
        skinnedAuto.push({ rec, own, dens, thick, filter: c.filter, trigger: c.trigger ?? false });
      }
      if (c.from === 'shape' || (infer && !rec.bound)) {
        const m = c.shape ?? ms, g = geometry(m);
        if (c.from !== 'shape' && !g.indices.length) { walk(rec.kids, body, dens, thick, rec); continue; } // D-301: an empty shape (D-197) has no collider
        let shape = c.from === 'hull' ? null : implicitOf(m), local = IDENTITY, geo = g;
        if (c.from === 'box') {
          const [lo, hi] = boundsOf(g.positions);
          shape = { type: 'box', size: hi.map((v, a) => v - lo[a]) };
          local = compose(lo.map((v, a) => (v + hi[a]) / 2), [0, 0, 0, 1], [1, 1, 1]);
          geo = geometry({ type: 'box', size: shape.size });
        }
        shape ??= { type: 'hull', geo: hullOf(g) }; // f61: baked as a mesh of its own, the hull's points only
        const { collider: _, ...ownMat } = own ?? {}, mat = { ...PHYS_MATERIAL, ...ownMat, ...(dens !== undefined && { density: dens }), ...(thick !== undefined && { thickness: thick }) };
        const world = mul(rec.world, local);
        body.colliders.push({ node: rec.i, rec, shape, local, world, matrix: mul(invert(body.world), world), material: mat, trigger: c.trigger ?? false, filter: c.filter ?? body.filter, geo });
      }
      walk(rec.kids, body, dens, thick, rec);
    }
  })(tree, bodies[0], undefined, undefined, null);
  for (const a of skinnedAuto) skinColliders(a, out, bodyAt);
  for (const b of bodies) {
    Object.assign(b, massOf(b.colliders.filter((c) => !c.trigger)));
    if (b.motion !== 'static') need(b.volume > 1e-12 || b.mass !== undefined, b.at, 'a moving body whose colliders have no volume needs a mass');
    if (b.mass !== undefined && b.weight) { const k = b.mass / b.weight; b.inertia = b.inertia.map((v) => v * k); }
    b.mass ??= b.weight ?? 0;
    delete b.weight;
  }
  for (const b of bodies) if (b.joint) b.anchor = mul(invert(b.up ? restWorld.get(b.up) : IDENTITY), restWorld.get(b.rec)); // a root's joins the scene (D-205)
  return { bodies: bodies.map((b) => ({ ...b, parent: b.parent ? bodies.indexOf(b.parent) : null })) };
}
// Draft f49 (D-271): a shape bound to a skin gets, on each joint that is some vertex's strongest (largest weight, the
// lower joint on a tie), the convex hull of those vertices at the bind pose, in the joint's frame.
function skinColliders({ rec, own, dens, thick, filter, trigger }, out, bodyAt) {
  const x = out.skinned.find((y) => y.rec === rec), s = rec.bound.skin, js = out.skins[s];
  if (!x) return;
  const g = x.restGeo ?? geometry(out.meshes[x.mesh]), B = x.restGeo ? IDENTITY : x.rest ?? x.matrix, n = g.positions.length / 3;
  const own0 = js.indexOf(rec.bound.rec), groups = new Map();
  for (let v = 0; v < n; v++) {
    const k = x.weights ? x.weights.joints[4 * v] : own0, [px, py, pz] = g.positions.subarray(3 * v, 3 * v + 3); // weights come largest first
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push([0, 1, 2].map((a) => B[a] * px + B[4 + a] * py + B[8 + a] * pz + B[12 + a]));
  }
  const { collider: _, ...ownMat } = own ?? {}, material = { ...PHYS_MATERIAL, ...ownMat, ...(dens !== undefined && { density: dens }), ...(thick !== undefined && { thickness: thick }) };
  for (const [k, pts] of [...groups].sort((a, b) => a[0] - b[0])) {
    const j = js[k], toJoint = invert(out.restJoints?.[s][k] ?? j.world), body = bodyAt.get(j);
    const geo = convexHull(pts.map((p) => [0, 1, 2].map((a) => toJoint[a] * p[0] + toJoint[4 + a] * p[1] + toJoint[8 + a] * p[2] + toJoint[12 + a])));
    if (!geo || !body) continue; // flat: nothing to collide with
    body.colliders.push({ node: j.i, rec: j, shape: { type: 'hull', geo }, local: IDENTITY, world: j.world, matrix: mul(invert(body.world), j.world), material, trigger, filter: filter ?? body.filter, geo });
  }
}

// Draft f49 (D-271): the convex hull of points [[x, y, z], …] as a geometry wound outward, or null when they are flat.
// Quickhull: every point waits on one face it is above; the farthest point of a face goes first, the faces it sees
// (found by walking across edges from that face, so they are one patch) give way to a fan from their horizon.
export function convexHull(all) {
  const pts = [...new Map(all.map((p) => [p.join(), p])).values()]; // a seam's repeated vertices once
  if (pts.length < 4) return null;
  // float32 positions sit up to ~6e-8 of their size off their true place: a tighter tolerance sees that noise as faces
  const [lo, hi] = boundsOf(pts.flat()), eps = 1e-6 * Math.max(1e-6, ...hi.map((v, a) => Math.max(v - lo[a], Math.abs(v), Math.abs(lo[a]))));
  const ax = [0, 1, 2].reduce((m, a) => (hi[a] - lo[a] > hi[m] - lo[m] ? a : m), 0);
  let a = 0, b = 0;
  pts.forEach((p, i) => { if (p[ax] < pts[a][ax]) a = i; if (p[ax] > pts[b][ax]) b = i; });
  const far = (f) => { let k = -1, best = eps; pts.forEach((p, i) => { const d = f(p); if (d > best) { best = d; k = i; } }); return k; };
  const ab = sub(pts[b], pts[a]), c = far((p) => JM.hypot(...cross(sub(p, pts[a]), ab)) / JM.hypot(...ab));
  if (c < 0) return null;
  const nrm = norm(cross(ab, sub(pts[c], pts[a])));
  const d = far((p) => Math.abs(dot(sub(p, pts[a]), nrm)));
  if (d < 0) return null;
  const faces = [], edge = new Map(); // edge "u,v" -> the live face that has it, wound u -> v
  const height = (f, i) => dot(f.n, pts[i]) - f.o;
  const add = (i, j, k) => {
    const n = norm(cross(sub(pts[j], pts[i]), sub(pts[k], pts[i]))), f = { v: [i, j, k], n, o: dot(n, pts[i]), out: [], live: true };
    f.v.forEach((u, e) => edge.set(`${u},${f.v[(e + 1) % 3]}`, f));
    faces.push(f);
    return f;
  };
  const place = (i, fs) => { for (const f of fs) if (height(f, i) > eps) { f.out.push(i); return; } }; // inside all: dropped
  const [p, q] = dot(sub(pts[d], pts[a]), nrm) > 0 ? [c, b] : [b, c]; // d behind the face a, p, q
  const first = [add(a, p, q), add(p, a, d), add(q, p, d), add(a, q, d)];
  const mid = [a, b, c, d].reduce((m, k) => m.map((x, j) => x + pts[k][j] / 4), [0, 0, 0]); // inside every hull from here on
  pts.forEach((_, i) => { if (i !== a && i !== b && i !== c && i !== d) place(i, first); });
  for (let at = 0; at < faces.length; at++) {
    const top = faces[at];
    if (!top.live || !top.out.length) continue;
    const i = top.out.reduce((m, k) => (height(top, k) > height(top, m) ? k : m));
    // the patch it sees; a new face that would turn its front to the middle means a face beside it, all but flat
    // with the point (a sliver's plane is noise), belongs in the patch too
    const seen = new Set([top]), stack = [top];
    let horizon;
    for (;;) {
      while (stack.length) {
        const f = stack.pop();
        f.v.forEach((u, e) => { const g = edge.get(`${f.v[(e + 1) % 3]},${u}`); if (!seen.has(g) && height(g, i) > eps) { seen.add(g); stack.push(g); } });
      }
      horizon = [...seen].flatMap((f) => f.v.map((u, e) => [u, f.v[(e + 1) % 3]])).filter(([u, v]) => !seen.has(edge.get(`${v},${u}`)));
      const inward = horizon.filter(([u, v]) => dot(cross(sub(pts[v], pts[u]), sub(pts[i], pts[u])), sub(mid, pts[u])) >= 0);
      if (!inward.length) break;
      for (const [u, v] of inward) { const g = edge.get(`${v},${u}`); seen.add(g); stack.push(g); }
    }
    for (const f of seen) { f.live = false; f.v.forEach((u, e) => { const k = `${u},${f.v[(e + 1) % 3]}`; if (edge.get(k) === f) edge.delete(k); }); }
    const fan = horizon.map(([u, v]) => add(u, v, i));
    for (const f of seen) for (const k of f.out) if (k !== i) place(k, fan);
  }
  const at = new Map(), positions = [], indices = [];
  for (const f of faces) if (f.live) for (const i of f.v) { if (!at.has(i)) { at.set(i, at.size); positions.push(...pts[i]); } indices.push(at.get(i)); }
  return { positions: Float32Array.from(positions), normals: new Float32Array(3 * at.size), uvs: new Float32Array(2 * at.size), indices: Uint32Array.from(indices) };
}
const boundsOf = (P) => [[0, 1, 2].map((a) => Math.min(...P.filter((_, i) => i % 3 === a))), [0, 1, 2].map((a) => Math.max(...P.filter((_, i) => i % 3 === a)))];
// Mass properties of colliders (each { geo, matrix, material.density }) in the body's frame, by Eberly's polyhedral
// integrals over each closed triangle mesh: a closed mesh's own (its material, a cup's walls), an open one's convex
// hull's (D-276; an open mesh's own integrals would depend on its frame). Returns { volume, weight,
// com, inertia (principal moments), orientation (their frame, a quaternion) }.
// A geometry's integrals in its own frame, once per geometry (the station scene repeats one mesh in thousands of
// colliders): [volume, ∫x, ∫y, ∫z, ∫x², ∫y², ∫z², ∫xy, ∫yz, ∫zx], signed as its triangles wind.
const INTEGRALS = new WeakMap();
function integralsOf(g) {
  let q = INTEGRALS.get(g);
  if (q) return q;
  const mult = [1 / 6, 1 / 24, 1 / 24, 1 / 24, 1 / 60, 1 / 60, 1 / 60, 1 / 120, 1 / 120, 1 / 120], { positions: P, indices: T } = g;
  const sub = (w0, w1, w2) => {
    const t0 = w0 + w1, f1 = t0 + w2, t1 = w0 * w0, t2 = t1 + w1 * t0, f2 = t2 + w2 * f1, f3 = w0 * t1 + w1 * t2 + w2 * f2;
    return [f1, f2, f3, f2 + w0 * (f1 + w0), f2 + w1 * (f1 + w1), f2 + w2 * (f1 + w2)];
  };
  q = new Array(10).fill(0);
  for (let t = 0; t < T.length; t += 3) {
    const i0 = 3 * T[t], i1 = 3 * T[t + 1], i2 = 3 * T[t + 2];
    const x0 = P[i0], y0 = P[i0 + 1], z0 = P[i0 + 2], x1 = P[i1], y1 = P[i1 + 1], z1 = P[i1 + 2], x2 = P[i2], y2 = P[i2 + 1], z2 = P[i2 + 2];
    const a1 = x1 - x0, b1 = y1 - y0, c1 = z1 - z0, a2 = x2 - x0, b2 = y2 - y0, c2 = z2 - z0;
    const d0 = b1 * c2 - b2 * c1, d1 = a2 * c1 - a1 * c2, d2 = a1 * b2 - a2 * b1;
    const [f1x, f2x, f3x, g0x, g1x, g2x] = sub(x0, x1, x2), [, f2y, f3y, g0y, g1y, g2y] = sub(y0, y1, y2), [, f2z, f3z, g0z, g1z, g2z] = sub(z0, z1, z2);
    q[0] += d0 * f1x; q[1] += d0 * f2x; q[2] += d1 * f2y; q[3] += d2 * f2z; q[4] += d0 * f3x; q[5] += d1 * f3y; q[6] += d2 * f3z;
    q[7] += d0 * (y0 * g0x + y1 * g1x + y2 * g2x); q[8] += d1 * (z0 * g0y + z1 * g1y + z2 * g2y); q[9] += d2 * (x0 * g0z + x1 * g1z + x2 * g2z);
  }
  q = q.map((v, k) => v * mult[k]);
  INTEGRALS.set(g, q);
  return q;
}
// f61: a geometry's convex hull, once per geometry; a flat one stays itself
const HULL = new WeakMap();
function hullOf(g) {
  if (!HULL.has(g)) HULL.set(g, convexHull(Array.from({ length: g.positions.length / 3 }, (_, i) => [0, 1, 2].map((a) => g.positions[3 * i + a]))) ?? g);
  return HULL.get(g);
}
// Draft f50 (D-276): the solid a collider's mass is taken from: its geometry when closed (every edge, welded by
// position, met once each way), else that geometry's convex hull.
const SOLID = new WeakMap(), CLOSED = new WeakMap();
function solidOf(g) {
  if (!SOLID.has(g)) SOLID.set(g, isClosed(g) ? g : hullOf(g));
  return SOLID.get(g);
}
function isClosed(g) {
  if (CLOSED.has(g)) return CLOSED.get(g);
  const id = new Map(), key = (i) => { const k = [0, 1, 2].map((a) => g.positions[3 * i + a].toFixed(6)).join(); if (!id.has(k)) id.set(k, id.size); return id.get(k); };
  const edges = new Map(), I = g.indices;
  for (let t = 0; t < I.length; t += 3) for (let e = 0; e < 3; e++) {
    const u = key(I[t + e]), v = key(I[t + (e + 1) % 3]);
    if (u !== v) edges.set(`${u},${v}`, (edges.get(`${u},${v}`) ?? 0) + 1);
  }
  const closed = [...edges].every(([k, n]) => { const [u, v] = k.split(','); return edges.get(`${v},${u}`) === n; });
  CLOSED.set(g, closed);
  return closed;
}
function massOf(colliders) {
  const I = new Array(10).fill(0);
  let volume = 0;
  for (const c of colliders) {
    // The local integrals moved by M (x' = A x + t): V' = |det A| V, m' = |det A| (A m + t V),
    // S' = |det A| (A S Aᵀ + (A m) tᵀ + t (A m)ᵀ + V t tᵀ); |det|, as a mirror turns the mesh inside out.
    const M = c.matrix, q = integralsOf(solidOf(c.geo)), A = [[M[0], M[4], M[8]], [M[1], M[5], M[9]], [M[2], M[6], M[10]]], t = [M[12], M[13], M[14]];
    const k = Math.abs(M[0] * (M[5] * M[10] - M[9] * M[6]) - M[4] * (M[1] * M[10] - M[9] * M[2]) + M[8] * (M[1] * M[6] - M[5] * M[2]));
    const V = q[0], m = [q[1], q[2], q[3]], S = [[q[4], q[7], q[9]], [q[7], q[5], q[8]], [q[9], q[8], q[6]]];
    const Am = A.map((r) => r[0] * m[0] + r[1] * m[1] + r[2] * m[2]), AS = A.map((r) => [0, 1, 2].map((j) => r[0] * S[0][j] + r[1] * S[1][j] + r[2] * S[2][j]));
    const s = (a, b) => AS[a][0] * A[b][0] + AS[a][1] * A[b][1] + AS[a][2] * A[b][2] + Am[a] * t[b] + t[a] * Am[b] + V * t[a] * t[b];
    const w = [V, Am[0] + t[0] * V, Am[1] + t[1] * V, Am[2] + t[2] * V, s(0, 0), s(1, 1), s(2, 2), s(0, 1), s(1, 2), s(2, 0)];
    // Draft f42 (D-223): a shell's volume is at most its surface area × thickness. shortcut: the solid's integrals
    // scaled down, so a shell's inertia comes out low; upgrade when a hollow body moves wrongly.
    const cap = c.material.thickness === undefined ? Infinity : areaOf(c.geo, A) * c.material.thickness, f = Math.min(1, cap / Math.abs(k * V || 1));
    volume += k * V * f;
    w.forEach((v, j) => { I[j] += k * v * c.material.density * f; });
  }
  const m = I[0];
  if (!(m > 1e-12)) return { volume, weight: undefined, com: [0, 0, 0], inertia: [0, 0, 0], orientation: [0, 0, 0, 1] };
  const [cx, cy, cz] = [I[1] / m, I[2] / m, I[3] / m];
  const xx = I[5] + I[6] - m * (cy * cy + cz * cz), yy = I[4] + I[6] - m * (cz * cz + cx * cx), zz = I[4] + I[5] - m * (cx * cx + cy * cy);
  const xy = -(I[7] - m * cx * cy), yz = -(I[8] - m * cy * cz), xz = -(I[9] - m * cz * cx);
  const { values, vectors } = eigen3([[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]]);
  return { volume, weight: m, com: [cx, cy, cz], inertia: values, orientation: frameQuat(...vectors) };
}
// The surface area of a geometry moved by the 3×3 matrix A (rows).
function areaOf({ positions: P, indices: T }, A) {
  const at = (i) => A.map((r) => r[0] * P[3 * i] + r[1] * P[3 * i + 1] + r[2] * P[3 * i + 2]);
  let area = 0;
  for (let t = 0; t < T.length; t += 3) {
    const [a, b, c] = [T[t], T[t + 1], T[t + 2]].map(at), u = b.map((v, k) => v - a[k]), v = c.map((x, k) => x - a[k]);
    area += JM.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
  }
  return area;
}
// Eigenvalues and right-handed unit eigenvectors (as columns) of a symmetric 3×3 matrix, by Jacobi rotations.
function eigen3(A) {
  const a = A.map((r) => [...r]), v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 32; sweep++) {
    if (Math.abs(a[0][1]) + Math.abs(a[0][2]) + Math.abs(a[1][2]) <= 1e-15 * (Math.abs(a[0][0]) + Math.abs(a[1][1]) + Math.abs(a[2][2]))) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      if (a[p][q] === 0) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]), t = (th < 0 ? -1 : 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) { const kp = a[k][p], kq = a[k][q]; a[k][p] = c * kp - s * kq; a[k][q] = s * kp + c * kq; }
      for (let k = 0; k < 3; k++) { const pk = a[p][k], qk = a[q][k]; a[p][k] = c * pk - s * qk; a[q][k] = s * pk + c * qk; }
      for (let k = 0; k < 3; k++) { const kp = v[k][p], kq = v[k][q]; v[k][p] = c * kp - s * kq; v[k][q] = s * kp + c * kq; }
    }
  }
  const cols = [0, 1, 2].map((j) => [v[0][j], v[1][j], v[2][j]]), [x, y] = cols;
  cols[2] = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]]; // right-handed
  return { values: [a[0][0], a[1][1], a[2][2]], vectors: cols };
}

// Euler angles in degrees about glTF's (Y-up) axes: x, then y, then z, each about the fixed axes (matrix Rz·Ry·Rx), as a
// glTF quaternion. Not Blender's frame, which is Z-up (D-69).
export function eulerQuat(deg) {
  const [cx, cy, cz] = deg.map((d) => JM.cos((d * Math.PI) / 360)), [sx, sy, sz] = deg.map((d) => JM.sin((d * Math.PI) / 360));
  return [sx * cy * cz - cx * sy * sz, cx * sy * cz + sx * cy * sz, cx * cy * sz - sx * sy * cz, cx * cy * cz + sx * sy * sz];
}

function mesh(m, scope, at, materialNames = [], end, recipe = []) { // end: a loft's `to`, worked out by read (D-220); recipe: the recipe meshes, for a combine's references (f63)
  need(isObj(m), at, 'must be an object');
  only(m, ['box', 'loft', 'extrude', 'lathe', 'text', ...ROUND, 'combine', 'material', 'uv', 'name', 'faces', 'solid', 'bevel'], at);
  need(m.name === undefined || typeof m.name === 'string', `${at}/name`, 'must be a string'); // draft f42 (D-215): what other items call it
  need(Object.keys(m).filter((k) => !k.startsWith('//') && !['material', 'uv', 'name', 'faces', 'solid', 'bevel'].includes(k)).length === 1, at, `must have one shape: box, loft, extrude, lathe, text, ${ROUND.join(', ')}, combine`);
  if (m.faces !== undefined || m.solid !== undefined || m.bevel !== undefined || isObj(m.material)) return faceMaterials(m, scope, at, materialNames, end, recipe);
  if (m.uv !== undefined) { // draft f11 (D-80): texture coordinates as fractions of the shape, or in meters
    need(UV.includes(m.uv), `${at}/uv`, `must be one of ${UV.map((u) => `"${u}"`).join(', ')}`);
    return { ...mesh({ ...m, uv: undefined }, scope, at, materialNames, end, recipe), uv: m.uv };
  }
  if (m.material !== undefined) { // sketch (draft f6): glTF's primitive.material
    const { parts: _, ...shape } = mesh({ ...m, material: undefined }, scope, at, materialNames, end, recipe); // a combine's operand materials give way (f63)
    return { ...shape, material: materialOf(m.material, materialNames, scope, `${at}/material`) };
  }
  if (m.combine !== undefined) { const c = combineShape(m.combine, scope, `${at}/combine`, materialNames, recipe); checkGeometry(c); return c; } // built at read, so an error shows there (as solid)
  if (m.loft !== undefined) return loft(m.loft, scope, `${at}/loft`, end);
  if (m.extrude !== undefined) return extrude(m.extrude, scope, `${at}/extrude`);
  if (m.lathe !== undefined) return lathe(m.lathe, scope, `${at}/lathe`);
  if (m.text !== undefined) return text(m.text, scope, `${at}/text`);
  const k = ROUND.find((r) => m[r] !== undefined);
  if (k) return round(k, m[k], scope, `${at}/${k}`);
  const b = m.box;
  at += '/box';
  need(isObj(b), at, 'must be an object');
  only(b, ['size', 'radius'], at);
  const size = vec(b.size, 3, scope, `${at}/size`);
  size.forEach((s, i) => need(s > 0, `${at}/size/${i}`, `must be > 0, is ${s}`));
  // Draft f19 (D-98): every edge and corner rounded, clamped to half the smallest side.
  const radius = b.radius === undefined ? 0 : num(b.radius, scope, `${at}/radius`);
  need(radius >= 0, `${at}/radius`, `must be >= 0, is ${radius}`);
  return { type: 'box', size, ...(radius > 0 && { radius: Math.min(radius, ...size.map((s) => s / 2)) }) }; // centred on the origin
}
// Draft f62: a shape's named faces (D-369, D-373), materials per face (D-374, D-375) and `solid` (D-371). The record
// keeps `material` for the faces no key reaches ("*") and gets `parts`: [{ faces, material }], ordered by their lowest
// face; `solid` holds its key's path, for the error when the built shape is not closed. Keys are taken in code-unit
// order (D-349: JavaScript lists integer-like keys first, other readers in document order).
const keysOf = (o) => Object.keys(o).filter((k) => !k.startsWith('//')).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
function faceMaterials(m, scope, at, materialNames, end, recipe) {
  const { faces, solid, material, bevel, ...rest } = m;
  const shape = mesh({ ...rest, ...(material !== undefined && !isObj(material) && { material }) }, scope, at, materialNames, end, recipe);
  need(solid === undefined || typeof solid === 'boolean', `${at}/solid`, 'must be true or false');
  const names = faceNamesOf(bevel === undefined ? shape : { ...shape, edgeBevel: true }), gen = new Set(names), count = names.length;
  const list = `faces 0..${count - 1}, named ${[...gen].join(', ')}`;
  const own = new Map(); // author name -> its faces
  if (faces !== undefined) {
    need(isObj(faces), `${at}/faces`, 'must be an object: name -> list of face names or indices');
    for (const k of keysOf(faces)) {
      const v = faces[k], kat = `${at}/faces/${k}`;
      need(k !== '*' && !gen.has(k) && !/^\d+$/.test(k), kat, `must not be "*", a number or a face name of the shape (${[...gen].join(', ')})`);
      need(Array.isArray(v) && v.length > 0, kat, 'must be a non-empty list of face names or indices');
      const set = new Set();
      v.forEach((x, i) => {
        if (typeof x === 'string') { need(gen.has(x), `${kat}/${i}`, `must be a face of the shape: ${list}`); names.forEach((n, f) => { if (n === x) set.add(f); }); }
        else { need(Number.isInteger(x) && x >= 0 && x < count, `${kat}/${i}`, `must be a face of the shape: ${list}`); set.add(x); }
      });
      own.set(k, set);
    }
  }
  const out = { ...shape, ...(solid && { solid: `${at}/solid` }), ...(bevel !== undefined && { edgeBevel: bevelOf(bevel, scope, `${at}/bevel`, names, own, list) }) };
  if (solid || bevel !== undefined) checkGeometry(out); // not closed, too wide: an error at read, not first at the bake
  if (!isObj(material)) return out;
  delete out.material; delete out.parts; // a combine's operand materials give way (f63)
  const by = new Map(), parts = []; // face -> the key that reached it first (D-375)
  for (const k of keysOf(material)) {
    const kat = `${at}/material/${k}`, j = materialOf(material[k], materialNames, scope, kat);
    if (k === '*') { out.material = j; continue; }
    const set = own.get(k) ?? (gen.has(k) ? new Set(names.flatMap((n, f) => (n === k ? [f] : []))) : /^\d+$/.test(k) && +k < count ? new Set([+k]) : null);
    need(set, kat, `must be "*", a name from the mesh's faces, or a face of the shape: ${list}`);
    for (const f of set) { need(!by.has(f), kat, `reaches face ${f}, which "${by.get(f)}" reaches already`); by.set(f, k); }
    parts.push({ faces: [...set].sort((a, b) => a - b), material: j });
  }
  return parts.length ? { ...out, parts: parts.sort((a, b) => a.faces[0] - b.faces[0]) } : out;
}
// Draft f65 (D-392..D-394): "bevel": { "edges": ["a/b", …], "width", "segments", "profile" }; an edge "a/b" is every
// edge between a face reached by a and one reached by b (a face name, a name from `faces`, an index or "*"; "a" alone
// is "a/*"). Faces as numbers: [[A faces], [B faces]] per entry.
function bevelOf(b, scope, at, names, own, faceList) {
  need(isObj(b), at, 'must be an object: { "edges", "width", "segments", "profile" }');
  only(b, ['edges', 'width', 'segments', 'profile'], at);
  need(Array.isArray(b.edges) && b.edges.length > 0, `${at}/edges`, 'must be a non-empty list of edges: "face/face"');
  const side = (s, eat) => {
    if (s === '*') return names.map((_, f) => f);
    if (own.has(s)) return [...own.get(s)];
    if (names.includes(s)) return names.flatMap((n, f) => (n === s ? [f] : []));
    need(/^\d+$/.test(s) && +s < names.length, eat, `"${s}" must be "*", a name from the mesh's faces, or a face of the shape: ${faceList}`);
    return [+s];
  };
  const edges = b.edges.map((e, k) => {
    const eat = `${at}/edges/${k}`, s = typeof e === 'string' ? e.split('/') : [];
    need(s.length === 1 || s.length === 2, eat, 'must be "face/face" or "face"');
    return [side(s[0], eat), side(s[1] ?? '*', eat)];
  });
  const width = num(b.width, scope, `${at}/width`), segments = b.segments === undefined ? 1 : num(b.segments, scope, `${at}/segments`);
  const profile = b.profile === undefined ? 0.5 : num(b.profile, scope, `${at}/profile`);
  need(width > 0, `${at}/width`, 'must be more than 0');
  need(Number.isInteger(segments) && segments >= 1 && segments <= 64, `${at}/segments`, 'must be a whole number from 1 to 64');
  need(profile > 0 && profile <= 1, `${at}/profile`, 'must be more than 0 and at most 1 (0.5 round, 0.25 straight, 1 square)');
  return { edges, width, segments, profile, at };
}
// The triangles of shape m (its geometry g, or one with g's indices) by material, the faces no part takes first:
// [{ m: the record holding the material (m or a part), indices }], groups with no triangles left out (D-370).
export function materialGroups(m, g) {
  if (!m.parts) return [{ m, indices: g.indices }];
  const faces = geometry(m).faces, part = new Map(), lists = [[], ...m.parts.map(() => [])];
  m.parts.forEach((p, k) => { for (const f of p.faces) part.set(f, k + 1); });
  const same = [m, ...m.parts].map((x) => JSON.stringify([x.material, x.placed, x.stub])), first = same.map((s) => same.indexOf(s)); // one group per material
  for (let t = 0; t < g.indices.length; t += 3) lists[first[part.get(faces[t / 3]) ?? 0]].push(g.indices[t], g.indices[t + 1], g.indices[t + 2]);
  return lists.map((ix, k) => ({ m: k ? m.parts[k - 1] : m, indices: Uint32Array.from(ix) })).filter((x) => x.indices.length);
}
// A material of this document by index or name (draft f42, D-201); a mesh's `material` may be an expression giving either (D-211).
function materialOf(v, names, scope, at, expr = true) {
  if (typeof v === 'string' && expr) v = value(v, scope, at);
  if (typeof v === 'string') {
    const k = names.indexOf(v);
    need(k >= 0 && names.indexOf(v, k + 1) < 0, at, `must name one material: ${k < 0 ? 'no' : 'more than one'} material "${v}"`);
    return k;
  }
  need(Number.isInteger(v) && v >= 0 && v < names.length, at, `must be a material index 0..${names.length - 1}${expr ? ', or an expression giving an index or name' : ' or a name'}, is ${JSON.stringify(v)}`);
  return v;
}

// --- Bake (D-11, D-14..D-17, D-23) ---

const OWNED = ['meshes', 'accessors', 'bufferViews', 'buffers', 'nodes', 'materials', 'skins', 'images', 'samplers', 'textures', 'animations'];
const KHR_TT = 'KHR_texture_transform';
const KHR_VARIANTS = 'KHR_materials_variants';
const KHR_AP = 'KHR_animation_pointer';
// Draft f31 (D-155): what a clip may change in a baked glTF, key -> value with glTF's defaults. Keys: "translation 3"
// (node 3), "pointer /materials/0/..." (a KHR_animation_pointer target), "?<what>" (a change no channel is written for).
function animatable(g, at) {
  const m = new Map(), lights = g.extensions?.KHR_lights_punctual?.lights ?? [];
  m.set('?the number of nodes, materials or lights', [g.nodes?.length, g.materials?.length, lights.length]);
  (g.nodes ?? []).forEach((n, i) => {
    m.set(`translation ${i}`, n.translation ?? [0, 0, 0]); m.set(`rotation ${i}`, n.rotation ?? [0, 0, 0, 1]); m.set(`scale ${i}`, n.scale ?? [1, 1, 1]);
    m.set(`pointer /nodes/${i}/extensions/${KHR_NV}/visible`, n.extensions?.[KHR_NV]?.visible ?? true);
    m.set(`?a node's mesh or children (node ${i})`, [n.mesh, n.children, n.skin]);
  });
  // D-245: every number or number list of a material, light or camera is a pointer target; anything else a change
  // no channel is written for. A twin always writes its property (D-244), so a clip finds it in every key.
  const leaves = (o, at, what) => {
    const other = [];
    (function walk(v, ptr) {
      for (const [k, x] of Object.entries(v)) {
        const q = `${ptr}/${k}`;
        if (k === EXT) continue;
        if (typeof x === 'number' && k !== 'index' && k !== 'texCoord') m.set(`pointer ${at}${q}`, x);
        else if (Array.isArray(x) && x.length && x.every((y) => typeof y === 'number')) m.set(`pointer ${at}${q}`, x);
        else if (isObj(x)) walk(x, q);
        else other.push([q, x]);
      }
    })(o, '');
    m.set(`?${what}'s ${other.map(([q]) => q).join(', ') || 'keys'}`, JSON.stringify(other));
  };
  (g.materials ?? []).forEach((mt, i) => leaves(mt, `/materials/${i}`, `material ${i}`));
  lights.forEach((l, i) => leaves(l, `/extensions/KHR_lights_punctual/lights/${i}`, `light ${i}`));
  (g.cameras ?? []).forEach((c, i) => leaves(c, `/cameras/${i}`, `camera ${i}`));
  (g.extensions?.[OMI_SKY]?.skies ?? []).forEach((k, i) => leaves(k, `/extensions/${OMI_SKY}/skies/${i}`, `sky ${i}`)); // draft f59
  return m;
}

// A clip's animatable states, one per key, from as few bakes as reproduce them. Equal key values bake once. A clip
// driving one number parameter bakes at its smallest and largest value and at probes between; a span whose 7 probes
// lie on the line between its ends (glTF's slerp for rotations, other values unchanged) is interpolated, else split
// in two. Moves that follow the parameter linearly (a slide, a scale, a turn about one axis) take a few bakes, not one
// per key; anything else is baked at every key, as before.
// shortcut: a bool or a count that changes and changes back between two probes of a passing span is missed; probe
// more densely if a model ever blinks within 1/8 of a clip's range.
const CHANGES = Symbol('changes');
// D-356: why the state at both parameters moved (ab) is not the two moves added over the baked state (v0), else ''.
// Moved by one alone, it must be that one's; moved by both, numbers add and a rotation composes (a · v0⁻¹ · b).
function notAdditive(key, v0, a, b, ab) {
  if (a === undefined || b === undefined || ab === undefined) return 'is not there in every state';
  const close = (x, y) => (typeof x === 'number' ? Math.abs(x - y) <= 1e-4 * Math.max(1, Math.abs(x)) : JSON.stringify(x) === JSON.stringify(y) || (Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((c, i) => close(c, y[i]))));
  if (close(a, v0)) return close(ab, b) ? '' : 'is not what moving the other alone gives';
  if (close(b, v0)) return close(ab, a) ? '' : 'is not what moving the one alone gives';
  if (typeof v0 !== 'number' && !(Array.isArray(v0) && v0.every((c) => typeof c === 'number'))) return 'is changed by both';
  if (key.startsWith('rotation ')) {
    const q = (p, r) => [p[3] * r[0] + p[0] * r[3] + p[1] * r[2] - p[2] * r[1], p[3] * r[1] - p[0] * r[2] + p[1] * r[3] + p[2] * r[0], p[3] * r[2] + p[0] * r[1] - p[1] * r[0] + p[2] * r[3], p[3] * r[3] - p[0] * r[0] - p[1] * r[1] - p[2] * r[2]];
    const want = q(q(a, [-v0[0], -v0[1], -v0[2], v0[3]]), b);
    return close(ab, want) || close(ab, want.map((c) => -c)) ? '' : 'turns otherwise than the two turns composed';
  }
  const want = typeof v0 === 'number' ? a + b - v0 : v0.map((c, i) => a[i] + b[i] - c);
  return close(ab, want) ? '' : 'is not the sum of the two moves';
}
function clipStates(keys, at) {
  const memo = new Map(), get = (k) => { const id = JSON.stringify(k); if (!memo.has(id)) memo.set(id, at(k)); return memo.get(id); };
  const names = Object.keys(keys[0]), p = names[0];
  if (names.length !== 1 || typeof keys[0][p] !== 'number') return keys.map(get);
  const vs = [...new Set(keys.map((k) => k[p]))].sort((a, b) => a - b), states = new Array(vs.length);
  const S = (i) => (states[i] ??= get({ [p]: vs[i] }));
  const near = (x, y) => Math.abs(x - y) <= 1e-6 * Math.max(1, Math.abs(x), Math.abs(y));
  const nums = (v) => typeof v === 'number' || (Array.isArray(v) && v.length > 0 && v.every((c) => typeof c === 'number'));
  const mix = (key, a, b, f) => {
    if (a === b || JSON.stringify(a) === JSON.stringify(b)) return a; // held
    if (!nums(a) || key.startsWith('?')) return CHANGES; // a step or a count changes in the span: no probe fits it
    if (typeof a === 'number') return a + (b - a) * f;
    if (!key.startsWith('rotation ')) return a.map((c, k) => c + (b[k] - c) * f);
    let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3], s = 1;
    if (d < 0) { d = -d; s = -1; } // the short way, as glTF plays it
    if (d > 0.9999995) return a.map((c, k) => c + (s * b[k] - c) * f);
    const w = JM.acos(Math.min(1, d)), s0 = JM.sin((1 - f) * w) / JM.sin(w), s1 = (s * JM.sin(f * w)) / JM.sin(w);
    return a.map((c, k) => c * s0 + b[k] * s1);
  };
  const same = (key, x, y) => {
    if (x === CHANGES) return false;
    if (!nums(x) || key.startsWith('?')) return JSON.stringify(x) === JSON.stringify(y);
    if (typeof x === 'number') return typeof y === 'number' && near(x, y);
    if (!Array.isArray(y) || y.length !== x.length) return false;
    if (key.startsWith('rotation ') && x[0] * y[0] + x[1] * y[1] + x[2] * y[2] + x[3] * y[3] < 0) y = y.map((c) => -c); // q and -q: one rotation
    return x.every((c, k) => near(c, y[k]));
  };
  const between = (a, b, i) => {
    const A = S(a), B = S(b), f = (vs[i] - vs[a]) / (vs[b] - vs[a]), m = new Map();
    for (const [key, va] of A) m.set(key, mix(key, va, B.get(key), f));
    return m;
  };
  const fits = (a, b, i) => { const m = between(a, b, i), I = S(i); return [...m].every(([key, v]) => I.has(key) && same(key, v, I.get(key))); };
  const span = (a, b) => {
    if (b - a < 2) return;
    const probes = [...new Set([1, 2, 3, 4, 5, 6, 7].map((q) => a + Math.round(((b - a) * q) / 8)))].filter((i) => i > a && i < b);
    if (S(a).size === S(b).size && probes.every((i) => fits(a, b, i))) {
      for (let i = a + 1; i < b; i++) states[i] ??= between(a, b, i);
      return;
    }
    const mid = (a + b) >> 1;
    span(a, mid); span(mid, b);
  };
  S(0); S(vs.length - 1); span(0, vs.length - 1);
  return keys.map((k) => states[vs.indexOf(k[p])]);
}
const VRMC = 'VRMC_vrm';
// VRM 1.0 humanoid bones (draft f30, D-149); the first 15 are required.
export const VRM_REQUIRED = ['hips', 'spine', 'head', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot',
  'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperArm', 'rightLowerArm', 'rightHand'];
export const VRM_BONES = [...VRM_REQUIRED, 'chest', 'upperChest', 'neck', 'leftEye', 'rightEye', 'jaw', 'leftToes', 'rightToes', 'leftShoulder', 'rightShoulder',
  ...['left', 'right'].flatMap((s) => [`${s}ThumbMetacarpal`, `${s}ThumbProximal`, `${s}ThumbDistal`,
    ...['Index', 'Middle', 'Ring', 'Little'].flatMap((f) => [`${s}${f}Proximal`, `${s}${f}Intermediate`, `${s}${f}Distal`])])];
// VRM 1.0 preset expressions (draft f55); any other expression name is a custom one.
const VRM_PRESETS = ['happy', 'angry', 'sad', 'relaxed', 'surprised', 'aa', 'ih', 'ou', 'ee', 'oh', 'blink', 'blinkLeft', 'blinkRight',
  'lookUp', 'lookDown', 'lookLeft', 'lookRight', 'neutral'];
const KHR_LIGHTS = 'KHR_lights_punctual', XMP = 'KHR_xmp_json_ld', OMI_SKY = 'OMI_environment_sky', ANISO = 'KHR_materials_anisotropy';
const KHR_INTERACT = 'KHR_interactivity', KHR_SELECT = 'KHR_node_selectability'; // draft f57
const JIG_PLACEMENT = 'JIG_placement', OMI_SEAT = 'OMI_seat', JIG_CLIP = 'JIG_clip'; // JIG_CLIP: a live clip (D-263)
// Draft f37: physics written both as Khronos' drafts and as OMI's, from the same bodies.
const KHR_RB = 'KHR_physics_rigid_bodies', KHR_IS = 'KHR_implicit_shapes', OMI_BODY = 'OMI_physics_body', OMI_SHAPE = 'OMI_physics_shape', OMI_JOINT = 'OMI_physics_joint';
const PHYS_EXTS = [KHR_RB, KHR_IS, OMI_BODY, OMI_SHAPE, OMI_JOINT];
// A rigid matrix's translation and unit quaternion, rounded so a rebake writes the same bytes.
// Draft f42 (D-200, D-219): a node's translation, rotation and scale from its local matrix, as the bake writes them.
// A level node under a parent scaled unevenly and turned would need a shear: an error (D-279).
// Draft f45 (D-233..D-241): each copy with `drop` moves along its direction (its parent's frame, D-234) until its shown
// shapes touch the shown shapes of every copy of `of` and their subtrees (D-241), forward only (D-239); a miss or an
// overlap leaves it where its own keys put it and is reported (D-235). `align` turns its +y onto the contact's normal
// at its own place, then drops again (D-238). Drops go in order: after those that move their target or a parent (D-237).
// Contact is each shape's vertices cast at the other's triangles, and each pair of edges cast along the direction (D-267).
// D-281: a projection or a loft ending on a node is built for the drop from the tree as it stands (`built`), after
// the drops that move what it depends on (`dependsOn`).
function dropAll(drops, tree, meshes, instances, path, keep, built = () => null, dependsOn = () => []) {
  const misses = [];
  if (!drops.length) return misses;
  const geo = new Map(), under = (r, set = new Set()) => { set.add(r); r.kids.forEach((k) => under(k, set)); return set; };
  for (const d of drops) {
    d.target = new Set();
    (function f(recs) { for (const r of recs) { if (r.i === d.of && !r.foreign) under(r, d.target); else f(r.kids); } })(tree);
    need(!d.target.has(d.rec), `${d.at}/of`, 'is this node or a node above it, which dropping it would move');
    d.up = path(tree, d.rec);
  }
  const order = [], state = new Map();
  const visit = (d) => {
    if (state.get(d) === 2) return;
    need(state.get(d) !== 1, d.at, 'drops in a loop: each moves what another drops onto');
    state.set(d, 1);
    const deps = [...d.target].flatMap((r) => (r.mesh === undefined ? [] : dependsOn(r)));
    for (const e of drops) if (e !== d && (d.target.has(e.rec) || d.up.includes(e.rec) || deps.some((x) => under(e.rec).has(x)))) visit(e);
    state.set(d, 2); order.push(d);
  };
  drops.forEach(visit);
  const soup = (recs) => { // the shown shapes of recs as one triangle list in model space; open: per triangle, its shape is open (D-282)
    const P = [], T = [], open = [];
    for (const r of recs) {
      const m = meshes[r.mesh];
      if (!r.shown || !m) continue;
      let g;
      if (m.project || m.to !== undefined) { const b = built(r); if (!b) continue; g = geometry(b); }
      else { if (!geo.has(r.mesh)) geo.set(r.mesh, geometry(m)); g = geo.get(r.mesh); }
      const { positions: q, indices: ix } = g, M = r.world, b = P.length / 3, o = !isClosed(g);
      for (let k = 0; k < q.length; k += 3) for (let a = 0; a < 3; a++) P.push(M[a] * q[k] + M[4 + a] * q[k + 1] + M[8 + a] * q[k + 2] + M[12 + a]);
      for (const t of ix) T.push(b + t);
      for (let k = 0; k < ix.length; k += 3) open.push(o);
    }
    return { positions: P, indices: T, open };
  };
  // the least distance along unit d at which own touches tgt, with the contact's normal facing back along d;
  // null when no ray meets, 'overlap' when an edge of either passes through a triangle of the other, or a vertex of
  // either lies inside the other (the first triangle its ray meets faces away from it: shapes wind outward). An open
  // shape has no inside: its back is a surface like its front (D-282).
  const contact = (own, tgt, d) => {
    if (!own.indices.length || !tgt.indices.length) return null;
    const A = { ...hitPrep(own), open: own.open }, B = { ...hitPrep(tgt), open: tgt.open };
    for (const [{ positions: q, indices: ix }, g] of [[own, B], [tgt, A]]) {
      for (let k = 0; k < ix.length; k++) {
        const a = 3 * ix[k], b = 3 * ix[k % 3 === 2 ? k - 2 : k + 1], e = [q[b] - q[a], q[b + 1] - q[a + 1], q[b + 2] - q[a + 2]], l = JM.hypot(...e);
        const h = l > 1e-9 && rayScan(g, [q[a], q[a + 1], q[a + 2]], e);
        if (h && h.t < l - 1e-9) return 'overlap';
      }
    }
    let best = null;
    for (const [pts, g, dir] of [[own.positions, B, d], [tgt.positions, A, scale(d, -1)]]) {
      for (let k = 0; k < pts.length; k += 3) {
        const o = [pts[k], pts[k + 1], pts[k + 2]];
        const h = rayScan(g, o, dir);
        if (!h) continue;
        if (dot(face(g, h.k), dir) > 1e-12 && !g.open[h.k]) return 'overlap';
        if (!best || h.t < best.t) best = { t: h.t, g, k: h.k };
      }
    }
    const edge = edgeHit(own, tgt, d);
    if (edge && (!best || edge.t < best.t - 1e-12)) return edge;
    if (!best) return null;
    const nrm = norm(face(best.g, best.k));
    return { t: best.t, n: dot(nrm, d) > 0 ? scale(nrm, -1) : nrm };
  };
  // D-267: an edge p + s u of own moved t along d meets an edge q + r v of tgt (0 <= s, r <= 1, t >= 0), solved by
  // Cramer's rule; the contact's normal is u x v. Only pairs whose extents across d overlap are tried, found through a
  // grid of tgt's edges across d.
  const edgeHit = (own, tgt, d) => {
    const e1 = norm(cross(d, Math.abs(d[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0])), e2 = cross(d, e1);
    const edges = ({ positions: q, indices: ix }) => {
      const seen = new Set(), out = [];
      for (let k = 0; k < ix.length; k++) {
        const i = ix[k], j = ix[k % 3 === 2 ? k - 2 : k + 1], key = i < j ? i * 4294967296 + j : j * 4294967296 + i;
        if (seen.has(key)) continue;
        seen.add(key);
        const p = [q[3 * i], q[3 * i + 1], q[3 * i + 2]], w = [q[3 * j], q[3 * j + 1], q[3 * j + 2]];
        const x = [dot(p, e1), dot(w, e1)], y = [dot(p, e2), dot(w, e2)];
        out.push({ p, u: sub(w, p), x0: Math.min(...x), x1: Math.max(...x), y0: Math.min(...y), y1: Math.max(...y) });
      }
      return out;
    };
    const B = edges(tgt);
    if (!B.length) return null;
    const gx0 = Math.min(...B.map((E) => E.x0)), gy0 = Math.min(...B.map((E) => E.y0));
    const cell = Math.max(1e-9, B.reduce((a, E) => a + Math.max(E.x1 - E.x0, E.y1 - E.y0), 0) / B.length) * 2, grid = new Map();
    const cells = (x0, x1, y0, y1, f) => { for (let i = Math.floor((x0 - gx0) / cell); i <= Math.floor((x1 - gx0) / cell); i++) for (let j = Math.floor((y0 - gy0) / cell); j <= Math.floor((y1 - gy0) / cell); j++) f(`${i},${j}`); };
    B.forEach((E, k) => cells(E.x0 - 1e-9, E.x1 + 1e-9, E.y0 - 1e-9, E.y1 + 1e-9, (c) => { if (!grid.has(c)) grid.set(c, []); grid.get(c).push(k); }));
    let best = null;
    const tried = new Int32Array(B.length).fill(-1);
    for (const [ai, A] of edges(own).entries()) {
      const near = [];
      cells(A.x0, A.x1, A.y0, A.y1, (c) => { for (const k of grid.get(c) ?? []) if (tried[k] !== ai) { tried[k] = ai; near.push(B[k]); } });
      for (const E of near) {
      if (A.x1 < E.x0 - 1e-9 || E.x1 < A.x0 - 1e-9 || A.y1 < E.y0 - 1e-9 || E.y1 < A.y0 - 1e-9) continue;
      const nv = scale(E.u, -1), c = cross(nv, d), det = dot(A.u, c);
      if (Math.abs(det) < 1e-12) continue; // parallel: the vertex casts find it
      const w = sub(E.p, A.p), sA = dot(w, c) / det, r = dot(A.u, cross(w, d)) / det, t = dot(A.u, cross(nv, w)) / det;
      if (sA < -1e-9 || sA > 1 + 1e-9 || r < -1e-9 || r > 1 + 1e-9 || t < -1e-9 || (best && t >= best.t)) continue;
      const n = norm(cross(A.u, E.u));
      best = { t: Math.max(0, t), n: dot(n, d) > 0 ? scale(n, -1) : n };
      }
    }
    return best;
  };
  const face = ({ tri: t }, k) => cross([t[9 * k + 3], t[9 * k + 4], t[9 * k + 5]], [t[9 * k + 6], t[9 * k + 7], t[9 * k + 8]]);
  const lin = (M, v) => [0, 1, 2].map((a) => M[a] * v[0] + M[4 + a] * v[1] + M[8 + a] * v[2]);
  const moveTo = (rec, world) => {
    const D = mul(world, invert(rec.world)), set = under(rec);
    for (const r of set) r.world = r === rec ? world : mul(D, r.world);
    for (const x of instances) if (set.has(x.rec)) x.matrix = mul(D, x.matrix);
  };
  for (const d of order) {
    const n = d.rec.node, P = d.up.at(-1)?.world ?? IDENTITY, F = invert(P), dw = norm(lin(P, d.dir));
    const tgt = soup([...d.target]), own = () => soup([...under(d.rec)]);
    let c = contact(own(), tgt, dw);
    if (isObj(c) && d.align) { // turn about its own origin, at its own place, then drop again
      // a normal goes to the parent's frame by the transpose of the parent's matrix (the inverse transpose of its inverse)
      const y = norm(lin(compose([0, 0, 0], n.rotation, [1, 1, 1]), [0, 1, 0])), to = norm([0, 1, 2].map((a) => P[4 * a] * c.n[0] + P[4 * a + 1] * c.n[1] + P[4 * a + 2] * c.n[2]));
      const w = 1 + dot(y, to), ax = w < 1e-9 ? norm(Math.abs(y[0]) < 0.9 ? cross(y, [1, 0, 0]) : cross(y, [0, 1, 0])) : cross(y, to);
      n.rotation = qmul(norm([...ax, w < 1e-9 ? 0 : w]), n.rotation); n.matrix = compose(n.translation, n.rotation, n.scale);
      moveTo(d.rec, mul(P, n.matrix));
      c = contact(own(), tgt, dw);
    }
    if (isObj(c)) {
      const step = lin(F, scale(dw, c.t));
      n.translation = n.translation.map((v, a) => v + step[a]); n.matrix = compose(n.translation, n.rotation, n.scale);
      moveTo(d.rec, mul(P, n.matrix));
    } else misses.push({ node: d.rec.i, at: d.at, why: c ?? 'miss' });
    keep(d.rec.i, n);
  }
  return misses;
}

function settle(n, L, at) {
  const s = [0, 4, 8].map((c) => JM.hypot(L[c], L[c + 1], L[c + 2]) || 1);
  const col = (c, a) => [L[c], L[c + 1], L[c + 2]].map((v) => v / s[a]), sh = [[0, 4], [4, 8], [8, 0]].some(([p, q]) => Math.abs(dot(col(p, p / 4), col(q, q / 4))) > 1e-6);
  need(!sh, at ?? '', 'would be sheared: its parent is scaled unevenly and turned, which a translation, rotation and scale cannot hold (D-279)');
  if (L[0] * (L[5] * L[10] - L[9] * L[6]) - L[4] * (L[1] * L[10] - L[9] * L[2]) + L[8] * (L[1] * L[6] - L[5] * L[2]) < 0) s[0] = -s[0];
  n.translation = [L[12], L[13], L[14]];
  n.rotation = frameQuat(...[0, 4, 8].map((c, a) => [L[c] / s[a], L[c + 1] / s[a], L[c + 2] / s[a]]));
  n.scale = s;
  n.matrix = compose(n.translation, n.rotation, n.scale);
}

// Draft f42 (D-215): wherever the recipe takes an index of a mesh, material, node or placed model, a name may stand: the
// item's recipe `name`, else its glTF `name`, unique in its list and not a {…} pattern. The document with each such name
// made its index (the document itself when it names none), so the reader sees indices only.
function byName(doc) {
  const refs = (d) => {
    const o = [], r = d.extensions[EXT], rat = `/extensions/${EXT}`;
    const add = (h, k, kind, at) => { if ((isObj(h) || Array.isArray(h)) && typeof h[k] === 'string') o.push([h, k, kind, at]); };
    const each = (l, kind, at) => { if (Array.isArray(l)) l.forEach((_, j) => add(l, j, kind, `${at}/${j}`)); };
    (Array.isArray(d.scenes) ? d.scenes : []).forEach((sc, k) => each(sc?.nodes, 'node', `/scenes/${k}/nodes`));
    (Array.isArray(d.nodes) ? d.nodes : []).forEach((n, i) => {
      const x = n?.extensions?.[EXT], xat = `/nodes/${i}/extensions/${EXT}`;
      each(n?.children, 'node', `/nodes/${i}/children`);
      for (const [k, kind] of [['mesh', 'mesh'], ['model', 'model'], ['aim', 'node']]) add(x, k, kind, `${xat}/${k}`);
      add(x?.on, 'mesh', 'mesh', `${xat}/on/mesh`);
      add(x?.drop, 'of', 'node', `${xat}/drop/of`);
      add(x?.clip?.cap, 'material', 'material', `${xat}/clip/cap/material`); // f64
      each(x?.blend_joints, 'node', `${xat}/blend_joints`);
      each(x?.combine?.of, 'node', `${xat}/combine/of`); // f63
    });
    (Array.isArray(r.meshes) ? r.meshes : []).forEach((m, i) => {
      add(m, 'material', 'material', `${rat}/meshes/${i}/material`);
      if (isObj(m?.material)) for (const k of Object.keys(m.material)) if (!k.startsWith('//')) add(m.material, k, 'material', `${rat}/meshes/${i}/material/${k}`); // f62
      (function ops(c, cat) { // f63: a combine's operands by mesh name, their materials, nested combines
        (Array.isArray(c?.of) ? c.of : []).forEach((o, k) => {
          const oat = `${cat}/of/${k}`;
          add(o, 'mesh', 'mesh', `${oat}/mesh`);
          add(o, 'material', 'material', `${oat}/material`);
          if (isObj(o?.material)) for (const q of Object.keys(o.material)) if (!q.startsWith('//')) add(o.material, q, 'material', `${oat}/material/${q}`);
          ops(o?.combine, `${oat}/combine`);
        });
      })(m?.combine, `${rat}/meshes/${i}/combine`);
      add(m?.extrude?.outline?.project, 'of', 'node', `${rat}/meshes/${i}/extrude/outline/project/of`);
    });
    (Array.isArray(r.skins) ? r.skins : []).forEach((sk, k) => each(sk?.joints, 'node', `${rat}/skins/${k}/joints`));
    return o;
  };
  if (!isObj(doc?.extensions?.[EXT]) || !refs(doc).length) return doc;
  const d = structuredClone(doc), r = d.extensions[EXT];
  const named = (l, f) => (Array.isArray(l) ? l : []).map((it, i) => [f(it), i]).filter(([n]) => typeof n === 'string' && n !== '' && !/[{}]/.test(n));
  const lists = { mesh: named(r.meshes, (m) => m?.name), material: named(d.materials, (m) => (isBaked(m) ? undefined : m?.name)), model: named(r.models, (m) => m?.name),
    node: named(d.nodes, (n) => (isBaked(n) ? undefined : n?.extensions?.[EXT]?.name ?? n?.name)) };
  for (const [h, k, kind, at] of refs(d)) {
    const hits = lists[kind].filter(([n]) => n === h[k]);
    if (kind === 'material' && !hits.length) continue; // not a name: an expression (D-211), worked out per copy
    need(hits.length === 1, at, hits.length ? `more than one ${kind} is named "${h[k]}"` : `no ${kind} is named "${h[k]}"`);
    h[k] = hits[0][1];
  }
  return d;
}
const trs = (m) => [[m[12], m[13], m[14]].map((v) => +v.toFixed(9)), frameQuat([m[0], m[1], m[2]], [m[4], m[5], m[6]], [m[8], m[9], m[10]]).map((v) => +v.toFixed(9))];
function writePhysics(d, phys, nodeAt, meshAt, add, view) {
  const hullAt = new Map(), meshRef = (sh) => { // D-271: a joint's hull is a baked mesh of positions only
    if (!sh.geo) return meshAt[sh.mesh];
    if (hullAt.has(sh.geo)) return hullAt.get(sh.geo);
    const g = sh.geo, count = g.positions.length / 3, [min, max] = boundsOf(g.positions), idx = count <= 65535 ? Uint16Array.from(g.indices) : g.indices;
    const POSITION = add('accessors', { bufferView: view(g.positions, 34962), componentType: 5126, count, type: 'VEC3', min, max });
    const indices = add('accessors', { bufferView: view(idx, 34963), componentType: count <= 65535 ? 5123 : 5125, count: idx.length, type: 'SCALAR' });
    const m = add('meshes', { name: 'collider', primitives: [{ attributes: { POSITION }, indices }] });
    hullAt.set(sh.geo, m);
    return m;
  };
  const khrShapes = [], omiShapes = [], mats = [], filters = [], joints = [];
  const index = (list, o) => { const k = JSON.stringify(o), i = list.findIndex((x) => JSON.stringify(x) === k); return i >= 0 ? i : list.push(o) - 1; };
  const ext = (i, e, v) => { const n = d.nodes[i]; n.extensions = { ...n.extensions, [e]: { ...n.extensions?.[e], ...v } }; };
  const filterAt = (f) => f && index(filters, { ...(f.systems && { collisionSystems: f.systems }), ...(f.collide_with && { collideWithSystems: f.collide_with }), ...(f.not_collide_with && { notCollideWithSystems: f.not_collide_with }) });
  // a capsule's height between its caps' centres, as KHR_implicit_shapes' schema and OMI say (D-273)
  const shapeOf = (sh, omi) => sh.type === 'box' ? { type: 'box', box: { size: sh.size } } : sh.type === 'sphere' ? { type: 'sphere', sphere: { radius: sh.radius } }
    : sh.type === 'capsule' ? { type: 'capsule', capsule: { height: sh.height - 2 * sh.radius, radiusTop: sh.radius, radiusBottom: sh.radius } }
    : sh.type === 'cylinder' ? { type: 'cylinder', cylinder: { height: sh.height, radiusTop: sh.radiusTop, radiusBottom: sh.radiusBottom } }
    : omi ? { type: 'convex', convex: { mesh: meshRef(sh) } } : null;
  const bodyNode = phys.bodies.map((b) => nodeAt(b.rec)), scene = d.scenes[d.scene];
  phys.bodies.forEach((b, k) => {
    if (bodyNode[k] === undefined && b.motion !== 'static') { // D-205: a moving scene with several roots, on a node holding them
      bodyNode[k] = add('nodes', { name: 'root body', children: scene.nodes });
      scene.nodes = [bodyNode[k]];
    }
    const bn = bodyNode[k];
    if (b.motion !== 'static') {
      const motion = { mass: b.mass, centerOfMass: b.com, inertiaDiagonal: b.inertia, inertiaOrientation: b.orientation };
      ext(bn, KHR_RB, { motion: { isKinematic: b.motion === 'kinematic', ...motion } });
      ext(bn, OMI_BODY, { motion: { type: b.motion, ...motion } });
    }
    for (const c of b.colliders) {
      // D-352: each collider or trigger on a baked child node of its own (a host may turn the node that holds it
      // into a shape, losing the node's mesh: Godot 4.7); a box round a mesh's bounds sits off the node's origin.
      const kind = c.trigger ? 'trigger' : 'collider';
      const cn = add('nodes', { name: kind, ...(c.local !== IDENTITY && { translation: [c.local[12], c.local[13], c.local[14]] }) });
      (d.nodes[nodeAt(c.rec)].children ??= []).push(cn);
      const material = c.trigger ? {} : { physicsMaterial: index(mats, { staticFriction: c.material.static_friction, dynamicFriction: c.material.dynamic_friction, restitution: c.material.restitution,
        frictionCombine: c.material.friction_combine, restitutionCombine: c.material.restitution_combine }) };
      const filter = c.filter ? { collisionFilter: filterAt(c.filter) } : {};
      const khr = shapeOf(c.shape, false);
      ext(cn, KHR_RB, { [kind]: { geometry: khr ? { shape: index(khrShapes, khr) } : { mesh: meshRef(c.shape), convexHull: true }, ...material, ...filter } });
      ext(cn, OMI_BODY, { [kind]: { shape: index(omiShapes, shapeOf(c.shape, true)), ...material, ...filter } });
    }
    if (!b.joint) return;
    // The joint on a node of its own at the body's origin (OMI asks for one), joined to the node above the body.
    const rad = (v) => (v * Math.PI) / 180, limits = [], drives = [];
    for (const [key, angular] of [['turn', true], ['slide', false]]) b.joint[key].forEach((v, a) => {
      if (v === true) return;
      const [lo, hi] = v === false ? [0, 0] : angular ? v.map(rad) : v;
      limits.push({ [angular ? 'angularAxes' : 'linearAxes']: [a], min: lo, max: hi });
    });
    for (const dr of b.joint.drives) {
      const angular = dr.kind === 'turn', u = (v) => (angular ? rad(v) : v);
      drives.push({ type: angular ? 'angular' : 'linear', mode: dr.mode, axis: dr.axis, ...(dr.max_force !== undefined && { maxForce: dr.max_force }),
        ...(dr.target !== undefined && { positionTarget: u(dr.target) }), ...(dr.velocity !== undefined && { velocityTarget: u(dr.velocity) }),
        stiffness: dr.stiffness ?? 0, damping: dr.damping ?? 0 });
    }
    // The connected side: the joint's frame at rest, fixed under the node above, so limits count from rest (Q-3).
    const [t, q] = trs(b.anchor), up = b.up ? nodeAt(b.up) : bodyNode[b.parent]; // a root's: the root body's node, else the scene (D-205)
    const anchor = add('nodes', { name: 'joint anchor', ...(String(t) !== '0,0,0' && { translation: t }), ...(String(q) !== '0,0,0,1' && { rotation: q }) });
    if (up === undefined) scene.nodes.push(anchor); else (d.nodes[up].children ??= []).push(anchor);
    const joint = index(joints, { limits, ...(drives.length && { drives }) }), link = { connectedNode: anchor, joint, enableCollision: b.joint.collide };
    const jn = add('nodes', { name: 'joint', extensions: { [KHR_RB]: { joint: link }, [OMI_JOINT]: link } });
    (d.nodes[bn].children ??= []).push(jn);
  });
  const root = (e, o) => { const kept = Object.fromEntries(Object.entries(o).filter(([, v]) => v.length)); if (Object.keys(kept).length) d.extensions[e] = kept; };
  const physicsMaterials = mats, collisionFilters = filters;
  root(KHR_IS, { shapes: khrShapes });
  root(KHR_RB, { physicsMaterials, collisionFilters, physicsJoints: joints });
  root(OMI_SHAPE, { shapes: omiShapes });
  root(OMI_BODY, { physicsMaterials, collisionFilters });
  root(OMI_JOINT, { physicsJoints: joints });
  for (const e of PHYS_EXTS) if (JSON.stringify([d.nodes, d.extensions]).includes(`"${e}"`) && !d.extensionsUsed.includes(e)) d.extensionsUsed.push(e);
}
// Draft f36: a node's baked placement, and a seat use point as OMI_seat (angle in radians, as OMI's).
const placeExt = (p) => {
  const { seat, ...use } = p.use ?? {}, o = { [JIG_PLACEMENT]: { ...p, ...(p.use && { use }) } };
  if (seat) o[OMI_SEAT] = { back: seat.back, foot: seat.foot, knee: seat.knee, angle: (seat.angle * Math.PI) / 180 };
  return o;
};
const KHR_NV = 'KHR_node_visibility';
const GPU_INSTANCING = 'EXT_mesh_gpu_instancing'; // D-299: bake --instancing
// The extension names used anywhere in a glTF value.
const extsIn = (v, out = new Set()) => {
  if (Array.isArray(v)) v.forEach((x) => extsIn(x, out));
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) { if (k === 'extensions' && isObj(x)) Object.keys(x).forEach((e) => out.add(e)); extsIn(x, out); }
  return out;
};
const isBaked = (o) => o?.extensions?.[EXT]?.baked === true;

// Remove the bake's cache: every item marked baked, and the core node slots that have a twin in JIG_recipe.
// Returns a new document; the input is not changed.
export function strip(doc) {
  const d = structuredClone(doc);
  for (const k of OWNED) {
    if (!Array.isArray(d[k])) continue;
    const first = d[k].findIndex(isBaked);
    if (first < 0) continue;
    const late = d[k].findIndex((o, i) => i > first && !isBaked(o));
    need(late < 0, `/${k}/${late}`, 'baked items must come after all other items (D-17)');
    d[k] = d[k].slice(0, first);
    if (!d[k].length) delete d[k];
  }
  if (d.extensions?.[EXT]?.clips !== undefined && Array.isArray(d.extensionsUsed)) d.extensionsUsed = d.extensionsUsed.filter((e) => e !== KHR_AP); // draft f31: cache of the clips
  if (isObj(d.extensions?.[VRMC]) && (d.nodes ?? []).some((n) => n?.extensions?.[EXT]?.role !== undefined)) delete d.extensions[VRMC].humanoid; // the roles' cache (D-247)
  if (isObj(d.extensions?.[VRMC]) && d.extensions?.[EXT]?.expressions !== undefined) delete d.extensions[VRMC].expressions; // draft f55: cache of the expressions
  if ((d.nodes ?? []).some((n) => n?.extensions?.[EXT]?.on_select !== undefined) && isObj(d.extensions)) delete d.extensions[KHR_INTERACT]; // draft f57: cache of on_select
  if (d.extensions?.[EXT]?.sets !== undefined && d.extensions[KHR_VARIANTS] !== undefined) { // variants come from the sets
    delete d.extensions[KHR_VARIANTS];
    if (Array.isArray(d.extensionsUsed)) d.extensionsUsed = d.extensionsUsed.filter((e) => e !== KHR_VARIANTS);
  }
  if (d.asset?.generator === `JIG ${VERSION} reference baker`) delete d.asset.generator; // D-342: the bake's mark, so a source strips to itself
  const used = new Set(); // D-242: twins of materials and cameras; their extensions leave extensionsUsed when no longer there
  const skyList = Array.isArray(d.extensions?.[OMI_SKY]?.skies) ? d.extensions[OMI_SKY].skies : []; // draft f59
  for (const o of [...(Array.isArray(d.materials) ? d.materials : []), ...(Array.isArray(d.cameras) ? d.cameras : []), ...skyList]) {
    const x = o?.extensions?.[EXT];
    if (!isObj(x)) continue;
    stripTwins(o, x);
    twinExts(x).forEach((e) => used.add(e));
  }
  for (const e of used) if (Array.isArray(d.extensionsUsed) && !JSON.stringify([d.materials, d.cameras]).includes(`"${e}"`)) {
    d.extensionsUsed = d.extensionsUsed.filter((u) => u !== e);
  }
  for (const sc of Array.isArray(d.scenes) ? d.scenes : []) { // drop baked skinned-mesh roots (draft f10); a baked root body gives back its roots (D-205); a name stays (D-215)
    if (Array.isArray(sc?.nodes)) sc.nodes = sc.nodes.flatMap((c) => (typeof c !== 'number' || c < (d.nodes?.length ?? 0) ? [c] : (doc.nodes?.[c]?.children ?? []).filter((k) => typeof k !== 'number' || k < (d.nodes?.length ?? 0))));
  }
  for (const n of Array.isArray(d.nodes) ? d.nodes : []) {
    if (Array.isArray(n?.children)) { // drop links to removed baked copies (D-45)
      const kept = n.children.filter((c) => typeof c !== 'number' || c < d.nodes.length);
      if (kept.length < n.children.length) { if (kept.length) n.children = kept; else delete n.children; }
    }
    const x = n?.extensions?.[EXT];
    if (isObj(x)) for (const k of ['name', 'mesh', 'translation', 'rotation', 'scale']) if (twin(x, k) !== undefined) delete n[k];
    if (x?.light !== undefined && isObj(n.extensions)) delete n.extensions[KHR_LIGHTS]; // its twin (D-113)
    if (x?.visible !== undefined && isObj(n.extensions)) delete n.extensions[KHR_NV]; // its twin (D-130)
    if (isObj(x) && PLACE_KEYS.some((k) => x[k] !== undefined) && isObj(n.extensions)) { delete n.extensions[JIG_PLACEMENT]; delete n.extensions[OMI_SEAT]; } // draft f36
    if (x?.clip !== undefined && isObj(n.extensions)) delete n.extensions[JIG_CLIP]; // its twin (D-263)
    if (x?.model !== undefined && isObj(n.extensions)) delete n.extensions[XMP]; // the placed document's credit (D-304)
  }
  if (d.extensions?.[EXT]?.placement !== undefined) delete d.extensions[JIG_PLACEMENT];
  if (d.extensions?.[EXT]?.physics !== undefined) { // draft f37: all physics comes from the recipe
    for (const n of Array.isArray(d.nodes) ? d.nodes : []) if (isObj(n?.extensions)) for (const e of PHYS_EXTS) delete n.extensions[e];
    for (const e of PHYS_EXTS) delete d.extensions[e];
    if (Array.isArray(d.extensionsUsed)) d.extensionsUsed = d.extensionsUsed.filter((e) => !PHYS_EXTS.includes(e));
  }
  for (const e of [JIG_PLACEMENT, OMI_SEAT, JIG_CLIP, KHR_INTERACT, KHR_SELECT]) if (Array.isArray(d.extensionsUsed) && !JSON.stringify([d.nodes, d.extensions]).includes(`"${e}"`)) d.extensionsUsed = d.extensionsUsed.filter((u) => u !== e);
  if (Array.isArray(d.extensionsUsed) && !(d.nodes ?? []).some((n) => n?.extensions?.[KHR_NV])) d.extensionsUsed = d.extensionsUsed.filter((e) => e !== KHR_NV);
  if (!(d.nodes ?? []).some((n) => n?.extensions?.[GPU_INSTANCING])) for (const k of ['extensionsUsed', 'extensionsRequired']) if (Array.isArray(d[k])) { // D-299: cache
    d[k] = d[k].filter((e) => e !== GPU_INSTANCING);
    if (k === 'extensionsRequired' && !d[k].length) delete d[k];
  }
  const lx = d.extensions?.[KHR_LIGHTS];
  if (Array.isArray(lx?.lights)) { // the lights of placed documents (D-113)
    lx.lights = lx.lights.filter((l) => !isBaked(l));
    if (!lx.lights.length) {
      delete d.extensions[KHR_LIGHTS];
      if (Array.isArray(d.extensionsUsed)) d.extensionsUsed = d.extensionsUsed.filter((e) => e !== KHR_LIGHTS);
    }
  }
  const px = d.extensions?.[XMP];
  if (Array.isArray(px?.packets)) { // D-304: packets nothing points to leave, the rest renumbered
    const refs = [];
    (function walk(o) {
      if (Array.isArray(o)) return o.forEach(walk);
      if (!isObj(o)) return;
      const ref = o.extensions?.[XMP];
      if (isObj(ref) && Number.isInteger(ref.packet) && ref.packet >= 0 && ref.packet < px.packets.length) refs.push(ref);
      Object.values(o).forEach(walk);
    })(d);
    const keep = [...new Set(refs.map((ref) => ref.packet))].sort((a, b) => a - b);
    px.packets = keep.map((k) => px.packets[k]);
    refs.forEach((ref) => { ref.packet = keep.indexOf(ref.packet); });
    if (!px.packets.length) delete px.packets;
    if (!Object.keys(px).length) delete d.extensions[XMP];
  }
  // an extension only baked items used (a library material's, D-162) leaves with them, so a rebake lists it where a
  // first bake does: after the document's own (§7)
  if (Array.isArray(d.extensionsUsed)) {
    const { extensionsUsed: _, extensionsRequired: __, ...rest } = d, body = JSON.stringify(rest);
    d.extensionsUsed = d.extensionsUsed.filter((e) => e === EXT || body.includes(e));
  }
  return d;
}

// Draft f23 (D-111, D-278): items added after a baked file's cache, in any glTF array, move in front of it, their
// references renumbered, so strip and bake take them. The reader still asks baked items to come last (D-17).
export function hoist(doc) {
  const d = structuredClone(doc), r = d.extensions?.[EXT];
  const order = (k) => {
    if (!Array.isArray(d[k])) return null;
    const idx = d[k].map((_, i) => i), keep = idx.filter((i) => !isBaked(d[k][i])), baked = idx.filter((i) => isBaked(d[k][i]));
    const now = [...keep, ...baked];
    if (now.every((i, j) => i === j)) return null;
    const map = new Map(now.map((i, j) => [i, j]));
    d[k] = now.map((i) => d[k][i]);
    return (i) => (Number.isInteger(i) && map.has(i) ? map.get(i) : i);
  };
  const n = order('nodes');
  if (n) {
    for (const sc of Array.isArray(d.scenes) ? d.scenes : []) if (Array.isArray(sc?.nodes)) sc.nodes = sc.nodes.map(n);
    for (const x of d.nodes) if (Array.isArray(x?.children)) x.children = x.children.map(n);
    for (const x of d.nodes) if (x?.extensions?.[EXT]?.aim !== undefined) x.extensions[EXT].aim = n(x.extensions[EXT].aim); // draft f42 (D-219)
    for (const x of d.nodes) if (isObj(x?.extensions?.[EXT]?.drop)) x.extensions[EXT].drop.of = n(x.extensions[EXT].drop.of); // draft f45
    for (const s of [...(Array.isArray(d.skins) ? d.skins : []), ...(Array.isArray(r?.skins) ? r.skins : [])]) {
      if (Array.isArray(s?.joints)) s.joints = s.joints.map(n);
      if (s?.skeleton !== undefined) s.skeleton = n(s.skeleton);
    }
  }
  const m = order('materials');
  if (m) {
    for (const x of Array.isArray(r?.meshes) ? r.meshes : []) if (x?.material !== undefined) x.material = m(x.material);
    for (const x of Array.isArray(d.meshes) ? d.meshes : []) for (const p of x?.primitives ?? []) if (p.material !== undefined) p.material = m(p.material);
  }
  // D-278: every other array, each with the places glTF refers to it from
  const arr = (k) => (Array.isArray(d[k]) ? d[k].filter(isObj) : []), set = (o, k, f) => { if (isObj(o) && o[k] !== undefined) o[k] = f(o[k]); };
  const textureRefs = (x, f) => { if (Array.isArray(x)) x.forEach((y) => textureRefs(y, f)); else if (isObj(x)) for (const [k, v] of Object.entries(x)) { if (/Texture$/.test(k) && isObj(v)) set(v, 'index', f); textureRefs(v, f); } };
  const refs = {
    meshes: (f) => arr('nodes').forEach((x) => set(x, 'mesh', f)),
    skins: (f) => arr('nodes').forEach((x) => set(x, 'skin', f)),
    cameras: (f) => arr('nodes').forEach((x) => set(x, 'camera', f)),
    lights: null, // in KHR_lights_punctual, below
    textures: (f) => textureRefs(d.materials, f),
    samplers: (f) => arr('textures').forEach((x) => set(x, 'sampler', f)),
    images: (f) => arr('textures').forEach((x) => { set(x, 'source', f); for (const e of Object.values(isObj(x.extensions) ? x.extensions : {})) set(e, 'source', f); }),
    accessors: (f) => {
      for (const x of arr('meshes')) for (const p of Array.isArray(x.primitives) ? x.primitives : []) {
        for (const k of Object.keys(isObj(p?.attributes) ? p.attributes : {})) set(p.attributes, k, f);
        set(p, 'indices', f);
        for (const t of Array.isArray(p?.targets) ? p.targets : []) for (const k of Object.keys(isObj(t) ? t : {})) set(t, k, f);
      }
      arr('skins').forEach((x) => set(x, 'inverseBindMatrices', f));
      for (const a of arr('animations')) for (const sm of Array.isArray(a.samplers) ? a.samplers : []) { set(sm, 'input', f); set(sm, 'output', f); }
    },
    bufferViews: (f) => {
      for (const a of arr('accessors')) { set(a, 'bufferView', f); set(a.sparse?.indices, 'bufferView', f); set(a.sparse?.values, 'bufferView', f); }
      arr('images').forEach((x) => set(x, 'bufferView', f));
    },
    buffers: (f) => arr('bufferViews').forEach((x) => set(x, 'buffer', f)),
    animations: null,
  };
  for (const [k, fix] of Object.entries(refs)) { const f = order(k); if (f && fix) fix(f); }
  const lx = d.extensions?.KHR_lights_punctual;
  if (Array.isArray(lx?.lights)) {
    const d2 = { lights: lx.lights }, keep = lx.lights.map((_, i) => i).filter((i) => !isBaked(lx.lights[i])), baked = lx.lights.map((_, i) => i).filter((i) => isBaked(lx.lights[i]));
    const now = [...keep, ...baked];
    if (!now.every((i, j) => i === j)) {
      const map = new Map(now.map((i, j) => [i, j]));
      lx.lights = now.map((i) => d2.lights[i]);
      arr('nodes').forEach((x) => set(x.extensions?.KHR_lights_punctual, 'light', (i) => map.get(i) ?? i));
    }
  }
  return d;
}

// Bake at `values` (over baked_values, over defaults). Returns { gltf, bin }: gltf is the document with a fresh
// cache and baked_values; bin is the buffer's bytes. The buffer is embedded as a data URI unless `uri` names a
// separate file (D-23). The same document and values give the same bytes (D-15).
// `set` names a set to bake with (its values under `values`) and records it as baked_set; null drops baked_set;
// left out, baked_set stays as it is.
// morphs: false skips the morph target search (D-232), for a test that only asks whether a bake goes through
// instancing (draft f52, D-299): equal plain leaf copies under one parent as one node with EXT_mesh_gpu_instancing
export function bake(doc, values = {}, { uri, set, files, quick = false, morphs: search = true, instancing = false, memo = new Map() } = {}) {
  const d = strip(hoist(doc));
  const ownExts = [...(Array.isArray(d.extensionsUsed) ? d.extensionsUsed : [])]; // what the bake adds comes after, sorted, so a rebake of the strip is the same
  const clean = quick ? d : structuredClone(d); // the recipe without its cache, for the clip keys' bakes below
  const r = d.extensions?.[EXT];
  if (typeof set === 'string') {
    need(isObj(r?.sets?.[set]), `/extensions/${EXT}/sets`, `has no set named "${set}"`);
    values = { ...r.sets[set], ...values };
  }
  const out = read(d, values, { files, rest: quick, memo }); // quick (draft f31): a clip key, no shapes and no bind pose; memo: D-347, shared by the keys
  const shapeGeo = quick ? () => NO_GEOMETRY : geometry;
  d.asset.generator = `JIG ${VERSION} reference baker`;
  r.baked_values = Object.fromEntries(Object.entries(out.params).map(([k, p]) => [k, p.value]));
  if (set !== undefined) { delete r.baked_set; if (set !== null) r.baked_set = set; }

  const base = Object.fromEntries(OWNED.map((k) => [k, d[k]?.length ?? 0]));
  const add = (k, item) => (d[k] ??= []).push({ ...item, extensions: { ...item.extensions, [EXT]: { baked: true } } }) - 1;
  const authored = structuredClone(d.materials ?? []); // before the cache: the base of variant materials

  // Sets as KHR_materials_variants (draft f8): each set is a variant; a material whose recipe slots differ at a set's
  // values (over this bake's) gets a baked copy with them, mapped on every primitive that uses the material.
  const names = quick ? [] : Object.keys(out.sets), mapping = {}, stubSets = {}; // a clip key needs no variants
  // A finished material with each texture index replaced by its { texture, image, sampler }, to compare across reads.
  const full = (o, p) => {
    const mat = structuredClone(o.placed[p]);
    for (const slot of textureSlots(mat)) slot.index = o.placedTextures[slot.index];
    return mat;
  };
  const shapes = (o) => { // every record drawing a shape, by its path: node and copy at each level, placed roots marked
    const l = new Map();
    (function all(recs, up) { for (const x of recs) { const at = `${up}/${x.top ? 'm' : ''}${x.i}.${x.k ?? 0}`; if (x.mesh !== undefined) l.set(at, x); all(x.kids ?? [], at); } })(o.tree, '');
    return l;
  };
  names.forEach((name, v) => {
    const so = read(d, { ...r.baked_values, ...out.sets[name] }, { files, rest: true }), mats = so.materials; // materials only: no projections, physics or skin pose
    // Draft f34 (D-167): a stub's material at the set's values, per baked mesh, matched by the record's path. D-214: the
    // set may change any parameter; a shape the set does not draw, or draws in no stub, keeps its material.
    const b = shapes(so), sat = `/extensions/${EXT}/sets/${name}`;
    shapes(out).forEach((x, path) => {
      const m = out.meshes[x.mesh], y = b.get(path);
      if (m.stub === undefined || y === undefined || so.meshes[y.mesh].stub === undefined) return;
      const want = full(so, so.meshes[y.mesh].placed), had = (stubSets[x.mesh] ??= {})[v];
      if (JSON.stringify(want) === JSON.stringify(full(out, m.placed))) return;
      need(had === undefined || JSON.stringify(had) === JSON.stringify(want), sat, 'gives copies that share a mesh different stub materials');
      stubSets[x.mesh][v] = want;
    });
    mats.forEach((m, i) => {
      if (!m || JSON.stringify(m) === JSON.stringify(out.materials[i])) return;
      const { extensions: { [EXT]: _, ...ext } = {}, ...rest } = authored[i];
      const copy = slots({ ...rest, ...(Object.keys(ext).length && { extensions: ext }) }, m);
      if (rest.name !== undefined) copy.name = `${rest.name} (${name})`;
      (mapping[i] ??= []).push({ material: add('materials', copy), variants: [v] });
    });
  });
  if (names.length) {
    d.extensions[KHR_VARIANTS] = { variants: names.map((name) => ({ name })) };
    if (!d.extensionsUsed.includes(KHR_VARIANTS)) d.extensionsUsed.push(KHR_VARIANTS);
  }
  const chunks = [];
  let offset = 0;
  const view = (array, target) => {
    const bytes = new Uint8Array(array.buffer);
    const padded = new Uint8Array(Math.ceil(bytes.byteLength / 4) * 4); // keep every view 4-byte aligned
    padded.set(bytes);
    chunks.push(padded);
    const i = add('bufferViews', { buffer: base.buffers, byteOffset: offset, byteLength: bytes.byteLength, ...(target && { target }) });
    offset += padded.byteLength;
    return i;
  };
  // Placed documents' materials (D-78): a baked material each, in order of first use.
  const placedAt = {}, texAt = {}, stubVariantAt = {};
  const texOf = (e) => { // draft f11: a placed material's texture, with its image and sampler, as baked items
    const { texture, image, sampler } = e;
    return (texAt[JSON.stringify(e)] ??= add('textures', { ...texture, source: add('images', image), ...(sampler && { sampler: add('samplers', sampler) }) }));
  };
  const finishedMaterial = (mat) => { // textures as entries (`full`) -> a baked material
    for (const [k, place] of Object.entries(TEXTURE_SLOTS)) { const slot = place === 'pbr' ? mat.pbrMetallicRoughness?.[k] : mat[k]; if (isObj(slot?.index)) slot.index = texOf(slot.index); }
    return add('materials', mat);
  };
  // Draft f59 (D-341): a shape whose material has KHR_materials_anisotropy, in its core or by a twin, gets TANGENT.
  const anisotropic = (m) => { const mat = m.placed !== undefined ? out.placed[m.placed] : d.materials?.[m.material]; return mat?.extensions?.[ANISO] !== undefined || (m.placed === undefined && Object.keys(out.materials[m.material] ?? {}).some((k) => k.includes(`/${ANISO}/`))); };
  const matIndex = (m) => (m.placed === undefined ? m.material : (placedAt[m.placed] ??= finishedMaterial(full(out, m.placed))));
  // A baked mesh's KHR_materials_variants mappings: its own material's (draft f8), or its stub's (D-167).
  const variantsOf = (mi) => {
    const m = out.meshes[mi];
    if (m.stub === undefined) return mapping[m.material];
    const list = Object.entries(stubSets[mi] ?? {}).map(([v, mat]) => {
      const named = mat.name === undefined ? mat : { ...mat, name: `${mat.name} (${names[v]})` }, key = JSON.stringify(named);
      return { material: (stubVariantAt[key] ??= finishedMaterial(structuredClone(named))), variants: [+v] };
    });
    return list.length ? list : undefined;
  };
  // Only meshes a drawn node draws unskinned are baked, hidden ones too (D-130), in recipe order; meshAt maps recipe
  // mesh to core mesh. A shape bound to a joint is drawn by a skinned mesh instead (below).
  const drawn = [];
  (function all(recs) { for (const rec of recs) if (rec.drawn) { drawn.push(rec); all(rec.kids); } })(out.tree);
  const used = new Set(drawn.filter((rec) => rec.mesh !== undefined && !rec.bound).map((rec) => rec.mesh)), meshAt = {};
  const targets = quick || !search ? new Map() : morphs(d, out, used, files); // draft f44 (D-232)
  const skinTargets = new Map(); // draft f55 (D-322): skinned shape -> its expression targets in bind space
  if (!quick && search) {
    const ex = expressionTargets(d, out, used, files);
    for (const [mi, ts] of ex.meshes) targets.set(mi, [...(targets.get(mi) ?? []), ...ts]); // after the parameters'
    for (const [x, ts] of ex.skinned) skinTargets.set(x, ts);
  }
  const matByMesh = {}; // recipe mesh -> its baked material: a clip key's quick bake is lined up with this one by it
  for (const [mi, m] of out.meshes.entries()) {
    if (!used.has(mi)) continue;
    if (quick) { matByMesh[mi] = matIndex(m); m.parts?.forEach(matIndex); continue; } // no shapes, but a stub's finished material, for clips; parts' in the same order
    const { positions, normals, uvs, indices: all } = shapeGeo(m);
    if (!positions.length) continue; // glTF needs count >= 1: an empty shape (a hidden projection, D-197) leaves its node meshless
    meshAt[mi] = base.meshes + Object.keys(meshAt).length;
    const short = positions.length / 3 <= 65535; // glTF reserves 65535 in 16-bit indices
    const min = [0, 1, 2].map((a) => Math.min(...positions.filter((_, i) => i % 3 === a)));
    const max = [0, 1, 2].map((a) => Math.max(...positions.filter((_, i) => i % 3 === a)));
    const pos = add('accessors', { bufferView: view(positions, 34962), componentType: 5126, count: positions.length / 3,
      type: 'VEC3', min, max });
    const nor = add('accessors', { bufferView: view(normals, 34962), componentType: 5126, count: normals.length / 3, type: 'VEC3' });
    const tex = add('accessors', { bufferView: view(uvs, 34962), componentType: 5126, count: uvs.length / 2, type: 'VEC2' });
    const groups = materialGroups(m, { indices: all }); // f62 (D-370): a primitive per material, the shape's own first
    const idxs = groups.map(({ indices: ix }) => add('accessors', { bufferView: view(short ? Uint16Array.from(ix) : ix, 34963), componentType: short ? 5123 : 5125, count: ix.length, type: 'SCALAR' }));
    const mat = matIndex(m), ts = targets.get(mi);
    matByMesh[mi] = mat;
    const morph = ts && ts.map(({ dp, dn }) => ({
      POSITION: add('accessors', { bufferView: view(dp, 34962), componentType: 5126, count: dp.length / 3, type: 'VEC3', ...rangeOf(dp) }),
      ...(dn && { NORMAL: add('accessors', { bufferView: view(dn, 34962), componentType: 5126, count: dn.length / 3, type: 'VEC3' }) }) }));
    const tan = groups.some((x) => anisotropic(x.m)) && { TANGENT: add('accessors', { bufferView: view(tangents({ positions, normals, uvs, indices: all }), 34962), componentType: 5126, count: positions.length / 3, type: 'VEC4' }) };
    add('meshes', { primitives: groups.map((x, k) => {
      const pm = matIndex(x.m), maps = x.m === m ? variantsOf(mi) : x.m.stub === undefined ? mapping[x.m.material] : undefined; // shortcut: a part's stub material gets no variant mappings, upgrade when a model needs them
      return { attributes: { POSITION: pos, NORMAL: nor, TEXCOORD_0: tex, ...tan }, indices: idxs[k], ...(pm !== undefined && { material: pm }),
        ...(maps && { extensions: { [KHR_VARIANTS]: { mappings: maps } } }), ...(morph && { targets: morph }) };
    }),
      ...(ts && { weights: ts.map(() => 0), extras: { targetNames: ts.map((t) => t.name) } }) });
  }
  out.materials.forEach((m, i) => { if (m) slots(d.materials[i], m); }); // the material cache (D-57)
  out.cameras.forEach((c, i) => { if (c) slots(d.cameras[i], c); }); // D-243
  out.skies.forEach((k, i) => { if (k) slots(d.extensions[OMI_SKY].skies[i], k); }); // draft f59 (D-338)
  if (d.extensions?.[OMI_SKY] && !d.extensionsUsed.includes(OMI_SKY)) d.extensionsUsed.push(OMI_SKY);

  // Nodes outside any repeat get their cache in place; each shown copy of a repeated node becomes a baked node,
  // with baked copies of its subtree, appended to the repeated node's children (D-45); so does each shown node of
  // a placed document (draft f10). A shape bound to a joint is drawn by its skin's mesh, not by its node.
  const nodeOf = new Map();
  // D-303: a placed document's credit, shared with an equal packet already in the list
  const packetOf = (c) => {
    const list = ((d.extensions[XMP] ??= {}).packets ??= []), k = list.findIndex((o) => JSON.stringify(o) === JSON.stringify(c));
    if (!d.extensionsUsed.includes(XMP)) d.extensionsUsed.push(XMP);
    return k >= 0 ? k : list.push(structuredClone(c)) - 1;
  };
  // D-299: copies that are plain leaves (a shape, no children drawn, light, visibility, placement, clip, physics or
  // joint) drawing one baked mesh under one parent become one node whose EXT_mesh_gpu_instancing holds their
  // transforms; not a copy with a body or collider (written on its node), nor in a document with clips, whose
  // channels name nodes one by one.
  const joints = new Set(out.skins.flat()), instanceable = instancing && !out.clips.length;
  const physRecs = new Set((out.physics?.bodies ?? []).flatMap((b) => [b.rec, ...b.colliders.map((c) => c.rec)]));
  const plain = (rec) => rec.mesh !== undefined && !rec.bound && meshAt[rec.mesh] !== undefined && !rec.kids.some((q) => q.drawn) && rec.light === undefined
    && !rec.hidden && !rec.place && !rec.liveClip && !joints.has(rec) && !physRecs.has(rec);
  let instanced = false;
  const kidsOf = (recs) => {
    if (!instanceable) return recs.map(copyOf);
    const groups = new Map();
    for (const rec of recs) if (plain(rec)) (groups.get(rec.mesh) ?? groups.set(rec.mesh, []).get(rec.mesh)).push(rec);
    const out = [], done = new Set();
    for (const rec of recs) {
      const g = plain(rec) ? groups.get(rec.mesh) : null;
      if (!g || g.length < 2) { out.push(copyOf(rec)); continue; }
      if (done.has(g)) continue;
      done.add(g);
      const acc = (k, type) => add('accessors', { bufferView: view(new Float32Array(g.flatMap((q) => q.node[k]))), componentType: 5126, count: g.length, type });
      const i = add('nodes', { mesh: meshAt[rec.mesh], extensions: { [GPU_INSTANCING]: { attributes: { TRANSLATION: acc('translation', 'VEC3'), ROTATION: acc('rotation', 'VEC4'), SCALE: acc('scale', 'VEC3') } } } });
      g.forEach((q) => nodeOf.set(q, i));
      out.push(i);
      instanced = true;
    }
    return out;
  };
  const copyOf = (rec) => {
    const kids = kidsOf(rec.kids.filter((r) => r.drawn)), n = rec.node, b = {};
    if (rec.name !== undefined) b.name = rec.name;
    if (rec.mesh !== undefined && !rec.bound && meshAt[rec.mesh] !== undefined) b.mesh = meshAt[rec.mesh];
    if (rec.light !== undefined) b.extensions = { [KHR_LIGHTS]: { light: rec.light } };
    if (rec.hidden) b.extensions = { ...b.extensions, [KHR_NV]: { visible: false } };
    if (rec.place) b.extensions = { ...b.extensions, ...placeExt(rec.place) };
    if (rec.liveClip) b.extensions = { ...b.extensions, [JIG_CLIP]: rec.clipSpec }; // D-263
    if (rec.credit) b.extensions = { ...b.extensions, [XMP]: { packet: packetOf(rec.credit) } }; // D-303
    for (const [k, id] of [['translation', '0,0,0'], ['rotation', '0,0,0,1'], ['scale', '1,1,1']]) if (String(n[k]) !== id) b[k] = n[k];
    if (kids.length) b.children = kids;
    const i = add('nodes', b);
    nodeOf.set(rec, i);
    if (rec.k !== undefined) copyIndex.set(i, rec.k);
    return i;
  };
  const copyIndex = new Map(); // baked copy node -> its repeat index, for D-352's names
  const bound = new Set(drawn.filter((rec) => !rec.foreign && rec.mesh !== undefined && rec.bound).map((rec) => rec.i));
  for (const [i, n] of out.nodes.entries()) {
    if (!n || n.repeated) continue;
    if (n.mesh !== undefined && !bound.has(i) && meshAt[n.mesh] !== undefined) d.nodes[i].mesh = meshAt[n.mesh]; // an empty shape: no mesh (D-197)
    for (const k of ['name', 'translation', 'rotation', 'scale']) if (twin(n.jig, k) !== undefined) d.nodes[i][k] = n[k];
    if (n.light !== undefined) d.nodes[i].extensions[KHR_LIGHTS] = { light: n.light };
    if (!n.visible) d.nodes[i].extensions[KHR_NV] = { visible: false }; // D-130: the twin of visible
  }
  // Draft f23 (D-113): placed documents' lights join the document's own, marked baked.
  if (out.lights.length) {
    const own = d.extensions[KHR_LIGHTS]?.lights ?? [];
    d.extensions[KHR_LIGHTS] = { ...d.extensions[KHR_LIGHTS], lights: [...own, ...out.lights.slice(own.length).map((l) => ({ ...l, extensions: { ...l.extensions, [EXT]: { baked: true } } }))] };
    if (!d.extensionsUsed.includes(KHR_LIGHTS)) d.extensionsUsed.push(KHR_LIGHTS);
  }
  const place = (recs) => {
    const copies = new Map(); // parent node -> its drawn copies, in order (D-299 groups them)
    recs.forEach((rec) => {
      if (!rec.rep && !rec.foreign) {
        nodeOf.set(rec, rec.i);
        if (rec.place && rec.drawn) Object.assign(d.nodes[rec.i].extensions, placeExt(rec.place)); // draft f36
        if (rec.liveClip) d.nodes[rec.i].extensions[JIG_CLIP] = rec.clipSpec; // D-263
        if (rec.credit) d.nodes[rec.i].extensions[XMP] = { packet: packetOf(rec.credit) }; // D-303
        return place(rec.kids);
      }
      if (!rec.drawn) return;
      const at = nodeOf.get(rec.parent) ?? rec.i;
      if (!instanceable) (d.nodes[at].children ??= []).push(copyOf(rec)); // in tree order, as before D-299
      else (copies.get(at) ?? copies.set(at, []).get(at)).push(rec);
    });
    for (const [at, list] of copies) (d.nodes[at].children ??= []).push(...kidsOf(list));
  };
  const parents = (recs, parent) => recs.forEach((rec) => { if (rec.foreign && !parent?.foreign) rec.parent = parent; parents(rec.kids, rec); });
  parents(out.tree, null);
  place(out.tree);
  // D-352: copies of one parent with equal names get their repeat index appended, so a host that keeps names unique
  // among siblings (Godot, Blender) finds each by its own name, not by the order it renamed them in.
  for (const n of d.nodes ?? []) {
    const named = new Map();
    for (const c of n?.children ?? []) if (copyIndex.has(c) && d.nodes[c].name !== undefined) (named.get(d.nodes[c].name) ?? named.set(d.nodes[c].name, []).get(d.nodes[c].name)).push(c);
    for (const list of named.values()) if (list.length > 1) for (const c of list) d.nodes[c].name = `${d.nodes[c].name} ${copyIndex.get(c)}`;
  }
  if (drawn.some((rec) => rec.hidden) && !d.extensionsUsed.includes(KHR_NV)) d.extensionsUsed.push(KHR_NV);
  if (instanced) { // D-299: without it a viewer would draw one copy, so it is required
    if (!d.extensionsUsed.includes(GPU_INSTANCING)) d.extensionsUsed.push(GPU_INSTANCING);
    if (!(d.extensionsRequired ??= []).includes(GPU_INSTANCING)) d.extensionsRequired.push(GPU_INSTANCING);
  }
  if (out.physics) writePhysics(d, out.physics, (rec) => (rec ? nodeOf.get(rec) : undefined), meshAt, add, view);
  // Draft f36 (sketch): placement as evaluated values, so a host that runs no JIG reader has them.
  const { items: _, ...model } = out.placement;
  if (Object.keys(model).length) d.extensions[JIG_PLACEMENT] = model;
  for (const e of [JIG_PLACEMENT, OMI_SEAT, JIG_CLIP]) if (JSON.stringify([d.nodes, d.extensions]).includes(`"${e}"`) && !d.extensionsUsed.includes(e)) d.extensionsUsed.push(e);

  // Skins (draft f10, D-77): glTF skins with the joints' baked nodes and inverse bind matrices at this pose. The
  // shapes bound to a skin are one baked mesh, a primitive per shape, in model space at the bind pose, each vertex
  // bound to its joint with weight 1, drawn by a baked root node of the default scene. D-230: a shape under a
  // `visible` (toggle) is a skinned mesh of its own on a baked node under its node, so the visibility there hides it.
  const geoms = {};
  out.skins.forEach((joints, s) => {
    if (!joints.length) return;
    const shapes = out.skinned.filter((x) => x.rec.bound.skin === s);
    const ibm = new Float32Array(joints.flatMap((j, k) => invert(out.restJoints?.[s][k] ?? j.world))); // at the bind pose (D-146)
    const inverseBindMatrices = add('accessors', { bufferView: view(ibm), componentType: 5126, count: joints.length, type: 'MAT4' });
    const skin = add('skins', { inverseBindMatrices, joints: joints.map((j) => nodeOf.get(j)) });
    if (!shapes.length) return;
    const prim = (x) => {
      const { g, m, positions, normals } = bindGeo(x, (mi) => (geoms[mi] ??= shapeGeo(out.meshes[mi]))), n = g.positions.length / 3;
      const joint = joints.indexOf(x.rec.bound.rec);
      // D-97: a mirroring matrix (negative determinant) turns faces inside out once baked into vertices; flip winding back
      const det = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
      const tri = det < 0 ? Uint32Array.from(g.indices, (_, i) => g.indices[i - (i % 3) + [0, 2, 1][i % 3]]) : g.indices;
      const short = n <= 65535;
      const min = [0, 1, 2].map((a) => Math.min(...positions.filter((_, i) => i % 3 === a)));
      const max = [0, 1, 2].map((a) => Math.max(...positions.filter((_, i) => i % 3 === a)));
      const acc = (array, componentType, type, extra = {}) => add('accessors', { bufferView: view(array, 34962), componentType, count: n, type, ...extra });
      const attributes = { POSITION: acc(positions, 5126, 'VEC3', { min, max }), NORMAL: acc(normals, 5126, 'VEC3'),
        TEXCOORD_0: acc(g.uvs, 5126, 'VEC2'),
        ...(materialGroups(out.meshes[x.mesh], g).some((y) => anisotropic(y.m)) && { TANGENT: acc(tangents({ positions, normals, uvs: g.uvs, indices: tri }), 5126, 'VEC4') }),
        JOINTS_0: acc(x.weights?.joints ?? new Uint16Array(4 * n).map((_, i) => (i % 4 ? 0 : joint)), 5123, 'VEC4'),
        WEIGHTS_0: acc(x.weights?.weights ?? new Float32Array(4 * n).map((_, i) => (i % 4 ? 0 : 1)), 5126, 'VEC4') };
      const own = out.meshes[x.mesh]; // f62: a primitive per material, each with the shape's attributes
      return materialGroups(own, { indices: tri }).map(({ m: y, indices: ix }) => {
        const idx = add('accessors', { bufferView: view(short ? Uint16Array.from(ix) : ix, 34963), componentType: short ? 5123 : 5125, count: ix.length, type: 'SCALAR' });
        const mat = matIndex(y), maps = y === own ? variantsOf(x.mesh) : y.stub === undefined ? mapping[y.material] : undefined;
        return { attributes, indices: idx, ...(mat !== undefined && { material: mat }), ...(maps && { extensions: { [KHR_VARIANTS]: { mappings: maps } } }) };
      });
    };
    // D-322: a skinned mesh's targets, every one on each of its primitives (zeros where a shape does not move)
    const skinMesh = (xs) => {
      const per = xs.map(prim), names = out.expressions.map((e) => e.name).filter((nm) => xs.some((x) => skinTargets.get(x)?.some((t) => t.name === nm)));
      if (names.length) xs.forEach((x, k) => {
        const n = per[k][0].attributes, count = d.accessors[n.POSITION].count;
        const targets = names.map((nm) => {
          const t = skinTargets.get(x)?.find((y) => y.name === nm), dp = t?.dp ?? new Float32Array(3 * count);
          return { POSITION: add('accessors', { bufferView: view(dp, 34962), componentType: 5126, count, type: 'VEC3', ...rangeOf(dp) }),
            ...(t?.dn && { NORMAL: add('accessors', { bufferView: view(t.dn, 34962), componentType: 5126, count, type: 'VEC3' }) }) };
        });
        for (const p of per[k]) p.targets = targets; // a shape's primitives share its attributes and targets
      });
      return add('meshes', { primitives: per.flat(), ...(names.length && { weights: names.map(() => 0), extras: { targetNames: names } }) });
    };
    const fixed = shapes.filter((x) => !x.rec.toggle);
    if (fixed.length) d.scenes[d.scene].nodes.push(add('nodes', { name: `skin ${s}`, mesh: skinMesh(fixed), skin }));
    for (const x of shapes.filter((y) => y.rec.toggle)) {
      const under = d.nodes[nodeOf.get(x.rec)];
      (under.children ??= []).push(add('nodes', { name: `skin ${s}${x.rec.name === undefined ? '' : ` ${x.rec.name}`}`, mesh: skinMesh([x]), skin }));
    }
  });

  // Draft f30 (D-247): the author's VRMC_vrm gets its humanoid bones, the joint nodes of the roles.
  if (out.character) {
    d.extensions[VRMC] = { ...d.extensions[VRMC],
      humanoid: { humanBones: Object.fromEntries(out.character.roles.toSorted((a, b) => VRM_BONES.indexOf(a.role) - VRM_BONES.indexOf(b.role)).map(({ role, node: i }) => [role, { node: i }])) } };
    if (!d.extensionsUsed.includes(VRMC)) d.extensionsUsed.push(VRMC);
    // Draft f55 (D-316): each expression binds its target, weight 1, on every node drawing a mesh that has it.
    const binds = (name) => d.meshes.flatMap((m, mi) => {
      const t = mi < base.meshes ? -1 : m.extras?.targetNames?.indexOf(name) ?? -1;
      return t < 0 ? [] : d.nodes.flatMap((n, i) => (n.mesh === mi ? [{ node: i, index: t, weight: 1 }] : []));
    });
    const preset = {}, custom = {};
    for (const { name } of out.expressions) (VRM_PRESETS.includes(name) ? preset : custom)[name] = { morphTargetBinds: binds(name) };
    if (out.expressions.length) d.extensions[VRMC].expressions = { ...(Object.keys(preset).length && { preset }), ...(Object.keys(custom).length && { custom }) };
  }

  // Draft f31 (D-153, D-155): each clip as a glTF animation. The document is baked quickly at every key; a node
  // whose translation, rotation or scale changes gets a LINEAR channel, and a material colour or factor, a light's
  // colour or intensity, or a node's visibility that changes gets a KHR_animation_pointer channel.
  // each key bakes the clean recipe: stripping the whole cached document again per key took most of a big bake
  const keyMemo = new Map(); // D-347: every key bake below reads the same recipe, so it keeps the meshes
  const stateAt = (k, cat) => {
    const q = bake(clean, { ...r.baked_values, ...k }, { set: null, files, quick: true, memo: keyMemo }), g = q.gltf, mats = (g.materials ?? []).slice(0, base.materials);
    // a stub's finished material at this bake's index for the same mesh (a quick bake writes no variants before it)
    for (const [mi, qi] of Object.entries(q.matByMesh)) if (qi !== undefined && matByMesh[mi] !== undefined) mats[matByMesh[mi]] = g.materials[qi];
    return animatable({ ...g, materials: mats }, cat);
  };
  // One glTF animation from the document's states at `keys` (values over the baked ones) at `times`; `step`: STEP keys.
  const animate = (name, cat, keys, times, length, extras, step = false) => {
    const states = clipStates(keys, (k) => stateAt(k, cat));
    const s0 = states[0], samplers = [], channels = [];
    const input = add('accessors', { bufferView: view(new Float32Array(times)), componentType: 5126, count: times.length, type: 'SCALAR', min: [0], max: [length] });
    for (const [key, v0] of s0) {
      const series = states.map((st) => st.get(key));
      if (series.every((v) => JSON.stringify(v) === JSON.stringify(v0))) continue;
      need(!key.startsWith('?'), cat, `changes ${key.slice(1)}, which no animation channel is written for`);
      need(series.every((v) => v !== undefined), cat, `changes ${key.split(' ')[1]}, which is not there at every key`);
      const [kind, path] = key.split(' ');
      if (kind === 'rotation') for (let i = 1; i < series.length; i++) { // the short way between keys
        const a = series[i - 1], b = series[i];
        if (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3] < 0) series[i] = b.map((c) => -c);
      }
      const bool = typeof v0 === 'boolean', size = bool || typeof v0 === 'number' ? 1 : v0.length;
      const data = bool ? Uint8Array.from(series, (v) => (v ? 1 : 0)) : new Float32Array(series.flat());
      const output = add('accessors', { bufferView: view(data), componentType: bool ? 5121 : 5126, count: series.length, type: ['SCALAR', 'VEC2', 'VEC3', 'VEC4'][size - 1] });
      samplers.push({ input, output, interpolation: bool || step ? 'STEP' : 'LINEAR' });
      const sampler = samplers.length - 1;
      if (kind === 'pointer') {
        channels.push({ sampler, target: { path: 'pointer', extensions: { [KHR_AP]: { pointer: path } } } });
        const nv = path.match(/^\/nodes\/(\d+)\/extensions\/KHR_node_visibility\/visible$/); // the pointer needs the property there
        if (nv) { const n = d.nodes[+nv[1]]; n.extensions = { ...n.extensions, [KHR_NV]: { visible: n.extensions?.[KHR_NV]?.visible ?? true } }; }
      } else channels.push({ sampler, target: { node: +path, path: kind } });
    }
    if (!channels.length) return; // one that changes nothing writes no animation
    add('animations', { name, samplers, channels, extras });
    const pointers = channels.map((c) => c.target.extensions?.[KHR_AP]?.pointer).filter(Boolean);
    if (pointers.length && !d.extensionsUsed.includes(KHR_AP)) d.extensionsUsed.push(KHR_AP);
    if (pointers.some((q) => q.includes(KHR_NV)) && !d.extensionsUsed.includes(KHR_NV)) d.extensionsUsed.push(KHR_NV);
  };
  if (!quick) for (const clip of out.clips) animate(clip.name, `/extensions/${EXT}/clips/${clip.name}`, clip.keys, clip.times, clip.length, { loop: clip.loop });
  // D-356: a track per live parameter a clip drives, time 0..1 over min..max, so a host without a reader sets the
  // parameter by seeking it; tracks are additive over the baked values, which the bake checks pair by pair.
  if (!quick) {
    const driven = new Set(out.clips.flatMap((c) => Object.keys(c.keys[0] ?? {})));
    const tracked = Object.entries(out.params).filter(([k, P]) => driven.has(k) && P.live !== false && P.track !== false && P.type !== 'color' && P.type !== 'choice' && (P.type === 'bool' || P.max > P.min));
    const ends = (P) => (P.type === 'bool' ? [false, true] : [P.min, P.max]);
    const base0 = tracked.length > 1 ? stateAt({}, `/extensions/${EXT}/params`) : null;
    tracked.forEach(([a, A], i) => tracked.slice(i + 1).forEach(([b, B]) => {
      for (const x of ends(A)) for (const y of ends(B)) {
        const at = `/extensions/${EXT}/params/${a}`, sa = stateAt({ [a]: x }, at), sb = stateAt({ [b]: y }, at), sab = stateAt({ [a]: x, [b]: y }, at);
        for (const [key, v0] of base0) {
          const why = notAdditive(key, v0, sa.get(key), sb.get(key), sab.get(key));
          need(!why, at, `its track and ${b}'s do not add up at ${a} = ${x}, ${b} = ${y}: ${key} ${why}; set "track": false on one of them (D-356)`);
        }
      }
    }));
    for (const [k, P] of tracked) {
      const bool = P.type === 'bool', int = P.type === 'int', n = bool ? 1 : int ? P.max - P.min : P.track ?? 32;
      const vals = Array.from({ length: n + 1 }, (_, i) => (bool ? i === 1 : int ? P.min + i : P.min + (i / n) * (P.max - P.min)));
      try { animate(`param ${k}`, `/extensions/${EXT}/params/${k}`, vals.map((v) => ({ [k]: v })), vals.map((_, i) => i / n), 1, { param: k, min: bool ? 0 : P.min, max: bool ? 1 : P.max }, bool || int); }
      catch (e) { need(false, `/extensions/${EXT}/params/${k}/track`, `the track runs ${k} over its whole range: ${e.message}; narrow its min..max or set "track": false (D-356)`); }
    }
  }

  // Draft f56 (D-324, D-325): each placed plain glTF copied in, once per asset: buffers (after the bake's own, written
  // below), views, accessors, samplers, images, textures, materials and meshes; its node subtree and animations once
  // per placing node. A relative uri is made relative to the outermost document, a data: one stays.
  const assetBuffers = [], copied = new Map();
  const copyAsset = (m) => {
    const a = m.doc, off = {}, at = (k) => (off[k] = d[k]?.length ?? 0);
    const rel = (u) => (typeof u === 'string' && !u.startsWith('data:') ? joinUri(m.dir ?? '', u) : u);
    const bufAt = base.buffers + 1 + assetBuffers.length;
    for (const b of a.buffers ?? []) assetBuffers.push({ ...b, uri: rel(b.uri) });
    at('bufferViews'); for (const v of a.bufferViews ?? []) add('bufferViews', { ...v, buffer: bufAt + v.buffer });
    const bv = (i) => (i === undefined ? undefined : off.bufferViews + i);
    at('accessors'); for (const x of a.accessors ?? []) add('accessors', { ...x, ...(x.bufferView !== undefined && { bufferView: bv(x.bufferView) }),
      ...(x.sparse && { sparse: { ...x.sparse, indices: { ...x.sparse.indices, bufferView: bv(x.sparse.indices.bufferView) }, values: { ...x.sparse.values, bufferView: bv(x.sparse.values.bufferView) } } }) });
    at('samplers'); for (const x of a.samplers ?? []) add('samplers', x);
    at('images'); for (const x of a.images ?? []) add('images', { ...x, ...(x.uri !== undefined && { uri: rel(x.uri) }), ...(x.bufferView !== undefined && { bufferView: bv(x.bufferView) }) });
    // shortcut: texture extensions (KHR_texture_basisu, EXT_texture_webp) keep their source index; upgrade when an asset has one
    at('textures'); for (const x of a.textures ?? []) add('textures', { ...x, ...(x.source !== undefined && { source: off.images + x.source }), ...(x.sampler !== undefined && { sampler: off.samplers + x.sampler }) });
    const tex = (v) => (Array.isArray(v) ? v.map(tex) : isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /Texture$/.test(k) && isObj(x) && Number.isInteger(x.index) ? { ...tex(x), index: off.textures + x.index } : tex(x)])) : v);
    at('materials'); for (const x of a.materials ?? []) add('materials', tex(x));
    const meshes = new Map(); // material swaps -> mesh index list
    const meshesFor = (swap) => {
      const key = JSON.stringify([...swap].map(([i, mm]) => [i, matIndex(mm)]));
      if (!meshes.has(key)) meshes.set(key, (a.meshes ?? []).map((x) => add('meshes', { ...x, primitives: x.primitives.map((p) => ({ ...p,
        attributes: Object.fromEntries(Object.entries(p.attributes).map(([k, i]) => [k, off.accessors + i])),
        ...(p.indices !== undefined && { indices: off.accessors + p.indices }),
        ...(p.material !== undefined && { material: swap.has(p.material) ? matIndex(swap.get(p.material)) : off.materials + p.material }),
        ...(p.targets && { targets: p.targets.map((t) => Object.fromEntries(Object.entries(t).map(([k, i]) => [k, off.accessors + i]))) }) })) })));
      return meshes.get(key);
    };
    for (const e of [...(a.extensionsUsed ?? [])]) if (!d.extensionsUsed.includes(e)) d.extensionsUsed.push(e);
    for (const e of a.extensionsRequired ?? []) if (!(d.extensionsRequired ??= []).includes(e)) d.extensionsRequired.push(e);
    return { off, meshesFor };
  };
  for (const { rec, model, swap } of out.assets) {
    const m = out.models[model], a = m.doc;
    if (!copied.has(model)) copied.set(model, copyAsset(m));
    const { off, meshesFor } = copied.get(model), ms = meshesFor(swap), nodeAt = new Map();
    const copyNode = (i) => {
      const { children, mesh, camera: _, skin: __, ...n } = a.nodes[i], kids = (children ?? []).map(copyNode);
      const j = add('nodes', { ...n, ...(mesh !== undefined && { mesh: ms[mesh] }), ...(kids.length && { children: kids }) });
      nodeAt.set(i, j);
      return j;
    };
    const under = d.nodes[nodeOf.get(rec)];
    (under.children ??= []).push(...out.models[model].roots.map(copyNode));
    for (const an of a.animations ?? []) {
      const channels = an.channels.filter((ch) => nodeAt.has(ch.target?.node)).map((ch) => ({ ...ch, target: { ...ch.target, node: nodeAt.get(ch.target.node) } }));
      if (channels.length) add('animations', { ...an, channels, samplers: an.samplers.map((sp) => ({ ...sp, input: off.accessors + sp.input, output: off.accessors + sp.output })) });
    }
  }

  // Draft f57 (D-313, D-318, D-320): each shown node with `on_select` (not a placed document's) gets a KHR_interactivity
  // pair: event/onSelect on its baked node -> animation/start of its clip from 0, to the clip's length (a loop: forever).
  const selects = [];
  if (!quick) (function all(recs) { for (const x of recs) { if (x.onSelect !== undefined && !x.foreign && x.drawn) selects.push(x); all(x.kids); } })(out.tree);
  if (selects.length) {
    const nodes = [], decl = [{ op: 'event/onSelect', extension: KHR_SELECT, outputValueSockets: { selectedNode: { type: 1 }, controllerIndex: { type: 2 }, selectionPoint: { type: 3 }, selectionRayOrigin: { type: 3 }, event: { type: 1 } } },
      { op: 'animation/start' }];
    for (const x of selects) {
      const clip = out.clips.find((c) => c.name === x.onSelect), a = (d.animations ?? []).findIndex((an, i) => i >= base.animations && an.name === clip.name);
      need(a >= 0, `/nodes/${x.i}/extensions/${EXT}/on_select/play`, `the clip "${clip.name}" changes nothing, so it has no animation to play`);
      let end = { type: 0, value: [clip.length] };
      if (clip.loop) { if (decl.length < 3) decl.push({ op: 'math/Inf' }); end = { node: nodes.push({ declaration: 2 }) - 1, socket: 'value' }; }
      const start = { declaration: 1, values: { animation: { type: 1, value: [`/animations/${a}`] }, startTime: { type: 0, value: [0] }, endTime: end, speed: { type: 0, value: [1] } } };
      nodes.push({ declaration: 0, configuration: { nodeIndex: { value: [nodeOf.get(x)] } }, flows: { out: { node: nodes.length + 1, socket: 'in' } } }, start);
    }
    d.extensions[KHR_INTERACT] = { graphs: [{ types: [{ signature: 'float' }, { signature: 'ref' }, { signature: 'int' }, { signature: 'float3' }], declarations: decl, nodes }], graph: 0 };
    for (const e of [KHR_INTERACT, KHR_SELECT]) if (!d.extensionsUsed.includes(e)) d.extensionsUsed.push(e);
  }

  // every extension a material or camera uses, the skinned shapes' materials and variant copies included (D-244)
  for (const e of extsIn([d.materials, d.cameras])) if (e !== EXT && !d.extensionsUsed.includes(e)) d.extensionsUsed.push(e);
  const bin = new Uint8Array(offset);
  let at = 0;
  for (const c of chunks) { bin.set(c, at); at += c.byteLength; }
  // glTF wants byteLength >= 1: a document that draws nothing (a material library) gets no buffer of its own
  // (placed assets' buffers are numbered after it: then 4 zero bytes hold its place)
  const own = bin.byteLength ? bin : assetBuffers.length ? new Uint8Array(4) : null;
  if (own) add('buffers', { byteLength: own.byteLength, uri: uri ?? `data:application/octet-stream;base64,${base64(own)}` });
  for (const b of assetBuffers) add('buffers', b); // draft f56: after the bake's own, as copyAsset numbered them
  if (Array.isArray(d.extensionsUsed)) d.extensionsUsed = [...ownExts, ...d.extensionsUsed.filter((e) => !ownExts.includes(e)).sort()];
  // Draft f23 (D-110): the cache-only arrays go last in the file, so the recipe reads first.
  const last = ['meshes', 'accessors', 'bufferViews', 'buffers'];
  const gltf = Object.fromEntries([...Object.entries(d).filter(([k]) => !last.includes(k)), ...last.filter((k) => d[k]).map((k) => [k, d[k]])]);
  return { gltf, bin: own ?? bin, matByMesh };
}

// A VEC3 accessor's min and max.
const rangeOf = (P) => {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i++) { const a = i % 3; if (P[i] < min[a]) min[a] = P[i]; if (P[i] > max[a]) max[a] = P[i]; }
  return { min, max };
};

// Draft f44 (D-232, D-252): the number parameters marked `"morph": true`, written as morph targets. Each must be bake and,
// read at its min, its max and the baked value (half way when the baked value is an end), keep the meshes' list,
// triangles and uvs, move every baked unskinned mesh's positions and normals along one straight line through the three,
// and change nothing else the bake writes from shapes (skinned shapes, joints, physics, placement); else an error at its
// `morph`. Moved all at once they must give the sum of their moves. mesh index -> [{ name, dp, dn }]: the move per unit of the parameter (dn null when the
// normals stay); the bake writes them as targets named in extras.targetNames, weight = value - baked value.
const NUMBER = /-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi;
const plain = (v) => { // records by their path: they link to each other (bound joints, kids)
  const seen = new WeakSet();
  return JSON.stringify(v, (_, x) => {
    if (ArrayBuffer.isView(x)) return Array.from(x);
    if (x && typeof x === 'object') { if (Array.isArray(x.kids)) return `rec ${x.i}.${x.k ?? 0}`; if (seen.has(x)) return '[seen]'; seen.add(x); }
    return x;
  });
};
// what a morph target may not change: skinned shapes, joints, placement
// D-336: physics is not in it: a morph target keeps the baked physics, as an expression does (D-328)
const sign = (o) => plain([o.skinned.map((x) => [x.mesh, x.matrix]), o.skins.map((js) => js.map((j) => j.world)), o.placement]);

// Draft f55 (D-321): each expression one morph target per mesh it moves, the shapes read at its values minus the baked
// shapes; the read must keep the meshes' list, triangles and uvs and what `sign` covers. mesh index -> [{ name, dp, dn }].
function expressionTargets(d, out, used, files) {
  const memo = new Map(); // D-347: meshes no expression changes are built once
  const res = new Map(), skinned = new Map(), values = Object.fromEntries(Object.entries(out.params).map(([k, p]) => [k, p.value]));
  const s0 = plain([out.skinned.map((y) => y.mesh), out.skins.map((js) => js.map((j) => j.world)), out.placement]);
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  for (const { name, values: vs } of out.expressions) {
    const at = `/extensions/${EXT}/expressions/${name}`, no = (why) => need(false, at, why);
    for (const k of Object.keys(vs)) need(!out.params[k].live, `${at}/${k}`, 'is a live parameter: an expression needs bake parameters (a live one changes no baked mesh)');
    let o;
    try { o = read(d, { ...values, ...vs }, { files, memo, physics: false }); } catch (e) { no(`the document does not read at these values: ${e.message}`); }
    // D-328: shapes may move (a moved skinned shape is part of the target); joints, the shape list and placement may not; physics stays the baked one
    const frame = (x) => plain([x.skinned.map((y) => y.mesh), x.skins.map((js) => js.map((j) => j.world)), x.placement]);
    if (o.meshes.length !== out.meshes.length || frame(o) !== s0) no('it changes the list of meshes or skinned shapes, a joint or placement');
    let moved = false;
    for (const mi of used) {
      if (plain(o.meshes[mi]) === plain(out.meshes[mi])) continue;
      const a = geometry(out.meshes[mi]), b = geometry(o.meshes[mi]);
      if (!same(a.indices, b.indices) || a.positions.length !== b.positions.length) no(`it changes the triangles of mesh ${mi}`); // D-328: uvs stay the baked ones
      const dp = b.positions.map((x, i) => x - a.positions[i]), dn = b.normals.map((x, i) => x - a.normals[i]);
      if (!dp.some((x) => Math.abs(x) > 1e-7) && !dn.some((x) => Math.abs(x) > 1e-7)) continue;
      moved = true;
      if (!res.has(mi)) res.set(mi, []);
      res.get(mi).push({ name, dp, dn: dn.some((x) => x !== 0) ? dn : null });
    }
    // D-322: skinned shapes in bind space, matched by their order (the same across reads, D-230)
    out.skinned.forEach((x, k) => {
      const y = o.skinned[k];
      if (!x.rec.drawn) return;
      const a = bindGeo(x, (mi) => geometry(out.meshes[mi])), b = bindGeo(y, (mi) => geometry(o.meshes[mi]));
      if (!same(a.g.indices, b.g.indices) || a.positions.length !== b.positions.length) no(`it changes the triangles of the shape of node ${x.node}`);
      const dp = b.positions.map((v, i) => v - a.positions[i]), dn = b.normals.map((v, i) => v - a.normals[i]);
      if (!dp.some((v) => Math.abs(v) > 1e-7) && !dn.some((v) => Math.abs(v) > 1e-7)) return;
      moved = true;
      if (!skinned.has(x)) skinned.set(x, []);
      skinned.get(x).push({ name, dp, dn: dn.some((v) => v !== 0) ? dn : null });
    });
    if (!moved) no('it moves no baked mesh');
  }
  return { meshes: res, skinned };
}

// A skinned shape's triangles in model space at the bind pose (D-146): its blended rest geometry, or its mesh's under
// its bind matrix (normals by the inverse transpose). geo(mesh index) gives a mesh's triangles.
function bindGeo(x, geo) {
  const g = x.restGeo ?? geo(x.mesh), n = g.positions.length / 3, m = x.restGeo ? IDENTITY : x.rest ?? x.matrix;
  const nm = inverse3([0, 1, 2].map((rw) => [0, 1, 2].map((c) => m[c * 4 + rw]))) ?? [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const positions = new Float32Array(3 * n), normals = new Float32Array(3 * n);
  for (let v = 0; v < n; v++) {
    const [px, py, pz] = g.positions.subarray(3 * v, 3 * v + 3), [qx, qy, qz] = g.normals.subarray(3 * v, 3 * v + 3);
    for (let a = 0; a < 3; a++) positions[3 * v + a] = m[a] * px + m[4 + a] * py + m[8 + a] * pz + m[12 + a];
    const w = [0, 1, 2].map((a) => nm[0][a] * qx + nm[1][a] * qy + nm[2][a] * qz), l = JM.hypot(...w) || 1;
    for (let a = 0; a < 3; a++) normals[3 * v + a] = w[a] / l;
  }
  return { g, m, positions, normals };
}
function morphs(d, out, used, files) {
  const r = d.extensions[EXT], base = out.params, res = new Map();
  const values = Object.fromEntries(Object.entries(base).map(([k, p]) => [k, p.value]));
  const s0 = sign(out), same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const tolOf = (A, C) => { let size = 0; for (let i = 0; i < A.length; i++) size = Math.max(size, Math.abs(A[i]), Math.abs(C[i])); return 1e-6 * size + 1e-7; };
  const cands = [];
  for (const [k, p] of Object.entries(base)) {
    const rp = r.params[k], mat = `/extensions/${EXT}/params/${k}/morph`, no = (why) => need(false, mat, why);
    if (rp.morph !== true) continue;
    if (p.live) no('the parameter is live: a host sets it with a JIG reader, no morph target needed');
    const v0 = p.value, lo = rp.min, hi = rp.max;
    if (!(hi > lo)) no('needs max > min');
    const vs = [lo, v0 === lo || v0 === hi ? (lo + hi) / 2 : v0, hi];
    let outs;
    try { outs = vs.map((v) => (v === v0 ? out : read(d, { ...values, [k]: v }, { files }))); } catch (e) { no(`the document does not read at every value: ${e.message}`); }
    if (outs.some((o) => o.meshes.length !== out.meshes.length || sign(o) !== s0)) no('it changes the list of meshes, a skinned shape, a joint, physics or placement');
    const moves = new Map(), t = (vs[1] - vs[0]) / (vs[2] - vs[0]);
    const line = (A, B, C) => { // B on the line A..C at t: the move per unit, null when nothing moves, undefined off the line
      const tol = tolOf(A, C), D = new Float32Array(A.length);
      let moved = false;
      for (let i = 0; i < A.length; i++) {
        if (Math.abs(A[i] + t * (C[i] - A[i]) - B[i]) > tol) return undefined;
        D[i] = (C[i] - A[i]) / (vs[2] - vs[0]);
        if (Math.abs(C[i] - A[i]) > tol) moved = true;
      }
      return moved ? D : null;
    };
    let ok = true;
    for (const mi of used) { // a mesh whose evaluated recipe stays is not built; the first one off the line ends the search
      const recs = outs.map((o) => plain(o.meshes[mi])), key = plain(out.meshes[mi]);
      if (recs.every((x) => x === key)) continue;
      // shortcut: its recipe's numbers must lie on the line too before any triangles are built (a curve of them could still
      // give straight triangles; such a parameter is refused); upgrade if a model needs one
      const nums = recs.map((x) => x.match(NUMBER) ?? []), words = recs.map((x) => x.replace(NUMBER, '#'));
      if (!words.every((w) => w === words[0]) || !nums.every((n) => n.length === nums[0].length) || line(nums[0].map(Number), nums[1].map(Number), nums[2].map(Number)) === undefined) { ok = false; break; }
      const g = geometry(out.meshes[mi]), [a, b, c] = outs.map((o) => geometry(o.meshes[mi]));
      if (![a, b, c].every((x) => same(x.indices, g.indices) && x.positions.length === g.positions.length)) { ok = false; break; } // uvs stay the baked ones (D-336)
      const dp = line(a.positions, b.positions, c.positions), dn = dp === undefined ? undefined : line(a.normals, b.normals, c.normals);
      if (dp === undefined || dn === undefined) { ok = false; break; }
      if (dp || dn) moves.set(mi, { dp: dp ?? new Float32Array(a.positions.length), dn });
    }
    if (!ok) no('it does not move the meshes along a straight line (or changes their triangles or uvs)');
    if (!moves.size) no('it moves no baked mesh');
    cands.push({ name: k, moves, v0, step: (hi - lo) / 2 });
  }
  // They add up: all moved at once (each by half its range) against the sum of their moves, on every mesh.
  const sums = (list) => {
    let o;
    try { o = read(d, { ...values, ...Object.fromEntries(list.map((c) => [c.name, c.v0 + c.step])) }, { files }); } catch { return false; }
    return [...new Set(list.flatMap((c) => [...c.moves.keys()]))].every((mi) => {
      const a = geometry(out.meshes[mi]), b = o.meshes[mi] && geometry(o.meshes[mi]);
      if (!b || !same(b.indices, a.indices)) return false;
      const tol = tolOf(a.positions, b.positions);
      for (let i = 0; i < a.positions.length; i++) {
        let want = a.positions[i];
        for (const c of list) { const m = c.moves.get(mi); if (m) want += c.step * m.dp[i]; }
        if (Math.abs(want - b.positions[i]) > tol) return false;
      }
      return true;
    });
  };
  need(cands.length < 2 || sums(cands), `/extensions/${EXT}/params/${cands[0]?.name}/morph`, `the morph parameters ${cands.map((c) => c.name).join(', ')} do not add up: moved at once they give other shapes than the sum of their moves`);
  for (const c of cands) for (const [mi, m] of c.moves) { if (!res.has(mi)) res.set(mi, []); res.get(mi).push({ name: c.name, ...m }); }
  return res;
}

// Triangles of a recipe mesh: { positions, normals, uvs, indices } (Float32Array x 3, Uint32Array). uvs are
// Draft f59 (D-341): glTF TANGENT (vec4) from a shape's own uv directions: per triangle the direction of rising u and
// of rising v, summed at each corner; xyz the u direction made square to the normal, w the sign glTF's bitangent
// cross(normal, tangent) * w needs to point where v falls (up the image), as glTF's MikkTSpace convention. A vertex
// whose triangles have no u direction takes any direction square to its normal.
export function tangents({ positions, normals, uvs, indices }) {
  const n = positions.length / 3, t = new Float64Array(3 * n), b = new Float64Array(3 * n), out = new Float32Array(4 * n);
  for (let k = 0; k < indices.length; k += 3) {
    const [i, j, l] = [indices[k], indices[k + 1], indices[k + 2]];
    const e1 = [0, 1, 2].map((a) => positions[3 * j + a] - positions[3 * i + a]), e2 = [0, 1, 2].map((a) => positions[3 * l + a] - positions[3 * i + a]);
    const du1 = uvs[2 * j] - uvs[2 * i], dv1 = uvs[2 * j + 1] - uvs[2 * i + 1], du2 = uvs[2 * l] - uvs[2 * i], dv2 = uvs[2 * l + 1] - uvs[2 * i + 1];
    const r = du1 * dv2 - du2 * dv1;
    if (!r) continue;
    for (const v of [i, j, l]) for (let a = 0; a < 3; a++) { t[3 * v + a] += (e1[a] * dv2 - e2[a] * dv1) / r; b[3 * v + a] += (e2[a] * du1 - e1[a] * du2) / r; }
  }
  for (let v = 0; v < n; v++) {
    const nn = [0, 1, 2].map((a) => normals[3 * v + a]), tv = [0, 1, 2].map((a) => t[3 * v + a]);
    const dot = tv[0] * nn[0] + tv[1] * nn[1] + tv[2] * nn[2];
    let x = tv.map((c, a) => c - nn[a] * dot), len = JM.hypot(...x);
    if (len < 1e-12) { x = Math.abs(nn[0]) < 0.9 ? [0, -nn[2], nn[1]] : [nn[2], 0, -nn[0]]; len = JM.hypot(...x) || 1; } // square to the normal
    x = x.map((c) => c / len);
    const c = [nn[1] * x[2] - nn[2] * x[1], nn[2] * x[0] - nn[0] * x[2], nn[0] * x[1] - nn[1] * x[0]];
    out.set([...x, c[0] * b[3 * v] + c[1] * b[3 * v + 1] + c[2] * b[3 * v + 2] < 0 ? 1 : -1], 4 * v);
  }
  return out;
}

// TEXCOORD_0 in glTF's convention (draft f11, D-80): `"uv": "fit"` (default) fractions 0..1 of the shape, "meters"
// the same layout in meters.
const NO_GEOMETRY = { positions: new Float32Array(0), normals: new Float32Array(0), uvs: new Float32Array(0), indices: new Uint32Array(0), faces: new Uint32Array(0) };
// A shape's triangles, built once per shape object (callers only read the arrays), and once per evaluated shape across
// reads: read makes fresh objects each time, so an interned shape also finds its triangles by its JSON (SHAPE_KEY).
const GEOMETRY = new WeakMap(), SHAPE_KEY = new WeakMap(), BY_KEY = new Map();
export function geometry(m) {
  let g = GEOMETRY.get(m);
  if (g) return g;
  const key = SHAPE_KEY.get(m);
  g = (key !== undefined && BY_KEY.get(key)) || (m.clip ? cutGeometry(m) : buildGeometry(m)); // D-216
  GEOMETRY.set(m, g);
  if (key !== undefined) { BY_KEY.delete(key); BY_KEY.set(key, g); if (BY_KEY.size > 20000) BY_KEY.delete(BY_KEY.keys().next().value); } // least recently used goes first (a Map keeps insertion order)
  return g;
}
// A shape built only to check that it can be (D-66), keyed by its content so the next read finds it built (D-347:
// a live change rebuilds no geometry).
const checkGeometry = (m) => { SHAPE_KEY.set(m, `check ${JSON.stringify(m)}`); return geometry(m); };
function buildGeometry(m) {
  const fit = (m.uv ?? 'fit') === 'fit';
  let g;
  if (m.type === 'loft' || m.type === 'lathe') {
    const { tu, length, ...h } = (m.type === 'loft' ? loftGeometry : latheGeometry)(m, fit);
    g = shell(m.dents ? dent(h, m.dents, tu, length) : h, m.thickness, faceNamesOf({ ...m, clip: undefined, edgeBevel: undefined }).length - 2); // f62: inside, rim
  } else if (m.type === 'extrude') g = extrudeGeometry(m, fit);
  else if (m.type === 'superellipsoid') g = superellipsoidGeometry(m, fit);
  else if (m.type === 'text') g = textGeometry(m, fit);
  else if (m.type === 'combine') g = combineGeometry(m);
  else { const b = m.radius ? roundedBoxGeometry(m.size, m.radius, fit) : boxGeometry(m.size, fit); g = { ...b, indices: Uint32Array.from(b.indices) }; }
  if (m.edgeBevel) g = bevelGeometry(g, m.edgeBevel, faceNamesOf({ ...m, clip: undefined, edgeBevel: undefined }).length); // f65; m.bevel is an extrude's own
  if (m.solid) solidCheck(g, m.solid); // m.solid: the key's JSON path
  return g;
}

// Draft f62 (D-369, D-372): a shape's faces as its generator numbers them, each by its generator name: a box's six
// sides; a loft's side strips, one per section edge, then its start and end (caps or domes); a lathe's side strips per
// profile edge (one for a sphere or capsule, whose profile follows `sides`), then start and end; an extrude's front
// (+z), back, a wall per outline edge, a hole wall per hole edge (front, back, wall for a band, dashes or a
// projection); text front, back, wall; a superellipsoid's one side. A wall (`thickness`) adds inside and rim.
// Every geometry carries `faces`, the face of each triangle.
const BOX_FACES = ['+x', '-x', '+y', '-y', '+z', '-z'];
export function faceNamesOf(m) {
  if (m.clip?.some((c) => c.cap)) return [...faceNamesOf({ ...m, clip: undefined }), ...m.clip.filter((c) => c.cap).map(() => 'cap')]; // f64 (D-389)
  const edgeCount = (pts) => flatten(pts).starts.length;
  const names = m.type === 'box' ? BOX_FACES
    : m.type === 'loft' ? [...Array(edgeCount(m.sections[0].points)).fill('side'), 'start', 'end']
    : m.type === 'lathe' ? [...Array(m.kind === 'sphere' || m.kind === 'capsule' ? 1 : m.profile.length - 1).fill('side'), 'start', 'end']
    : m.type === 'extrude' ? (m.pieces || m.project ? ['front', 'back', 'wall'] : ['front', 'back', ...Array(edgeCount(m.outline)).fill('wall'), ...m.holes.flatMap((h) => Array(edgeCount(h)).fill('hole'))])
    : m.type === 'text' ? ['front', 'back', 'wall']
    : m.type === 'combine' ? m.of.flatMap((o) => faceNamesOf(o.shape)) : ['side']; // f63 (D-380): each operand's, in order
  const all = m.thickness ? [...names, 'inside', 'rim'] : names;
  return m.edgeBevel ? [...all, 'bevel'] : all; // f65 (D-395)
}
// D-371: a shape marked solid must be one closed surface: every edge between two places used by exactly two
// triangles, turning opposite ways. Places are positions to 1 µm, as `dent` and `shell` match them.
function solidCheck(g, at, what = 'the shape is not closed') {
  const P = g.positions, I = g.indices, edges = new Map();
  for (let t = 0; t < I.length; t += 3) {
    const k = [0, 1, 2].map((e) => posKey(P, I[t + e]));
    if (k[0] === k[1] || k[1] === k[2] || k[0] === k[2]) continue; // a sliver with no area joins nothing
    for (let e = 0; e < 3; e++) {
      const a = k[e], b = k[(e + 1) % 3], id = a < b ? `${a}/${b}` : `${b}/${a}`, x = edges.get(id) ?? { n: 0, turn: 0 };
      x.n++; x.turn += a < b ? 1 : -1; edges.set(id, x);
    }
  }
  let open = 0, more = 0, same = 0;
  for (const { n, turn } of edges.values()) { if (n === 1) open++; else if (n > 2) more++; else if (turn) same++; }
  need(edges.size && !open && !more && !same, at, `${what}: ${[open && `${open} open edges`, more && `${more} edges shared by more than two triangles`, same && `${same} edges between triangles facing opposite ways`].filter(Boolean).join(', ') || 'no triangles'}`);
}
const UV = ['fit', 'meters'];

// A flat face's coordinates: (u, v) in its own plane, seen from outside with +v up; fit to its bounds or in meters.
function planarUv(pts, fit) {
  const lo = [0, 1].map((a) => Math.min(...pts.map((p) => p[a]))), hi = [0, 1].map((a) => Math.max(...pts.map((p) => p[a])));
  return pts.map(([u, v]) => (fit ? [(u - lo[0]) / (hi[0] - lo[0] || 1), (hi[1] - v) / (hi[1] - lo[1] || 1)] : [u, -v]));
}

// Draft f48 (D-270): lettering in the Hershey Roman simplex font, printable ASCII 32..126 (a glyph per character, in order).
// Each glyph is a string of coordinate pairs, each letter minus 'R': first its left and right edge, then points, " R"
// lifting the pen; y grows down, cap tops at -12 and the baseline at 9. Read onto a grid of cap height 6, baseline 0.
// The Hershey Fonts were originally created by Dr. A. V. Hershey while working at the U. S. National Bureau of
// Standards. The format of the Font data in this distribution was originally created by James Hurt, Cognition, Inc.,
// 900 Technology Park Drive, Billerica, MA 01821. (Data from rowmans.jhf, kamalmostafa/hershey-fonts.)
const HERSHEY = [
  "JZ", "MWRFRT RRYQZR[SZRY", "JZNFNM RVFVM", "H]SBLb RYBRb RLOZO RKUYU",
  "H\\PBP_ RTBT_ RYIWGTFPFMGKIKKLMMNOOUQWRXSYUYXWZT[P[MZKX",
  "F^[FI[ RNFPHPJOLMMKMIKIIJGLFNFPGSHVHYG[F RWTUUTWTYV[X[ZZ[X[VYTWT",
  "E_\\O\\N[MZMYNXPVUTXRZP[L[JZIYHWHUISJRQNRMSKSIRGPFNGMIMKNNPQUXWZY[[[\\Z\\Y", "MWRHQGRFSGSIRKQL",
  "KYVBTDRGPKOPOTPYR]T`Vb", "KYNBPDRGTKUPUTTYR]P`Nb", "JZRFRR RMIWO RWIMO", "E_RIR[ RIR[R", "MWSZR[QZRYSZS\\R^Q_",
  "E_IR[R", "MWRYQZR[SZRY", "G][BIb", "H\\QFNGLJKOKRLWNZQ[S[VZXWYRYOXJVGSFQF", "H\\NJPISFS[",
  "H\\LKLJMHNGPFTFVGWHXJXLWNUQK[Y[", "H\\MFXFRNUNWOXPYSYUXXVZS[P[MZLYKW", "H\\UFKTZT RUFU[",
  "H\\WFMFLOMNPMSMVNXPYSYUXXVZS[P[MZLYKW", "H\\XIWGTFRFOGMJLOLTMXOZR[S[VZXXYUYTXQVOSNRNOOMQLT", "H\\YFO[ RKFYF",
  "H\\PFMGLILKMMONSOVPXRYTYWXYWZT[P[MZLYKWKTLRNPQOUNWMXKXIWGTFPF",
  "H\\XMWPURRSQSNRLPKMKLLINGQFRFUGWIXMXRWWUZR[P[MZLX", "MWRMQNROSNRM RRYQZR[SZRY", "MWRMQNROSNRM RSZR[QZRYSZS\\R^Q_",
  "F^ZIJRZ[", "E_IO[O RIU[U", "F^JIZRJ[", "I[LKLJMHNGPFTFVGWHXJXLWNVORQRT RRYQZR[SZRY",
  "E`WNVLTKQKOLNMMPMSNUPVSVUUVS RQKOMNPNSOUPV RWKVSVUXVZV\\T]Q]O\\L[JYHWGTFQFNGLHJJILHOHRIUJWLYNZQ[T[WZYYZX RXKWSWUXV",
  "I[RFJ[ RRFZ[ RMTWT", "G\\KFK[ RKFTFWGXHYJYLXNWOTP RKPTPWQXRYTYWXYWZT[K[", "H]ZKYIWGUFQFOGMILKKNKSLVMXOZQ[U[WZYXZV",
  "G\\KFK[ RKFRFUGWIXKYNYSXVWXUZR[K[", "H[LFL[ RLFYF RLPTP RL[Y[", "HZLFL[ RLFYF RLPTP",
  "H]ZKYIWGUFQFOGMILKKNKSLVMXOZQ[U[WZYXZVZS RUSZS", "G]KFK[ RYFY[ RKPYP", "NVRFR[", "JZVFVVUYTZR[P[NZMYLVLT",
  "G\\KFK[ RYFKT RPOY[", "HYLFL[ RL[X[", "F^JFJ[ RJFR[ RZFR[ RZFZ[", "G]KFK[ RKFY[ RYFY[",
  "G]PFNGLIKKJNJSKVLXNZP[T[VZXXYVZSZNYKXIVGTFPF", "G\\KFK[ RKFTFWGXHYJYMXOWPTQKQ",
  "G]PFNGLIKKJNJSKVLXNZP[T[VZXXYVZSZNYKXIVGTFPF RSWY]", "G\\KFK[ RKFTFWGXHYJYLXNWOTPKP RRPY[",
  "H\\YIWGTFPFMGKIKKLMMNOOUQWRXSYUYXWZT[P[MZKX", "JZRFR[ RKFYF", "G]KFKULXNZQ[S[VZXXYUYF", "I[JFR[ RZFR[",
  "F^HFM[ RRFM[ RRFW[ R\\FW[", "H\\KFY[ RYFK[", "I[JFRPR[ RZFRP", "H\\YFK[ RKFYF RK[Y[", "KYOBOb RPBPb ROBVB RObVb",
  "KYKFY^", "KYTBTb RUBUb RNBUB RNbUb", "JZPLRITL RMORJWO RRJR[", "JZJ]Z]", "MWSFRGQIQKRLSKRJ",
  "I\\XMX[ RXPVNTMQMONMPLSLUMXOZQ[T[VZXX", "H[LFL[ RLPNNPMSMUNWPXSXUWXUZS[P[NZLX", "I[XPVNTMQMONMPLSLUMXOZQ[T[VZXX",
  "I\\XFX[ RXPVNTMQMONMPLSLUMXOZQ[T[VZXX", "I[LSXSXQWOVNTMQMONMPLSLUMXOZQ[T[VZXX", "MYWFUFSGRJR[ ROMVM",
  "I\\XMX]W`VaTbQbOa RXPVNTMQMONMPLSLUMXOZQ[T[VZXX", "I\\MFM[ RMQPNRMUMWNXQX[", "NVQFRGSFREQF RRMR[",
  "MWRFSGTFSERF RSMS^RaPbNb", "IZMFM[ RWMMW RQSX[", "NVRFR[", "CaGMG[ RGQJNLMOMQNRQR[ RRQUNWMZM\\N]Q][",
  "I\\MMM[ RMQPNRMUMWNXQX[", "I\\QMONMPLSLUMXOZQ[T[VZXXYUYSXPVNTMQM", "H[LMLb RLPNNPMSMUNWPXSXUWXUZS[P[NZLX",
  "I\\XMXb RXPVNTMQMONMPLSLUMXOZQ[T[VZXX", "KXOMO[ ROSPPRNTMWM", "J[XPWNTMQMNNMPNRPSUTWUXWXXWZT[Q[NZMX",
  "MYRFRWSZU[W[ ROMVM", "I\\MMMWNZP[S[UZXW RXMX[", "JZLMR[ RXMR[", "G]JMN[ RRMN[ RRMV[ RZMV[", "J[MMX[ RXMM[",
  "JZLMR[ RXMR[P_NaLbKb", "J[XMM[ RMMXM RM[X[",
  "KYTBRCQDPFPHQJRKSMSOQQ RRCQEQGRISJTLTNSPORSTTVTXSZR[Q]Q_Ra RQSSUSWRYQZP\\P^Q`RaTb", "NVRBRb",
  "KYPBRCSDTFTHSJRKQMQOSQ RRCSESGRIQJPLPNQPURQTPVPXQZR[S]S_Ra RSSQUQWRYSZT\\T^S`RaPb",
  "F^IUISJPLONOPPTSVTXTZS[Q RISJQLPNPPQTTVUXUZT[Q[O",
];
const GLYPHS = Object.fromEntries(HERSHEY.map((h, k) => {
  const c = (i) => h.charCodeAt(i) - 82, l = c(0), u = 6 / 21, strokes = [[]];
  for (let i = 2; i < h.length; i += 2) if (h[i] === ' ') strokes.push([]); else strokes.at(-1).push([(c(i) - l) * u, (9 - c(i + 1)) * u]);
  return [String.fromCharCode(32 + k), [(c(1) - l) * u, ...strokes.filter((st) => st.length)]];
}));
function text(t, scope, at) {
  need(isObj(t), at, 'must be an object');
  only(t, ['text', 'size', 'depth', 'stroke'], at);
  need(typeof t.text === 'string', `${at}/text`, 'must be a string');
  // {expression} is replaced by its value, as in a node's name template (D-79): text as is (D-212), a number in its
  // format (D-209).
  const str = t.text.replace(/\{([^{}]*)\}/g, (_, b) => {
    const f = b.match(FORMAT), e = f ? b.slice(0, f.index) : b, v = value(e, scope, `${at}/text`);
    need(!Array.isArray(v), `${at}/text`, `"${e}" is a color (vec4); a number or text is needed here`);
    if (typeof v === 'string') { need(!f, `${at}/text`, `"${b}": a number format needs a number, "${e}" is text`); return v; }
    if (!f) return fmt(v);
    const [, zero, width, prec] = f, sign = v < 0 ? '-' : '', s = prec === undefined ? fmt(Math.abs(v)) : Math.abs(v).toFixed(+prec);
    return zero ? sign + s.padStart(+width - sign.length, '0') : (sign + s).padStart(+width);
  });
  need(/\S/.test(str), `${at}/text`, 'must hold a character to draw');
  for (const ch of str) need(Object.hasOwn(GLYPHS, ch), `${at}/text`, `"${ch}" is not in the font (printable ASCII, space to ~)`);
  const size = num(t.size, scope, `${at}/size`), depth = num(t.depth, scope, `${at}/depth`);
  const stroke = t.stroke === undefined ? size / 8 : num(t.stroke, scope, `${at}/stroke`);
  need(size > 0, `${at}/size`, `must be > 0, is ${size}`);
  need(depth > 0, `${at}/depth`, `must be > 0, is ${depth}`);
  need(stroke > 0 && stroke <= size / 2, `${at}/stroke`, `must be > 0 and at most size / 2, is ${stroke}`);
  return { type: 'text', text: str, size, depth, stroke };
}
// Strokes laid out left to right and centred on the origin; each segment a bar and each point a disc, `stroke` wide and
// `depth` deep along z, so strokes have round ends and joints.
function textGeometry(m, fit = true) {
  const u = m.size / 6, gap = m.stroke, strokes = []; // a Hershey advance holds its side bearings; the stroke's width on top
  let x = 0;
  for (const ch of m.text) {
    const [w, ...ss] = GLYPHS[ch];
    for (const st of ss) strokes.push(st.map(([a, b]) => [x + a * u, b * u]));
    x += w * u + gap;
  }
  const r = m.stroke / 2, cx = (x - gap) / 2, cy = 3 * u, z = m.depth / 2;
  const positions = [], normals = [], indices = [], faces = []; // f62: front, back, wall
  const unit2 = (o) => { const d = JM.hypot(o[0], o[1]); return [o[0] / d, o[1] / d, 0]; };
  const prism = (pts, centre) => { // a convex polygon, counter-clockwise seen from +z, as a closed prism; round sides when centre is given
    const n = pts.length;
    for (const s of [1, -1]) {
      const b = positions.length / 3;
      for (const [a, c] of pts) { positions.push(a - cx, c - cy, s * z); normals.push(0, 0, s); }
      for (let k = 1; k < n - 1; k++) { indices.push(...(s > 0 ? [b, b + k, b + k + 1] : [b, b + k + 1, b + k])); faces.push(s > 0 ? 0 : 1); }
    }
    for (let k = 0; k < n; k++) {
      const p = pts[k], q = pts[(k + 1) % n], b = positions.length / 3, flat = unit2([q[1] - p[1], p[0] - q[0]]);
      const np = centre ? unit2([p[0] - centre[0], p[1] - centre[1]]) : flat, nq = centre ? unit2([q[0] - centre[0], q[1] - centre[1]]) : flat;
      for (const [[a, c], nn, s] of [[p, np, 1], [p, np, -1], [q, nq, -1], [q, nq, 1]]) { positions.push(a - cx, c - cy, s * z); normals.push(...nn); }
      indices.push(b, b + 1, b + 2, b, b + 2, b + 3); faces.push(2, 2);
    }
  };
  const seen = new Set();
  for (const st of strokes) {
    for (const [a, c] of st) {
      const key = `${a.toFixed(6)},${c.toFixed(6)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      prism(Array.from({ length: 12 }, (_, k) => [a + r * JM.cos((k * Math.PI) / 6), c + r * JM.sin((k * Math.PI) / 6)]), [a, c]);
    }
    for (let k = 0; k + 1 < st.length; k++) {
      const p = st[k], q = st[k + 1], d = JM.hypot(q[0] - p[0], q[1] - p[1]);
      if (d < 1e-9) continue;
      const o = [((p[1] - q[1]) / d) * r, ((q[0] - p[0]) / d) * r]; // left of p→q
      prism([[p[0] - o[0], p[1] - o[1]], [q[0] - o[0], q[1] - o[1]], [q[0] + o[0], q[1] + o[1]], [p[0] + o[0], p[1] + o[1]]], null);
    }
  }
  // uv projected on the xy plane, over the text's bounds (fit) or in meters (D-80)
  const w = x - gap + m.stroke, h = 6 * u + m.stroke, uvs = [];
  for (let k = 0; k < positions.length; k += 3) uvs.push(fit ? (positions[k] + w / 2) / w : positions[k], fit ? (h / 2 - positions[k + 1]) / h : -positions[k + 1]);
  return { positions: Float32Array.from(positions), normals: Float32Array.from(normals), uvs: Float32Array.from(uvs), indices: Uint32Array.from(indices), faces: Uint32Array.from(faces) };
}

// Box centred on the origin: 6 faces x 4 corners, outward normals, counter-clockwise seen from outside.
function boxGeometry(size, fit = true) {
  const positions = [], normals = [], uvs = [], indices = [], faces = [];
  for (let a = 0; a < 3; a++) for (const s of [1, -1]) {
    const u = (a + 1) % 3, v = (a + 2) % 3, first = positions.length / 3;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]]; // counter-clockwise around +a, since u x v = a
    if (s < 0) corners.reverse();
    for (const [cu, cv] of corners) {
      const p = [0, 0, 0], n = [0, 0, 0];
      p[a] = (s * size[a]) / 2; p[u] = (cu * size[u]) / 2; p[v] = (cv * size[v]) / 2; n[a] = s;
      positions.push(...p); normals.push(...n);
    }
    // seen from outside: u runs along +u on a + face, back along it on a − face
    uvs.push(...planarUv(corners.map(([cu, cv]) => [(s * cu * size[u]) / 2, (cv * size[v]) / 2]), fit).flat());
    indices.push(first, first + 1, first + 2, first, first + 2, first + 3); faces.push(2 * a + (s < 0), 2 * a + (s < 0)); // BOX_FACES
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint16Array(indices), faces: Uint32Array.from(faces) };
}

// Rounded box (D-98): each face a 6 x 6 grid whose outer two rows on each side are half the rounding (0°, 22.5°,
// 45° from the face), so faces meet at 45° with equal positions and normals. A point is the inner box's nearest
// point plus r along the normal; edges are quarter circles of BEVEL_STEPS segments, corners sphere octants.
function roundedBoxGeometry(size, r, fit = true) {
  const positions = [], normals = [], uvs = [], indices = [], faces = [], t = JM.tan(Math.PI / 8);
  // Along a face axis of half-size h: [inner coordinate, normal component before normalizing].
  const steps = (h) => [[-(h - r), -1], [-(h - r), -t], [-(h - r), 0], [h - r, 0], [h - r, t], [h - r, 1]];
  for (let a = 0; a < 3; a++) for (const s of [1, -1]) {
    const u = (a + 1) % 3, v = (a + 2) % 3, first = positions.length / 3, flat = [];
    const su = steps(size[u] / 2), sv = steps(size[v] / 2);
    for (const [iv, dv] of sv) for (const [iu, du] of su) {
      const d = [0, 0, 0], c = [0, 0, 0];
      d[a] = s; d[u] = du; d[v] = dv;
      c[a] = s * (size[a] / 2 - r); c[u] = iu; c[v] = iv;
      const n = norm(d), p = c.map((x, k) => x + r * n[k]);
      positions.push(...p); normals.push(...n); flat.push([s * p[u], p[v]]); // seen from outside, as boxGeometry
    }
    uvs.push(...planarUv(flat, fit).flat());
    for (let j = 0; j < 5; j++) for (let i = 0; i < 5; i++) {
      const q = first + j * 6 + i; // u x v = a: counter-clockwise on a + face, reversed on a − face
      if (s > 0) indices.push(q, q + 1, q + 7, q, q + 7, q + 6);
      else indices.push(q, q + 7, q + 1, q, q + 6, q + 7);
      faces.push(2 * a + (s < 0), 2 * a + (s < 0));
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces) };
}

function base64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

// The one JSON layout for documents and bakes (D-15): anything that fits in 90 columns goes on one line.
export function stringify(v, indent = '') {
  const one = oneLine(v);
  if (v === null || typeof v !== 'object' || indent.length + one.length <= 90) return one;
  const inner = indent + '  ';
  const items = Array.isArray(v)
    ? v.map((x) => inner + stringify(x, inner))
    : Object.entries(v).map(([k, x]) => `${inner}${JSON.stringify(k)}: ${stringify(x, inner)}`);
  return Array.isArray(v) ? `[\n${items.join(',\n')}\n${indent}]` : `{\n${items.join(',\n')}\n${indent}}`;
}
function oneLine(v) {
  if (Array.isArray(v)) return `[${v.map(oneLine).join(', ')}]`;
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  const e = Object.entries(v);
  return e.length ? `{ ${e.map(([k, x]) => `${JSON.stringify(k)}: ${oneLine(x)}`).join(', ')} }` : '{}';
}

// --- Geometry helpers ---

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// glTF TRS to a column-major matrix: scale, then rotation, then translation.
export function compose(t, [x, y, z, w], s) {
  return [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}

export function mul(a, b) {
  const m = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) m[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return m;
}

// Lowest y where the line x = z = 0 enters an instance's shape: a slab test in a box's own space, the
// triangles for other shapes.
function lowestOnAxis(meshes, instances) {
  let low = Infinity;
  const geo = new Map(); // copies share their mesh's geometry
  for (const { mesh: mi, matrix: m, deformed } of instances) {
    if (deformed) { low = Math.min(low, lowestOnTriangles(deformed, m)); continue; } // draft f28: a blended shape
    if (meshes[mi].type !== 'box' || meshes[mi].radius) {
      if (!geo.has(mi)) geo.set(mi, geometry(meshes[mi]));
      low = Math.min(low, lowestOnTriangles(geo.get(mi), m));
      continue;
    }
    // Local point = A⁻¹(world − t), linear in y along the line: a + y·d. A is the matrix's 3x3 part.
    const inv = inverse3([0, 1, 2].map((r) => [0, 1, 2].map((c) => m[c * 4 + r])));
    if (!inv) continue; // a flat box has no volume to stand on
    const t = [m[12], m[13], m[14]];
    const a = inv.map((row) => -(row[0] * t[0] + row[1] * t[1] + row[2] * t[2]));
    const d = inv.map((row) => row[1]);
    const half = meshes[mi].size.map((c) => c / 2);
    let lo = -Infinity, hi = Infinity;
    for (let i = 0; i < 3; i++) {
      if (Math.abs(d[i]) < 1e-12) { if (Math.abs(a[i]) > half[i]) lo = Infinity; continue; }
      const [t0, t1] = [(-half[i] - a[i]) / d[i], (half[i] - a[i]) / d[i]].sort((p, q) => p - q);
      lo = Math.max(lo, t0); hi = Math.min(hi, t1);
    }
    if (lo <= hi) low = Math.min(low, lo);
  }
  return low === Infinity ? 0 : low;
}

function lowestOnTriangles({ positions: p, indices }, m) {
  const w = (i) => [0, 1, 2].map((r) => m[r] * p[3 * i] + m[4 + r] * p[3 * i + 1] + m[8 + r] * p[3 * i + 2] + m[12 + r]);
  let low = Infinity;
  for (let k = 0; k < indices.length; k += 3) {
    const [a, b, c] = [indices[k], indices[k + 1], indices[k + 2]].map(w);
    // Barycentric coordinates of x = z = 0 in the triangle's shadow on the xz plane.
    const det = (b[0] - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (b[2] - a[2]);
    if (Math.abs(det) < 1e-15) continue;
    const u = (-a[0] * (c[2] - a[2]) + (c[0] - a[0]) * a[2]) / det;
    const v = (-(b[0] - a[0]) * a[2] + a[0] * (b[2] - a[2])) / det;
    if (u >= 0 && v >= 0 && u + v <= 1) low = Math.min(low, a[1] + u * (b[1] - a[1]) + v * (c[1] - a[1]));
  }
  return low;
}

// Inverse of an affine column-major 4x4 (a node's world transform); a flat one has none, so identity stands in.
function invert(m) {
  const r = inverse3([0, 1, 2].map((rw) => [0, 1, 2].map((c) => m[c * 4 + rw])));
  if (!r) return IDENTITY;
  const t = r.map((row) => -(row[0] * m[12] + row[1] * m[13] + row[2] * m[14]));
  return [r[0][0], r[1][0], r[2][0], 0, r[0][1], r[1][1], r[2][1], 0, r[0][2], r[1][2], r[2][2], 0, t[0], t[1], t[2], 1];
}

function inverse3([[a, b, c], [d, e, f], [g, h, i]]) {
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  if (Math.abs(det) < 1e-12) return null;
  return [
    [(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
}

// --- Loft (sketch, draft f4) ---
// { path: [[x, y, z], ...], sections: [{ t, points: [[u, v], ...], twist }, ...], sides, steps, blend }. The surface
// runs the whole curve through `path`; t is the fraction of the curve's length. Every section has the same number
// of points and point k meets point k (D-34). Between sections the points, handles and twist blend linearly or
// smoothly (`blend`); before the first and after the last section the shape holds. Ends are capped as `caps` says.

function loft(l, scope, at, end) {
  need(isObj(l), at, 'must be an object');
  only(l, ['path', 'sections', 'sides', 'steps', 'blend', 'caps', 'cap_depth', 'closed', 'dents', 'thickness', 'to', 'scale'], at);
  need(l.to === undefined || (Number.isInteger(l.to) && l.to >= 0), `${at}/to`, 'must be a node index'); // D-220: read() ends the path there
  need(l.closed === undefined || typeof l.closed === 'boolean', `${at}/closed`, 'must be true or false');
  const closed = l.closed === true;
  need(!closed || l.caps === undefined, `${at}/caps`, 'a closed loft has no ends to cap (D-93)');
  const { path, radius, arcs } = pathOf(l.path, closed, scope, `${at}/path`, end);
  const curve = loftCurve({ path, radius, arcs, closed }), length = curveLength(curve);
  const sections = list(l.sections, `${at}/sections`).map((s, i) => {
    const sat = `${at}/sections/${i}`;
    need(isObj(s), sat, 'must be an object');
    only(s, ['t', 'd', 'points', 'twist'], sat);
    need((s.t === undefined) !== (s.d === undefined), sat, 'needs t or d, not both (D-94)');
    let t;
    if (s.t !== undefined) {
      t = num(s.t, scope, `${sat}/t`);
      need(t >= 0 && t <= 1, `${sat}/t`, `must be in 0..1, is ${t}`);
    } else {
      // Metres from the start, or from the end when negative; clamped to the curve, so a parameter may drive it.
      const d = num(s.d, scope, `${sat}/d`);
      t = Math.min(1, Math.max(0, (d < 0 ? length + d : d) / length));
    }
    const pts = points(s.points, scope, `${sat}/points`);
    return { t, points: pts, twist: s.twist === undefined ? 0 : num(s.twist, scope, `${sat}/twist`) };
  });
  sections.forEach((s, i) => {
    const sat = `${at}/sections/${i}/points`;
    need(s.points.length === sections[0].points.length, sat, `must have ${sections[0].points.length} points, as section 0 has`);
    need(Math.sign(area(outline(s.points))) === Math.sign(area(outline(sections[0].points))), sat, 'must wind the same way as section 0');
  });
  // Rounded, then clamped (D-37), so a quality parameter can drive them.
  const int = (k, dflt, lo, hi) => Math.min(hi, Math.max(lo, Math.round(l[k] === undefined ? dflt : num(l[k], scope, `${at}/${k}`))));
  const blend = l.blend ?? 'linear';
  need(BLEND.includes(blend), `${at}/blend`, `must be one of ${BLEND.map((x) => `"${x}"`).join(', ')}`);
  // A closed loft has no ends (D-93): both read as "none", so no flat cap or dome is built.
  const caps = closed ? { start: 'none', end: 'none' } : capsOf(l.caps, `${at}/caps`, true), dome = [caps?.start, caps?.end].includes('dome');
  // Draft f17 (D-100): a dome's depth as a fraction of its end ring's mean radius.
  need(l.cap_depth === undefined || dome, `${at}/cap_depth`, 'needs a "dome" cap');
  const capDepth = l.cap_depth === undefined ? 1 : num(l.cap_depth, scope, `${at}/cap_depth`);
  need(capDepth > 0, `${at}/cap_depth`, `must be > 0, is ${capDepth}`);
  const m = { type: 'loft', path, sections, sides: int('sides', 24, 3, 256), steps: int('steps', 48, 1, 1024), blend, ...(caps && { caps }), ...(dome && { capDepth }),
    ...(radius && { radius }), ...(arcs && { arcs }), ...(closed && { closed }), ...(l.to !== undefined && { to: l.to }), ...dentsOf(l, scope, at, length) };
  need(!m.thickness || capKind(caps, 'start') === 'none' || capKind(caps, 'end') === 'none', `${at}/thickness`, 'needs an open end (caps "none")');
  if (l.scale !== undefined) { // draft f43 Q-3: [su, sv] at every ring's t, the name t seen in the expressions
    const sat = `${at}/scale`, two = Array.isArray(l.scale);
    need(!two || l.scale.length === 2, sat, 'must be a number, an expression, or [su, sv]');
    m.scale = ringTs(m).map((t) => {
      const s = Object.create(scope);
      s.t = t;
      const v = two ? l.scale.map((e, k) => num(e, s, `${sat}/${k}`)) : Array(2).fill(num(l.scale, s, sat));
      v.forEach((c) => need(c >= 0, sat, `must be >= 0, is ${c} at t ${+t.toFixed(6)}`));
      return [t, ...v];
    });
  }
  // The caps are the first and last section's rings as loftGeometry builds them; triangulate them here to name the section.
  const sorted = [...sections].sort((a, b) => a.t - b.t), spans = edgeSpans(sorted, m.sides);
  for (const [s, end] of [[sorted[0], 'start'], [sorted[sorted.length - 1], 'end']]) {
    if (capKind(caps, end) === 'dome') need(domeCentre(resample(s.points, spans)), `${at}/sections/${sections.indexOf(s)}/points`, 'a dome cannot close it: no point inside sees its whole outline (D-275)');
    if (capKind(caps, end) !== 'flat' || Math.min(...scaleAt(m, end === 'start' ? 0 : 1)) < 1e-9) continue; // a ring scaled to 0 is a point: no cap
    const ring = resample(s.points, spans);
    try { triangulate([area(ring) > 0 ? ring : ring.reverse()]); } catch { need(false, `${at}/sections/${sections.indexOf(s)}/points`, 'outline crosses itself'); }
  }
  return m;
}

// Draft f27 (D-139..D-142): a loft's or lathe's `dents` and `thickness`, as { dents, thickness } when given. A dent
// sits at (t or d, u) as `on` does; d is metres along the curve (a lathe: its profile) of the given length. An item's
// `repeat` is a node's (§6.1): one dent per copy, in that copy's scope.
const FALLOFF = ['smooth', 'sphere', 'linear'];
function dentsOf(l, scope, at, length) {
  const out = {};
  if (l.thickness !== undefined) {
    out.thickness = num(l.thickness, scope, `${at}/thickness`);
    need(out.thickness > 0, `${at}/thickness`, `must be > 0, is ${out.thickness}`);
  }
  if (l.dents === undefined) return out;
  out.dents = list(l.dents, `${at}/dents`).flatMap((d, i) => {
    const dat = `${at}/dents/${i}`;
    need(isObj(d), dat, 'must be an object');
    only(d, ['t', 'd', 'u', 'radius', 'depth', 'falloff', 'repeat'], dat);
    need((d.t === undefined) !== (d.d === undefined), dat, 'needs t or d, not both');
    need(d.falloff === undefined || FALLOFF.includes(d.falloff), `${dat}/falloff`, `must be one of ${FALLOFF.map((x) => `"${x}"`).join(', ')}`);
    const rep = d.repeat === undefined ? null : repeat(d.repeat, scope, `${dat}/repeat`);
    return Array.from({ length: rep ? rep.count : 1 }, (_, k) => {
      const s = rep ? repeatVars(rep.vars, { ...scope, [rep.index]: k, ...rep.rows?.[k] }, `${dat}/repeat/vars`) : scope;
      let t;
      if (d.t !== undefined) { t = num(d.t, s, `${dat}/t`); need(t >= 0 && t <= 1, `${dat}/t`, `must be in 0..1, is ${t}`); }
      else { const dd = num(d.d, s, `${dat}/d`); t = Math.min(1, Math.max(0, (dd < 0 ? length + dd : dd) / length)); }
      const r = Array.isArray(d.radius) ? vec(d.radius, 2, s, `${dat}/radius`) : [num(d.radius, s, `${dat}/radius`)];
      r.forEach((x, q) => need(x > 0, `${dat}/radius${r.length > 1 ? `/${q}` : ''}`, `must be > 0, is ${x}`));
      return { t, u: num(d.u, s, `${dat}/u`), radius: [r[0], r[r.length - 1]], depth: num(d.depth, s, `${dat}/depth`), falloff: d.falloff ?? 'smooth' };
    });
  });
  return out;
}

// Draft f13 (D-90): which ends get a flat cap; an open end shows the inside only through a doubleSided material.
// Draft f17 (D-100): or per end { start, end }: "flat" (default), "dome" (a loft only) or "none". Read as
// { start, end }, or undefined for both flat.
const CAPS = ['both', 'start', 'end', 'none'];
function capsOf(c = 'both', at, domes = false) {
  if (isObj(c)) {
    only(c, ['start', 'end'], at);
    const kinds = domes ? ['flat', 'dome', 'none'] : ['flat', 'none'];
    for (const e of ['start', 'end']) need(c[e] === undefined || kinds.includes(c[e]), `${at}/${e}`, `must be one of ${kinds.map((x) => `"${x}"`).join(', ')}`);
    c = { start: c.start ?? 'flat', end: c.end ?? 'flat' };
  } else {
    need(CAPS.includes(c), at, `must be one of ${CAPS.map((x) => `"${x}"`).join(', ')}${domes ? ', or { "start", "end" }' : ', or { "start", "end" } of "flat" or "none"'}`);
    c = { start: ['both', 'start'].includes(c) ? 'flat' : 'none', end: ['both', 'end'].includes(c) ? 'flat' : 'none' };
  }
  return c.start === 'flat' && c.end === 'flat' ? undefined : c;
}
const capKind = (caps, end) => caps?.[end] ?? 'flat';

// Draft f16: the path as points [x, y, z], and their corner radii (D-99) when any point has one. An item is a point,
// a point with a radius [x, y, z, { radius }], or an arc or spiral that stands for its points.
// Draft f42 (D-217): `arcs[i]`, when any, is the arc piece from point i to the next, which the curve follows exactly.
// D-220: `end` (a loft's `to`) replaces the last point; the curve runs into it, not along an arc.
function pathOf(items, closed, scope, at, end) {
  const path = [], radius = [], from = [], arcs = []; // from: the item each point came from, for errors
  list(items, at).forEach((p, i) => {
    const pat = `${at}/${i}`;
    if (isObj(p)) {
      const { pts: q, pieces } = curvePoints(p, scope, pat);
      if (path.length && dist(q[0], path[path.length - 1]) <= 1e-9) { q.shift(); arcs[path.length - 1] = pieces.shift(); } // an arc may start on the point before it
      q.forEach((x, k) => { path.push(x); radius.push(undefined); from.push(pat); arcs[path.length - 1] = pieces[k]; });
      return;
    }
    need(Array.isArray(p) && (p.length === 3 || p.length === 4), pat, 'must be [x, y, z], [x, y, z, { "radius": r }], an arc or a spiral');
    let r;
    if (p.length === 4) {
      need(isObj(p[3]), `${pat}/3`, 'must be { "radius": r }');
      only(p[3], ['radius'], `${pat}/3`);
      r = num(p[3].radius, scope, `${pat}/3/radius`);
      need(r > 0, `${pat}/3/radius`, `must be > 0, is ${r}`);
    }
    path.push(vec(p.slice(0, 3), 3, scope, pat)); radius.push(r); from.push(pat);
  });
  // A closed path may end on its first point (a whole-circle arc); that point is the first one again.
  if (closed && path.length > 1 && dist(path[0], path[path.length - 1]) <= 1e-9) { path.pop(); radius.pop(); from.pop(); }
  if (end) { path[path.length - 1] = end; arcs[path.length - 2] = arcs[path.length - 1] = undefined; }
  need(path.length >= (closed ? 3 : 2), at, `needs at least ${closed ? 3 : 2} points`);
  path.forEach((p, i) => need(i === 0 || dist(p, path[i - 1]) > 1e-9, from[i], 'repeats the point before it'));
  if (radius.every((r) => r === undefined)) return { path, ...(arcs.some(Boolean) && { arcs: path.map((_, i) => arcs[i] ?? null) }) };
  const n = path.length, ends = (i) => !closed && (i === 0 || i === n - 1);
  need(!from.some((f, i) => f !== `${at}/${i}`), at, 'a path with a corner radius takes no arc or spiral (D-99)');
  const lens = path.map((p, i) => {
    if (ends(i)) { need(radius[i] === undefined, `${at}/${i}/3`, 'an end of an open path is no corner'); return 0; }
    const a = norm(sub(path[(i + n - 1) % n], p)), b = norm(sub(path[(i + 1) % n], p)), c = dot(a, b);
    need(c < 1 - 1e-9, `${at}/${i}`, 'turns straight back');
    if (c < -1 + 1e-9) return 0; // straight on: no corner
    need(radius[i] !== undefined, `${at}/${i}`, 'is a corner and needs a radius: a path with one is straight lines with round corners (D-99)');
    return radius[i] * Math.sqrt((1 + c) / (1 - c)); // r / tan(half the corner angle)
  });
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const j = (i + 1) % n;
    need(lens[i] + lens[j] <= dist(path[i], path[j]) + 1e-9, `${at}/${radius[j] !== undefined ? j : i}/3/radius`, 'is too large: the round corners overlap');
  }
  return { path, radius: radius.map((r) => r ?? 0) };
}

// Draft f16 (D-99): an arc { center, radius, from, to, plane } or a spiral (radius [r0, r1], growing evenly with the
// angle) as points at most 15 degrees apart, both ends included. Angles in degrees: in plane "xy" from +x toward +y,
// "yz" from +y toward +z, "zx" from +z toward +x.
// Draft f42 (D-217): an arc may give `length` for `to` (radius 0: a straight that long, the way the arc would start);
// `rise` lifts the points evenly along the plane's normal (a helix). As { pts, pieces }: piece k runs from point k to
// k + 1, for the curve to follow exactly (arcAt).
const PLANES = { xy: [0, 1], yz: [1, 2], zx: [2, 0] };
function curvePoints(g, scope, at) {
  const kind = Object.keys(g).filter((k) => !k.startsWith('//'));
  need(kind.length === 1 && (kind[0] === 'arc' || kind[0] === 'spiral'), at, 'must be { "arc": {...} } or { "spiral": {...} }');
  const arc = kind[0] === 'arc', a = g[kind[0]], aat = `${at}/${kind[0]}`;
  need(isObj(a), aat, 'must be an object');
  only(a, ['center', 'radius', 'from', 'to', 'plane', 'rise', ...(arc ? ['length'] : [])], aat);
  need(!arc || (a.to === undefined) !== (a.length === undefined), aat, 'needs to or length, not both (D-217)');
  const c = vec(a.center, 3, scope, `${aat}/center`);
  const len = a.length === undefined ? undefined : num(a.length, scope, `${aat}/length`);
  need(len !== 0, `${aat}/length`, 'must not be 0');
  const [r0, r1] = arc ? Array(2).fill(num(a.radius, scope, `${aat}/radius`)) : vec(a.radius, 2, scope, `${aat}/radius`);
  need(arc ? r0 > 0 || (r0 === 0 && len !== undefined) : r0 >= 0 && r1 >= 0 && r0 + r1 > 0, `${aat}/radius`, arc ? `must be > 0 (0 only with length), is ${r0}` : 'must be >= 0 and not both 0');
  const f = num(a.from, scope, `${aat}/from`), h = a.rise === undefined ? 0 : num(a.rise, scope, `${aat}/rise`);
  const plane = a.plane ?? 'xy';
  need(PLANES[plane], `${aat}/plane`, 'must be one of "xy", "yz", "zx"');
  const [i, j] = PLANES[plane], ax = [i, j, 3 - i - j], rad = Math.PI / 180; // ax[2]: the plane's normal
  if (arc && r0 === 0) { // a straight from the centre along the arc's tangent at `from`
    const q = [...c];
    q[i] -= len * JM.sin(f * rad); q[j] += len * JM.cos(f * rad); q[ax[2]] += h;
    return { pts: [[...c], q], pieces: [{ line: true }] };
  }
  const t = len === undefined ? num(a.to, scope, `${aat}/to`) : f + len / r0 / rad;
  need(f !== t, `${aat}/to`, 'must differ from from');
  const n = Math.ceil(Math.abs(t - f) / 15), A = (k) => (f + ((t - f) * k) / n) * rad, R = (k) => r0 + ((r1 - r0) * k) / n, H = (k) => (h * k) / n;
  const piece = (k, l) => ({ c, ax, a: [A(k), A(l)], r: [R(k), R(l)], h: [H(k), H(l)] });
  return { pts: Array.from({ length: n + 1 }, (_, k) => arcAt(piece(k, k), 0)), pieces: Array.from({ length: n }, (_, k) => piece(k, k + 1)) };
}
// A point g (0..1) along an arc piece; a `line` piece runs straight from p to q.
function arcAt(s, g, p, q) {
  if (s.line) return p.map((x, k) => x + (q[k] - x) * g);
  const at = (v) => v[0] + (v[1] - v[0]) * g, a = at(s.a), r = at(s.r), out = [...s.c];
  out[s.ax[0]] += r * JM.cos(a); out[s.ax[1]] += r * JM.sin(a); out[s.ax[2]] += at(s.h);
  return out;
}

// Draft f13 (D-89): a circle or ellipse section as 4 smooth points (from +u, counter-clockwise) with the standard
// quarter-circle handle, so it meets point k of a 4-point section.
const KAPPA = (4 * (Math.SQRT2 - 1)) / 3;
// Draft f20 (D-105): { "squircle": [rx, ry, n] }, the same 4 points with handles k·r that put each quarter's
// midpoint on the superellipse |u/rx|^n + |v/ry|^n = 1: k = (8·2^(−1/n) − 4) / 3, so n 2 gives KAPPA and n 1 a
// diamond (k 0); k stops at 1 (n ≈ 5.2) so the curve stays inside its box.
export function roundSection(x, scope = {}, at = '') {
  only(x, ['circle', 'ellipse', 'squircle', 'center'], at);
  const keys = Object.keys(x).filter((k) => !k.startsWith('//') && k !== 'center');
  need(keys.length === 1, at, 'must be { "circle": r }, { "ellipse": [rx, ry] } or { "squircle": [rx, ry, n] }');
  let k = KAPPA, rx, ry;
  if (x.squircle !== undefined) {
    let n;
    [rx, ry, n] = vec(x.squircle, 3, scope, `${at}/squircle`);
    need(n >= 1, `${at}/squircle/2`, `must be >= 1, is ${n}`);
    k = Math.min(1, (8 * JM.pow(2, -1 / n) - 4) / 3);
  } else [rx, ry] = x.circle !== undefined ? Array(2).fill(num(x.circle, scope, `${at}/circle`)) : vec(x.ellipse, 2, scope, `${at}/ellipse`);
  need(rx > 0 && ry > 0, `${at}/${keys[0]}`, `must be > 0, is ${x.circle !== undefined ? rx : [rx, ry]}`);
  const kx = k * rx, ky = k * ry, [cu, cv] = x.center === undefined ? [0, 0] : vec(x.center, 2, scope, `${at}/center`); // draft f21
  return [[cu + rx, cv, 0, ky], [cu, cv + ry, -kx, 0], [cu - rx, cv, 0, -ky], [cu, cv - ry, kx, 0]];
}

// Draft f17 (D-101): { flutes: { count, r, depth } }, a circle of radius r with `count` grooves, 2 points per
// flute from +u, counter-clockwise: an arris [u, v, ou, ov, iu, iv] on the circle, then the groove's bottom, smooth,
// depth in from it, halfway to the next arris. Each groove is the circular arc through its two arrises and its
// bottom (as bezier quarter-arcs), so depth 0 is the circle itself and the arrises stay sharp otherwise.
function flutes(x, scope, at) {
  only(x, ['flutes'], at);
  need(isObj(x.flutes), `${at}/flutes`, 'must be { "count", "r", "depth" }');
  only(x.flutes, ['count', 'r', 'depth'], `${at}/flutes`);
  const count = Math.round(num(x.flutes.count, scope, `${at}/flutes/count`));
  need(count >= 3, `${at}/flutes/count`, `must be >= 3, is ${count}`);
  const r = num(x.flutes.r, scope, `${at}/flutes/r`);
  need(r > 0, `${at}/flutes/r`, `must be > 0, is ${r}`);
  const depth = num(x.flutes.depth, scope, `${at}/flutes/depth`);
  need(depth >= 0 && depth < r, `${at}/flutes/depth`, `must be in 0..r (${r}), less than r, is ${depth}`);
  // One groove with its bottom on +x: arris A = (a, -s), bottom B = (b, 0). The arc's end tangents make equal
  // angles with the chord A→B; handle length (2/3)·c / (1 + cos(half the turn)), cos = s / c.
  const h = Math.PI / count, a = r * JM.cos(h), s = r * JM.sin(h), b = r - depth;
  const c = JM.hypot(b - a, s), L = ((2 / 3) * c * c) / (c + s), ch = [(b - a) / c, s / c];
  const tA = [2 * (s / c) * ch[0], 2 * (s / c) * ch[1] - 1]; // the tangent at B, (0, 1), mirrored in the chord
  const rot = (th, [u, v]) => [u * JM.cos(th) - v * JM.sin(th), u * JM.sin(th) + v * JM.cos(th)];
  return Array.from({ length: count }, (_, i) => {
    const g = (2 * i + 1) * h, A = rot(g, [a, -s]), out = rot(g, [L * tA[0], L * tA[1]]), inn = rot(g - 2 * h, [L * tA[0], -L * tA[1]]);
    return [[...A, ...out, ...inn], [...rot(g, [b, 0]), ...rot(g, [0, L])]];
  }).flat();
}

// A closed outline in loft's point form (D-39): [u, v] corners, [u, v, hu, hv] smooth points and (D-83)
// [u, v, ou, ov, iu, iv] points with free handles.
// Or a round form (D-89, D-101, D-105) standing for its points.
function points(x, scope, at) {
  if (isObj(x)) return x.flutes !== undefined ? flutes(x, scope, at) : roundSection(x, scope, at);
  const pts = pointList(x, scope, at, true);
  need(pts.length >= 2, at, 'needs at least 2 points'); // 2 with a curved edge (an arc piece) can enclose a D shape
  need(Math.abs(area(outline(pts))) > 1e-12, at, 'must enclose an area');
  return pts;
}

// Points, or (draft f21) an arc item that stands for its points. An arc's end that lands on the point next to it
// (or, closed, on the first or last point round the seam) is one point: the in handle of the earlier, the out
// handle of the later.
// D-277: the list carries `src` (not enumerable): each point's item as written, so later errors (crossings) name it.
function pointList(x, scope, at, closed = false) {
  const pts = [], arc = [], src = [];
  list(x, at).forEach((p, j) => {
    if (isObj(p)) { const q = arcPoints(p, scope, `${at}/${j}`); pts.push(...q); arc.push(...q.map((_, k) => k === 0 || k === q.length - 1)); src.push(...q.map(() => j)); return; }
    need(Array.isArray(p) && [2, 4, 6].includes(p.length), `${at}/${j}`, 'must be [u, v], [u, v, hu, hv] or [u, v, ou, ov, iu, iv], or an arc');
    pts.push(p.map((e, k) => num(e, scope, `${at}/${j}/${k}`))); arc.push(false); src.push(j);
  });
  const join = (a, b) => { // a before b, at the same place
    const [ou, ov] = b.length >= 4 ? [b[2], b[3]] : [0, 0], [iu, iv] = inHandle(a);
    return !ou && !ov && !iu && !iv ? a.slice(0, 2) : ou === -iu && ov === -iv ? [a[0], a[1], ou, ov] : [a[0], a[1], ou, ov, iu, iv];
  };
  const same = (a, b) => Math.abs(a[0] - b[0]) <= 1e-9 && Math.abs(a[1] - b[1]) <= 1e-9;
  for (let k = pts.length - 1; k > 0; k--) if ((arc[k] || arc[k - 1]) && same(pts[k - 1], pts[k])) { pts.splice(k - 1, 2, join(pts[k - 1], pts[k])); arc.splice(k, 1); src.splice(arc[k - 1] ? k - 1 : k, 1); }
  if (closed && pts.length > 1 && (arc[0] || arc[pts.length - 1]) && same(pts[pts.length - 1], pts[0])) { pts[0] = join(pts.pop(), pts[0]); const last = src.pop(); if (arc[0]) src[0] = last; }
  return Object.defineProperty(pts, 'src', { value: src });
}

// Draft f21: { "arc": { center, radius, from, to } } in an outline: the elliptical arc (u, v) = center +
// (rx cos a, ry sin a) from angle `from` to `to` (degrees, from +u toward +v; to < from runs clockwise), as
// ceil(|to − from| / 90) bezier pieces with handles (4/3)·tan(θ/4) of the tangent: free-handle ends (no handle
// outside the arc), smooth points between.
function arcPoints(p, scope, at) {
  only(p, ['arc'], at);
  const a = p.arc, aat = `${at}/arc`;
  need(isObj(a), aat, 'must be { "center", "radius", "from", "to" }');
  only(a, ['center', 'radius', 'from', 'to'], aat);
  const [cu, cv] = vec(a.center, 2, scope, `${aat}/center`);
  const [rx, ry] = Array.isArray(a.radius) ? vec(a.radius, 2, scope, `${aat}/radius`) : Array(2).fill(num(a.radius, scope, `${aat}/radius`));
  need(rx > 0 && ry > 0, `${aat}/radius`, `must be > 0, is ${Array.isArray(a.radius) ? [rx, ry] : rx}`);
  const f = num(a.from, scope, `${aat}/from`), t = num(a.to, scope, `${aat}/to`);
  need(f !== t && Math.abs(t - f) <= 360, `${aat}/to`, `must differ from from by at most 360, is ${t} (from ${f})`);
  const n = Math.ceil(Math.abs(t - f) / 90 - 1e-9), step = ((t - f) / n) * (Math.PI / 180), k = (4 / 3) * JM.tan(step / 4);
  return Array.from({ length: n + 1 }, (_, i) => {
    const d = f + ((t - f) * i) / n, [c, s] = d % 90 === 0 ? [[1, 0], [0, 1], [-1, 0], [0, -1]][((d / 90) % 4 + 4) % 4] : [JM.cos(d * (Math.PI / 180)), JM.sin(d * (Math.PI / 180))]; // exact on the axes
    const P = [cu + rx * c, cv + ry * s], h = [-k * rx * s || 0, k * ry * c || 0]; // || 0: no -0
    return i === 0 ? [...P, ...h, 0, 0] : i === n ? [...P, 0, 0, -h[0] || 0, -h[1] || 0] : [...P, ...h];
  });
}

// Draft f9: a flat outline with holes, in loft's point form, in the xy plane, pushed along z by depth, centred on
// the origin like a box.
function extrude(e, scope, at) {
  need(isObj(e), at, 'must be an object');
  only(e, ['outline', 'holes', 'depth', 'bevel', 'line', 'dash', 'open'], at);
  const stroke = ['line', 'dash', 'open'].find((k) => e[k] !== undefined);
  if (isObj(e.outline) && e.outline.project !== undefined) {
    need(!stroke, `${at}/${stroke}`, "cannot stand next to a projected outline (the projection has its own line)");
    return projected(e, scope, at);
  }
  if (stroke) return stroked(e, scope, at);
  const out = points(e.outline, scope, `${at}/outline`);
  const holes = e.holes === undefined ? [] : list(e.holes, `${at}/holes`).map((h, i) => points(h, scope, `${at}/holes/${i}`));
  const poly = outline(out);
  holes.forEach((h, i) => need(inside(h[0], poly), `${at}/holes/${i}`, 'must lie inside the outline'));
  crossings([out, ...holes], at);
  // D-274: with no edges crossing, one point tells whether a hole lies inside another
  const hp = holes.map(outline);
  holes.forEach((h, i) => hp.forEach((p, j) => need(i === j || !inside(h[0], p), `${at}/holes/${i}`, `lies inside holes/${j}`)));
  const depth = num(e.depth, scope, `${at}/depth`);
  need(depth > 0, `${at}/depth`, `must be > 0, is ${depth}`);
  // Draft f12 (D-86): a round edge on both rims, its radius at most half the depth.
  const bevel = e.bevel === undefined ? 0 : num(e.bevel, scope, `${at}/bevel`);
  need(bevel >= 0 && bevel <= depth / 2, `${at}/bevel`, `must be in 0..depth / 2 (${depth / 2}), is ${bevel}`);
  const m = { type: 'extrude', outline: out, holes, depth, ...(bevel > 0 && { bevel }) };
  try { checkGeometry(m); } catch (err) { need(false, at, err.message.replace(/^\/: /, '')); } // caps that cannot be triangulated (D-66)
  return m;
}
// Draft f42 (D-199): `line: w`, a band w wide centred on the outline, closed or (`open: true`) not, cut into dashes
// `dash: [on, off]` long from point 0 along it. Each band is an outline (a closed one's inner edge its hole); its points
// are smooth where the line is (curve samples, smooth points), so the walls shade round there, and corners elsewhere
// (D-285). A corner's outer side is mitred up to 5× the half width, past that cut square across (a bevel join); its
// inner side is the true miter, overlaps cut out (D-286).
function stroked(e, scope, at) {
  need(e.line !== undefined, `${at}/${e.dash !== undefined ? 'dash' : 'open'}`, 'needs line');
  need(e.holes === undefined, `${at}/holes`, 'cannot stand next to line');
  need(e.open === undefined || typeof e.open === 'boolean', `${at}/open`, 'must be true or false');
  const w = num(e.line, scope, `${at}/line`), open = !!e.open, oat = `${at}/outline`;
  need(w > 0, `${at}/line`, `must be > 0, is ${w}`);
  const dash = e.dash === undefined ? null : vec(e.dash, 2, scope, `${at}/dash`);
  dash?.forEach((v, k) => need(v > 0, `${at}/dash/${k}`, `must be > 0, is ${v}`));
  const pts = open && !isObj(e.outline) ? pointList(e.outline, scope, oat) : points(e.outline, scope, oat);
  need(pts.length >= 2, oat, 'needs at least 2 points');
  const { poly, starts } = flatten(pts), path = [], soft = [];
  const smoothAt = (q) => { const j = starts.indexOf(q); return j < 0 || !corner(pts[j]); }; // a curve sample or a smooth point
  const along = open ? poly.slice(0, starts[starts.length - 1] + 1).map((p, q) => [p, q]) : [...poly.map((p, q) => [p, q]), [poly[0], 0]];
  for (const [p, q] of along) if (!path.length || dist(p, path[path.length - 1]) > 1e-9) { path.push(p); soft.push(smoothAt(q)); }
  if (open) { soft[0] = false; soft[soft.length - 1] = false; }
  need(path.length >= 2, oat, 'must have some length');
  const cum = [0];
  for (let k = 1; k < path.length; k++) cum.push(cum[k - 1] + dist(path[k - 1], path[k]));
  const L = cum[cum.length - 1], runs = [];
  if (!dash) runs.push(path);
  else {
    need(L / (dash[0] + dash[1]) <= 10000, `${at}/dash`, `makes more than 10000 dashes along ${L}`);
    const pos = (d) => { const k = Math.max(1, cum.findIndex((c) => c >= d)), t = (d - cum[k - 1]) / (cum[k] - cum[k - 1]); return [0, 1].map((a) => path[k - 1][a] + t * (path[k][a] - path[k - 1][a])); };
    for (let s0 = 0; s0 < L - 1e-9; s0 += dash[0] + dash[1]) {
      const s1 = Math.min(L, s0 + dash[0]), run = [pos(s0)];
      run.soft = [false];
      for (let k = 0; k < path.length; k++) if (cum[k] > s0 + 1e-9 && cum[k] < s1 - 1e-9) { run.push(path[k]); run.soft.push(soft[k]); }
      run.push(pos(s1)); run.soft.push(false);
      if (s1 - s0 > 1e-9) runs.push(run);
    }
  }
  if (!dash) runs[0].soft = soft;
  const ring = !open && !dash, h = w / 2;
  const side = (run, g) => { // the run moved g sideways (left of its direction); src: each point's place on the run
    const P = ring ? run.slice(0, -1) : run, M = P.length, out = [], src = [];
    const nrm = (a, b) => norm([a[1] - b[1], b[0] - a[0]]);
    const put = (p, k, smooth) => { out.push(smooth ? [p[0], p[1], 0, 0] : [p[0], p[1]]); src.push(k); };
    P.forEach((p, k) => {
      const prev = ring ? P[(k + M - 1) % M] : P[k - 1], next = ring ? P[(k + 1) % M] : P[k + 1];
      const n0 = prev ? nrm(prev, p) : nrm(p, next), n1 = next ? nrm(p, next) : n0, bis = norm([n0[0] + n1[0], n0[1] + n1[1]]), c = dot(bis, n1);
      const outer = Math.sign(g) !== Math.sign(n0[0] * n1[1] - n0[1] * n1[0]); // the side the corner bulges to
      if (outer && c < 0.2) { put([p[0] + g * n0[0], p[1] + g * n0[1]], k, false); put([p[0] + g * n1[0], p[1] + g * n1[1]], k, false); return; } // D-286: bevel join
      const m = scale(bis, g / Math.max(1e-6, c));
      put([p[0] + m[0], p[1] + m[1]], k, run.soft?.[k] && c >= 0.2);
    });
    return Object.assign(out, { src });
  };
  const pieces = runs.map((run) => {
    const a = side(run, h), b = side(run, -h);
    if (!ring) return { outline: untangle([...a, ...[...b].reverse()]), holes: [] };
    const [o, i] = Math.abs(area(a)) > Math.abs(area(b)) ? [a, b] : [b, a];
    const inner = untangle(i), M = inner.length, R = run.length - 1; // an edge running backwards: the line is wider than the outline there
    need(inner.every((q, k) => dot(sub(inner[(k + 1) % M].slice(0, 2), q.slice(0, 2)), sub(run[(i.src[k] + 1) % R], run[i.src[k]])) > -1e-12), `${at}/line`, `is too wide for the outline (${w}): its inner edge turns inside out`);
    return { outline: untangle(o), holes: [inner] };
  });
  const depth = num(e.depth, scope, `${at}/depth`);
  need(depth > 0, `${at}/depth`, `must be > 0, is ${depth}`);
  const bevel = e.bevel === undefined ? 0 : num(e.bevel, scope, `${at}/bevel`);
  need(bevel >= 0 && bevel <= depth / 2, `${at}/bevel`, `must be in 0..depth / 2 (${depth / 2}), is ${bevel}`);
  const m = { type: 'extrude', pieces, frame: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], depth, ...(bevel > 0 && { bevel }) };
  try { checkGeometry(m); } catch (err) { need(false, `${at}/line`, `its band can't be built (${err.message.replace(/^\/: /, '')}); try a thinner line`); }
  return m;
}
// Names the first two edges of the outline and holes that cross: `…/outline/3: its edge to point 4 crosses the edge
// from point 0 to 1`. Edges are checked as drawn (curves as their samples).
function crossings(loops, at) {
  const name = (i) => (i === 0 ? 'outline' : `holes/${i - 1}`);
  const segs = loops.flatMap((pts, i) => {
    const { poly, starts } = flatten(pts);
    return poly.map((a, q) => ({ a, b: poly[(q + 1) % poly.length], i, k: starts.findLastIndex((s) => s <= q), n: pts.length, src: pts.src }));
  });
  for (let x = 0; x < segs.length; x++) for (let y = x + 1; y < segs.length; y++) {
    const s = segs[x], t = segs[y];
    if (!crossAt(s.a, s.b, t.a, t.b)) continue;
    const w = (e, k) => e.src?.[k % e.n] ?? k % e.n, edge = (e) => (w(e, e.k) === w(e, e.k + 1) ? `an edge inside the arc at point ${w(e, e.k)}` : `the edge from point ${w(e, e.k)} to ${w(e, e.k + 1)}`); // D-277: points as written
    const other = t.i === s.i ? edge(t) : `${name(t.i)} ${edge(t).replace(/^the |^an /, '')}`;
    need(false, `${at}/${name(s.i)}/${w(s, s.k)}`, `${edge(s).replace(/^the edge from point \d+ to/, 'its edge to point')} crosses ${other}${s.k === t.k && t.i === s.i ? ' (a handle points backwards?)' : ''}`);
  }
}
// The point where segments ab and cd cross, not just touch at an end; else null.
function crossAt(a, b, c, d) {
  const r0 = b[0] - a[0], r1 = b[1] - a[1], q0 = d[0] - c[0], q1 = d[1] - c[1], den = r0 * q1 - r1 * q0; // no arrays: called O(n²) times
  if (Math.abs(den) < 1e-15) return null;
  const c0 = c[0] - a[0], c1 = c[1] - a[1], t = (c0 * q1 - c1 * q0) / den, u = (c0 * r1 - c1 * r0) / den, e = 1e-9;
  return t > e && t < 1 - e && u > e && u < 1 - e ? [a[0] + t * r0, a[1] + t * r1] : null;
}
// An inset ring with its swallowtails cut out: where an edge crosses a later one (an inset deeper than the curve's
// radius there), the points between move to the crossing, so the ring keeps its point count for the walls.
function untangle(ring) {
  const L = ring.length, p = ring.map((v) => [...v]);
  if (L < 4) return p;
  for (let i = 0; i < L; i++) {
    for (let s = 2; s <= L / 2; s++) {
      const j = (i + s) % L, x = crossAt(p[i], p[(i + 1) % L], p[j], p[(j + 1) % L]);
      if (!x) continue;
      for (let k = 1; k <= s; k++) p[(i + k) % L] = [...x];
      i += s - 1;
      break;
    }
  }
  return p;
}
const inside = ([x, y], poly) => poly.reduce((c, p, i) => {
  const q = poly[(i + 1) % poly.length];
  return (p[1] > y) !== (q[1] > y) && x < p[0] + ((y - p[1]) * (q[0] - p[0])) / (q[1] - p[1]) ? !c : c;
}, false);

// Caps: ear clipping, holes first bridged to the outline. Walls: a quad per outline edge, smooth normals across
// curve samples and smooth points, split at corners. A bevel (D-86) insets the caps by its radius and joins them to
// the walls by a quarter circle of BEVEL_STEPS rings.
const BEVEL_STEPS = 4;
function extrudeGeometry(m, fit = true) {
  if (m.pieces) { // f62: front, back and every wall as one
    const g = framed(joinGeometry(m.pieces.map((p) => extrudeGeometry({ depth: m.depth, bevel: m.bevel, outline: p.outline, holes: p.holes }, fit))), m.frame);
    return { ...g, faces: g.faces.map((x) => Math.min(x, 2)) };
  }
  let face0 = 2; // f62: front, back, then a wall per outline edge and per hole edge, in the recipe's order
  const loops = [m.outline, ...m.holes].map((pts, i) => {
    const { poly, starts } = flatten(pts);
    const hard = new Set(starts.filter((_, k) => corner(pts[k])));
    const keep = (area(poly) > 0) === (i === 0); // outline counter-clockwise, holes clockwise
    const order = keep ? poly.map((_, k) => k) : poly.map((_, k) => (poly.length - k) % poly.length);
    const segment = (k) => (keep ? order[k] : order[(k + 1) % poly.length]), first = face0; // the recipe's piece from point segment(k) on
    face0 += starts.length;
    return { poly: order.map((k) => poly[k]), hard: order.map((k) => hard.has(k)), face: (k) => first + starts.findLastIndex((st) => st <= segment(k)) };
  });
  const positions = [], normals = [], uvs = [], indices = [], faces = [], h = m.depth / 2, r = m.bevel ?? 0;
  // Each loop's outward edge normals and, per point, the miter: the offset that moves both edges by 1.
  for (const l of loops) {
    const L = l.poly.length;
    l.edge = l.poly.map((a, k) => { const b = l.poly[(k + 1) % L]; return norm([b[1] - a[1], a[0] - b[0], 0]); });
    l.miter = l.poly.map((_, k) => {
      const e0 = l.edge[(k + L - 1) % L], e1 = l.edge[k], bis = norm(e0.map((c, q) => c + e1[q]));
      return scale(bis, 1 / Math.max(1e-6, dot(bis, e1))); // D-286: the true miter; untangle cuts where a spike's inset overlaps
    });
    const insets = new Map(); // the bevel's rings come in pairs, top and bottom
    l.inset = (d) => (d === 0 ? l.poly : insets.get(d) ?? insets.set(d, untangle(l.poly.map((p, k) => [p[0] - d * l.miter[k][0], p[1] - d * l.miter[k][1]]))).get(d));
  }
  const flat = loops.flatMap((l) => l.inset(r));
  const tris = triangulate(loops.map((l) => l.inset(r)));
  for (const [z, s] of [[h, 1], [-h, -1]]) {
    const first = positions.length / 3;
    for (const [x, y] of flat) { positions.push(x, y, z); normals.push(0, 0, s); }
    uvs.push(...planarUv(flat.map(([x, y]) => [s * x, y]), fit).flat()); // seen from outside
    for (let k = 0; k < tris.length; k += 3) {
      const t = s > 0 ? [tris[k], tris[k + 1], tris[k + 2]] : [tris[k], tris[k + 2], tris[k + 1]];
      indices.push(...t.map((i) => first + i)); faces.push(s > 0 ? 0 : 1);
    }
  }
  // Rings up the side, bottom to top: { z, d: inset, s, c: the normal's share across and along z }.
  const rings = r === 0 ? [{ z: -h, d: 0, s: 1, c: 0 }, { z: h, d: 0, s: 1, c: 0 }] : [-1, 1].flatMap((side) =>
    Array.from({ length: BEVEL_STEPS + 1 }, (_, j) => {
      const th = ((side < 0 ? j : BEVEL_STEPS - j) / BEVEL_STEPS) * (Math.PI / 2); // 0 at the cap's edge
      return { z: side * (h - r * (1 - JM.cos(th))), d: r * (1 - JM.sin(th)), s: JM.sin(th), c: side * JM.cos(th) };
    }));
  for (const l of loops) {
    const { poly, hard, edge } = l, L = poly.length, along = [0], ring = rings.map((g) => l.inset(g.d));
    for (let k = 0; k < L; k++) along.push(along[k] + dist(poly[k], poly[(k + 1) % L]));
    const U = (k) => (fit ? along[k] / along[L] : along[k]), V = (z) => (fit ? (h - z) / m.depth : h - z);
    const at = (k, e) => (hard[k % L] ? edge[e % L] : norm(edge[(k + L - 1) % L].map((c, q) => c + edge[k % L][q])));
    const tilt = (n, g) => (g.c === 0 ? n : norm([n[0] * g.s, n[1] * g.s, g.c]));
    for (let k = 0; k < L; k++) {
      const na = at(k, k), nb = at(k + 1, k);
      for (let j = 0; j + 1 < rings.length; j++) {
        const first = positions.length / 3;
        for (const [i, nn, r, e] of [[k, na, j, k], [(k + 1) % L, nb, j, k + 1], [(k + 1) % L, nb, j + 1, k + 1], [k, na, j + 1, k]]) {
          const g = rings[r];
          positions.push(ring[r][i][0], ring[r][i][1], g.z); normals.push(...tilt(nn, g)); uvs.push(U(e), V(g.z));
        }
        indices.push(first, first + 1, first + 2, first, first + 2, first + 3); faces.push(l.face(k), l.face(k));
      }
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces) };
}

// --- Projection (§5.10, D-186..D-195) ---
// An extrude outline `{ "project": { of, direction, key, cut, fill, line, cell, gap } }`: the region node `of`'s
// subtree covers seen along `direction` (the silhouette), or with `cut` where the plane that far back against the
// rays slices it. Read here, worked out by projectMesh once the whole tree is read. The extrude lies across the
// rays, its depth back toward where they come from.
function projected(e, scope, at) {
  const oat = `${at}/outline`, pat = `${oat}/project`, p = e.outline.project;
  only(e.outline, ['project'], oat);
  need(isObj(p), pat, 'must be an object');
  only(p, ['of', 'direction', 'cut', 'fill', 'line', 'cell', 'gap'], pat);
  need(Number.isInteger(p.of) && p.of >= 0, `${pat}/of`, 'must be a node index');
  need(Array.isArray(p.direction) && p.direction.length === 3, `${pat}/direction`, 'must be [x, y, z]');
  const direction = p.direction.map((c, a) => num(c, scope, `${pat}/direction/${a}`));
  need(JM.hypot(...direction) > 1e-12, `${pat}/direction`, 'must not be all zero');
  need(p.fill === undefined || typeof p.fill === 'boolean', `${pat}/fill`, 'must be true or false');
  const opt = (k, ok, what) => {
    if (p[k] === undefined) return undefined;
    const v = num(p[k], scope, `${pat}/${k}`);
    need(ok(v), `${pat}/${k}`, `must be ${what}, is ${v}`);
    return v;
  };
  const cut = opt('cut', () => true, 'a number'), line = opt('line', (v) => v > 0, '> 0'), cell = opt('cell', (v) => v > 0, '> 0');
  const gap = opt('gap', (v) => v >= 0, '>= 0') ?? 0;
  need(e.holes === undefined, `${at}/holes`, 'cannot stand next to a projected outline');
  const depth = num(e.depth, scope, `${at}/depth`);
  need(depth > 0, `${at}/depth`, `must be > 0, is ${depth}`);
  const bevel = e.bevel === undefined ? 0 : num(e.bevel, scope, `${at}/bevel`);
  need(bevel >= 0 && bevel <= depth / 2, `${at}/bevel`, `must be in 0..depth / 2 (${depth / 2}), is ${bevel}`);
  return { type: 'extrude', project: { of: p.of, direction, cut, fill: !!p.fill, line, cell, gap, at: pat }, depth, ...(bevel > 0 && { bevel }) };
}

// A projection's extrude, from the read tree: the shapes under every drawn copy of node `of` (placed models too),
// in the frame of the copy that draws the projection (`rec`; none: the model's). Shown shapes count; under a node with
// `project` (D-254), shapes count, shown or hidden, when it is true and never when false; a copy hidden by its own
// `visible` counts only with its own `"project": true` (D-202). Copies a repeat
// leaves out never count, nor do other projections.
function projectMesh(m, rec, tree, meshes, nodeCount, skip) {
  const p = m.project;
  need(p.of < nodeCount, `${p.at}/of`, `must be a node index 0..${nodeCount - 1}`);
  const inv = invert(rec ? rec.world : IDENTITY), d = norm(p.direction), w = scale(d, -1);
  let u = sub([1, 0, 0], scale(w, w[0]));
  if (JM.hypot(...u) < 1e-6) u = sub([0, 0, -1], scale(w, -w[2])); // looking along x: u is −z
  u = norm(u);
  const v = cross(w, u), tris = [], geo = new Map();
  // forced: what the nearest `project` above says (D-254); without one, shown shapes count
  const take = (r, forced, shown) => {
    if (!r.drawn) return;
    const pr = r.node.jig?.project;
    if (pr !== undefined) forced = pr;
    else if (!r.node.visible) forced = false; // D-202: hidden by its own visible, a parent's project brings it not back
    const own = shown && !r.hidden, here = forced ?? own;
    if (here && r.mesh !== undefined && !skip.has(r.mesh)) {
      if (!geo.has(r.mesh)) geo.set(r.mesh, geometry(meshes[r.mesh]));
      const { positions: q, indices: ix } = geo.get(r.mesh), M = mul(inv, r.world);
      const at = (k) => {
        const x = q[3 * k], y = q[3 * k + 1], z = q[3 * k + 2];
        const s = [0, 1, 2].map((a) => M[a] * x + M[4 + a] * y + M[8 + a] * z + M[12 + a]);
        return [dot(s, u), dot(s, v), dot(s, w)];
      };
      for (let t = 0; t < ix.length; t += 3) tris.push([at(ix[t]), at(ix[t + 1]), at(ix[t + 2])]);
    }
    for (const k of r.kids) take(k, forced, own);
  };
  (function find(recs) { for (const r of recs) { if (r.i === p.of && !r.foreign) take(r, undefined, true); else find(r.kids); } })(tree);
  const pieces = tris.length ? traceRegion(tris, p) : [];
  const out = { type: 'extrude', pieces, frame: [u, v, w], depth: m.depth, ...(m.bevel && { bevel: m.bevel }) };
  try { geometry(out); } catch (err) { need(false, p.at, `its outline can't be built (${err.message.replace(/^\/: /, '')}); try a larger cell or line`); }
  return out;
}

// The covered region of triangles [[u, v, w] × 3] on a grid: a cell counts when its centre is inside a triangle
// (silhouette), or when an odd number of triangles lie above the cut plane w = cut there (inside the solid, which
// needs closed shapes). Then: gaps up to `gap` closed, holes filled (`fill`), only a band `line` wide along the edges
// kept (`line`); traced along cell edges and simplified to a cell. Returns [{ outline, holes }].
function traceRegion(tris, { cut, fill, line, cell, gap, at }) {
  const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
  for (const t of tris) for (const q of t) for (const a of [0, 1]) { lo[a] = Math.min(lo[a], q[a]); hi[a] = Math.max(hi[a], q[a]); }
  const c = cell ?? Math.max(1e-4, Math.max(hi[0] - lo[0], hi[1] - lo[1]) / 256);
  const pad = 2 + Math.ceil(gap / c), W = Math.ceil((hi[0] - lo[0]) / c) + 2 * pad, H = Math.ceil((hi[1] - lo[1]) / c) + 2 * pad;
  need(W * H <= 4e6, `${at}/cell`, `makes a grid of ${W} x ${H} cells; give a larger cell (now ${c})`);
  const U = (i) => lo[0] + (i - pad + 0.5) * c, V = (j) => lo[1] + (j - pad + 0.5) * c;
  let mask = new Uint8Array(W * H);
  for (const [a, b, e] of tris) {
    const ar = (b[0] - a[0]) * (e[1] - a[1]) - (b[1] - a[1]) * (e[0] - a[0]);
    if (Math.abs(ar) < 1e-14) { // edge-on (a sheet seen along its plane): its edges mark a silhouette, never a cut
      if (cut !== undefined) continue;
      for (const [s, f] of [[a, b], [b, e], [e, a]]) {
        const n = Math.ceil(JM.hypot(f[0] - s[0], f[1] - s[1]) / (c / 2)) + 1;
        for (let k = 0; k <= n; k++) mask[(Math.floor((s[1] + (f[1] - s[1]) * k / n - lo[1]) / c) + pad) * W + Math.floor((s[0] + (f[0] - s[0]) * k / n - lo[0]) / c) + pad] = 1;
      }
      continue;
    }
    const i0 = Math.floor((Math.min(a[0], b[0], e[0]) - lo[0]) / c) + pad, i1 = Math.ceil((Math.max(a[0], b[0], e[0]) - lo[0]) / c) + pad;
    const j0 = Math.floor((Math.min(a[1], b[1], e[1]) - lo[1]) / c) + pad, j1 = Math.ceil((Math.max(a[1], b[1], e[1]) - lo[1]) / c) + pad;
    for (let j = Math.max(0, j0); j <= Math.min(H - 1, j1); j++) for (let i = Math.max(0, i0); i <= Math.min(W - 1, i1); i++) {
      const x = U(i), y = V(j);
      const l1 = ((b[0] - x) * (e[1] - y) - (b[1] - y) * (e[0] - x)) / ar, l2 = ((e[0] - x) * (a[1] - y) - (e[1] - y) * (a[0] - x)) / ar, l3 = 1 - l1 - l2;
      if (l1 < 0 || l2 < 0 || l3 < 0) continue;
      if (cut === undefined) mask[j * W + i] = 1;
      else if (l1 * a[2] + l2 * b[2] + l3 * e[2] > cut) mask[j * W + i] ^= 1;
    }
  }
  const grow = (m, r, val) => { // dilate (val 1) or erode (val 0) by a disc of r cells; outside the grid counts as 0
    const out = val === 0 ? 0 : Infinity, g = new Float64Array(W * H); // g: cells along the row to the nearest val
    for (let j = 0; j < H; j++) {
      for (let i = 0, d = out; i < W; i++) { d = m[j * W + i] === val ? 0 : d + 1; g[j * W + i] = d; }
      for (let i = W - 1, d = out; i >= 0; i--) { d = m[j * W + i] === val ? 0 : d + 1; if (d < g[j * W + i]) g[j * W + i] = d; }
    }
    const o = m.slice();
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
      if (m[j * W + i] === val) continue;
      for (let dj = -r; dj <= r; dj++) {
        const jj = j + dj, h = jj < 0 || jj >= H ? out : g[jj * W + i];
        if (h * h + dj * dj <= r * r) { o[j * W + i] = val; break; }
      }
    }
    return o;
  };
  const rg = Math.round(gap / c);
  if (rg > 0) mask = grow(grow(mask, rg, 1), rg, 0);
  if (fill) { // what a flood from the border does not reach is inside
    const seen = new Uint8Array(W * H), st = [0];
    seen[0] = 1;
    while (st.length) {
      const k = st.pop(), i = k % W, j = (k - i) / W;
      for (const [ii, jj] of [[i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]]) {
        const kk = jj * W + ii;
        if (ii >= 0 && jj >= 0 && ii < W && jj < H && !seen[kk] && !mask[kk]) { seen[kk] = 1; st.push(kk); }
      }
    }
    for (let k = 0; k < W * H; k++) if (!seen[k]) mask[k] = 1;
  }
  unpinch(mask, W, H);
  if (line !== undefined) {
    const inner = grow(mask, Math.max(1, Math.round(line / c)), 0);
    for (let k = 0; k < W * H; k++) if (inner[k]) mask[k] = 0;
    unpinch(mask, W, H);
  }
  const label = new Int32Array(W * H).fill(-1);
  let n = 0;
  for (let k0 = 0; k0 < W * H; k0++) {
    if (!mask[k0] || label[k0] >= 0) continue;
    const st = [k0];
    label[k0] = n;
    while (st.length) {
      const k = st.pop(), i = k % W, j = (k - i) / W;
      for (const [ii, jj] of [[i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]]) {
        const kk = jj * W + ii;
        if (ii >= 0 && jj >= 0 && ii < W && jj < H && mask[kk] && label[kk] < 0) { label[kk] = n; st.push(kk); }
      }
    }
    n++;
  }
  const pieces = Array.from({ length: n }, () => ({ outline: null, holes: [] }));
  const metres = (pts) => simplifyLoop(pts.map(([i, j]) => [lo[0] + (i - pad) * c, lo[1] + (j - pad) * c]), c);
  for (const { cell: k, pts } of cellLoops(mask, W, H)) {
    const piece = pieces[label[k]], a = area(pts);
    if (a > 0) piece.outline = metres(pts); // counter-clockwise: the outer edge; clockwise: a hole
    else if (a < 0) piece.holes.push(metres(pts));
  }
  return pieces.filter((q) => q.outline && q.outline.length >= 3).map((q) => ({ outline: q.outline, holes: q.holes.filter((h) => h.length >= 3) }));
}
// cells that touch only at a corner would make two loops share it: join them
function unpinch(m, W, H) {
  for (let again = true; again;) {
    again = false;
    for (let j = 0; j + 1 < H; j++) for (let i = 0; i + 1 < W; i++) {
      const a = m[j * W + i], b = m[j * W + i + 1], c = m[(j + 1) * W + i], d = m[(j + 1) * W + i + 1];
      if (a === d && b === c && a !== b) { m[j * W + i] = m[j * W + i + 1] = m[(j + 1) * W + i] = m[(j + 1) * W + i + 1] = 1; again = true; }
    }
  }
}
// The boundary loops of a 0/1 grid along cell edges, the region on the left (outer edges counter-clockwise), each
// with one of its region's cells.
function cellLoops(m, W, H) {
  const on = (i, j) => i >= 0 && j >= 0 && i < W && j < H && m[j * W + i] === 1;
  const next = new Map(), cellOf = new Map(), key = (i, j) => j * (W + 1) + i;
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    if (!on(i, j)) continue;
    const add = (a, b) => { next.set(key(...a), b); cellOf.set(key(...a), j * W + i); };
    if (!on(i, j - 1)) add([i, j], [i + 1, j]);
    if (!on(i + 1, j)) add([i + 1, j], [i + 1, j + 1]);
    if (!on(i, j + 1)) add([i + 1, j + 1], [i, j + 1]);
    if (!on(i - 1, j)) add([i, j + 1], [i, j]);
  }
  const out = [];
  for (const [k0] of next) {
    if (!next.has(k0)) continue;
    const pts = [], cell = cellOf.get(k0);
    let k = k0;
    while (next.has(k)) { const b = next.get(k); next.delete(k); pts.push([k % (W + 1), Math.floor(k / (W + 1))]); k = key(...b); }
    out.push({ cell, pts });
  }
  return out;
}
// Douglas-Peucker on a closed loop, split at the point farthest from its first.
function simplifyLoop(p, tol) {
  const dp = (a) => {
    if (a.length < 3) return a;
    const [x0, y0] = a[0], [x1, y1] = a[a.length - 1], L = JM.hypot(x1 - x0, y1 - y0) || 1e-12;
    let best = 0, bi = 0;
    for (let i = 1; i < a.length - 1; i++) { const dd = Math.abs((x1 - x0) * (y0 - a[i][1]) - (x0 - a[i][0]) * (y1 - y0)) / L; if (dd > best) { best = dd; bi = i; } }
    return best <= tol ? [a[0], a[a.length - 1]] : [...dp(a.slice(0, bi + 1)).slice(0, -1), ...dp(a.slice(bi))];
  };
  let far = 0;
  for (let i = 1; i < p.length; i++) if (JM.hypot(p[i][0] - p[0][0], p[i][1] - p[0][1]) > JM.hypot(p[far][0] - p[0][0], p[far][1] - p[0][1])) far = i;
  const r = [...dp(p.slice(0, far + 1)).slice(0, -1), ...dp([...p.slice(far), p[0]]).slice(0, -1)];
  return r.map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)]);
}
// Shapes joined into one, and turned by a frame [u, v, w] (the columns: where x, y and z go).
function joinGeometry(gs) {
  const cat = (k, T) => { const o = new T(gs.reduce((s, g) => s + g[k].length, 0)); let at = 0; for (const g of gs) { o.set(g[k], at); at += g[k].length; } return o; };
  const indices = new Uint32Array(gs.reduce((s, g) => s + g.indices.length, 0));
  let at = 0, base = 0;
  for (const g of gs) { for (let k = 0; k < g.indices.length; k++) indices[at + k] = g.indices[k] + base; at += g.indices.length; base += g.positions.length / 3; }
  return { positions: cat('positions', Float32Array), normals: cat('normals', Float32Array), uvs: cat('uvs', Float32Array), indices, faces: cat('faces', Uint32Array) };
}
function framed(g, [u, v, w]) {
  for (const k of ['positions', 'normals']) {
    const a = g[k];
    for (let i = 0; i < a.length; i += 3) { const x = a[i], y = a[i + 1], z = a[i + 2]; for (let c = 0; c < 3; c++) a[i + c] = u[c] * x + v[c] * y + w[c] * z; }
  }
  return g;
}

// --- Lathe (draft f13, D-88) ---
// { profile: [[r, y, ...handles], ...], sides, caps }: an open profile in loft's point form, r ≥ 0, revolved about
// the y axis. The solid is the region between the profile and the axis; the surface faces away from it, whichever
// way the profile runs. An end at r = 0 closes to a point; an end at r > 0 gets a flat cap unless `caps` leaves it
// open (D-90). Laid out as a loft up +y with circle sections: point 0 of each ring at +x, then toward −z.

function lathe(l, scope, at) {
  need(isObj(l), at, 'must be an object');
  only(l, ['profile', 'sides', 'caps', 'dents', 'thickness'], at);
  const profile = pointList(l.profile, scope, `${at}/profile`);
  need(profile.length >= 2, `${at}/profile`, 'needs at least 2 points');
  profile.forEach((p, j) => {
    need(p[0] >= 0, `${at}/profile/${j}/0`, `must be >= 0 (a radius), is ${p[0]}`);
    need(j === 0 || dist(p.slice(0, 2), profile[j - 1].slice(0, 2)) > 1e-9, `${at}/profile/${j}`, 'repeats the point before it');
  });
  const { poly } = profileLine(profile);
  need(poly.every(([r]) => r > -1e-9), `${at}/profile`, 'crosses the axis (r < 0) between its points');
  need(Math.abs(area(closeOnAxis(poly))) > 1e-12, `${at}/profile`, 'must enclose an area with the axis');
  // Rounded, then clamped, as a loft's (D-37).
  const sides = Math.min(256, Math.max(3, Math.round(l.sides === undefined ? 24 : num(l.sides, scope, `${at}/sides`))));
  const caps = capsOf(l.caps, `${at}/caps`);
  const m = { type: 'lathe', profile, sides, ...(caps && { caps }), ...dentsOf(l, scope, at, poly.reduce((a, q, i) => (i ? a + dist(q, poly[i - 1]) : 0), 0)) };
  const open = (i, end) => poly[i][0] > 1e-9 && capKind(caps, end) === 'none';
  need(!m.thickness || open(0, 'start') || open(poly.length - 1, 'end'), `${at}/thickness`, 'needs an open end (r > 0, caps "none")');
  return m;
}

// Draft f35 (D-168..D-170): cylinder, cone, sphere and capsule, centred on the origin with their axis along +y, built
// as the lathe they stand for (same triangles, uv, sides; caps on cylinder and cone). Sphere and capsule profiles are
// smooth points with no handles ([r, y, 0, 0]): one ring per point, normals smooth across them.
const ROUND = ['cylinder', 'cone', 'sphere', 'capsule', 'superellipsoid', 'torus'];
function round(kind, o, scope, at) {
  need(isObj(o), at, 'must be an object');
  const int = (k, dflt, lo, hi) => Math.min(hi, Math.max(lo, Math.round(o[k] === undefined ? dflt : num(o[k], scope, `${at}/${k}`))));
  if (kind === 'torus') { // draft f43 Q-4: the closed loft round y in the xz plane, a circle section
    only(o, ['radius', 'tube', 'sides', 'steps'], at);
    const R = num(o.radius, scope, `${at}/radius`), r = num(o.tube, scope, `${at}/tube`);
    need(R > 0, `${at}/radius`, `must be > 0, is ${R}`);
    need(r > 0 && r < R, `${at}/tube`, `must be > 0 and < radius (${R}), is ${r}`);
    return loft({ path: [{ arc: { center: [0, 0, 0], radius: R, from: 0, to: 360, plane: 'zx' } }], closed: true, sides: int('sides', 24, 3, 256), steps: int('steps', 48, 1, 1024),
      sections: [{ t: 0, points: { circle: r } }] }, {}, at);
  }
  if (kind === 'superellipsoid') { // draft f43 Q-4: Barr's superquadric, y up
    only(o, ['radius', 'exponents', 'sides'], at);
    const radius = Array.isArray(o.radius) ? vec(o.radius, 3, scope, `${at}/radius`) : Array(3).fill(num(o.radius, scope, `${at}/radius`));
    radius.forEach((c, k) => need(c > 0, `${at}/radius`, `must be > 0, is ${c} (${'abc'[k]})`));
    const exponents = vec(o.exponents ?? [1, 1], 2, scope, `${at}/exponents`);
    exponents.forEach((c, k) => need(c > 0, `${at}/exponents/${k}`, `must be > 0, is ${c}`));
    return { type: 'superellipsoid', radius, exponents, sides: int('sides', 24, 3, 256) };
  }
  const flat = kind === 'cylinder' || kind === 'cone';
  only(o, ['radius', ...(kind === 'sphere' ? [] : ['height']), 'sides', ...(flat ? ['caps'] : [])], at);
  const sides = Math.min(256, Math.max(3, Math.round(o.sides === undefined ? 24 : num(o.sides, scope, `${at}/sides`))));
  const [r0, r1] = kind === 'cone' ? vec(o.radius, 2, scope, `${at}/radius`) : Array(2).fill(num(o.radius, scope, `${at}/radius`));
  if (kind === 'cone') need(r0 >= 0 && r1 >= 0 && r0 + r1 > 0, `${at}/radius`, `must be >= 0 and not both 0, is [${r0}, ${r1}]`);
  else need(r0 > 0, `${at}/radius`, `must be > 0, is ${r0}`);
  const h = kind === 'sphere' ? 2 * r0 : num(o.height, scope, `${at}/height`);
  need(h > 0, `${at}/height`, `must be > 0, is ${h}`);
  if (kind === 'capsule') need(h >= 2 * r0 - 1e-9, `${at}/height`, `must be >= 2 radius (${2 * r0}), is ${h}`);
  if (flat) { const caps = capsOf(o.caps, `${at}/caps`); return { type: 'lathe', kind, profile: [[r0, -h / 2], [r1, h / 2]], sides, ...(caps && { caps }) }; }
  // Arcs: a sphere sides/2 steps pole to pole, a capsule's ends sides/4 each, so both are as round as a ring.
  const q = Math.max(1, Math.round(sides / 4)), mid = h / 2 - r0;
  const arc = (y0, from, to) => Array.from({ length: q + 1 }, (_, k) => { const a = from + ((to - from) * k) / q; return [r0 * JM.sin(a), y0 - r0 * JM.cos(a), 0, 0]; });
  const profile = [...arc(-mid, 0, Math.PI / 2), ...arc(mid, Math.PI / 2, Math.PI).slice(mid > 1e-9 ? 0 : 1)];
  return { type: 'lathe', kind, profile: profile.map((p) => p.map((c) => (Math.abs(c) < 1e-12 ? 0 : c))), sides };
}

// Draft f43 Q-4: a superellipsoid as a grid laid out as a sphere's lathe: round(sides / 2) rows pole to pole at
// latitude φ, sides + 1 columns at θ = 2π j / sides (the last a seam copy); x = a C(φ)^e1 C(θ)^e2, y = b S(φ)^e1,
// z = -c C(φ)^e1 S(θ)^e2, powers keeping the sign. Normals smooth, summed from the faces; the poles' along ∓y.
function superellipsoidGeometry({ radius: [a, b, c], exponents: [e1, e2], sides: n }, fit = true) {
  const rows = Math.max(1, Math.round(n / 2)), w = n + 1, sp = (x, e) => Math.sign(x) * JM.pow(Math.abs(x), e);
  const positions = [], uvs = [], indices = [];
  for (let k = 0; k <= rows; k++) {
    const phi = -Math.PI / 2 + (Math.PI * k) / rows, cp = k === 0 || k === rows ? 0 : sp(JM.cos(phi), e1), y = k === 0 ? -b : k === rows ? b : b * sp(JM.sin(phi), e1);
    for (let j = 0; j < w; j++) { const th = (2 * Math.PI * j) / n; positions.push(a * cp * sp(JM.cos(th), e2), y, -c * cp * sp(JM.sin(th), e2)); }
  }
  const at = (i) => [positions[3 * i], positions[3 * i + 1], positions[3 * i + 2]];
  // uv: "fit" j / sides, k / rows; "meters" by length round the row from column 0, and up column 0 from the bottom pole
  let up = 0;
  for (let k = 0; k <= rows; k++) {
    if (k) up += dist(at(k * w), at((k - 1) * w));
    let round = 0;
    for (let j = 0; j < w; j++) { if (j) round += dist(at(k * w + j), at(k * w + j - 1)); uvs.push(fit ? j / n : round, fit ? k / rows : up); }
  }
  for (let k = 0; k < rows; k++) for (let j = 0; j < n; j++) {
    const p = k * w + j, p1 = p + 1, q = p + w, q1 = p1 + w;
    indices.push(p, p1, q1, p, q1, q);
  }
  const home = (i) => (i % w === n ? i - n : i), normals = new Array(positions.length).fill(0);
  for (let k = 0; k < indices.length; k += 3) {
    const [p, q, r] = [indices[k], indices[k + 1], indices[k + 2]], f = cross(sub(at(q), at(p)), sub(at(r), at(p)));
    for (const i of [p, q, r]) for (let d = 0; d < 3; d++) normals[3 * home(i) + d] += f[d];
  }
  for (let i = 0; i < normals.length; i += 3) normals.splice(i, 3, ...norm(normals.slice(3 * home(i / 3), 3 * home(i / 3) + 3)));
  for (let j = 0; j < w; j++) { normals.splice(3 * j, 3, 0, -1, 0); normals.splice(3 * (rows * w + j), 3, 0, 1, 0); }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: new Uint32Array(indices.length / 3) };
}

// The open profile as a polyline (the closing edge left out), the polyline indices of its inner corners, and
// where each point's piece starts in it.
export function profileLine(pts) {
  const { poly, starts } = flatten(pts);
  return { poly: poly.slice(0, starts[starts.length - 1] + 1), hard: starts.filter((_, k) => k > 0 && k < pts.length - 1 && corner(pts[k])), starts };
}
const closeOnAxis = (poly) => [...poly, [0, poly[poly.length - 1][1]], [0, poly[0][1]]];

// A strip of rings per run of the profile between corners (so normals split there), each ring closed by a seam
// copy of its point 0; normals square to the profile. uv as a loft's (D-80): u round the ring, v along the profile.
function latheGeometry(m, fit = true) {
  const { poly, hard, starts } = profileLine(m.profile), n = m.sides, w = n + 1;
  const one = m.kind === 'sphere' || m.kind === 'capsule', E = one ? 1 : m.profile.length - 1, faces = []; // f62: a strip per profile edge, then start and end
  const edgeAt = (i) => (one ? 0 : starts.findLastIndex((st) => st <= i));
  const out = area(closeOnAxis(poly)) > 0; // counter-clockwise round the solid: quads as listed face out
  const along = [0];
  for (let i = 1; i < poly.length; i++) along.push(along[i - 1] + dist(poly[i], poly[i - 1]));
  const L = along[along.length - 1], ang = (j) => (2 * Math.PI * j) / n;
  const positions = [], normals = [], uvs = [], indices = [], tu = [];
  const cuts = [0, ...hard, poly.length - 1];
  for (let c = 0; c + 1 < cuts.length; c++) {
    const s = cuts[c], e = cuts[c + 1], first = positions.length / 3;
    for (let i = s; i <= e; i++) {
      const [tr, ty] = sub(poly[Math.min(i + 1, e)], poly[Math.max(i - 1, s)]), [nr, ny] = norm(out ? [ty, -tr] : [-ty, tr]);
      for (let j = 0; j < w; j++) {
        const [r, y] = poly[i], a = ang(j), cs = JM.cos(a), sn = JM.sin(a);
        positions.push(r * cs, y, -r * sn); normals.push(nr * cs, ny, -nr * sn);
        uvs.push(fit ? j / n : r * a, fit ? along[i] / L : along[i]);
        tu.push([along[i] / L, j / n, 2 * Math.PI * r]);
      }
    }
    for (let i = 0; i < e - s; i++) for (let j = 0; j < n; j++) {
      const a = first + i * w + j, a1 = a + 1, b = a + w, b1 = a1 + w;
      indices.push(...(out ? [a, a1, b1, a, b1, b] : [a, b1, a1, a, b, b1])); faces.push(edgeAt(s + i), edgeAt(s + i));
    }
  }
  // Flat caps at ends off the axis, facing away from the solid; coordinates as a loft cap's.
  for (const [i, end, s] of [[0, 'start', out ? -1 : 1], [poly.length - 1, 'end', out ? 1 : -1]]) {
    const [r, y] = poly[i];
    if (r < 1e-9 || capKind(m.caps, end) !== 'flat') continue;
    const first = positions.length / 3, ring = Array.from({ length: n }, (_, j) => [r * JM.cos(ang(j)), r * JM.sin(ang(j))]);
    for (const [u, v] of ring) { positions.push(u, y, -v); normals.push(0, s, 0); tu.push(null); }
    uvs.push(...planarUv(ring.map(([u, v]) => [s * u, v]), fit).flat());
    for (let j = 1; j + 1 < n; j++) { indices.push(...(s > 0 ? [0, j, j + 1] : [0, j + 1, j]).map((k) => first + k)); faces.push(end === 'start' ? E : E + 1); } // a fan faces +y
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), tu, length: L };
}

// Draft f27 (D-140): each dent moves the side's vertices against their undented normal by depth·f(s), s the
// distance from the dent's centre along the surface (t by `length`, u by ring length, wrapping round) over its radius.
// A vertex elsewhere at the same place (a cap's rim, the seam copy) moves with it. Normals are then summed from the
// faces again, kept apart where they were split (corners, cap edges).
const FALL = { smooth: (s) => JM.pow(1 - s * s, 2), sphere: (s) => Math.sqrt(1 - s * s), linear: (s) => 1 - s };
const posKey = (p, i) => `${Math.round(p[3 * i] * 1e6)},${Math.round(p[3 * i + 1] * 1e6)},${Math.round(p[3 * i + 2] * 1e6)}`;
function dent({ positions, normals, uvs, indices, faces }, dents, tu, length) {
  const N = positions.length / 3, move = new Map(), pos = Float32Array.from(positions);
  for (let i = 0; i < N; i++) {
    if (!tu[i]) continue;
    const [t, u, ring] = tu[i];
    let d = 0;
    for (const q of dents) {
      const du = ((((u - q.u) % 1) + 1.5) % 1) - 0.5, s = JM.hypot(((t - q.t) * length) / q.radius[0], (du * ring) / q.radius[1]);
      if (s < 1) d += q.depth * FALL[q.falloff](s);
    }
    const k = posKey(positions, i);
    if (d && !move.has(k)) move.set(k, [0, 1, 2].map((a) => -d * normals[3 * i + a]));
  }
  for (let i = 0; i < N; i++) { const v = move.get(posKey(positions, i)); if (v) for (let a = 0; a < 3; a++) pos[3 * i + a] += v[a]; }
  const group = [], sums = new Map(); // a vertex's group: same place, same undented normal
  for (let i = 0; i < N; i++) group.push(`${posKey(positions, i)}|${[0, 1, 2].map((a) => Math.round(normals[3 * i + a] * 1e3)).join(',')}`);
  const at = (i) => [pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]];
  for (let k = 0; k < indices.length; k += 3) {
    const [a, b, c] = [indices[k], indices[k + 1], indices[k + 2]], f = cross(sub(at(b), at(a)), sub(at(c), at(a)));
    for (const i of [a, b, c]) { const g = sums.get(group[i]) ?? [0, 0, 0]; sums.set(group[i], g.map((x, q) => x + f[q])); }
  }
  const nrm = new Float32Array(3 * N);
  for (let i = 0; i < N; i++) nrm.set(norm(sums.get(group[i]) ?? [normals[3 * i], normals[3 * i + 1], normals[3 * i + 2]]), 3 * i);
  return { positions: pos, normals: nrm, uvs, indices, faces };
}

// Draft f27 (D-142): a wall w thick. The inner surface is every vertex moved inward: where faces meet at a crease (a
// cap's rim) along the mean of their normals, far enough that each face's wall is w (at most 3w), so the inner floor
// meets the inner side. A rim of flat quads joins the outer and inner surface along every open edge.
function shell(g, w, F) {
  if (!w) return g;
  const { positions: P, normals: Nm, uvs, indices: I } = g, N = P.length / 3, tris = I.length / 3; // F: the inside's face (f62), the rim's F + 1
  const faces = [...g.faces];
  const key = Array.from({ length: N }, (_, i) => posKey(P, i)), dirs = new Map();
  for (let i = 0; i < N; i++) {
    const n = [Nm[3 * i], Nm[3 * i + 1], Nm[3 * i + 2]], d = dirs.get(key[i]) ?? [];
    if (!d.some((m) => dot(m, n) > 0.9999)) d.push(n);
    dirs.set(key[i], d);
  }
  const off = new Map();
  for (const [k, ns] of dirs) {
    const d = norm(ns.reduce((a, n) => a.map((c, q) => c + n[q]), [0, 0, 0])), c = Math.min(...ns.map((n) => dot(d, n)));
    off.set(k, scale(d, -Math.min(3 * w, w / Math.max(c, 1e-9))));
  }
  const positions = [...P], normals = [...Nm], uv = [...uvs], indices = [...I];
  for (let i = 0; i < N; i++) {
    const o = off.get(key[i]);
    positions.push(P[3 * i] + o[0], P[3 * i + 1] + o[1], P[3 * i + 2] + o[2]);
    normals.push(-Nm[3 * i], -Nm[3 * i + 1], -Nm[3 * i + 2]); uv.push(uvs[2 * i], uvs[2 * i + 1]);
  }
  for (let k = 0; k < I.length; k += 3) indices.push(N + I[k], N + I[k + 2], N + I[k + 1]);
  for (let k = 0; k < tris; k++) faces.push(F);
  // Open edges: an edge between two places used by one triangle only (seam and corner copies share their places).
  const edges = new Map();
  for (let k = 0; k < I.length; k += 3) for (let e = 0; e < 3; e++) {
    const a = I[k + e], b = I[k + ((e + 1) % 3)], id = key[a] < key[b] ? `${key[a]}/${key[b]}` : `${key[b]}/${key[a]}`;
    const x = edges.get(id);
    if (x) x.n++; else edges.set(id, { a, b, n: 1 });
  }
  const at = (i) => positions.slice(3 * i, 3 * i + 3);
  for (const { a, b, n } of edges.values()) {
    if (n !== 1 || key[a] === key[b]) continue;
    const f = norm(cross(sub(at(a), at(b)), sub(at(N + a), at(b)))), first = positions.length / 3;
    for (const i of [b, a, N + a, N + b]) { positions.push(...at(i)); normals.push(...f); uv.push(uvs[2 * (i % N)], uvs[2 * (i % N) + 1]); }
    indices.push(first, first + 1, first + 2, first, first + 2, first + 3); faces.push(F + 1, F + 1);
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uv), indices: new Uint32Array(indices), faces: Uint32Array.from(faces) };
}

// Triangles over loops[0] (counter-clockwise) minus the other loops (clockwise), as indices into all loops' points
// in order. Each hole joins the ring by a bridge to the nearest ring point it sees, rightmost holes first.
export function triangulate(loops) {
  const pts = loops.flat(), same = (a, b) => a[0] === b[0] && a[1] === b[1];
  let off = 0;
  const ids = loops.map((l) => { const r = l.map((_, k) => off + k); off += l.length; return r; });
  let ring = ids[0];
  const right = (l) => Math.max(...l.map((i) => pts[i][0]));
  const holes = ids.slice(1).sort((a, b) => right(b) - right(a));
  const o = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  const crosses = (a, b, c, d) => // segments ab and cd cross, not just touch at an end
    ![c, d].some((p) => same(p, a) || same(p, b)) && o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b);
  holes.forEach((hole, hi) => {
    const m = hole.reduce((best, i) => (pts[i][0] > pts[best][0] ? i : best), hole[0]), M = pts[m];
    const edges = [ring, ...holes.slice(hi)].flatMap((l) => l.map((i, k) => [pts[i], pts[l[(k + 1) % l.length]]]));
    const near = ring.map((_, k) => k).sort((a, b) => dist2(pts[ring[a]], M) - dist2(pts[ring[b]], M));
    const k = near.find((k) => edges.every(([c, d]) => !crosses(M, pts[ring[k]], c, d)));
    need(k !== undefined, '', 'a hole cannot be joined to the outline');
    const j = hole.indexOf(m);
    ring = [...ring.slice(0, k + 1), ...hole.slice(j), ...hole.slice(0, j), m, ring[k], ...ring.slice(k + 1)];
  });
  const turn = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inTri = (p, a, b, c) => turn(a, b, p) >= 0 && turn(b, c, p) >= 0 && turn(c, a, p) >= 0;
  const tri = (V, i) => [V[(i + V.length - 1) % V.length], V[i], V[(i + 1) % V.length]];
  const tris = [], V = [...ring];
  while (V.length > 3) {
    let cut = V.findIndex((_, i) => {
      const [a, b, c] = tri(V, i).map((x) => pts[x]);
      return turn(a, b, c) > 0 && !V.some((x) => ![a, b, c].some((q) => same(pts[x], q)) && inTri(pts[x], a, b, c));
    });
    if (cut < 0) cut = V.findIndex((_, i) => turn(...tri(V, i).map((x) => pts[x])) === 0); // drop a flat corner
    need(cut >= 0, '', 'cannot be triangulated (its edges cross)');
    const t = tri(V, cut);
    if (turn(...t.map((x) => pts[x])) > 0) tris.push(...t);
    V.splice(cut, 1);
  }
  if (turn(...V.map((x) => pts[x])) > 0) tris.push(...V);
  return tris;
}
const dist2 = (a, b) => (a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1]);

const BLEND = ['linear', 'smooth'];
const SAMPLES = 32; // curve samples per path segment

// Dense samples along the curve: { t, p, x, y, z, segment }; z is the tangent, x and y the section's axes.
// y starts as world up made square to the curve (-z when the curve starts vertical) and is carried along
// without twist. Centripetal Catmull-Rom through the path, its ends extended by reflection; or round the path back
// to its first point when closed, where y is turned evenly along the curve to meet itself (D-93). With corner radii
// (D-99) straight lines between the points with a circular arc at each corner.
export function loftCurve(m) {
  const P = m.path, n = P.length, closed = !!m.closed, spans = closed ? n : n - 1;
  const pts = [], seg = [], tan = []; // tan: the exact tangent where known (straight lines and arcs)
  if (m.radius) {
    P.forEach((p, i) => {
      const r = m.radius[i], prev = P[(i + n - 1) % n], next = P[(i + 1) % n];
      if (!r) { pts.push(p); seg.push(Math.min(i, spans - 1)); tan.push(norm(sub(i === n - 1 && !closed ? p : next, i === n - 1 && !closed ? prev : p))); return; }
      const a = norm(sub(prev, p)), b = norm(sub(next, p)), c = dot(a, b), L = r * Math.sqrt((1 + c) / (1 - c));
      const centre = [0, 1, 2].map((q) => p[q] + norm([a[0] + b[0], a[1] + b[1], a[2] + b[2]])[q] * JM.hypot(L, r));
      const u = sub(sub(p, scale(a, -L)), centre), w = sub(sub(p, scale(b, -L)), centre), turn = JM.acos(Math.max(-1, Math.min(1, -c))); // u, w: centre to the arc's ends
      for (let k = 0; k <= SAMPLES; k++) {
        const f = (k / SAMPLES) * turn, s0 = JM.sin(turn - f) / JM.sin(turn), s1 = JM.sin(f) / JM.sin(turn); // slerp
        const d = [0, 1, 2].map((q) => s0 * u[q] + s1 * w[q]);
        pts.push(centre.map((q, k2) => q + d[k2])); seg.push(Math.min(i, spans - 1));
        tan.push(norm([0, 1, 2].map((q) => (-JM.cos(turn - f) * u[q] + JM.cos(f) * w[q]) / JM.sin(turn))));
      }
    });
    if (closed) { pts.push(pts[0]); seg.push(n - 1); tan.push(tan[0]); }
  } else {
    const ext = closed ? [P[n - 1], ...P, P[0], P[1]] : [sub(scale(P[0], 2), P[1]), ...P, sub(scale(P[n - 1], 2), P[n - 2])];
    for (let i = 0; i < spans; i++) {
      const s = m.arcs?.[i]; // D-217: an arc piece is followed exactly
      for (let k = 0; k < SAMPLES; k++) { pts.push(s ? arcAt(s, k / SAMPLES, P[i], P[(i + 1) % n]) : catmullRom(ext[i], ext[i + 1], ext[i + 2], ext[i + 3], k / SAMPLES)); seg.push(i); }
    }
    pts.push(closed ? P[0] : P[n - 1]); seg.push(spans - 1);
  }
  const N = pts.length, len = [0];
  for (let i = 1; i < N; i++) len.push(len[i - 1] + dist(pts[i], pts[i - 1]));
  const total = len[N - 1];
  // The tangent by central difference; round the seam of a closed curve, where the last sample is the first.
  const around = (i) => (closed && (i === 0 || i === N - 1) ? [pts[1], pts[N - 2]] : [pts[Math.min(i + 1, N - 1)], pts[Math.max(i - 1, 0)]]);
  let y;
  const out = pts.map((p, i) => {
    const z = tan[i] ?? norm(sub(...around(i)));
    if (!y) y = Math.abs(z[1]) > 0.999 ? [0, 0, -1] : [0, 1, 0];
    y = norm(sub(y, scale(z, dot(y, z))));
    return { t: len[i] / total, p, y, z, segment: seg[i] };
  });
  // Closed: the angle from where y comes round to where it started, about the tangent, spread evenly along t.
  const z0 = out[0].z, y0 = out[0].y, yN = out[N - 1].y;
  const phi = closed ? JM.atan2(dot(cross(yN, y0), z0), dot(yN, y0)) : 0;
  for (const c of out) {
    if (phi) { const g = phi * c.t, cs = JM.cos(g), sn = JM.sin(g), zy = cross(c.z, c.y); c.y = norm(c.y.map((q, k) => q * cs + zy[k] * sn)); }
    c.x = cross(c.y, c.z);
  }
  return out;
}

export const curveLength = (curve) => curve.reduce((a, c, i) => (i ? a + dist(c.p, curve[i - 1].p) : 0), 0);

// The curve's point and axes at t, between the dense samples.
export function loftFrame(curve, t) {
  let i = 1;
  while (i < curve.length - 1 && curve[i].t < t) i++;
  const a = curve[i - 1], b = curve[i], f = b.t > a.t ? Math.min(Math.max((t - a.t) / (b.t - a.t), 0), 1) : 0;
  const lerp = (u, v) => u.map((c, k) => c + (v[k] - c) * f);
  const z = norm(lerp(a.z, b.z)), y0 = lerp(a.y, b.y), y = norm(sub(y0, scale(z, dot(y0, z))));
  return { p: lerp(a.p, b.p), x: cross(y, z), y, z };
}

// Draft f20 (D-106): where `on` puts a node, as { p, x, y, z }. Without u, the curve's frame at t (z the tangent).
// With u (0..1 round the section from point 0, by length, as uv "fit"), the surface point: z the outward normal,
// y along increasing t, x = y × z.
const PLACE = new WeakMap(); // per evaluated loft: what every `on` copy on it shares
export function loftPlace(m, t, u) {
  let c = PLACE.get(m);
  if (!c) {
    const sorted = [...m.sections].sort((a, b) => a.t - b.t);
    PLACE.set(m, (c = { curve: loftCurve(m), sorted, spans: edgeSpans(sorted, m.sides), ccw: area(outline(sorted[0].points)) > 0 }));
  }
  const { curve, sorted, spans, ccw } = c, f = loftFrame(curve, t);
  if (u === undefined) return f;
  const at = (tt, uu) => {
    const { points, twist } = blendAt(sorted, m.blend, tt, m.closed), r = turn(scaled(resample(points, spans), scaleAt(m, tt)), twist);
    const ring = ccw ? [...r, r[0]] : [r[0], ...r.slice(1).reverse(), r[0]], len = [0];
    for (let j = 1; j < ring.length; j++) len.push(len[j - 1] + dist(ring[j], ring[j - 1]));
    const want = (((uu % 1) + 1) % 1) * len[len.length - 1];
    let j = 1;
    while (j < len.length - 1 && len[j] < want) j++;
    const g = (want - len[j - 1]) / (len[j] - len[j - 1] || 1), [a, b] = [0, 1].map((q) => ring[j - 1][q] + g * (ring[j][q] - ring[j - 1][q]));
    const { p, x, y } = loftFrame(curve, tt);
    return [0, 1, 2].map((q) => p[q] + a * x[q] + b * y[q]);
  };
  const e = 1e-4, t0 = Math.max(0, t - e), t1 = Math.min(1, t + e);
  const du = sub(at(t, u + e), at(t, u - e)), dt = sub(at(t1, u), at(t0, u));
  const z = norm(cross(du, dt)), y = norm(sub(dt, scale(z, dot(dt, z))));
  return { p: at(t, u), x: cross(y, z), y, z };
}

// A unit quaternion [x, y, z, w] for the rotation whose columns are the axes x, y, z.
function frameQuat([m00, m10, m20], [m01, m11, m21], [m02, m12, m22]) {
  const tr = m00 + m11 + m22;
  let q;
  if (tr > 0) { const s = 2 * Math.sqrt(tr + 1); q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, s / 4]; }
  else if (m00 > m11 && m00 > m22) { const s = 2 * Math.sqrt(1 + m00 - m11 - m22); q = [s / 4, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]; }
  else if (m11 > m22) { const s = 2 * Math.sqrt(1 + m11 - m00 - m22); q = [(m01 + m10) / s, s / 4, (m12 + m21) / s, (m02 - m20) / s]; }
  else { const s = 2 * Math.sqrt(1 + m22 - m00 - m11); q = [(m02 + m20) / s, (m12 + m21) / s, s / 4, (m10 - m01) / s]; }
  return norm(q);
}
const qmul = ([ax, ay, az, aw], [bx, by, bz, bw]) => [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];

// The t of every ring a loft builds: `steps` evenly, and each section's.
const ringTs = (m) => [...new Set([...Array.from({ length: m.steps + 1 }, (_, i) => i / m.steps), ...m.sections.map((s) => s.t)])].sort((a, b) => a - b);
// Draft f43 Q-3: a loft's [su, sv] at t: as evaluated at a ring's t, linear between rings; [1, 1] without `scale`.
function scaleAt(m, t) {
  const S = m.scale;
  if (!S) return [1, 1];
  let j = 1;
  while (j < S.length - 1 && S[j][0] < t) j++;
  const [a, b] = [S[j - 1], S[j]], f = b[0] > a[0] ? Math.min(1, Math.max(0, (t - a[0]) / (b[0] - a[0]))) : 0;
  return [a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}
const scaled = (ring, [su, sv]) => (su === 1 && sv === 1 ? ring : ring.map(([u, v]) => [u * su, v * sv]));
// A loft's ring at t as its geometry builds it: resampled, scaled, turned, counter-clockwise (so the surface faces out).
function loftRing(m, t) {
  const sorted = [...m.sections].sort((a, b) => a.t - b.t), spans = edgeSpans(sorted, m.sides);
  const { points, twist } = blendAt(sorted, m.blend, t, m.closed), ring = turn(scaled(resample(points, spans), scaleAt(m, t)), twist);
  return area(outline(sorted[0].points)) > 0 ? ring : [ring[0], ...ring.slice(1).reverse()];
}
// D-100, D-275: the centre [u, v] a dome over this ring shrinks toward, and its vertices' mean distance R from it.
export function domeBase(ring) {
  const c = domeCentre(ring) ?? centroid(ring);
  return { c, R: ring.reduce((a, q) => a + JM.hypot(q[0] - c[0], q[1] - c[1]), 0) / ring.length };
}
// A loft's dome base at its start (t 0) or end (t 1), for the editor's depth grip.
export const loftDomeBase = (m, t) => domeBase(loftRing(m, t));
function loftGeometry(m, fit = true) {
  const curve = loftCurve(m), sorted = [...m.sections].sort((a, b) => a.t - b.t);
  const spans = edgeSpans(sorted, m.sides), n = spans.reduce((a, b) => a + b, 0), w = n + 1; // w: ring + seam vertex
  const ts = ringTs(m);
  const shapeAt = (t) => loftRing(m, t);
  const length = curveLength(curve);
  // Each ring is closed by a copy of its point 0 (the seam), so u can run from 0 round to its whole length (D-80).
  const positions = [], uvs = [], indices = [];
  const frames = ts.map((t) => loftFrame(curve, t)), rings = ts.map(shapeAt);
  // Rows of the side: { ring (u, v), frame, along (z offset), v (by length) }. A dome (D-100) adds rows beyond an end:
  // its ring shrunk toward the centroid by cos φ and moved out along the tangent by depth·sin φ, φ in K steps to a
  // pole, depth = capDepth × the ring's mean radius; v runs on by the arc length at the mean radius.
  const K = Math.max(1, Math.round(m.sides / 4));
  const dome = (r, s) => {
    const ring = rings[r], { c, R } = domeBase(ring);
    const d = m.capDepth * R, rows = [];
    let arc = 0;
    for (let k = 1; k <= K; k++) {
      const f = (k * Math.PI) / 2 / K, g = ((k - 1) * Math.PI) / 2 / K;
      arc += JM.hypot(R * (JM.cos(f) - JM.cos(g)), d * (JM.sin(f) - JM.sin(g)));
      rows.push({ ring: ring.map(([u, v]) => [c[0] + (u - c[0]) * JM.cos(f), c[1] + (v - c[1]) * JM.cos(f)]), round: ring, frame: frames[r], along: s * d * JM.sin(f), arc });
    }
    return rows;
  };
  const startDome = capKind(m.caps, 'start') === 'dome' ? dome(0, -1) : [], endDome = capKind(m.caps, 'end') === 'dome' ? dome(ts.length - 1, 1) : [];
  const a0 = startDome.length ? startDome[startDome.length - 1].arc : 0, total = a0 + length + (endDome.length ? endDome[endDome.length - 1].arc : 0);
  const rows = [
    ...startDome.reverse().map((q) => ({ ...q, v: a0 - q.arc })),
    ...ts.map((t, r) => ({ ring: rings[r], round: rings[r], frame: frames[r], along: 0, v: a0 + t * length, t })),
    ...endDome.map((q) => ({ ...q, v: a0 + length + q.arc })),
  ];
  const r0 = startDome.length, r1 = r0 + ts.length - 1; // the rows of the curve's two ends
  const tu = []; // per side vertex of the curve (not a dome): [t, u, ring length], for dents (D-140)
  rows.forEach(({ ring: rg, round: rd, frame: { p, x, y, z }, along, v: vv, t }) => {
    const ring = [...rg, rg[0]], ru = [...rd, rd[0]], round = [0]; // u as the end ring's, so u stays put up a dome
    for (let j = 1; j < w; j++) round.push(round[j - 1] + dist(ru[j], ru[j - 1]));
    const share = (j) => (round[n] > 0 ? round[j] / round[n] : j / n); // D-363: a ring shrunk to a point spreads u evenly
    ring.forEach(([u, v], j) => {
      tu.push(t === undefined ? null : [t, share(j), round[n]]);
      positions.push(...[0, 1, 2].map((a) => p[a] + u * x[a] + v * y[a] + along * z[a]));
      uvs.push(fit ? share(j) : round[j], fit ? (m.capDepth ? vv / total : t) : vv);
    });
  });
  const E = spans.length, edgeOf = spans.flatMap((c, e) => Array(c).fill(e)), faces = []; // f62: strip e per section edge, then start and end
  for (let r = 0; r < rows.length - 1; r++) for (let j = 0; j < n; j++) {
    const a = r * w + j, a1 = a + 1, b = a + w, b1 = a1 + w, f = r < r0 ? E : r >= r1 ? E + 1 : edgeOf[j];
    indices.push(a, a1, b1, a, b1, b); faces.push(f, f);
  }
  // Smooth normals on the side: area-weighted face normals summed per vertex, the seam's two copies together, and
  // a closed loft's last ring with its first (D-93).
  const at = (i) => positions.slice(3 * i, 3 * i + 3), last = (ts.length - 1) * w;
  const home = (i) => { const v = i % w === n ? i - n : i; return m.closed && v >= last ? v - last : v; };
  const normals = new Array(positions.length).fill(0);
  for (let k = 0; k < indices.length; k += 3) {
    const [a, b, c] = [indices[k], indices[k + 1], indices[k + 2]];
    const f = cross(sub(at(b), at(a)), sub(at(c), at(a)));
    for (const i of [a, b, c]) for (let q = 0; q < 3; q++) normals[3 * home(i) + q] += f[q];
  }
  for (let i = 0; i < normals.length; i += 3) normals.splice(i, 3, ...norm(normals.slice(3 * home(i / 3), 3 * home(i / 3) + 3)));
  // A dome's pole: its copies get the tangent, not the one face each sees.
  if (startDome.length) for (let j = 0; j < w; j++) normals.splice(3 * j, 3, ...scale(frames[0].z, -1));
  if (endDome.length) for (let j = 0; j < w; j++) normals.splice(3 * ((rows.length - 1) * w + j), 3, ...frames[ts.length - 1].z);
  // Flat caps, triangulated in the section plane so concave sections stay right (as extrude caps), facing back
  // at the start and forward at the end; coordinates fit to the section's bounds, seen from outside.
  for (const [r, s] of [[0, -1], [ts.length - 1, 1]].filter(([, s]) => capKind(m.caps, s < 0 ? 'start' : 'end') === 'flat' && Math.min(...scaleAt(m, s < 0 ? 0 : 1)) >= 1e-9)) { // a ring scaled to 0 is a point: no cap
    const first = positions.length / 3, tris = triangulate([rings[r]]), row = r ? r1 : r0;
    for (let j = 0; j < n; j++) { positions.push(...at(row * w + j)); normals.push(...scale(frames[r].z, s)); }
    uvs.push(...planarUv(rings[r].map(([u, v]) => [s * u, v]), fit).flat());
    for (let k = 0; k < tris.length; k += 3) { indices.push(...(s < 0 ? [tris[k], tris[k + 2], tris[k + 1]] : tris.slice(k, k + 3)).map((i) => first + i)); faces.push(s < 0 ? E : E + 1); }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), tu, length };
}

const CURVE_STEPS = 16; // polygon edges per bezier edge

// A section's closed outline as a polygon, starting at its point 0. A point [u, v] is a corner; [u, v, hu, hv]
// is smooth, with bezier handles at (u, v) ± (hu, hv); [u, v, ou, ov, iu, iv] has its out handle at (u, v) + (ou, ov)
// and its in handle at (u, v) + (iu, iv). An edge with a handle at either end is a cubic bezier.
export const outline = (pts) => flatten(pts).poly;

// The outline, and where each point starts in it.
function flatten(pts) {
  const out = [], starts = [];
  pts.forEach((a, i) => {
    const b = pts[(i + 1) % pts.length];
    starts.push(out.length);
    out.push([a[0], a[1]]);
    const [iu, iv] = inHandle(b);
    if (!a[2] && !a[3] && !iu && !iv) return; // straight: samples would bunch at its ends and fold under a bevel
    const c1 = [a[0] + (a[2] ?? 0), a[1] + (a[3] ?? 0)], c2 = [b[0] + iu, b[1] + iv];
    for (let k = 1; k < CURVE_STEPS; k++) {
      const t = k / CURVE_STEPS, s = 1 - t;
      out.push([0, 1].map((q) => s * s * s * a[q] + 3 * s * s * t * c1[q] + 3 * s * t * t * c2[q] + t * t * t * b[q]));
    }
  });
  return { poly: out, starts };
}

// Where walls split their normals: a corner, or (draft f21) a free-handle point with no handle on one side, as an arc's end.
const corner = (p) => p.length === 2 || (p.length === 6 && ((!p[2] && !p[3]) || (!p[4] && !p[5])));
// A point's in handle, relative to the point (zero for a corner).
const inHandle = (p) => (p.length === 6 ? [p[4], p[5]] : [-(p[2] ?? 0), -(p[3] ?? 0)]);

// Section points as [u, v, ou, ov, iu, iv] (a corner has zero handles; a point whose handles are opposite comes back
// as [u, v, hu, hv]), and twist, at t: held before the first and after the
// last section; between them blended linearly or by centripetal Catmull-Rom over the sections (D-35, D-41, D-42).
function blendAt(sorted, blend, t, closed) {
  // Closed (D-93): the sections go on round the seam, two before t 0 and two after t 1, so t 0 and t 1 blend alike.
  if (closed && sorted.length > 1) {
    const k = sorted.length, sh = (s, d) => ({ ...s, t: s.t + d });
    sorted = [sh(sorted[(k - 2) % k], -1), sh(sorted[k - 1], -1), ...sorted, sh(sorted[0], 1), sh(sorted[1 % k], 1)];
  }
  const n = sorted.length, j = sorted.findIndex((s) => s.t > t);
  // The in handle is blended as its offset from the mirrored out handle, zero for symmetric points, so it leaves
  // the centripetal knots of 4-number sections as they were.
  const full = (s) => s.points.flatMap((p) => { const [iu, iv] = inHandle(p); return [p[0], p[1], p[2] ?? 0, p[3] ?? 0, iu + (p[2] ?? 0), iv + (p[3] ?? 0)]; }).concat([s.twist]);
  const pt = (p) => (Math.abs(p[4]) + Math.abs(p[5]) < 1e-12 ? p.slice(0, 4) : [...p.slice(0, 4), p[4] - p[2], p[5] - p[3]]);
  const out = (v) => ({ points: Array.from({ length: (v.length - 1) / 6 }, (_, k) => pt(v.slice(6 * k, 6 * k + 6))), twist: v[v.length - 1] });
  if (j <= 0) return out(full(sorted[j < 0 ? n - 1 : 0]));
  const f = (t - sorted[j - 1].t) / (sorted[j].t - sorted[j - 1].t);
  // Shape and twist in separate curves: their units differ, and each gets its own centripetal knots.
  const part = (i, tw) => { const v = full(sorted[i]); return tw ? v.slice(-1) : v.slice(0, -1); };
  const at = (i, tw) => {
    if (i >= 0 && i < n) return part(i, tw);
    const [e, inner] = i < 0 ? [0, 1] : [n - 1, n - 2]; // ends extended by reflection, as the path
    return part(e, tw).map((c, q) => 2 * c - part(inner, tw)[q]);
  };
  const mix = (tw) => (blend === 'smooth'
    ? catmullRom(at(j - 2, tw), at(j - 1, tw), at(j, tw), at(j + 1, tw), f)
    : at(j - 1, tw).map((c, q) => c + (at(j, tw)[q] - c) * f));
  return out([...mix(false), ...mix(true)]);
}

// Points per edge: `sides` in all, each edge by its mean share of the perimeter over the sections (at least 1).
function edgeSpans(sections, sides) {
  const shares = sections.map((s) => { const L = edges(s.points).map(polyLength), sum = L.reduce((a, b) => a + b, 0); return L.map((x) => x / sum); });
  // + 1e-9: equal spans round alike despite float error (a quarter of 6 is 1.5 or 1.4999...).
  return shares[0].map((_, e) => Math.max(1, Math.round((sides * shares.reduce((a, s) => a + s[e], 0)) / shares.length + 1e-9)));
}

// Each edge (point k to point k + 1) as an open polyline from its start to its end.
function edges(pts) {
  const { poly, starts } = flatten(pts);
  return starts.map((s, k) => poly.slice(s, starts[k + 1] ?? poly.length).concat([poly[starts[k + 1] ?? 0]]));
}

const polyLength = (poly) => poly.reduce((a, p, i) => (i ? a + dist(p, poly[i - 1]) : 0), 0);

// The ring: edge e gets spans[e] points, evenly by length, starting at its point.
function resample(pts, spans) {
  return edges(pts).flatMap((poly, e) => {
    const cum = [0];
    for (let i = 1; i < poly.length; i++) cum.push(cum[i - 1] + dist(poly[i], poly[i - 1]));
    return Array.from({ length: spans[e] }, (_, k) => {
      const d = (k / spans[e]) * cum[cum.length - 1];
      let i = 0;
      while (i < poly.length - 2 && cum[i + 1] < d) i++;
      const len = cum[i + 1] - cum[i], g = len ? (d - cum[i]) / len : 0;
      return [poly[i][0] + (poly[i + 1][0] - poly[i][0]) * g, poly[i][1] + (poly[i + 1][1] - poly[i][1]) * g];
    });
  });
}

// 2D points turned by deg degrees, from +u toward +v.
export function turn(pts, deg) {
  if (!deg) return pts;
  const c = JM.cos((deg * Math.PI) / 180), s = JM.sin((deg * Math.PI) / 180);
  return pts.map(([u, v]) => [u * c - v * s, u * s + v * c]);
}

// The loft's section at t, for a new section that keeps the shape: { points, twist }. A point stays a corner when
// it is a corner in the sections around t.
export function sectionAt(m, t) {
  const sorted = [...m.sections].sort((a, b) => a.t - b.t), j = sorted.findIndex((s) => s.t > t);
  const around = j < 0 ? [sorted[sorted.length - 1]] : j === 0 ? [sorted[0]] : [sorted[j - 1], sorted[j]];
  const { points, twist } = blendAt(sorted, m.blend, t, m.closed);
  return { points: points.map((p, k) => (around.every((s) => s.points[k].length === 2) ? p.slice(0, 2) : p)), twist };
}

// Barry-Goldman form, alpha = 0.5; u in 0..1 runs from p1 to p2.
// A knot gap of 0 (two equal sections) counts as tiny, so the blend holds still there.
function catmullRom(p0, p1, p2, p3, u) {
  const k = (a, b) => Math.sqrt(dist(a, b)) || 1e-9;
  const t1 = k(p0, p1), t2 = t1 + k(p1, p2), t3 = t2 + k(p2, p3);
  const t = t1 + u * (t2 - t1);
  const L = (a, b, ta, tb) => a.map((c, i) => ((tb - t) * c + (t - ta) * b[i]) / (tb - ta));
  const a1 = L(p0, p1, 0, t1), a2 = L(p1, p2, t1, t2), a3 = L(p2, p3, t2, t3);
  return L(L(a1, a2, 0, t2), L(a2, a3, t1, t3), t1, t2);
}

// Signed area of a closed 2D polygon, > 0 when counter-clockwise.
// Draft f49 (D-275): the point a dome shrinks its ring toward: the centroid when the ring is star-shaped about it,
// else the point of its kernel (the points that see the whole outline) farthest from its edges' lines; null when the
// kernel is empty. The kernel is the ring's inner half-planes clipped from a box; the farthest point by bisecting
// how far each half-plane may be pushed in before nothing is left.
function domeCentre(ring) {
  const w = Math.sign(area(ring)), n = ring.length;
  const lines = ring.map((a, i) => { const b = ring[(i + 1) % n], l = JM.hypot(b[0] - a[0], b[1] - a[1]); return l < 1e-12 ? null : { a, d: [(b[0] - a[0]) / l, (b[1] - a[1]) / l] }; }).filter(Boolean);
  const side = (L, p) => w * (L.d[0] * (p[1] - L.a[1]) - L.d[1] * (p[0] - L.a[0])); // distance inside the edge's line
  const size = Math.max(...ring.map((p) => JM.hypot(...p))) + 1, eps = 1e-9 * size, c = centroid(ring);
  if (lines.every((L) => side(L, c) > -eps)) return c;
  const kernel = (r) => lines.reduce((poly, L) => {
    const out = [];
    poly.forEach((p, i) => {
      const q = poly[(i + 1) % poly.length], sp = side(L, p) - r, sq = side(L, q) - r;
      if (sp >= 0) out.push(p);
      if ((sp >= 0) !== (sq >= 0)) { const t = sp / (sp - sq); out.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]); }
    });
    return out;
  }, [[-size, -size], [size, -size], [size, size], [-size, size]]);
  const k0 = kernel(eps);
  if (k0.length < 3 || Math.abs(area(k0)) < eps * eps) return null;
  let lo = 0, hi = size;
  for (let k = 0; k < 50; k++) { const m = (lo + hi) / 2, km = kernel(m); if (km.length >= 3 && Math.abs(area(km)) > 0) lo = m; else hi = m; }
  const best = kernel(lo);
  return best.length >= 3 ? best.reduce((a, p) => [a[0] + p[0] / best.length, a[1] + p[1] / best.length], [0, 0]) : centroid(k0);
}
const centroid = (pts) => {
  const A = area(pts);
  return [0, 1].map((q) => pts.reduce((a, p, j) => { const o = pts[(j + 1) % pts.length]; return a + (p[q] + o[q]) * (p[0] * o[1] - o[0] * p[1]); }, 0) / (6 * A));
};
const area = (pts) => pts.reduce((a, p, j) => { const q = pts[(j + 1) % pts.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0) / 2;
const sub = (a, b) => a.map((c, i) => c - b[i]);
const add3 = (a, b) => a.map((c, i) => c + b[i]);
const scale = (a, s) => a.map((c) => c * s);
const dot = (a, b) => a.reduce((s, c, i) => s + c * b[i], 0);
const dist = (a, b) => JM.hypot(...sub(a, b));
const norm = (a) => { const l = JM.hypot(...a); return l > 1e-12 ? scale(a, 1 / l) : a; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// [x, y, z] or [x, y, z, w] of numbers or expressions.
function vec(v, n, scope, at) {
  need(Array.isArray(v) && v.length === n, at, `must be a list of ${n}`);
  return v.map((e, i) => num(e, scope, `${at}/${i}`));
}

function list(x, at) { need(Array.isArray(x) && x.length > 0, at, 'must be a non-empty list'); return x; }

// A number, or a string expression over parameters: + - * / ( ), numbers and GLSL functions; its value must be a number.
function num(e, scope, at) {
  if (typeof e === 'number') return e;
  need(typeof e === 'string', at, 'must be a number or an expression string');
  const v = value(e, scope, at);
  need(!Array.isArray(v), at, `"${e}" is a color (vec4); a number is needed here`);
  need(typeof v !== 'string', at, `"${e}" is text ("${v}"); a number is needed here`); // D-212
  return v;
}
// An expression's value, a number or a vec4 (D-91), its errors under the JSON path.
function value(e, scope, at) {
  try { return evaluate(e, scope); } catch (err) { throw new Error(`${at}: ${err.message}`); }
}
// A color slot (D-91): an expression giving a vec4, or a list of n linear channels; clamped to 0..1. n = 3 drops alpha.
function color(c, n, scope, at) {
  need(typeof c === 'string' || Array.isArray(c), at, `must be a color expression or a list of ${n} linear channels`);
  const v = typeof c === 'string' ? value(c, scope, at) : vec(c, n, scope, at);
  need(Array.isArray(v), at, `"${c}" is ${typeof v === 'string' ? 'text' : 'a number'}; a color (vec4) is needed here`);
  return v.slice(0, n).map((x) => Math.min(1, Math.max(0, x)));
}

// D-209: a text mesh's `{expr:[0][width][.precision][f]}`; expressions have no ':', so it is the last part.
const FORMAT = /:(0?)(\d*)(?:\.(\d+))?f?$/;
const TOKENS = /'[^']*'|\d+\.?\d*|\.\d+|[a-z_][a-z0-9_]*|[<>=!]=|[-+*/(),.<>]|\S/gi;
// The names an expression reads: not functions, swizzles or quoted text (draft f26).
const namesIn = (src) => { const t = src.match(TOKENS) ?? []; return t.filter((w, i) => /^[a-z_]/i.test(w) && t[i + 1] !== '(' && t[i - 1] !== '.'); };

// An expression's value: a number, a vec4 (D-91: a color, linear RGBA, GLSL's vec4) as a list of 4 numbers, or text
// (D-212) as a string. Operators and built-ins work per component on vec4s, a number standing for every component;
// each vec4 is clamped to 0..1. Text takes only +, ==, !=, pick and the text functions.
const TOKS = new Map(); // src -> its tokens: a clip bake evaluates the same sources at every key
export function evaluate(src, scope) {
  let toks = TOKS.get(src);
  if (!toks) { if (TOKS.size > 50000) TOKS.clear(); TOKS.set(src, (toks = src.match(TOKENS) ?? [])); } // editing makes new sources forever
  let i = 0;
  const peek = () => toks[i], take = () => toks[i++];
  const noText = (args, what) => { const t = args.find((a) => typeof a === 'string'); if (t !== undefined) throw new Error(`"${src}": ${what} takes numbers or colors, not text '${t}'`); return args; };
  const atom = () => {
    if (peek() === '-') { take(); return each((x) => -x, noText([atom()], 'unary -')); }
    let v = primary();
    while (peek() === '.') { // a GLSL swizzle: one letter gives a number, four a vec4; letters rgba or xyzw, not both
      take();
      const s = take() ?? '', set = /^[rgba]+$/.test(s) ? 'rgba' : /^[xyzw]+$/.test(s) ? 'xyzw' : null;
      if (!Array.isArray(v) || !set || (s.length !== 1 && s.length !== 4)) throw new Error(`"${src}": ".${s}" needs a color (vec4) and 1 or 4 of the letters rgba or xyzw`);
      const c = [...s].map((l) => v[set.indexOf(l)]);
      v = c.length === 1 ? c[0] : c;
    }
    return v;
  };
  const primary = () => {
    const t = take();
    if (t === undefined) throw new Error(`"${src}": ends too early`);
    if (t === '(') { const v = compare(); if (take() !== ')') throw new Error(`"${src}": missing )`); return v; }
    if (/^\.?\d/.test(t)) return Number(t);
    if (t[0] === "'" && t.length > 1) return t.slice(1, -1); // D-212 (was D-115: compared only)
    if (/^[a-z_]/i.test(t)) {
      if (peek() === '(') return call(t);
      if (Object.hasOwn(CONSTS, t)) return CONSTS[t]; // D-154: names are lower_snake_case, so these never clash
      if (!(t in scope)) throw new Error(`"${src}": unknown name "${t}"`);
      return scope[t]; // a row's text is a string (D-112)
    }
    throw new Error(`"${src}": unexpected "${t}"`);
  };
  const call = (name) => {
    const user = scope[USER]?.[name];
    if (user) { // draft f43 Q-2: a recipe function; its body sees its arguments, the parameters, vars and functions
      take(); // (
      const args = [];
      if (peek() !== ')') do args.push(compare()); while (peek() === ',' && take());
      if (take() !== ')') throw new Error(`"${src}": missing ) after ${name}(`);
      if (args.length !== user.args.length) throw new Error(`"${src}": ${name} takes ${user.args.length} arguments, got ${args.length}`);
      const s = Object.create(scope[ROOT]);
      user.args.forEach((a, k) => { s[a] = args[k]; });
      try { return evaluate(user.body, s); } catch (err) { throw new Error(`"${src}": in ${name}: ${err.message}`); }
    }
    const f = Object.hasOwn(FUNCS, name) ? FUNCS[name] : undefined;
    if (!f) throw new Error(`"${src}": unknown function "${name}"`);
    take(); // (
    if (name === 'name') { // D-212: a choice parameter's option name
      const p = take();
      if (!scope[CHOICES]?.[p] || take() !== ')') throw new Error(`"${src}": name takes a choice parameter`);
      return scope[CHOICES][p][scope[p]];
    }
    const args = [];
    if (peek() !== ')') do args.push(compare()); while (peek() === ',' && take());
    if (take() !== ')') throw new Error(`"${src}": missing ) after ${name}(`);
    if (name === 'pick') { // D-210: the argument at floor(i), clamped to the list; any value kind
      if (args.length < 2) throw new Error(`"${src}": pick takes an index and at least 1 value, got ${args.length} arguments`);
      if (typeof args[0] !== 'number' || Number.isNaN(args[0])) throw new Error(`"${src}": pick's index must be a number`);
      return args[1 + Math.min(Math.max(Math.floor(args[0]), 0), args.length - 2)];
    }
    if (name === 'hit') { // draft f43 Q-1: distance along a ray to a recipe mesh, in its own frame, or -1
      if (args.length !== 7) throw new Error(`"${src}": hit takes a mesh and 6 numbers (x, y, z, dx, dy, dz), got ${args.length} arguments`);
      if (args.slice(1).some((a) => typeof a !== 'number')) throw new Error(`"${src}": hit takes numbers after the mesh`);
      if (!scope[HIT]) throw new Error(`"${src}": hit needs a document`);
      try { return scope[HIT](args[0], args.slice(1, 4), args.slice(4)); } catch (err) { throw new Error(`"${src}": ${err.message}`); }
    }
    const arity = name === 'atan' ? [1, 2] : name === 'hash' ? [1, 2, 3] : [f.length];
    if (!arity.includes(args.length)) throw new Error(`"${src}": ${name} takes ${arity.join(' or ')} arguments, got ${args.length}`);
    noText(args, name);
    if (name === 'roman') { // D-212: standard subtractive form, 1..3999
      const n = args[0];
      if (!Number.isInteger(n) || n < 1 || n > 3999) throw new Error(`"${src}": roman takes a whole number 1..3999, got ${n}`);
      return f(n);
    }
    if (name === 'vec4' && args.some(Array.isArray)) throw new Error(`"${src}": vec4 takes 4 numbers`);
    if (name === 'hash' && args.some(Array.isArray)) throw new Error(`"${src}": hash takes numbers, not a color (vec4)`); // D-95: scalars only
    return name === 'vec4' || name === 'hash' ? f(...args) : each(f, args);
  };
  const ops = { '*': (a, b) => a * b, '/': (a, b) => a / b, '+': (a, b) => a + b, '-': (a, b) => a - b };
  const product = () => { let v = atom(); while (peek() === '*' || peek() === '/') { const o = take(); v = each(ops[o], noText([v, atom()], o)); } return v; };
  const sum = () => {
    let v = product();
    while (peek() === '+' || peek() === '-') {
      const o = take(), w = product();
      if (o === '+' && typeof v === 'string' && typeof w === 'string') v += w; // D-212: + joins two texts
      else v = each(ops[o], noText([v, w], o));
    }
    return v;
  };
  // Draft f21: a comparison of two numbers is 1 or 0, as a bool parameter (D-47); one per level, as in GLSL.
  // Draft f24 (D-115): a side of == or != may be text (D-212: any text value) or a lone choice parameter.
  const side = () => {
    const t = peek(), nx = toks[i + 1], lone = (nx === undefined || nx in CMP || nx === ')' || nx === ',') && scope[CHOICES]?.[t];
    if (lone) { take(); return { choice: t, options: scope[CHOICES][t], index: scope[t] }; }
    const v = sum();
    return typeof v === 'string' ? { text: v } : v;
  };
  const compare = () => {
    let a = side();
    if (!(peek() in CMP)) return a.choice ? a.index : a.text ?? a;
    const op = take();
    let b = side();
    if (a.text !== undefined || b.text !== undefined) {
      if (op !== '==' && op !== '!=') throw new Error(`"${src}": ${op} compares numbers; text takes == or !=`);
      const name = (x, o) => {
        if (x.text !== undefined) return x.text;
        if (!x.choice) throw new Error(`"${src}": text compares with text or a choice parameter, not a number or color`);
        if (!x.options.includes(o.text)) throw new Error(`"${src}": "${o.text}" is not an option of ${x.choice} (${JSON.stringify(x.options)})`);
        return x.options[x.index];
      };
      const eq = name(a, b) === name(b, a);
      if (peek() in CMP) throw new Error(`"${src}": a comparison of a comparison needs parentheses`);
      return (op === '==') === eq ? 1 : 0;
    }
    if (a.choice) a = a.index;
    if (b.choice) b = b.index;
    if (Array.isArray(a) || Array.isArray(b)) throw new Error(`"${src}": ${op} compares numbers, not a color (vec4)`);
    if (peek() in CMP) throw new Error(`"${src}": a comparison of a comparison needs parentheses`);
    return CMP[op](a, b) ? 1 : 0;
  };
  const v = compare();
  if (i < toks.length) throw new Error(`"${src}": unexpected "${toks[i]}"`);
  if (typeof v !== 'string' && ![v].flat().every(Number.isFinite)) throw new Error(`"${src}": is not a finite number`);
  return v;
}
// Editor drags (GAPS editor 1): `src` rewritten so it gives `target` in `scope`. The first number literal, left to
// right, that the value depends on is solved for (secant steps: exact when linear); with none, `+ c` is appended.
// Returns the new expression, or null when src is not a number expression in scope.
export function solveFor(src, scope, target, eps = 1e-6) {
  const at = (s) => { try { const v = evaluate(s, scope); return typeof v === 'number' ? v : NaN; } catch { return NaN; } };
  const now = at(src);
  if (!Number.isFinite(now) || !Number.isFinite(target)) return null;
  if (Math.abs(now - target) <= eps) return src;
  const lits = [...src.matchAll(/[a-z_][a-z0-9_]*|\d+\.?\d*|\.\d+/gi)].filter((m) => /^\.?\d/.test(m[0]));
  for (const m of lits) {
    const put = (c) => withLiteral(src, m.index, m[0].length, c), f = (c) => at(put(c)) - target;
    const c0 = Number(m[0]), h = 1e-3 * Math.max(1, Math.abs(c0));
    let a = c0, fa = f(a), b = c0 + h, fb = f(b);
    if (!Number.isFinite(fb) || Math.abs(fb - fa) < 1e-12) continue; // the value does not follow this number
    for (let k = 0; k < 12 && Math.abs(fb) > eps; k++) {
      if (!(Math.abs(fb - fa) > 1e-15)) break;
      [a, fa, b] = [b, fb, b - (fb * (b - a)) / (fb - fa)];
      fb = f(b);
      if (!Number.isFinite(fb)) break;
    }
    if (Math.abs(fb) > 1e-4 * Math.max(1, Math.abs(target))) continue;
    return put(+b.toPrecision(6));
  }
  const c = +(target - now).toPrecision(6), base = /[<>=!]/.test(src) ? `(${src})` : src;
  return `${base} ${c < 0 ? '-' : '+'} ${Math.abs(c)}`;
}
// src with the literal at [i, i + n) replaced by c; a negative c flips a + or - in front, else goes in parentheses.
function withLiteral(src, i, n, c) {
  const after = src.slice(i + n);
  if (c >= 0) return src.slice(0, i) + c + after;
  const pre = src.slice(0, i).trimEnd(), op = pre.at(-1), before = pre.slice(0, -1).trimEnd();
  if (op === '+') return `${before} - ${-c}${after}`;
  if (op === '-') return /^$|[-+*/(,<>=]$/.test(before) ? `${before}${-c}${after}` : `${before} + ${-c}${after}`;
  return `${src.slice(0, i)}(${c})${after}`;
}
// f on numbers, or per component when any argument is a vec4, a number argument standing for every component.
// Every vec4 made is clamped to 0..1 (D-91 amended: a color is clamped at every step).
const each = (f, args) => (args.some(Array.isArray) ? clamp01([0, 1, 2, 3].map((k) => f(...args.map((a) => (Array.isArray(a) ? a[k] : a))))) : f(...args));
const clamp01 = (v) => v.map((x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : x)); // not finite stays, for the error

const CHOICES = Symbol('choices'); // a scope's choice parameters → their options (draft f24)
const USER = Symbol('functions'), ROOT = Symbol('root'), HIT = Symbol('hit'); // draft f43: recipe functions, the scope their bodies see, hit
// Draft f43 Q-1: the distance from o along the unit direction of d to the nearest triangle of g, or -1 (Möller–Trumbore).
// The triangles as [a, b - a, c - a] per triangle, and a box per block of HIT_BLOCK neighbouring triangles, so a ray
// skips the blocks it misses (a mesh's triangles come row by row, so a block is a small patch).
const HIT_BLOCK = 32;
function hitPrep({ positions: P, indices: T }) {
  const n = T.length / 3, tri = new Float64Array(9 * n), box = new Float64Array(6 * Math.ceil(n / HIT_BLOCK));
  for (let k = 0; k < n; k++) {
    const b = k / HIT_BLOCK | 0;
    if (k % HIT_BLOCK === 0) box.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], 6 * b);
    for (let q = 0; q < 3; q++) {
      const a = P[3 * T[3 * k] + q], v1 = P[3 * T[3 * k + 1] + q], v2 = P[3 * T[3 * k + 2] + q];
      tri[9 * k + q] = a; tri[9 * k + 3 + q] = v1 - a; tri[9 * k + 6 + q] = v2 - a;
      box[6 * b + q] = Math.min(box[6 * b + q], a, v1, v2); box[6 * b + 3 + q] = Math.max(box[6 * b + 3 + q], a, v1, v2);
    }
  }
  return { tri, box, n };
}
const rayHit = (g, o, d) => rayScan(g, o, d)?.t ?? -1;
// Draft f45: the nearest crossing { t, k } (k its triangle) or null.
function rayScan({ tri, box, n }, [ox, oy, oz], [dx, dy, dz]) {
  const l = JM.hypot(dx, dy, dz);
  if (!(l > 0)) throw new Error('hit: the direction must not be 0');
  dx /= l; dy /= l; dz /= l;
  const ix = 1 / dx, iy = 1 / dy, iz = 1 / dz, e = 1e-9;
  let best = Infinity, bk = -1;
  for (let b = 0; b * HIT_BLOCK < n; b++) { // slab test: the ray's span inside the block's box (grown a little)
    const B = 6 * b;
    let t0 = 0, t1 = best, out = false; // plain numbers: this runs per block per ray
    for (let q = 0; q < 3; q++) {
      const o = q === 0 ? ox : q === 1 ? oy : oz, inv = q === 0 ? ix : q === 1 ? iy : iz, lo = box[B + q] - e, hi = box[B + 3 + q] + e;
      if (!Number.isFinite(inv)) { if (o < lo || o > hi) { out = true; break; } continue; } // along the slab, outside it
      const a = (lo - o) * inv, c = (hi - o) * inv;
      t0 = Math.max(t0, Math.min(a, c)); t1 = Math.min(t1, Math.max(a, c));
      if (t0 > t1) break;
    }
    if (out || t0 > t1) continue;
    for (let k = b * HIT_BLOCK, end = Math.min(n, k + HIT_BLOCK); k < end; k++) { // Möller–Trumbore
      const K = 9 * k, e1x = tri[K + 3], e1y = tri[K + 4], e1z = tri[K + 5], e2x = tri[K + 6], e2y = tri[K + 7], e2z = tri[K + 8];
      const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x, det = e1x * px + e1y * py + e1z * pz;
      if (Math.abs(det) < 1e-15) continue;
      const sx = ox - tri[K], sy = oy - tri[K + 1], sz = oz - tri[K + 2], u = (sx * px + sy * py + sz * pz) / det;
      if (u < 0 || u > 1) continue;
      const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x, v = (dx * qx + dy * qy + dz * qz) / det;
      if (v < 0 || u + v > 1) continue;
      const t = (e2x * qx + e2y * qy + e2z * qz) / det;
      if (t > 1e-9 && t < best) { best = t; bk = k; }
    }
  }
  return best === Infinity ? null : { t: best, k: bk };
}
const CMP = { '==': (a, b) => a === b, '!=': (a, b) => a !== b, '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b };
// GLSL ES built-ins with GLSL's definitions (mod floors, step is edge <= x), per component on vec4s; and vec4.
const CONSTS = { PI: Math.PI, TAU: 2 * Math.PI };
const FUNCS = {
  abs: Math.abs, sign: Math.sign, floor: Math.floor, ceil: Math.ceil, fract: (x) => x - Math.floor(x),
  mod: (x, y) => x - y * Math.floor(x / y), min: Math.min, max: Math.max,
  clamp: (x, lo, hi) => Math.min(Math.max(x, lo), hi), mix: (a, b, t) => a * (1 - t) + b * t,
  step: (edge, x) => (x < edge ? 0 : 1),
  smoothstep: (e0, e1, x) => { const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1); return t * t * (3 - 2 * t); },
  sqrt: Math.sqrt, pow: JM.pow, exp: JM.exp, log: JM.log, exp2: JM.exp2, log2: JM.log2,
  sin: JM.sin, cos: JM.cos, tan: JM.tan, asin: JM.asin, acos: JM.acos,
  atan: (y, x) => (x === undefined ? JM.atan(y) : JM.atan2(y, x)),
  radians: (d) => (d * Math.PI) / 180, degrees: (r) => (r * 180) / Math.PI,
  vec4: (r, g, b, a) => clamp01([r, g, b, a]), // D-91: a color, linear RGBA, clamped
  round: (x) => Math.sign(x) * Math.round(Math.abs(x)) + 0, // D-210: half away from zero; + 0 turns -0 into 0
  pick: () => {}, name: () => {}, hit: () => {}, // D-210, D-212, draft f43: worked out in evaluate's call
  roman: (n) => [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]
    .reduce((s, [v, l]) => { for (; n >= v; n -= v) s += l; return s; }, ''), // D-212
  hash: (x, y, z) => (y === undefined ? pcg(u32(x)) : pcg3d(u32(x), u32(y), u32(z ?? 0))) / 2 ** 32, // D-95
};
// D-95: PCG hashes of Jarzynski & Olano 2020, "Hash Functions for GPU Rendering" (JCGT), in exact uint32 math.
// An argument floored, then wrapped to uint32 (two's complement): -1 is 4294967295. >>> 0 alone truncates toward 0.
const u32 = (a) => Math.floor(a) >>> 0;
function pcg(v) {
  const state = (Math.imul(v, 747796405) + 2891336453) >>> 0;
  const word = Math.imul(((state >>> ((state >>> 28) + 4)) ^ state) >>> 0, 277803737) >>> 0;
  return ((word >>> 22) ^ word) >>> 0;
}
function pcg3d(x, y, z) {
  x = (Math.imul(x, 1664525) + 1013904223) >>> 0; y = (Math.imul(y, 1664525) + 1013904223) >>> 0; z = (Math.imul(z, 1664525) + 1013904223) >>> 0;
  x = (x + Math.imul(y, z)) >>> 0; y = (y + Math.imul(z, x)) >>> 0; z = (z + Math.imul(x, y)) >>> 0;
  x = (x ^ (x >>> 16)) >>> 0; y = (y ^ (y >>> 16)) >>> 0; z = (z ^ (z >>> 16)) >>> 0;
  x = (x + Math.imul(y, z)) >>> 0;
  return x; // the hash is pcg3d's x; its last two lines (y, z after x) change nothing here, so they are left out
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
// D-242..D-244: a twin is a JSON-pointer key on a glTF object's JIG_recipe, relative to that object, spelled as
// KHR_animation_pointer spells it. Its value is clamped to the property's range in the ratified Khronos schemas:
// property name -> [channels (0 a number, 3/4 a color, 2 a vec2), min, max, exclusive min]. Unknown names are unclamped.
const TWIN_RANGE = {
  baseColorFactor: [4, 0, 1], metallicFactor: [0, 0, 1], roughnessFactor: [0, 0, 1], emissiveFactor: [3, 0, 1], alphaCutoff: [0, 0, Infinity],
  scale: [-1], strength: [0, 0, 1], offset: [2], rotation: [0], // a texture slot's normal scale or occlusion strength; KHR_texture_transform
  emissiveStrength: [0, 0, Infinity], transmissionFactor: [0, 0, 1], ior: [0, 1, Infinity], sheenColorFactor: [3, 0, 1], sheenRoughnessFactor: [0, 0, 1],
  diffuseTransmissionFactor: [0, 0, 1], diffuseTransmissionColorFactor: [3, 0, 1], clearcoatFactor: [0, 0, 1], clearcoatRoughnessFactor: [0, 0, 1],
  specularFactor: [0, 0, 1], specularColorFactor: [3, 0, Infinity], thicknessFactor: [0, 0, Infinity], attenuationDistance: [0, 0, Infinity, true],
  attenuationColor: [3, 0, 1], iridescenceFactor: [0, 0, 1], iridescenceIor: [0, 1, Infinity], anisotropyStrength: [0, 0, 1], anisotropyRotation: [0], dispersion: [0, 0, Infinity],
  color: [3, 0, 1], intensity: [0, 0, Infinity], range: [0, 0, Infinity, true], innerConeAngle: [0, 0, Math.PI / 2], outerConeAngle: [0, 0, Math.PI / 2], // KHR_lights_punctual
  bottomColor: [3, 0, Infinity], horizonColor: [3, 0, Infinity], topColor: [3, 0, Infinity], bottomCurve: [0, 0, Infinity, true], topCurve: [0, 0, Infinity, true], // OMI_environment_sky
  sunCurve: [0, 0, Infinity, true], sunAngleMax: [0, 0, Math.PI], ambientLightColor: [3, 0, Infinity], ambientSkyContribution: [0, 0, 1], groundColor: [3, 0, Infinity],
  mieAnisotropy: [0, -1, 1], mieCoefficient: [0, 0, Infinity], mieColor: [3, 0, Infinity], rayleighCoefficient: [0, 0, Infinity], rayleighColor: [3, 0, Infinity],
  yfov: [0, 0, Infinity, true], aspectRatio: [0, 0, Infinity, true], znear: [0, 0, Infinity], zfar: [0, 0, Infinity, true], xmag: [0], ymag: [0], // a camera
};
// A sky's own `rotation` (a quaternion) and plain `color` (HDR), where TWIN_RANGE has a texture transform's and a light's.
const SKY_RANGE = { rotation: [4], color: [3, 0, Infinity] };
// The objects a twin's pointer may add on the way to its property; any other step must already be in the core object.
const TWIN_ADDS = (seg, prev) => seg === 'pbrMetallicRoughness' || seg === 'extensions' || prev === 'extensions' || seg === 'spot';
const esc = (k) => k.replace(/~/g, '~0').replace(/\//g, '~1'); // a key inside a JSON path (RFC 6901)
// The twins of glTF object `core` set in its JIG_recipe `x` (other keys listed in `keep`), evaluated in scope s:
// { pointer: value }.
function twinsOf(x, core, s, at, keep = [], ranges = {}) {
  const o = {};
  for (const [k, v] of Object.entries(x)) {
    if (k.startsWith('//') || keep.includes(k) || k === 'off') continue; // off: slots a bake left out (D-259)
    const kat = `${at}/${esc(k)}`, seg = k.split('/').slice(1);
    need(k.startsWith('/') && seg.length && seg.every((p) => p !== '' && !p.includes('~')), kat, `unknown key; a twin is a JSON pointer such as "/pbrMetallicRoughness/baseColorFactor"`);
    const name = seg[seg.length - 1];
    need(name !== 'index' && name !== 'texCoord' && seg[0] !== 'extras' && seg[0] !== 'name', kat, 'names no number a twin may set');
    let c = core;
    seg.slice(0, -1).forEach((p, i) => {
      need(isObj(c?.[p]) || (c?.[p] === undefined && TWIN_ADDS(p, seg[i - 1])), kat, `needs the core ${seg.slice(0, i + 1).join('.')} it sets a value in`);
      c = c?.[p];
    });
    need(typeof c?.[name] !== 'string', kat, `the core ${seg.join('.')} is text`);
    if (slotTwin(core, x, k)) { o[k] = num(v, s, kat) ? 1 : 0; continue; } // D-259: a texture slot on (1) or left out (0)
    const [n, min = -Infinity, max = Infinity, open] = ranges[name] ?? TWIN_RANGE[name] ?? [Array.isArray(v) ? v.length : 0];
    let val;
    if ((n === 3 || n === 4) && (max === 1 || !Array.isArray(v))) val = color(v, n, s, kat); // a vec4 expression is clamped to 0..1 (D-103)
    else if (n === -1) val = Array.isArray(v) ? vec(v, 2, s, kat) : num(v, s, kat); // `scale`: a texture slot's number or a transform's vec2
    else val = n ? vec(v, n, s, kat) : num(v, s, kat);
    const clamp = (y) => (name === 'ior' && y === 0 ? 0 : Math.min(max, Math.max(min, y))); // ior: 0 or >= 1, as the extension
    val = Array.isArray(val) ? val.map(clamp) : clamp(val);
    if (open) need([val].flat().every((y) => y > min), kat, `must be > ${min}, is ${val}`);
    o[k] = val;
  }
  return o;
}
// D-259: a twin whose pointer names a texture slot (a { index } in the core, or one a bake left out, kept in `off`).
const slotTwin = (core, x, k) => {
  if (!k.startsWith('/')) return false;
  let c = core;
  for (const p of k.split('/').slice(1)) c = isObj(c) ? c[p] : undefined;
  return (isObj(c) && Number.isInteger(c.index)) || isObj(x?.off?.[k]);
};
// Write evaluated twins { pointer: value } into glTF object `core`, adding the objects on the way; returns it. A slot
// twin at 0 leaves its texture slot out, kept in the recipe's `off` (cache) so strip puts it back; at 1 it is there.
export function slots(core, tw) {
  const off = core.extensions?.[EXT]?.off, slot = (k) => { let c = core; for (const p of k.split('/').slice(1)) c = isObj(c) ? c[p] : undefined; return isObj(c) && Number.isInteger(c.index); };
  // slot twins first, and nothing written under a slot left out (its texture transform would make a slot without index)
  const order = Object.entries(tw).sort(([k], [j]) => (slot(j) || isObj(off?.[j])) - (slot(k) || isObj(off?.[k])));
  const gone = [];
  for (const [k, v] of order) {
    if (gone.some((g) => k.startsWith(`${g}/`))) continue;
    const seg = k.split('/').slice(1), last = seg[seg.length - 1];
    let c = core;
    for (const p of seg.slice(0, -1)) c = isObj(c[p]) ? c[p] : (c[p] = {});
    if (isObj(c[last]) || isObj(off?.[k])) { // D-259
      if (v === 0 && isObj(c[last])) { if (core.extensions?.[EXT]) (core.extensions[EXT].off ??= {})[k] = c[last]; delete c[last]; }
      if (v === 0) gone.push(k);
      else if (v === 1 && !isObj(c[last])) { c[last] = off[k]; delete off[k]; if (!Object.keys(off).length) delete core.extensions[EXT].off; }
      continue;
    }
    c[last] = v;
  }
  return core;
}
// Remove the cache of glTF object `core`'s twins (its recipe `x`): each value a twin sets, and the objects left empty.
function stripTwins(core, x) {
  for (const [k, slot] of Object.entries(isObj(x.off) ? x.off : {})) { // D-259: slots a bake left out go back
    const seg = k.split('/').slice(1);
    let c = core;
    for (const p of seg.slice(0, -1)) c = isObj(c[p]) ? c[p] : (c[p] = {});
    c[seg[seg.length - 1]] = slot;
  }
  delete x.off;
  for (const k of Object.keys(x)) {
    if (!k.startsWith('/') || slotTwin(core, x, k)) continue;
    const seg = k.split('/').slice(1), up = [core];
    for (const p of seg.slice(0, -1)) { const c = up[up.length - 1]?.[p]; if (!isObj(c)) break; up.push(c); }
    if (up.length < seg.length) continue;
    delete up[up.length - 1][seg[seg.length - 1]];
    for (let i = up.length - 1; i > 0; i--) if (!Object.keys(up[i]).length && TWIN_ADDS(seg[i - 1], seg[i - 2])) delete up[i - 1][seg[i - 1]];
  }
}
// The extensions twins name: what a bake lists in extensionsUsed.
const twinExts = (x) => Object.keys(x ?? {}).flatMap((k) => [...k.matchAll(/\/extensions\/([^/]+)/g)].map((m) => m[1]));
// A core slot holding an expression would pass through unbaked: an error naming the twin to write instead.
function noCoreExpr(o, at, ptr = '') {
  for (const [k, v] of Object.entries(o ?? {})) {
    if (k === EXT || k === 'extras') continue;
    if (typeof v === 'string' && TWIN_RANGE[k]) need(false, `${at}${ptr}/${k}`, `is an expression; it goes in the twin "${ptr}/${k}"`);
    if (isObj(v)) noCoreExpr(v, at, `${ptr}/${k}`);
  }
}
// Draft f11: glTF material texture slots; a recipe twin of the same name sets the slot's KHR_texture_transform.
const TEXTURE_SLOTS = { baseColorTexture: 'pbr', metallicRoughnessTexture: 'pbr', normalTexture: 'top', occlusionTexture: 'top', emissiveTexture: 'top' };
// A material's texture slots that name a texture: { index, ... } objects, to read or renumber in place.
const textureSlots = (mat) => Object.entries(TEXTURE_SLOTS)
  .map(([k, place]) => (place === 'pbr' ? mat?.pbrMetallicRoughness?.[k] : mat?.[k]))
  .filter((slot) => isObj(slot) && Number.isInteger(slot.index));
// A color value: linear [r, g, b, a], numbers 0..1, as glTF's baseColorFactor and Blender's color sockets.
const isColor = (c) => Array.isArray(c) && c.length === 4 && c.every((x) => typeof x === 'number' && x >= 0 && x <= 1);
// A recipe slot that sets core slot k: euler sets rotation.
const twin = (x, k) => x[k] ?? (k === 'rotation' ? x.euler : undefined) ?? (k === 'translation' || k === 'rotation' ? x.on : undefined)
  ?? (k === 'name' || k === 'mesh' ? undefined : x.floor) ?? (k === 'rotation' ? x.aim : undefined)
  ?? (k === 'translation' || (k === 'rotation' && x.drop?.align) ? x.drop : undefined); // draft f42 (D-200, D-219), f45 (D-233, D-236)
// A number in a name: whole numbers as integers, others to 6 significant digits.
const fmt = (v) => (Number.isInteger(v) ? String(v) : String(+v.toPrecision(6)));
function need(ok, at, msg) { if (!ok) throw new Error(`${at || '/'}: ${msg}`); }
function only(o, keys, at) {
  for (const k of Object.keys(o)) need(keys.includes(k) || k.startsWith('//'), `${at}/${k}`, 'unknown key');
}

// --- Booleans (draft f63, D-377..D-385) ---
// Closed triangle meshes combined as an exact mesh arrangement. The operands' corners are snapped to a grid of
// 2^-24 m, so they are whole numbers; every point the cut makes is an exact fraction of them (BigInt), kept once by
// value. Each triangle pair (found over a box tree) adds the segment where they meet, or, for triangles in one plane,
// the parts of each one's edges inside the other; each triangle is split along its segments; each piece is inside,
// outside or on the other mesh by a ray to far away. Only the result's new corners are rounded, once, to the grid.
// Touching (D-385): pieces on the other's surface keep or go by the table in `KEEP`.
const GRID = 2 ** 24;

// The sign of det[a − d, b − d, c − d] for whole-number points: > 0 when d lies on the side of plane abc that its
// normal (counter-clockwise seen from outside) points away from, so inside a closed outward mesh. Doubles first, with
// Shewchuk's error bound (errboundA); within it, exactly.
const ULP = 2 ** -53, O3D = (7 + 56 * ULP) * ULP;
function orient3d(a, b, c, d) {
  const adx = a[0] - d[0], ady = a[1] - d[1], adz = a[2] - d[2], bdx = b[0] - d[0], bdy = b[1] - d[1], bdz = b[2] - d[2];
  const cdx = c[0] - d[0], cdy = c[1] - d[1], cdz = c[2] - d[2];
  const bc = bdy * cdz, cb = bdz * cdy, ca = cdy * adz, ac = cdz * ady, ab = ady * bdz, ba = adz * bdy;
  const det = adx * (bc - cb) + bdx * (ca - ac) + cdx * (ab - ba);
  const bound = O3D * ((Math.abs(bc) + Math.abs(cb)) * Math.abs(adx) + (Math.abs(ca) + Math.abs(ac)) * Math.abs(bdx) + (Math.abs(ab) + Math.abs(ba)) * Math.abs(cdx));
  if (det > bound || -det > bound) return det > 0 ? 1 : -1;
  return sgn(detB(a.map(BigInt), b.map(BigInt), c.map(BigInt), d.map(BigInt)));
}
function detB(a, b, c, d) { // det[a − d, b − d, c − d], BigInt
  const r = [a, b, c].map((p) => [p[0] - d[0], p[1] - d[1], p[2] - d[2]]);
  return r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1]) - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0]) + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0]);
}
const sgn = (v) => (v > 0n ? 1 : v < 0n ? -1 : 0);
const gcdB = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
const crossB = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dotB = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const floorDiv = (a, b) => { const q = a / b; return a % b !== 0n && (a < 0n) !== (b < 0n) ? q - 1n : q; };

// An operand as a closed mesh in the combine's frame: grid points P (whole numbers, welded as solidCheck welds),
// triangles T { v: point ids, c: corners in metres, n: corner normals, uv: corner uvs, face }, faces from `base`.
function operandMesh(g, M, base) {
  const nm = inverse3([0, 1, 2].map((r) => [0, 1, 2].map((c) => M[c * 4 + r]))) ?? [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const det = M[0] * (M[5] * M[10] - M[9] * M[6]) - M[4] * (M[1] * M[10] - M[9] * M[2]) + M[8] * (M[1] * M[6] - M[5] * M[2]);
  const pos = (i) => { const [x, y, z] = [g.positions[3 * i], g.positions[3 * i + 1], g.positions[3 * i + 2]]; return [0, 1, 2].map((a) => Math.floor((M[a] * x + M[4 + a] * y + M[8 + a] * z + M[12 + a]) * GRID + 0.5)); };
  const nor = (i) => { const [x, y, z] = [g.normals[3 * i], g.normals[3 * i + 1], g.normals[3 * i + 2]]; return norm([0, 1, 2].map((a) => nm[0][a] * x + nm[1][a] * y + nm[2][a] * z)); };
  const id = new Map(), grid = new Map(), P = [], T = [];
  const at = (i) => {
    const k = posKey(g.positions, i);
    if (!id.has(k)) { const p = pos(i), gk = p.join(); if (!grid.has(gk)) grid.set(gk, P.push(p) - 1); id.set(k, grid.get(gk)); }
    return id.get(k);
  };
  for (let t = 0; t < g.indices.length; t += 3) {
    const ix = det < 0 ? [g.indices[t], g.indices[t + 2], g.indices[t + 1]] : [g.indices[t], g.indices[t + 1], g.indices[t + 2]]; // D-97
    const v = ix.map(at);
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue;
    T.push({ v, c: v.map((k) => P[k].map((x) => x / GRID)), n: ix.map(nor), uv: ix.map((i) => [g.uvs[2 * i], g.uvs[2 * i + 1]]), face: base + g.faces[t / 3] });
  }
  return { P, T };
}

// A box tree over triangles' bounds: query(lo, hi, f) calls f(i) for each triangle whose box meets [lo, hi].
function boxTree(P, T) {
  const box = T.map(({ v }) => [0, 1, 2].map((a) => Math.min(...v.map((i) => P[i][a]))).concat([0, 1, 2].map((a) => Math.max(...v.map((i) => P[i][a])))));
  const build = (ids) => {
    const b = [0, 1, 2].map((a) => Math.min(...ids.map((i) => box[i][a]))).concat([0, 1, 2].map((a) => Math.max(...ids.map((i) => box[i][a + 3]))));
    if (ids.length <= 4) return { b, ids };
    const ax = [0, 1, 2].reduce((m, a) => (b[a + 3] - b[a] > b[m + 3] - b[m] ? a : m), 0), mid = (i) => box[i][ax] + box[i][ax + 3];
    const s = [...ids].sort((i, j) => mid(i) - mid(j) || i - j), h = s.length >> 1;
    return { b, kids: [build(s.slice(0, h)), build(s.slice(h))] };
  };
  const root = T.length ? build(T.map((_, i) => i)) : null;
  const meets = (b, lo, hi) => b[0] <= hi[0] && b[3] >= lo[0] && b[1] <= hi[1] && b[4] >= lo[1] && b[2] <= hi[2] && b[5] >= lo[2];
  return (lo, hi, f) => {
    const walk = (n) => { if (!meets(n.b, lo, hi)) return; if (n.ids) { for (const i of n.ids) if (meets(box[i], lo, hi)) f(i); } else n.kids.forEach(walk); };
    if (root) walk(root);
  };
}

// Exact 2D: points { x, y, w } (BigInt, w > 0).
const orient2 = (a, b, c) => sgn(a.x * (b.y * c.w - c.y * b.w) - a.y * (b.x * c.w - c.x * b.w) + a.w * (b.x * c.y - c.x * b.y));
const above = (a, b) => a.y * b.w > b.y * a.w; // a.y > b.y
function twiceArea(l) { // as a fraction [n, d], d > 0
  let n = 0n, d = 1n;
  l.forEach((p, j) => { const q = l[(j + 1) % l.length], tn = p.x * q.y - q.x * p.y, td = p.w * q.w; n = n * td + tn * d; d *= td; });
  return [n, d];
}
const lessArea = (a, b) => a[0] * b[1] < b[0] * a[1];
function insideLoop(pt, l) { // crossing number along +x
  let c = false;
  l.forEach((p, j) => { const q = l[(j + 1) % l.length]; if (above(p, pt) !== above(q, pt) && (above(q, p) ? orient2(p, q, pt) > 0 : orient2(p, q, pt) < 0)) c = !c; });
  return c;
}
// Triangles over loops[0] (counter-clockwise) minus the others (clockwise), as triangulate does, every test exact.
function triangulateExact(loops) {
  const crosses = (a, b, c, d) => ![c, d].some((p) => p === a || p === b) && orient2(a, b, c) * orient2(a, b, d) < 0 && orient2(c, d, a) * orient2(c, d, b) < 0;
  const rightOf = (a, b) => a.x * b.w > b.x * a.w;
  const right = (l) => l.reduce((m, p) => (rightOf(p, m) ? p : m), l[0]);
  let ring = loops[0];
  const holes = loops.slice(1).sort((a, b) => (rightOf(right(a), right(b)) ? -1 : rightOf(right(b), right(a)) ? 1 : 0));
  const dd = (a, b) => (a.d[0] - b.d[0]) ** 2 + (a.d[1] - b.d[1]) ** 2; // an order to try, not a decision
  holes.forEach((hole, hi) => {
    const M = right(hole), edges = [ring, ...holes.slice(hi)].flatMap((l) => l.map((p, k) => [p, l[(k + 1) % l.length]]));
    const near = ring.map((_, k) => k).sort((a, b) => dd(ring[a], M) - dd(ring[b], M) || a - b);
    const k = near.find((k) => edges.every(([c, d]) => !crosses(M, ring[k], c, d)));
    need(k !== undefined, '', 'a hole cannot be joined to the outline');
    const j = hole.indexOf(M);
    ring = [...ring.slice(0, k + 1), ...hole.slice(j), ...hole.slice(0, j), M, ring[k], ...ring.slice(k + 1)];
  });
  const inTri = (p, a, b, c) => orient2(a, b, p) >= 0 && orient2(b, c, p) >= 0 && orient2(c, a, p) >= 0;
  const tri = (V, i) => [V[(i + V.length - 1) % V.length], V[i], V[(i + 1) % V.length]];
  const out = [], V = [...ring];
  while (V.length > 3) {
    let cut = V.findIndex((_, i) => { const [a, b, c] = tri(V, i); return orient2(a, b, c) > 0 && !V.some((x) => x !== a && x !== b && x !== c && inTri(x, a, b, c)); });
    if (cut < 0) cut = V.findIndex((_, i) => orient2(...tri(V, i)) === 0); // a flat corner
    need(cut >= 0, '', 'cannot be triangulated (its edges cross)');
    const t = tri(V, cut);
    if (orient2(...t) > 0) out.push(t);
    V.splice(cut, 1);
  }
  if (orient2(...V) > 0) out.push(V);
  return out;
}

// What a piece of each operand does, by where it lies: inside, outside, or on the other's surface facing the same
// way or the other way (D-385).
const KEEP = {
  union: { A: ['out', 'same'], B: ['out'] },
  intersection: { A: ['in', 'same'], B: ['in'] },
  difference: { A: ['out', 'opposite'], B: ['in'] },
};
const RAYS = [[1000n, 371n, 193n], [-229n, 1000n, 411n], [313n, -293n, 1000n], [-1000n, -431n, 271n], [97n, 1000n, -653n]];

// A op B, both closed operand meshes: a mesh of the same form (faces kept). at: the combine's path.
function combineTwo(A, B, op, at) {
  // the points, exact and each kept once: { X: [x, y, z], w } = X / w, reduced, w > 0; d ≈ X / w for ordering only
  const PT = [], byValue = new Map();
  const pid = (X, w) => {
    if (w < 0n) { w = -w; X = X.map((x) => -x); }
    let g = w;
    for (const x of X) g = gcdB(g, x < 0n ? -x : x);
    if (g > 1n) { X = X.map((x) => x / g); w /= g; }
    const k = `${X.join()}/${w}`;
    if (!byValue.has(k)) byValue.set(k, PT.push({ X, w, d: X.map((x) => Number(x) / Number(w)) }) - 1);
    return byValue.get(k);
  };
  const ofA = A.P.map((p) => pid(p.map(BigInt), 1n)), ofB = B.P.map((p) => pid(p.map(BigInt), 1n));
  const T = [...A.T.map((t) => ({ ...t, v: t.v.map((i) => ofA[i]) })), ...B.T.map((t) => ({ ...t, v: t.v.map((i) => ofB[i]) }))], tA = A.T.length;
  const G = (i) => PT[i].d; // a grid point's whole numbers
  const rel = (p, q) => PT[p].X.map((x, k) => x * PT[q].w - PT[q].X[k] * PT[p].w); // (p − q) · p.w q.w
  const nrm = T.map(({ v }) => crossB(rel(v[1], v[0]), rel(v[2], v[0])));
  const flatOK = nrm.map((n) => n.some((x) => x !== 0n)); // a triangle with area (snapping can flatten one)
  const orientP = (a, b, c, d) => {
    if (PT[a].w === 1n && PT[b].w === 1n && PT[c].w === 1n && PT[d].w === 1n) return orient3d(G(a), G(b), G(c), G(d));
    return sgn(detB(rel(a, d), rel(b, d), rel(c, d), [0n, 0n, 0n]));
  };
  // 2D in a triangle's plane: drop its normal's largest axis, keeping counter-clockwise
  const axes = (t) => {
    const n = nrm[t], m = n.map((x) => (x < 0n ? -x : x)), k = m[0] >= m[1] && m[0] >= m[2] ? 0 : m[1] >= m[2] ? 1 : 2;
    return n[k] > 0n ? [(k + 1) % 3, (k + 2) % 3] : [(k + 2) % 3, (k + 1) % 3];
  };
  const flat = (i, [u, w]) => ({ x: PT[i].X[u], y: PT[i].X[w], w: PT[i].w, d: [PT[i].d[u], PT[i].d[w]], i });
  const ekey = (p, q) => (p < q ? `${p},${q}` : `${q},${p}`);
  // r on the open segment pq (exact, 3D)
  const onOpen = (r, p, q) => {
    if (r === p || r === q) return false;
    const a = rel(r, p), b = rel(q, p);
    if (crossB(a, b).some((x) => x !== 0n)) return false;
    const ab = dotB(a, b);
    return ab > 0n && ab * PT[q].w < dotB(b, b) * PT[r].w;
  };

  // 1. Segments where the triangles meet: { p, q, owners, splits }
  const segs = new Map(), segsOf = T.map(() => new Set());
  const addSeg = (p, q, i, j) => {
    if (p === q) return;
    const k = ekey(p, q);
    if (!segs.has(k)) segs.set(k, { p, q, splits: new Set(), owners: new Set() });
    segs.get(k).owners.add(i).add(j);
    segsOf[i].add(k); segsOf[j].add(k);
  };
  const crossPoint = (p, q, t) => { // where grid edge pq passes through grid triangle t's plane
    const [a, b, c] = T[t].v.map((k) => PT[k].X), vp = detB(a, b, c, PT[p].X), vq = detB(a, b, c, PT[q].X), w = vp - vq;
    return pid(PT[p].X.map((x, k) => x * w + vp * (PT[q].X[k] - x)), w);
  };
  const onPlane = (t, s, other) => {
    const v = T[t].v, out = v.filter((_, e) => s[e] === 0);
    for (let e = 0; e < 3; e++) if (s[e] * s[(e + 1) % 3] < 0) out.push(crossPoint(v[e], v[(e + 1) % 3], other));
    return out;
  };
  const coplanar = (i, j) => { // the parts of j's edges inside i
    const ax = axes(i), [u0, u1, u2] = T[i].v.map((k) => flat(k, ax));
    const area2 = (u, v, p) => (v.x - u.x) * (p.y - u.y) - (v.y - u.y) * (p.x - u.x);
    const lt = (a, b) => a[0] * b[1] < b[0] * a[1]; // fractions, positive denominators
    T[j].v.forEach((a, e) => {
      const b = T[j].v[(e + 1) % 3], fa0 = flat(a, ax), fb0 = flat(b, ax);
      let t0 = [0n, 1n], t1 = [1n, 1n];
      for (const [u, v] of [[u0, u1], [u1, u2], [u2, u0]]) {
        const fa = area2(u, v, fa0), fb = area2(u, v, fb0);
        if (fa < 0n && fb < 0n) return;
        if (fa < 0n) { const t = [-fa, fb - fa]; if (lt(t0, t)) t0 = t; }
        if (fb < 0n) { const t = [fa, fa - fb]; if (lt(t, t1)) t1 = t; }
      }
      if (!lt(t0, t1)) return;
      const pointAt = ([n, d]) => (n === 0n ? a : n === d ? b : pid(PT[a].X.map((x, k) => x * d + n * (PT[b].X[k] - x)), d));
      addSeg(pointAt(t0), pointAt(t1), i, j);
    });
  };
  const query = boxTree(PT.map((p) => p.d), T.slice(tA));
  for (let i = 0; i < tA; i++) {
    if (!flatOK[i]) continue;
    const v = T[i].v.map(G), lo = [0, 1, 2].map((a) => Math.min(...v.map((p) => p[a]))), hi = [0, 1, 2].map((a) => Math.max(...v.map((p) => p[a])));
    query(lo, hi, (jb) => {
      const j = tA + jb;
      if (!flatOK[j]) return;
      const sa = T[i].v.map((p) => orientP(...T[j].v, p)), sb = T[j].v.map((p) => orientP(...T[i].v, p));
      if (Math.abs(sa[0] + sa[1] + sa[2]) === 3 || Math.abs(sb[0] + sb[1] + sb[2]) === 3) return; // one wholly on one side
      if (sa.every((s) => s === 0)) { coplanar(i, j); coplanar(j, i); return; }
      const Si = onPlane(i, sa, j), Sj = onPlane(j, sb, i);
      if (!Si.length || !Sj.length) return;
      const d = crossB(nrm[i], nrm[j]), along = (p) => [dotB(PT[p].X, d), PT[p].w];
      const cmp = (p, q) => { const a = along(p), b = along(q); return sgn(a[0] * b[1] - b[0] * a[1]); };
      const ends = (S) => { const s = [...S].sort(cmp); return [s[0], s[s.length - 1]]; };
      const [a0, a1] = ends(Si), [b0, b1] = ends(Sj), p = cmp(a0, b0) >= 0 ? a0 : b0, q = cmp(a1, b1) <= 0 ? a1 : b1;
      if (cmp(p, q) < 0) addSeg(p, q, i, j);
    });
  }

  // 2. Points onto the edges and segments they lie on, in every triangle that has them, until nothing changes
  const cuts = new Map(), extra = T.map(() => new Set());
  const edgesOf = (t) => T[t].v.map((p, e) => [p, T[t].v[(e + 1) % 3]]);
  const pointsOf = (t) => {
    const S = new Set([...T[t].v, ...extra[t]]);
    for (const [p, q] of edgesOf(t)) for (const r of cuts.get(ekey(p, q)) ?? []) S.add(r);
    for (const k of segsOf[t]) { const s = segs.get(k); S.add(s.p); S.add(s.q); for (const r of s.splits) S.add(r); }
    return S;
  };
  const busy = new Set(T.map((_, t) => t).filter((t) => segsOf[t].size));
  for (let changed = true, guard = 0; changed; guard++) {
    need(guard < 1000, at, 'could not cut the operands');
    changed = false;
    for (const t of [...busy]) {
      const S = pointsOf(t);
      for (const r of S) {
        for (const [p, q] of edgesOf(t)) if (onOpen(r, p, q)) {
          const k = ekey(p, q);
          if (!cuts.has(k)) cuts.set(k, new Set());
          if (!cuts.get(k).has(r)) { cuts.get(k).add(r); changed = true; }
        }
        for (const k of segsOf[t]) { const s = segs.get(k); if (!s.splits.has(r) && onOpen(r, s.p, s.q)) { s.splits.add(r); changed = true; } }
      }
    }
    for (const s of segs.values()) for (const t of s.owners) for (const r of s.splits) if (!extra[t].has(r)) { extra[t].add(r); changed = true; }
    for (const t of T.keys()) if (!busy.has(t) && edgesOf(t).some(([p, q]) => cuts.has(ekey(p, q)))) { busy.add(t); changed = true; }
  }
  // the constraint pieces: each segment split at its points
  const chain = (p, q, S) => {
    const dir = rel(q, p), on = [...S].filter((r) => onOpen(r, p, q)).sort((a, b) => sgn(dotB(rel(a, b), dir)) || a - b);
    return [p, ...on, q].map((x, k, l) => (k ? [l[k - 1], x] : null)).slice(1);
  };
  const cutEdges = new Set();
  for (const s of segs.values()) for (const [p, q] of chain(s.p, s.q, s.splits)) cutEdges.add(ekey(p, q));

  // 3. Each busy triangle split along its edges and segments: the faces of that plane graph, islands as holes
  const pieces = []; // { v: point ids, tri }
  T.forEach((t, ti) => {
    if (!busy.has(ti)) { pieces.push({ v: t.v, tri: ti }); return; }
    const S = pointsOf(ti), ax = axes(ti), F = new Map(), f = (i) => (F.has(i) ? F.get(i) : F.set(i, flat(i, ax)).get(i));
    const nbr = new Map(), link = (p, q) => { for (const [x, y] of [[p, q], [q, p]]) { if (!nbr.has(x)) nbr.set(x, new Set()); nbr.get(x).add(y); } };
    for (const [p, q] of edgesOf(ti)) for (const [a, b] of chain(p, q, S)) link(a, b);
    for (const k of segsOf[ti]) { const s = segs.get(k); for (const [a, b] of chain(s.p, s.q, S)) link(a, b); }
    for (let gone = true; gone;) { // a segment that ends inside (a touching line) separates nothing
      gone = false;
      for (const [x, ys] of nbr) if (ys.size < 2) { for (const y of ys) nbr.get(y).delete(x); nbr.delete(x); gone = true; }
    }
    const half = (d) => (d[1] > 0n || (d[1] === 0n && d[0] > 0n) ? 0 : 1);
    const order = new Map([...nbr].map(([x, ys]) => {
      const o = f(x), dirOf = (y) => { const p = f(y); return [p.x * o.w - o.x * p.w, p.y * o.w - o.y * p.w]; };
      return [x, [...ys].sort((y1, y2) => { const d1 = dirOf(y1), d2 = dirOf(y2); return half(d1) - half(d2) || -sgn(d1[0] * d2[1] - d1[1] * d2[0]) || y1 - y2; })];
    }));
    const used = new Set(), loops = [];
    for (const [x, ys] of order) for (const y of ys) {
      if (used.has(`${x}>${y}`)) continue;
      const loop = [];
      let p = x, q = y;
      for (let guard = 0; !used.has(`${p}>${q}`); guard++) {
        need(guard < 100000, at, 'could not split a triangle along its cuts');
        used.add(`${p}>${q}`); loop.push(p);
        const around = order.get(q), j = around.indexOf(p);
        [p, q] = [q, around[(j - 1 + around.length) % around.length]];
      }
      loops.push(loop.map(f));
    }
    const areas = loops.map(twiceArea), faces = loops.filter((_, i) => areas[i][0] > 0n), fa = areas.filter((x) => x[0] > 0n);
    const holes = faces.map(() => []);
    loops.forEach((o, i) => {
      if (areas[i][0] > 0n || t.v.every((x) => o.some((p) => p.i === x))) return; // a face, or the triangle's own outline
      let best = -1; // an island: a hole in the smallest face around it
      faces.forEach((fc, fi) => { if (!o.some((x) => fc.includes(x)) && insideLoop(o[0], fc) && (best < 0 || lessArea(fa[fi], fa[best]))) best = fi; });
      need(best >= 0, at, 'could not place a cut inside a triangle');
      holes[best].push(o);
    });
    faces.forEach((fc, fi) => { for (const tr of triangulateExact([fc, ...holes[fi]])) pieces.push({ v: tr.map((p) => p.i), tri: ti }); });
  });

  // 4. Where each piece lies: pieces joined across edges that are no cut make one region; a region's first piece
  // asks, by its centre, whether it lies on the other mesh, else counts the other's triangles a ray crosses.
  const side = (tri) => (tri < tA ? 'A' : 'B');
  const up = pieces.map((_, i) => i), find = (x) => { while (up[x] !== x) x = up[x] = up[up[x]]; return x; };
  const open = new Map();
  pieces.forEach((pc, i) => pc.v.forEach((p, e) => {
    const k = ekey(p, pc.v[(e + 1) % 3]);
    if (cutEdges.has(k)) return;
    const key = `${k}|${side(pc.tri)}`;
    if (open.has(key)) up[find(i)] = find(open.get(key)); else open.set(key, i);
  }));
  const span = BigInt(Math.max(...PT.filter((p) => p.w === 1n).flatMap((p) => p.d.map(Math.abs)), 1)) * 4n;
  const where = (pc) => {
    const [p, q, r] = pc.v.map((i) => PT[i]);
    const X = p.X.map((x, k) => x * q.w * r.w + q.X[k] * p.w * r.w + r.X[k] * p.w * q.w), w = 3n * p.w * q.w * r.w;
    const pt = PT.push({ X, w, d: X.map((x) => Number(x) / Number(w)) }) - 1; // the centre: not kept by value, used here only
    const others = [...T.keys()].filter((t) => flatOK[t] && (t < tA) !== (pc.tri < tA));
    for (const t of others) {
      if (orientP(...T[t].v, pt) !== 0) continue;
      const ax = axes(t), [a, b, c] = T[t].v.map((k) => flat(k, ax)), o = flat(pt, ax);
      if (orient2(a, b, o) >= 0 && orient2(b, c, o) >= 0 && orient2(c, a, o) >= 0) {
        const same = dotB(nrm[t], nrm[pc.tri]) > 0n;
        PT.pop();
        return same ? 'same' : 'opposite';
      }
    }
    for (const dir of RAYS) {
      const far = PT.push({ X: X.map((x, k) => x + span * dir[k] * w), w, d: [0, 0, 0] }) - 1;
      let n = 0, ok = true;
      for (const t of others) {
        const s1 = orientP(...T[t].v, pt), s2 = orientP(...T[t].v, far);
        if (s1 === 0) continue; // its plane, beside the triangle: the ray leaves it
        if (s2 === 0) { ok = false; break; }
        if (s1 === s2) continue;
        const [a, b, c] = T[t].v, e = [orientP(pt, far, a, b), orientP(pt, far, b, c), orientP(pt, far, c, a)];
        if (e.includes(0)) { ok = false; break; }
        if (e[0] === e[1] && e[1] === e[2]) n++;
      }
      PT.pop();
      if (ok) { PT.pop(); return n % 2 ? 'in' : 'out'; }
    }
    need(false, at, 'could not tell inside from outside');
  };
  const status = new Map(), statusOf = (i) => { const r = find(i); if (!status.has(r)) status.set(r, where(pieces[i])); return status.get(r); };

  // 5. The kept pieces, the cutter's turned inside out in a difference; corners rounded to the grid
  const id = new Map(), P2 = [], T2 = [];
  const at2 = (i) => { if (!id.has(i)) { const p = PT[i]; id.set(i, P2.push(p.X.map((x) => Number(floorDiv(2n * x + p.w, 2n * p.w)))) - 1); } return id.get(i); };
  pieces.forEach((pc, i) => {
    if (!KEEP[op][side(pc.tri)].includes(statusOf(i))) return;
    const flip = pc.tri >= tA && op === 'difference', t = T[pc.tri], v = (flip ? [pc.v[0], pc.v[2], pc.v[1]] : pc.v).map(at2);
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2] || P2[v[0]].join() === P2[v[1]].join() || P2[v[1]].join() === P2[v[2]].join() || P2[v[0]].join() === P2[v[2]].join()) return; // rounded to nothing
    // corners from their triangle: normals and uvs by barycentric weights
    const c = v.map((k) => P2[k].map((x) => x / GRID)), wts = c.map((p) => barycentric(t.c, p));
    const mix = (vals, b) => vals[0].map((_, k) => b[0] * vals[0][k] + b[1] * vals[1][k] + b[2] * vals[2][k]);
    T2.push({ v, c, n: wts.map((b) => { const x = norm(mix(t.n, b)); return flip ? x.map((y) => -y) : x; }), uv: wts.map((b) => mix(t.uv, b)), face: t.face });
  });
  return { P: P2, T: T2 };
}
function barycentric([a, b, c], p) {
  const v0 = sub(b, a), v1 = sub(c, a), v2 = sub(p, a), d00 = dot(v0, v0), d01 = dot(v0, v1), d11 = dot(v1, v1), d20 = dot(v2, v0), d21 = dot(v2, v1);
  const den = d00 * d11 - d01 * d01 || 1, y = (d11 * d20 - d01 * d21) / den, z = (d00 * d21 - d01 * d20) / den;
  return [1 - y - z, y, z];
}

// A combine's triangles (D-377): its operands built, placed, checked closed (D-383) and folded left by `op`; each
// keeps its faces, numbered after the operands before it (D-380). Kept by content: a combine checked at read is not
// built again.
const COMBINED = new Map();
function combineGeometry(m) {
  const key = JSON.stringify(m);
  if (COMBINED.has(key)) return COMBINED.get(key);
  let base = 0, acc;
  m.of.forEach((o, k) => {
    const g = geometry(o.shape);
    solidCheck(g, `${m.at}/of/${k}`, 'an operand must be closed (D-383)');
    const mesh = operandMesh(g, o.matrix, base);
    base += faceNamesOf(o.shape).length;
    acc = k ? combineTwo(acc, mesh, m.op, m.at) : mesh;
  });
  const g = meshOf(acc);
  COMBINED.set(key, g);
  if (COMBINED.size > 200) COMBINED.delete(COMBINED.keys().next().value);
  return g;
}

// Draft f63: a combine's record (D-378..D-384): { type: 'combine', op, of: [{ shape, matrix }], at }, with parts for
// the operands' materials, their faces numbered after the operands before them (D-380).
const OPS = ['union', 'difference', 'intersection'], COMBINING = [];
function combineShape(c, scope, at, materialNames, recipe) {
  need(isObj(c), at, 'must be an object');
  only(c, ['op', 'of'], at);
  need(OPS.includes(c.op), `${at}/op`, `must be one of ${OPS.map((o) => `"${o}"`).join(', ')}`);
  need(Array.isArray(c.of) && c.of.length >= 2, `${at}/of`, 'must be a list of two or more operands');
  need(!COMBINING.includes(c), at, 'uses itself');
  COMBINING.push(c);
  try {
    let base = 0;
    const parts = [], of = c.of.map((o, k) => {
      const oat = `${at}/of/${k}`;
      need(isObj(o), oat, 'must be an object');
      const { translation, euler, scale, mesh: ref, ...own } = o;
      let src = own;
      if (ref !== undefined) {
        need(Object.keys(own).every((q) => q.startsWith('//')), oat, 'with "mesh" takes only translation, euler, scale');
        need(Number.isInteger(ref) && isObj(recipe[ref]), `${oat}/mesh`, 'must be a recipe mesh');
        need(!COMBINING.includes(recipe[ref].combine), `${oat}/mesh`, 'uses the combine it is in');
        src = recipe[ref];
      }
      const { material, parts: ps, ...shape } = mesh(src, scope, oat, materialNames, undefined, recipe);
      base = partsAfter(parts, base, faceNamesOf(shape).length, material, ps);
      const t = translation === undefined ? [0, 0, 0] : vec(translation, 3, scope, `${oat}/translation`);
      const q = euler === undefined ? [0, 0, 0, 1] : eulerQuat(vec(euler, 3, scope, `${oat}/euler`));
      const s = scale === undefined ? [1, 1, 1] : vec(scale, 3, scope, `${oat}/scale`);
      s.forEach((x, a) => need(x !== 0, `${oat}/scale/${a}`, 'must not be 0'));
      return { shape, matrix: compose(t, q, s) };
    });
    parts.sort((a, b) => a.faces[0] - b.faces[0]);
    return { type: 'combine', op: c.op, of, at, ...(parts.length && { parts }) };
  } finally { COMBINING.pop(); }
}
// A recipe mesh with the meshes its combines use, for the names its evaluation reads (D-347's memo key).
function withRefs(ms, i, seen = new Set()) {
  if (seen.has(i)) return null;
  seen.add(i);
  const refs = [];
  (function walk(c) { for (const o of Array.isArray(c?.of) ? c.of : []) { if (Number.isInteger(o?.mesh)) refs.push(withRefs(ms, o.mesh, seen)); walk(o?.combine); } })(ms[i]?.combine);
  return refs.length ? [ms[i], ...refs] : ms[i];
}
// An operand's materials as parts of the combine, its faces numbered from base; returns the next base (D-380).
function partsAfter(parts, base, n, material, ps = []) {
  const taken = new Set(ps.flatMap((p) => p.faces));
  if (material !== undefined) {
    const rest = [...Array(n).keys()].filter((f) => !taken.has(f)).map((f) => f + base);
    if (rest.length) parts.push({ faces: rest, material });
  }
  for (const p of ps) parts.push({ faces: p.faces.map((f) => f + base), material: p.material });
  return base + n;
}
// Draft f63, the node form (D-378): { op, of: [nodes] } on a node with a shape: its shape with every drawn copy of
// those nodes' shapes, as placed in the scene; those copies draw nothing themselves (D-382).
function nodeCombineOf(c, i, mesh, count, at) {
  need(isObj(c), at, 'must be an object');
  only(c, ['op', 'of'], at);
  need(OPS.includes(c.op), `${at}/op`, `must be one of ${OPS.map((o) => `"${o}"`).join(', ')}`);
  need(mesh !== undefined, at, 'needs mesh: the shape the others combine with');
  need(Array.isArray(c.of) && c.of.length >= 1, `${at}/of`, 'must be a list of nodes');
  c.of.forEach((o, k) => need(Number.isInteger(o) && o >= 0 && o < count && o !== i, `${at}/of/${k}`, 'must be another node'));
  return { op: c.op, of: c.of, at };
}
function combineAll(tree, meshes, nodes, instances) {
  const all = [], walk = (rs) => rs.forEach((r) => { if (!r.foreign) all.push(r); walk(r.kids); });
  walk(tree);
  const used = new Set();
  for (const r of all) if (r.combine) {
    const { op, of, at } = r.combine, inv = invert(r.world);
    const ops = of.map((o, k) => { const cs = all.filter((x) => x.i === o && x.mesh !== undefined); need(cs.length, `${at}/of/${k}`, 'draws no shape here'); return cs; }).flat();
    const parts = [];
    let base = 0;
    const list = [{ rec: r, matrix: IDENTITY }, ...ops.map((x) => ({ rec: x, matrix: mul(inv, x.world) }))].map(({ rec, matrix }) => {
      const { material, parts: ps, ...shape } = meshes[rec.mesh];
      base = partsAfter(parts, base, faceNamesOf(shape).length, material, ps);
      return { shape, matrix };
    });
    parts.sort((a, b) => a.faces[0] - b.faces[0]);
    const m = { type: 'combine', op, of: list, at, ...(parts.length && { parts }) };
    checkGeometry(m);
    r.mesh = meshes.push(m) - 1;
    if (!r.rep && nodes[r.i]) nodes[r.i].mesh = r.mesh;
    ops.forEach((x) => used.add(x));
  }
  for (const x of used) { x.mesh = undefined; if (!x.rep && nodes[x.i]) nodes[x.i].mesh = undefined; }
  for (let k = instances.length - 1; k >= 0; k--) if (used.has(instances[k].rec)) instances.splice(k, 1);
}
// A combined mesh as a geometry: three corners per triangle.
function meshOf(acc) {
  const positions = [], normals = [], uvs = [], indices = [], faces = [];
  acc.T.forEach((t) => { for (let q = 0; q < 3; q++) { positions.push(...t.c[q]); normals.push(...t.n[q]); uvs.push(...t.uv[q]); } indices.push(indices.length, indices.length + 1, indices.length + 2); faces.push(t.face); });
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces) };
}
// Draft f64 (D-387, D-388): a shape cut by its clips in order; a capping clip on a closed shape intersects it with the
// clip's region (or takes the region away, a box keeping its outside) by the boolean core, the region's faces as one
// face `cap` after the shape's own; on an open shape it cuts as any clip.
function cutGeometry(m) {
  let g = buildGeometry(m), F = faceNamesOf({ ...m, clip: undefined }).length;
  for (const c of m.clip) {
    if (!c.cap) { g = clipGeometry(g, [c]); continue; }
    const P = g.positions, val = (h, i) => h[0] * P[i] + h[1] * P[i + 1] + h[2] * P[i + 2] + h[3];
    let kept = true; // wholly on the kept side: nothing to cut or cap
    for (let i = 0; i < P.length && kept; i += 3) kept = c.all ? c.f.every((h) => val(h, i) < 0) : c.f.some((h) => val(h, i) > 0);
    if (kept) { F++; continue; }
    let closed = true;
    try { solidCheck(g, ''); } catch { closed = false; }
    g = closed ? capGeometry(g, c, F) : clipGeometry(g, [c]);
    F++;
  }
  return g;
}
// Draft f65 (D-391..D-394): the chosen edges bevelled. Around each end of a chosen edge, the triangles between two
// chosen edges (a sector) take one new corner: where the two edges' lines, moved `width` into their triangles, meet;
// on the face edge between, if there is one; on the first and the last, if there are more, the triangles past the
// last taking the second (and a triangle closing the gap). Each chosen edge becomes a strip of `segments` whose
// cross-section at each end is a superellipse (Blender's profile) from one side's corner to the other's, bulging
// toward the edge; where three or more chosen edges meet, the corners and profiles around the vertex are filled. The
// strips and fills are the face `bevel` (F), shaded smooth; where a bevel ends at a vertex of other faces, the fill
// is that face's. Too wide for the faces somewhere (a face would fold over itself): the whole shape takes the widest
// width that fits, found by halving (D-397).
const TOO_WIDE = {};
function bevelGeometry(g, bev, F) {
  const tryAt = (w) => { try { return bevelAt(g, bev, F, w); } catch (e) { if (e === TOO_WIDE) return null; throw e; } };
  const full = tryAt(bev.width);
  if (full) return full;
  let lo = 0, hi = bev.width, best = g;
  for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2, r = tryAt(mid); if (r) { lo = mid; best = r; } else hi = mid; }
  return best;
}
function bevelAt(g, { edges, segments: n, profile, at }, F, w) {
  const P = [], ids = new Map(), T = [];
  const id = (i) => { const k = posKey(g.positions, i); if (!ids.has(k)) ids.set(k, P.push([g.positions[3 * i], g.positions[3 * i + 1], g.positions[3 * i + 2]]) - 1); return ids.get(k); };
  for (let t = 0; t < g.indices.length; t += 3) {
    const ix = [g.indices[t], g.indices[t + 1], g.indices[t + 2]], v = ix.map(id);
    if (v[0] !== v[1] && v[1] !== v[2] && v[0] !== v[2]) T.push({ v, ix, face: g.faces[t / 3] });
  }
  const dir = new Map(), around = new Map(); // "a/b" -> the triangle with edge a->b; vertex -> its triangles
  T.forEach((t, k) => t.v.forEach((a, e) => { dir.set(`${a}/${t.v[(e + 1) % 3]}`, dir.has(`${a}/${t.v[(e + 1) % 3]}`) ? -1 : k); around.set(a, [...(around.get(a) ?? []), k]); }));
  const used = edges.map(() => false), chosen = new Set();
  for (const [d, k] of dir) {
    const [a, b] = d.split('/').map(Number), o = dir.get(`${b}/${a}`);
    if (k < 0 || o === undefined || o < 0 || T[k].face === T[o].face) continue;
    const f = T[k].face, h = T[o].face;
    edges.forEach(([A, B], j) => { if ((A.includes(f) && B.includes(h)) || (A.includes(h) && B.includes(f))) { used[j] = true; chosen.add(a < b ? d : `${b}/${a}`); } });
  }
  used.forEach((u, j) => need(u, `${at}/edges/${j}`, 'meets no edge of the shape: those faces do not touch'));
  const isChosen = (a, b) => chosen.has(a < b ? `${a}/${b}` : `${b}/${a}`);
  const where = (v) => `[${P[v].map((c) => +c.toFixed(4)).join(', ')}]`;
  const unit = (a, b) => norm(sub(P[b], P[a]));
  const corner = new Map(), prof = new Map(), extra = []; // "triangle/corner" -> new point; "v/q" -> profile points; [points, face]
  const add = (p) => P.push(p) - 1;
  const e = -JM.log2(profile); // superellipse x^(2/e) + y^(2/e) = 1: 0.5 a circle, 0.25 a line, 1 a square
  const verts = new Set([...chosen].flatMap((d) => d.split('/').map(Number)));
  for (const v of verts) {
    const V = P[v], mine = around.get(v), fan = [];
    let k = mine[0];
    do {
      const t = T[k], c = t.v.indexOf(v), p = t.v[(c + 1) % 3], q = t.v[(c + 2) % 3];
      fan.push({ k, c, p, q });
      k = dir.get(`${v}/${q}`);
      need(k !== undefined && k >= 0 && fan.length <= mine.length, `${at}/edges`, `bevels an edge at ${where(v)}, where the shape is open or not one surface`);
    } while (k !== mine[0]);
    need(fan.length === mine.length, `${at}/edges`, `bevels an edge at ${where(v)}, where the shape is not one surface`);
    const s0 = fan.findIndex((x, i) => isChosen(v, fan[(i + fan.length - 1) % fan.length].q)); // a sector starts here
    const F2 = [...fan.slice(s0), ...fan.slice(0, s0)], sectors = [];
    for (let i = 0, a = 0; i < F2.length; i++) if (isChosen(v, F2[i].q)) { sectors.push(F2.slice(a, i + 1)); a = i + 1; }
    const kc = sectors.length;
    // the line of edge v->x moved w into triangle t (its third corner y)
    const moved = (t, x, y) => { const tv = T[t].v.map((i) => P[i]), nt = norm(cross(sub(tv[1], tv[0]), sub(tv[2], tv[0]))), d = unit(v, x); let s = norm(cross(nt, d)); if (dot(s, sub(P[y], V)) < 0) s = scale(s, -1); return { a: add3(V, scale(s, w)), d }; };
    const along = (u, d) => { const f = unit(v, u), sn = JM.hypot(...cross(f, d)); need(sn > 1e-9, `${at}/edges`, `bevels an edge at ${where(v)} along another face's edge`); return { f, s: w / sn, len: dist(P[u], V) }; };
    const pts = sectors.map((sec) => {
      const first = sec[0], last = sec[sec.length - 1];
      const inner = sec.slice(0, -1).flatMap((x, i) => (T[x.k].face !== T[sec[i + 1].k].face ? [i] : []));
      const set = (from, to, p) => { for (let i = from; i <= to; i++) corner.set(`${sec[i].k}/${sec[i].c}`, p); };
      if (!inner.length) {
        const L1 = moved(first.k, first.p, first.q), L2 = moved(last.k, last.q, last.p);
        const b = dot(L1.d, L2.d), w0 = sub(L1.a, L2.a), dd = dot(L1.d, w0), ee = dot(L2.d, w0), den = 1 - b * b;
        const p = den < 1e-12 ? scale(add3(L1.a, L2.a), 0.5) : scale(add3(add3(L1.a, scale(L1.d, (b * ee - dd) / den)), add3(L2.a, scale(L2.d, (ee - b * dd) / den))), 0.5);
        const j = add(p); set(0, sec.length - 1, j); return [j];
      }
      const iF = inner[0], iL = inner[inner.length - 1], uF = sec[iF].q, uL = sec[iL].q;
      const A = along(uF, unit(v, first.p)), B = along(uL, unit(v, last.q));
      if (iF === iL) {
        const s = (A.s + B.s) / 2;
        if (!(s < A.len)) throw TOO_WIDE;
        const j = add(add3(V, scale(A.f, s))); set(0, sec.length - 1, j); return [j];
      }
      if (!(A.s < A.len && B.s < B.len)) throw TOO_WIDE;
      const j1 = add(add3(V, scale(A.f, A.s))), j2 = add(add3(V, scale(B.f, B.s)));
      set(0, iL, j1); set(iL + 1, sec.length - 1, j2);
      extra.push([[j1, uL, j2], T[sec[iL].k].face]); // the gap past the last face edge
      return [j1, j2];
    });
    const ends = sectors.map((sec) => sec[sec.length - 1].q), K = (pt, pl, d) => { const m = scale(add3(P[pt], P[pl]), 0.5); return add3(V, scale(d, dot(sub(m, V), d))); };
    const chain = kc === 2 ? norm(sub(unit(v, ends[0]), unit(v, ends[1]))) : null;
    const memo = new Map();
    const rings = sectors.map((_, s) => {
      const pt = pts[s][pts[s].length - 1], pl = pts[(s + 1) % kc][0], q = ends[s];
      if (memo.has(`${pl}/${pt}`)) return memo.get(`${pl}/${pt}`).slice().reverse();
      const k0 = K(pt, pl, chain ?? unit(v, q)), O = sub(add3(P[pt], P[pl]), k0), a = sub(P[pt], O), b = sub(P[pl], O), ring = [pt];
      for (let i = 1; i < n; i++) { const th = (Math.PI / 2) * i / n; ring.push(add(add3(O, add3(scale(a, JM.pow(JM.cos(th), e)), scale(b, JM.pow(JM.sin(th), e)))))); }
      ring.push(pl); memo.set(`${pt}/${pl}`, ring); return ring;
    });
    sectors.forEach((_, s) => prof.set(`${v}/${ends[s]}`, rings[s]));
    if (kc === 2 && pts.every((x) => x.length === 1)) continue; // the two profiles are one: nothing to fill
    const poly = sectors.flatMap((_, s) => [...pts[s], ...rings[s].slice(1, -1)]);
    if (kc === 1) { const sec = sectors[0], i = sec.slice(0, -1).map((x, j) => (T[x.k].face !== T[sec[j + 1].k].face ? j : -1)).filter((j) => j >= 0).pop(); extra.push([poly, T[sec[i].k].face]); }
    else extra.push([poly, F]);
  }
  const out = [], tri = (c, face, nn, uv) => out.push({ i: c, c: c.map((j) => P[j]), face, n: nn, uv });
  const flat = (c) => { const nt = norm(cross(sub(P[c[1]], P[c[0]]), sub(P[c[2]], P[c[0]]))); return [nt, nt, nt]; };
  // The faces' triangles with their new corners, and the fills that belong to a face. A flat face that changed is
  // triangulated again from its outline (a long thin triangle may turn over when one corner moves); a curved one keeps
  // its triangles, which must not turn over.
  const mine = new Map(), changed = new Set();
  T.forEach((t, k) => {
    const c = t.v.map((j, q) => corner.get(`${k}/${q}`) ?? j);
    if (c.some((j, q) => j !== t.v[q])) changed.add(t.face);
    if (!mine.has(t.face)) mine.set(t.face, []);
    mine.get(t.face).push({ t, c });
  });
  for (const [poly, face] of extra) if (face !== F) { changed.add(face); for (let i = 1; i + 1 < poly.length; i++) mine.get(face).push({ c: [poly[0], poly[i], poly[i + 1]] }); }
  for (const [face, list] of mine) {
    const own = list.filter((x) => x.t), keep = () => list.forEach(({ t, c }) => {
      if (!t) return tri(c, face, flat(c), [[0, 0], [0, 0], [0, 0]]);
      if (c.some((j, q) => j !== t.v[q])) {
        const before = cross(sub(P[t.v[1]], P[t.v[0]]), sub(P[t.v[2]], P[t.v[0]])), after = cross(sub(P[c[1]], P[c[0]]), sub(P[c[2]], P[c[0]]));
        const ok = dot(before, after) > 0 && [0, 1, 2].every((q) => dot(sub(P[t.v[(q + 1) % 3]], P[t.v[q]]), sub(P[c[(q + 1) % 3]], P[c[q]])) > 0); // not turned over, no side reversed
        if (!(ok)) throw TOO_WIDE;
      }
      tri(c, face, t.ix.map((i) => [g.normals[3 * i], g.normals[3 * i + 1], g.normals[3 * i + 2]]), t.ix.map((i) => [g.uvs[2 * i], g.uvs[2 * i + 1]]));
    });
    if (!changed.has(face)) { keep(); continue; }
    const areas = own.map(({ t }) => cross(sub(P[t.v[1]], P[t.v[0]]), sub(P[t.v[2]], P[t.v[0]])));
    const N = norm(areas.reduce(add3, [0, 0, 0])), big = areas.reduce((b, a, i) => (dot(a, a) > dot(areas[b], areas[b]) ? i : b), 0);
    if (own.some(({ t }, i) => dot(norm(areas[i]), N) < 1 - 1e-9 || t.v.some((j) => Math.abs(dot(sub(P[j], P[own[0].t.v[0]]), N)) > 1e-7))) { keep(); continue; } // curved
    for (const { t, c } of own) for (let q = 0; q < 3; q++) { // a side reversed: the face folded over itself
      if (!(dot(sub(P[t.v[(q + 1) % 3]], P[t.v[q]]), sub(P[c[(q + 1) % 3]], P[c[q]])) > 0)) throw TOO_WIDE;
    }
    const next = new Map(), count = new Map(); // the outline: edges not matched by an edge the other way
    for (const { c } of list) for (let q = 0; q < 3; q++) { const a = `${c[q]}/${c[(q + 1) % 3]}`, b = `${c[(q + 1) % 3]}/${c[q]}`; if (count.get(b)) count.set(b, count.get(b) - 1); else count.set(a, (count.get(a) ?? 0) + 1); }
    let simple = true;
    for (const [d, m] of count) if (m) { const [a, b] = d.split('/').map(Number); if (m > 1 || next.has(a)) simple = false; next.set(a, b); }
    if (!simple) { keep(); continue; }
    const ax = Math.abs(N[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], e1 = norm(cross(ax, N)), e2 = cross(N, e1), flat2 = (j) => [dot(P[j], e1), dot(P[j], e2)];
    const loops = [], seen = new Set();
    for (const a of next.keys()) if (!seen.has(a)) { const l = []; for (let j = a; !seen.has(j); j = next.get(j)) { seen.add(j); l.push(j); } loops.push(l); }
    const area2 = (l) => l.reduce((s, j, i) => { const p = flat2(j), q = flat2(l[(i + 1) % l.length]); return s + p[0] * q[1] - q[0] * p[1]; }, 0);
    const outers = loops.filter((l) => area2(l) > 0), holes = loops.filter((l) => area2(l) <= 0);
    const inside = (p, l) => { let r = false; for (let i = 0, k = l.length - 1; i < l.length; k = i++) { const a = flat2(l[i]), b = flat2(l[k]); if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) r = !r; } return r; };
    // texture coordinates: the face's own mapping, from its largest triangle (an affine map of the plane)
    const tb = own[big].t, U = tb.ix.map((i) => [g.uvs[2 * i], g.uvs[2 * i + 1]]), X = tb.v.map(flat2);
    const d1 = sub(X[1], X[0]), d2 = sub(X[2], X[0]), det = d1[0] * d2[1] - d1[1] * d2[0];
    const uvAt = (j) => { const p = sub(flat2(j), X[0]), s = (p[0] * d2[1] - p[1] * d2[0]) / det, r = (d1[0] * p[1] - d1[1] * p[0]) / det; return [0, 1].map((a) => U[0][a] + s * (U[1][a] - U[0][a]) + r * (U[2][a] - U[0][a])); };
    let total = 0;
    for (const o of outers) {
      const group = [o, ...holes.filter((h) => inside(flat2(h[0]), o) && !outers.some((o2) => o2 !== o && inside(flat2(h[0]), o2) && inside(flat2(o2[0]), o)))];
      const ids = group.flat(), tris = triangulate(group.map((l) => l.map(flat2)));
      for (let i = 0; i < tris.length; i += 3) { const c = [ids[tris[i]], ids[tris[i + 1]], ids[tris[i + 2]]]; total += area2(c); tri(c, face, [N, N, N], c.map(uvAt)); }
    }
    const want = loops.reduce((s, l) => s + area2(l), 0);
    if (!(Math.abs(total - want) <= 1e-9 * Math.max(1, Math.abs(want)) && want > 0)) throw TOO_WIDE;
  }
  const smooth = [];
  for (const d of chosen) {
    const [a, b] = d.split('/').map(Number), [x, y] = dir.get(`${a}/${b}`) !== undefined ? [prof.get(`${a}/${b}`).slice().reverse(), prof.get(`${b}/${a}`)] : [];
    for (let i = 0; i < n; i++) smooth.push([y[i], x[i], x[i + 1]], [y[i], x[i + 1], y[i + 1]]);
  }
  for (const [poly, face] of extra) {
    if (face !== F) continue; // a face's own fill: with its face above
    const m = poly.length > 3 ? add(scale(poly.reduce((s, j) => add3(s, P[j]), [0, 0, 0]), 1 / poly.length)) : null;
    for (let i = 0; i < poly.length; i++) if (m !== null) smooth.push([m, poly[i], poly[(i + 1) % poly.length]]); else if (i > 0 && i + 1 < poly.length) smooth.push([poly[0], poly[i], poly[i + 1]]);
  }
  const acc = new Map(); // smooth normals over the bevel's own triangles
  for (const c of smooth) { const nt = cross(sub(P[c[1]], P[c[0]]), sub(P[c[2]], P[c[0]])); for (const j of c) acc.set(j, add3(acc.get(j) ?? [0, 0, 0], nt)); }
  for (const c of smooth) tri(c, F, c.map((j) => norm(acc.get(j))), [[0, 0], [0, 0], [0, 0]]);
  return meshOf({ T: out });
}
function capGeometry(g, { all, region: { M, spec } }, F) {
  let size, at;
  if (spec.box) { size = spec.box.size; at = mul(M, compose(spec.box.center, [0, 0, 0, 1], [1, 1, 1])); }
  else { // the kept side u·x <= d as a box far larger than the shape
    const s = spec.keep === 'outside' ? -1 : 1, u = norm(spec.plane.normal).map((c) => s * c), d = s * spec.plane.offset, L = invert(M);
    let R = 0;
    for (let i = 0; i < g.positions.length; i += 3) { const p = [0, 1, 2].map((a) => L[a] * g.positions[i] + L[4 + a] * g.positions[i + 1] + L[8 + a] * g.positions[i + 2] + L[12 + a]); R = Math.max(R, JM.hypot(...p)); }
    const S = 4 * (R + Math.abs(d)) + 1, a = Math.abs(u[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], e1 = norm(cross(a, u)), e2 = cross(e1, u), c0 = u.map((x) => x * (d - S / 2));
    size = [S, S, S];
    at = mul(M, [...e1, 0, ...u, 0, ...e2, 0, ...c0, 1]);
  }
  const acc = combineTwo(operandMesh(g, IDENTITY, 0), operandMesh(geometry({ type: 'box', size }), at, F), all ? 'intersection' : 'difference', '');
  for (const t of acc.T) if (t.face > F) t.face = F;
  return meshOf(acc);
}
