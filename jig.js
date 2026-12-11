// JIG 0.1 reader and baker. Pure: a glTF document with the JIG_recipe extension + parameter values in, a plain
// shape description (read) or the baked glTF (bake) out. No three.js here.

import * as JM from './jmath.js?v=cd37a62'; // D-357: the same bits in every engine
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
export function read(doc, values = {}, { files = {}, stack = [], rest = false, memo = new Map(), dir = '', physics: withPhysics = true, coarse = false } = {}) {
  need(isObj(doc), '', 'document must be an object');
  seedsFrom(doc, files); // f93: a prebuilt bake's shapes are taken, not built
  need(isObj(doc.asset) && doc.asset.version === '2.0', '/asset/version', 'must be "2.0" (a glTF 2.0 document)');
  need(Array.isArray(doc.extensionsUsed) && doc.extensionsUsed.includes(EXT), '/extensionsUsed', `must list "${EXT}"`);
  need(!(Array.isArray(doc.extensionsRequired) && doc.extensionsRequired.includes(EXT)), '/extensionsRequired',
    `must not list "${EXT}", so a baked file loads in every glTF tool`);
  const self = doc; // draft f42 (D-215): names become indices here; the document as given is the one a model may not place
  doc = byName(doc);
  const rat = `/extensions/${EXT}`;
  const r = doc.extensions?.[EXT];
  need(isObj(r), rat, 'must be an object');
  only(r, ['version', 'params', 'sets', 'vars', 'functions', 'floor', 'meshes', 'models', 'skins', 'clips', 'poses', 'expressions', 'placement', 'physics', 'baked_values', 'baked_set', 'asserts'], rat);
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
    need(p.type === undefined || ['int', 'bool', 'color', 'choice', 'points'].includes(p.type), `${at}/type`, 'must be "int", "bool", "color", "choice" or "points" (leave it out for a number)');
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
    if (p.type === 'points') { // draft f97: a path a host draws; live only while no mesh reads it (D-620, checked by the split)
      only(p, ['type', 'default', 'doc', 'label', 'group', 'live'], at);
      need(isPoints(p.default), `${at}/default`, POINTS);
      if (baked) need(isPoints(baked[name]), `${rat}/baked_values/${name}`, `${POINTS} (baked_values holds every parameter)`);
      const v = values[name] ?? baked?.[name] ?? p.default;
      need(isPoints(v), `${rat}/params/${name}`, `value ${POINTS}, is ${JSON.stringify(v)}`);
      params[name] = { ...p, value: v.map((q) => [...q]) };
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
    only(p, ['type', 'default', 'min', 'max', 'step', 'unit', 'doc', 'label', 'group', 'live', 'track', ...(p.type === undefined ? ['morph'] : []), ...(p.type === 'int' ? ['levels'] : [])], at);
    need(p.levels === undefined || (p.levels === true && name === 'lod'), `${at}/levels`, name === 'lod' ? 'must be true, or left out' : 'only the well-known `lod` parameter has levels (D-599)'); // checked by the bake
    need(p.morph === undefined || p.morph === true || (Number.isInteger(p.morph) && p.morph >= 2 && p.morph <= 64), `${at}/morph`, 'must be true, a whole number of targets 2..64, or left out'); // D-252, D-593: checked by the bake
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
      need(p.type === 'bool' ? typeof v === 'boolean' : p.type === 'color' ? isColor(v) : p.type === 'choice' ? p.options.includes(v) : p.type === 'points' ? isPoints(v) : typeof v === 'number', `${at}/${k}`,
        p.type === 'bool' ? 'must be true or false' : p.type === 'color' ? 'must be a color: linear [r, g, b, a], numbers 0..1' : p.type === 'choice' ? `must be one of ${JSON.stringify(p.options)}` : p.type === 'points' ? POINTS : 'must be a number');
    }
    sets[name] = set;
  }
  need(r.baked_set === undefined || Object.hasOwn(sets, r.baked_set), `${rat}/baked_set`, 'must name a set');
  const scope = Object.fromEntries(Object.entries(params).map(([k, p]) => [k, p.type === 'color' ? [...p.value] : p.type === 'choice' ? p.options.indexOf(p.value) : p.type === 'points' ? p.value : +p.value]));
  const choices = Object.entries(params).filter(([, p]) => p.type === 'choice').map(([k, p]) => [k, p.options]);
  if (choices.length) scope[CHOICES] = Object.fromEntries(choices); // draft f24 (D-115): for `opening == 'window'`

  // Sketch (draft f2): named expressions, in order; each sees the params and the vars before it. A var may hold a
  // color (vec4, D-91).
  need(r.vars === undefined || isObj(r.vars), `${rat}/vars`, 'must be an object');
  scope[USER] = functionsOf(r, params, `${rat}/functions`);
  scope[ROOT] = scope;
  // Draft f43 Q-1: hit(mesh, ...) builds recipe mesh `mesh` (index or name) at the parameters and vars, once.
  const hitMeshes = Array.isArray(r.meshes) ? r.meshes : [], hitGeo = new Map(), hitting = new Set();
  scope[HIT] = (ref, o, d, kind = 'hit') => {
    const i = typeof ref === 'string' ? hitMeshes.findIndex((m) => m?.name === ref) : ref;
    if (typeof ref === 'string') { if (i < 0 || hitMeshes.findIndex((m, k) => k > i && m?.name === ref) >= 0) throw new Error(`hit: "${ref}" must name exactly one recipe mesh`); }
    else if (!(Number.isInteger(i) && i >= 0 && i < hitMeshes.length)) throw new Error(`hit: ${JSON.stringify(ref)} is not a recipe mesh index 0..${hitMeshes.length - 1} or name`);
    if (!hitGeo.has(i)) {
      if (hitting.has(i)) throw new Error(`hit: mesh ${i} hits itself, directly or through other meshes`);
      hitting.add(i);
      try {
        const m = mesh({ ...hitMeshes[i], material: undefined }, scope, `${rat}/meshes/${i}`);
        if (m.to !== undefined || m.project) throw new Error(`hit: mesh ${i} depends on the scene (a loft's "to" or a projection)`);
        const g = geometry(m);
        hitGeo.set(i, { ...hitPrep(g), g, closed: isClosed(g) });
      } finally { hitting.delete(i); }
    }
    const h = hitGeo.get(i);
    return kind === 'distance' ? meshDistance(h, o) : kind === 'bound' ? meshBound(h.g, o, d) : rayHit(h, o, d);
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
  if (r.asserts !== undefined) { // draft f75 (D-475..D-477): the author's checks, after vars
    need(Array.isArray(r.asserts), `${rat}/asserts`, 'must be a list of { "that": expression, "message": text }');
    r.asserts.forEach((a, i) => {
      const at = `${rat}/asserts/${i}`;
      need(isObj(a), at, 'must be { "that": expression, "message": text }'); only(a, ['that', 'message'], at);
      need(typeof a.that === 'string', `${at}/that`, 'must be an expression'); need(typeof a.message === 'string', `${at}/message`, 'must be text');
      if (num(a.that, scope, `${at}/that`)) return;
      const names = [...new Set(a.that.match(/[a-z_][a-z0-9_]*/g) ?? [])].filter((n) => Object.hasOwn(scope, n) && typeof scope[n] === 'number');
      need(false, at, `${a.message} (${a.that}${names.length ? `, with ${names.map((n) => `${n} = ${scope[n]}`).join(', ')}` : ''})`);
    });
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
    if (!meshKey.has(key)) { meshKey.set(key, slot !== undefined && meshes[slot] === undefined ? (meshes[slot] = m, slot) : meshes.push(m) - 1); }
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
  const print = `${coarse ? 'coarse ' : ''}doc ${JSON.stringify([recipeOnly, { ...self.extensions, [EXT]: undefined }, self.nodes, self.materials, self.scenes])}`;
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
      if (SCENE_FNS.includes(w)) hits = true;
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
    if (!evaluated.has(key)) { const m = mesh(recipeMeshes[i], s, `${rat}/meshes/${i}`, materialNames, undefined, recipeMeshes); evaluated.set(key, coarse ? coarseMesh(m) : m); } // draft f96: a coarse read's shapes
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
    const byDoc = memo.get(d) ?? memo.set(d, new Map()).get(d), c = opts.coarse || coarse, key = `${opts.stack.length} ${!!opts.rest} ${c} ${JSON.stringify(vals)}`;
    if (!byDoc.has(key)) byDoc.set(key, read(d, vals, { ...opts, memo, coarse: c }));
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
    only(v, ['of', 'direction', 'align', 'gap'], at);
    need(n.jig.floor === undefined, at, 'cannot stand next to floor');
    need(seen.has(v.of), `${at}/of`, 'must be a node of the default scene (its index or name)');
    need(v.align === undefined || typeof v.align === 'boolean', `${at}/align`, 'must be true or false');
    const dir = vec(v.direction, 3, s, `${at}/direction`);
    need(JM.hypot(...dir) > 0, `${at}/direction`, 'must not be 0');
    const gap = v.gap === undefined ? 0 : num(v.gap, s, `${at}/gap`); // draft f83 (D-527): metres left along the direction
    need(gap >= 0, `${at}/gap`, `must be ≥ 0, is ${gap}`);
    return { of: v.of, dir, align: !!v.align, gap, at };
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
    try { sub = readOnce(m.doc, vals, { files, stack: [...stack, self], rest, dir: m.dir ?? dir, coarse: x.coarse === true }); } catch (e) { need(false, `${xat}/model`, `in ${m.label}: ${e.message}`); } // coarse: D-601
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
    skinPose(out, live.length ? read(doc, { ...values, ...Object.fromEntries(live.map(([k, p]) => [k, p.default])) }, { files, stack, rest: true, memo, dir, coarse }) : out);
  }
  if (!stack.length && !rest && withPhysics && r.physics !== undefined) { // physics: false, for a caller that keeps the baked physics (expression targets)
    const live = Object.entries(params).filter(([, p]) => p.live && JSON.stringify(p.value) !== JSON.stringify(p.default));
    const restTree = live.length ? read(doc, { ...values, ...Object.fromEntries(live.map(([k, p]) => [k, p.default])) }, { files, stack, rest: true, memo, dir, coarse }).tree : tree;
    const restWorld = new Map();
    (function pair(a, b) { a.forEach((x, k) => { restWorld.set(x, b[k]?.world ?? x.world); pair(x.kids, b[k]?.kids ?? []); }); })(tree, restTree);
    // Draft f61: colliders and mass from the model read at its physics lod, `physics.lod`, else its coarsest level;
    // nodes are paired across the two reads by node and copy, as D-214's records
    const lp = params.lod, lat2 = `${rat}/physics/lod`;
    need(!isObj(r.physics) || r.physics.lod === undefined || lp, lat2, 'needs a lod parameter (§3.3): a model without one has a single level');
    let lowest = null;
    if (lp) {
      const want = isObj(r.physics) && r.physics.lod !== undefined ? num(r.physics.lod, scope, lat2) : lp.max;
      need(Number.isInteger(want) && want >= lp.min && want <= lp.max, lat2, `must be a whole level in ${lp.min}..${lp.max}, is ${want}`);
      if (want !== lp.value) {
        const c = read(doc, { ...values, lod: want }, { files, stack, rest: true, memo, dir, coarse }), by = new Map(), at = new Map();
        const key = (x, up) => `${up}/${x.i}${x.k === undefined ? '' : `.${x.k}`}`;
        (function index(recs, up) { for (const x of recs) { by.set(key(x, up), x); index(x.kids, key(x, up)); } })(c.tree, '');
        (function pair(recs, up) { for (const x of recs) { at.set(x, by.get(key(x, up)) ?? null); pair(x.kids, key(x, up)); } })(tree, '');
        lowest = { meshes: c.meshes, at };
      }
    }
    out.physics = physicsOf(r.physics, tree, meshes, doc, scope, rat, restWorld, placedPhys, out, lowest);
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
  const callsOf = (src) => { const t = src.match(TOKENS) ?? []; return t.filter((w, i) => t[i + 1] === '(' && (Object.hasOwn(fns, w) || SCENE_FNS.includes(w))).map((w) => (SCENE_FNS.includes(w) ? '#hit' : `#fn ${w}`)); };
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
    if (ps[k]?.type === 'points') { // draft f97: points, or the name of a points parameter here
      const pv = typeof e === 'string' && e in s ? s[e] : e;
      need(isPoints(pv), kat, typeof e === 'string' ? `"${e}" is not a points parameter; ${POINTS} or a points parameter's name` : POINTS);
      vals[k] = pv; continue;
    }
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
  if ((Array.isArray(doc?.meshes) ? doc.meshes : []).some((x) => typeof x?.extensions?.[EXT]?.shape === 'string')) { // f93: a prebuilt bake's own buffers, as bytes
    for (const b of Array.isArray(doc.buffers) ? doc.buffers : []) {
      const name = typeof b?.uri === 'string' && !b.uri.startsWith('data:') ? joinUri(dir, b.uri) : null;
      if (name && !Object.hasOwn(files, name)) { try { files[name] = new Uint8Array(await load(name, true)); } catch { /* a cache: a buffer that does not load is built instead */ } }
    }
  }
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
  only(x, ['name', 'mesh', 'translation', 'euler', 'scale', 'repeat', 'model', 'values', 'on', 'light', 'materials', 'visible', 'project', 'coarse', 'blend', 'blend_joints', 'role', 'clip', 'combine', 'if', 'floor', 'aim', 'drop', 'on_select', ...PLACE_KEYS, ...PHYS_KEYS], xat);
  need(x.floor === undefined || x.floor === true, `${xat}/floor`, 'must be true, or left out'); // draft f42 (D-200)
  need(x.values === undefined || x.model !== undefined, `${xat}/values`, 'needs model');
  need(x.project === undefined || typeof x.project === 'boolean', `${xat}/project`, 'must be true or false'); // D-254
  need(x.coarse === undefined || (typeof x.coarse === 'boolean' && x.model !== undefined), `${xat}/coarse`, 'must be true or false, on a node that places a model'); // D-601: that copy read coarse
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
    const j = js[k];
    if (!j) continue; // a hidden joint is no part of its skin (shown joints only): the shape it drives has no collider
    const toJoint = invert(out.restJoints?.[s][k] ?? j.world), body = bodyAt.get(j);
    const geo = hullKept(pts.map((p) => [0, 1, 2].map((a) => toJoint[a] * p[0] + toJoint[4 + a] * p[1] + toJoint[8 + a] * p[2] + toJoint[12 + a])));
    if (!geo || !body) continue; // flat: nothing to collide with
    body.colliders.push({ node: j.i, rec: j, shape: { type: 'hull', geo }, local: IDENTITY, world: j.world, matrix: mul(invert(body.world), j.world), material, trigger, filter: filter ?? body.filter, geo });
  }
}

// convexHull of points a read has hulled before: the same geometry back, so what is kept per geometry (closed, solid,
// integrals) is kept too. By content: a hash of the coordinates, then every coordinate compared.
const HULLS = new Map(); // hash -> [[Float64Array of the points, hull]]
function hullKept(pts) {
  const f = new Float64Array(3 * pts.length);
  pts.forEach((p, i) => { f[3 * i] = p[0]; f[3 * i + 1] = p[1]; f[3 * i + 2] = p[2]; });
  const w = new Uint32Array(f.buffer);
  let h1 = 2166136261, h2 = 0x9747b28c;
  for (let i = 0; i < w.length; i++) { h1 = Math.imul(h1 ^ w[i], 16777619); h2 = Math.imul(h2 ^ w[i], 0x5bd1e995) ^ (h2 >>> 15); }
  const key = `${h1 >>> 0}:${h2 >>> 0}:${pts.length}`, list = HULLS.get(key) ?? [];
  for (const [q, geo] of list) if (q.every((x, i) => Object.is(x, f[i]))) return geo;
  if (HULLS.size > 4096) HULLS.clear(); // shortcut: dropped all at once, as TOKS; an LRU when a host holds more skins
  const geo = convexHull(pts);
  list.push([f, geo]); HULLS.set(key, list);
  return geo;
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
  const id = new Map(), N = g.positions.length / 3, of = new Int32Array(N); // each vertex's place, by its position to 6 decimals
  for (let i = 0; i < N; i++) { const k = [0, 1, 2].map((a) => g.positions[3 * i + a].toFixed(6)).join(); if (!id.has(k)) id.set(k, id.size); of[i] = id.get(k); }
  const edges = new Map(), I = g.indices;
  for (let t = 0; t < I.length; t += 3) for (let e = 0; e < 3; e++) {
    const u = of[I[t + e]], v = of[I[t + (e + 1) % 3]];
    if (u !== v) edges.set(u * N + v, (edges.get(u * N + v) ?? 0) + 1);
  }
  const closed = [...edges].every(([k, n]) => edges.get((k % N) * N + Math.floor(k / N)) === n);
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
  only(m, ['box', 'loft', 'extrude', 'lathe', 'text', ...ROUND, 'combine', 'polyhedron', 'surface', 'material', 'uv', 'name', 'faces', 'solid', 'bevel', 'inset', 'subdivide', 'deform', 'reduce', 'normal_map'], at);
  need(m.name === undefined || typeof m.name === 'string', `${at}/name`, 'must be a string'); // draft f42 (D-215): what other items call it
  need(Object.keys(m).filter((k) => !k.startsWith('//') && !['material', 'uv', 'name', 'faces', 'solid', 'bevel', 'inset', 'subdivide', 'deform', 'reduce', 'normal_map'].includes(k)).length === 1, at, `must have one shape: box, loft, extrude, lathe, text, ${ROUND.join(', ')}, combine, polyhedron, surface`);
  if (m.faces !== undefined || m.solid !== undefined || m.bevel !== undefined || m.inset !== undefined || m.subdivide !== undefined || m.deform !== undefined || m.reduce !== undefined || m.normal_map !== undefined || isObj(m.material)) return faceMaterials(m, scope, at, materialNames, end, recipe);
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
  if (m.polyhedron !== undefined) return polyhedron(m.polyhedron, scope, `${at}/polyhedron`);
  if (m.surface !== undefined) return surface(m.surface, scope, `${at}/surface`);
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
  const { faces, solid, material, bevel, inset, subdivide, deform, reduce, normal_map, ...rest } = m;
  const shape = mesh({ ...rest, ...(material !== undefined && !isObj(material) && { material }) }, scope, at, materialNames, end, recipe);
  need(solid === undefined || typeof solid === 'boolean', `${at}/solid`, 'must be true or false');
  const names = faceNamesOf({ ...shape, ...(inset !== undefined && { faceInset: true }), ...(bevel !== undefined && { edgeBevel: true }) }), gen = new Set(names), count = names.length;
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
  const out = { ...shape, ...(solid && { solid: `${at}/solid` }), ...(inset !== undefined && { faceInset: insetOf(inset, scope, `${at}/inset`, names, own, list) }),
    ...(bevel !== undefined && { edgeBevel: bevelOf(bevel, scope, `${at}/bevel`, names, own, list) }),
    ...(subdivide !== undefined && { subdiv: subdivideOf(subdivide, scope, `${at}/subdivide`, names, own, list) }),
    ...(deform !== undefined && { deforms: deformOf(deform, scope, `${at}/deform`) }) };
  if (reduce !== undefined) { // draft f70 (D-439): a ratio of triangles
    out.ratio = num(reduce, scope, `${at}/reduce`);
    need(out.ratio > 0 && out.ratio <= 1, `${at}/reduce`, `must be more than 0 and at most 1, is ${out.ratio}`);
  }
  if (normal_map !== undefined) { // draft f72 (D-455): texels a side
    need(m.uv === 'unwrap', `${at}/normal_map`, 'needs "uv": "unwrap"');
    out.mapSize = num(normal_map, scope, `${at}/normal_map`);
    need(Number.isInteger(out.mapSize) && out.mapSize >= 8 && out.mapSize <= 4096, `${at}/normal_map`, `must be a whole number from 8 to 4096, is ${out.mapSize}`);
  }
  if (solid || bevel !== undefined || inset !== undefined || subdivide !== undefined || deform !== undefined || reduce !== undefined) checkGeometry(out); // not closed, too wide: an error at read, not first at the bake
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
// A face reference: "*", a name from `faces`, a face name of the shape or an index (a number, or one written as text).
function faceRef(s, names, own, eat, faceList) {
  if (s === '*') return names.map((_, f) => f);
  if (own.has(s)) return [...own.get(s)];
  if (names.includes(s)) return names.flatMap((n, f) => (n === s ? [f] : []));
  need((Number.isInteger(s) || /^\d+$/.test(s)) && +s >= 0 && +s < names.length, eat, `"${s}" must be "*", a name from the mesh's faces, or a face of the shape: ${faceList}`);
  return [+s];
}
function bevelOf(b, scope, at, names, own, faceList) {
  need(isObj(b), at, 'must be an object: { "edges", "width", "segments", "profile" }');
  only(b, ['edges', 'width', 'segments', 'profile'], at);
  need(Array.isArray(b.edges) && b.edges.length > 0, `${at}/edges`, 'must be a non-empty list of edges: "face/face"');
  const side = (s, eat) => faceRef(s, names, own, eat, faceList);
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
// Draft f67 (D-411, D-412, D-415): "subdivide": { "levels", "creases": { edge: sharpness } }; edges as bevel names them,
// as face lists [A, B]; sharpness 10 is infinite. An edge reached by two keys is an error at the later (as D-375).
function subdivideOf(b, scope, at, names, own, faceList) {
  need(isObj(b), at, 'must be an object: { "levels", "creases" }');
  only(b, ['levels', 'creases'], at);
  const levels = b.levels === undefined ? 2 : num(b.levels, scope, `${at}/levels`);
  need(Number.isInteger(levels) && levels >= 0 && levels <= 5, `${at}/levels`, `must be a whole number from 0 to 5, is ${levels}`);
  need(b.creases === undefined || isObj(b.creases), `${at}/creases`, 'must be an object: edge ("face/face" or "face") -> sharpness 0..10');
  const creases = keysOf(b.creases ?? {}).map((k) => {
    const kat = `${at}/creases/${k}`, sd = k.split('/'), s = num(b.creases[k], scope, kat);
    need(sd.length === 1 || sd.length === 2, kat, 'must be "face/face" or "face"');
    need(s >= 0 && s <= 10, kat, `must be from 0 to 10 (10: infinitely sharp), is ${s}`);
    return { A: faceRef(sd[0], names, own, kat, faceList), B: faceRef(sd[1] ?? '*', names, own, kat, faceList), s: s >= 10 ? Infinity : s, at: kat };
  });
  return { levels, creases, at };
}
// Draft f68 (D-423..D-425, D-427, D-429): "deform": a list of { "bend", "toward" }, { "twist" }, { "taper" } or
// { "path" }, each with "axis" and "origin" (and "from", "to" but a path); angles in degrees.
const DIRS = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1], '-x': [-1, 0, 0], '-y': [0, -1, 0], '-z': [0, 0, -1] };
function deformOf(v, scope, at) {
  need(Array.isArray(v) && v.length > 0, at, 'must be a non-empty list of deformers: { "bend" }, { "twist" }, { "taper" }, { "path" }, { "lattice" }');
  return v.map((d, k) => {
    const dat = `${at}/${k}`;
    need(isObj(d), dat, 'must be an object: { "bend" }, { "twist" }, { "taper" } or { "path" }');
    const kinds = ['bend', 'twist', 'taper', 'path', 'lattice'].filter((x) => d[x] !== undefined);
    need(kinds.length === 1, dat, 'must have one of "bend", "twist", "taper", "path", "lattice"');
    const kind = kinds[0], range = kind === 'path' ? [] : ['from', 'to'];
    if (kind === 'lattice') { // draft f73 (D-463..D-468)
      only(d, ['lattice', 'move', 'from', 'to'], dat);
      const n = vec(d.lattice, 3, scope, `${dat}/lattice`);
      n.forEach((x) => need(Number.isInteger(x) && x >= 2 && x <= 8, `${dat}/lattice`, `must be 3 whole numbers from 2 to 8, is ${n}`));
      const out = { kind, n, at: dat, moves: [] }, seen = new Set();
      for (const r of ['from', 'to']) if (d[r] !== undefined) out[r] = vec(d[r], 3, scope, `${dat}/${r}`);
      if (out.from && out.to) out.from.forEach((x, a) => need(x < out.to[a], `${dat}/to`, 'must be more than from on every axis'));
      need(Array.isArray(d.move) && d.move.length > 0, `${dat}/move`, 'must be a non-empty list of { "at": [i, j, k], "by": [dx, dy, dz] }');
      d.move.forEach((m, k) => {
        const mat = `${dat}/move/${k}`;
        need(isObj(m), mat, 'must be { "at": [i, j, k], "by": [dx, dy, dz] }'); only(m, ['at', 'by'], mat);
        const ijk = vec(m.at, 3, scope, `${mat}/at`);
        ijk.forEach((x, a) => need(Number.isInteger(x) && x >= 0 && x < n[a], `${mat}/at`, `must be whole numbers from 0 to ${n.map((x2) => x2 - 1)}, is ${ijk}`));
        need(!seen.has(`${ijk}`), `${mat}/at`, `point ${ijk} is moved twice`); seen.add(`${ijk}`);
        out.moves.push({ ijk, by: vec(m.by, 3, scope, `${mat}/by`) });
      });
      return out;
    }
    only(d, [kind, 'axis', 'origin', ...range, ...(kind === 'bend' ? ['toward'] : [])], dat);
    need(['x', 'y', 'z'].includes(d.axis), `${dat}/axis`, 'must be "x", "y" or "z"');
    const out = { kind, axis: d.axis, origin: d.origin === undefined ? [0, 0, 0] : vec(d.origin, 3, scope, `${dat}/origin`), at: dat };
    for (const r of range) if (d[r] !== undefined) out[r] = num(d[r], scope, `${dat}/${r}`);
    need(out.from === undefined || out.to === undefined || out.from < out.to, `${dat}/to`, 'must be more than from');
    if (kind === 'bend') {
      out.angle = num(d.bend, scope, `${dat}/bend`);
      need(typeof d.toward === 'string' && DIRS[d.toward] && !d.toward.endsWith(d.axis), `${dat}/toward`, `must be an axis across "${d.axis}": "x", "-x", "y", "-y", "z" or "-z"`);
      out.toward = d.toward;
    } else if (kind === 'twist') out.angle = num(d.twist, scope, `${dat}/twist`);
    else if (kind === 'taper') {
      out.scale = Array.isArray(d.taper) ? vec(d.taper, 2, scope, `${dat}/taper`) : [num(d.taper, scope, `${dat}/taper`)].flatMap((x) => [x, x]);
      out.scale.forEach((x) => need(x > 0, `${dat}/taper`, `must be more than 0, is ${x}`));
    } else {
      const { path, radius, arcs } = pathOf(d.path, false, scope, `${dat}/path`);
      out.curve = loftCurve({ path, radius, arcs, closed: false }); out.length = curveLength(out.curve);
      need(out.length > 0, `${dat}/path`, 'must have a length');
    }
    return out;
  });
}
// Draft f66 (D-398..D-400, D-406, D-409): "inset": an object or a list of them, { "faces", "width", "depth",
// "individual" }, taken in order; faces as numbers.
function insetOf(v, scope, at, names, own, faceList) {
  const list = Array.isArray(v) ? v : [v];
  need(list.length > 0, at, 'must be an object or a non-empty list: { "faces", "width", "depth", "individual" }');
  return list.map((b, k) => {
    const bat = Array.isArray(v) ? `${at}/${k}` : at;
    need(isObj(b), bat, 'must be an object: { "faces", "width", "depth", "individual" }');
    only(b, ['faces', 'width', 'depth', 'individual', 'clamp'], bat);
    need(Array.isArray(b.faces) && b.faces.length > 0, `${bat}/faces`, 'must be a non-empty list of face names or indices');
    const faces = [...new Set(b.faces.flatMap((s, i) => faceRef(s, names, own, `${bat}/faces/${i}`, faceList)))].sort((x, y) => x - y);
    const width = b.width === undefined ? 0 : num(b.width, scope, `${bat}/width`), depth = b.depth === undefined ? 0 : num(b.depth, scope, `${bat}/depth`);
    need(width >= 0, `${bat}/width`, `must be >= 0, is ${width}`);
    need(width > 0 || depth !== 0, bat, 'needs a width or a depth other than 0');
    need(b.individual === undefined || typeof b.individual === 'boolean', `${bat}/individual`, 'must be true or false');
    need(b.clamp === undefined || typeof b.clamp === 'boolean', `${bat}/clamp`, 'must be true or false');
    need(b.clamp !== false || width > 0, `${bat}/clamp`, 'false needs a width > 0');
    return { faces, width, depth, individual: b.individual === true, ...(b.clamp === false && { split: true }), at: bat };
  });
}
// The triangles of shape m (its geometry g, or one with g's indices) by material, the faces no part takes first:
// [{ m: the record holding the material (m or a part), indices }], groups with no triangles left out (D-370).
export function materialGroups(m, g) {
  if (!m.parts) return [{ m, indices: g.indices }];
  const group = trianglesByGroup(m, geometry(m).faces), lists = [[], ...m.parts.map(() => [])];
  group.forEach((k, t) => lists[k].push(g.indices[3 * t], g.indices[3 * t + 1], g.indices[3 * t + 2]));
  return lists.map((ix, k) => ({ m: k ? m.parts[k - 1] : m, indices: Uint32Array.from(ix) })).filter((x) => x.indices.length);
}
// Each triangle's material group: 0 the shape's own, k part k − 1's; parts with equal materials share the first's.
function trianglesByGroup(m, faces) {
  if (!m.parts) return Array.from(faces, () => 0);
  const part = new Map();
  m.parts.forEach((p, k) => { for (const f of p.faces) part.set(f, k + 1); });
  const same = [m, ...m.parts].map((x) => JSON.stringify([x.material, x.placed, x.stub])), first = same.map((s) => same.indexOf(s)); // one group per material
  return Array.from(faces, (f) => first[part.get(f) ?? 0]);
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
    S(mid); // a count that changes skips the probes: the middle is still a key of its own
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
  const soups = new Map(); // a target's soup by its shapes and places: drops onto one target, and an align's second try, share it
  const soupKept = (recs) => {
    if (recs.some((r) => r.shown && (meshes[r.mesh]?.project || meshes[r.mesh]?.to !== undefined))) return soup(recs);
    const key = recs.map((r) => (r.shown && meshes[r.mesh] ? `${r.mesh}@${r.world.join()}` : '-')).join('|');
    if (!soups.has(key)) soups.set(key, soup(recs));
    return soups.get(key);
  };
  // the least distance along unit d at which own touches tgt, with the contact's normal facing back along d;
  // null when no ray meets, 'overlap' when an edge of either passes through a triangle of the other, or a vertex of
  // either lies inside the other (the first triangle its ray meets faces away from it: shapes wind outward). An open
  // shape has no inside: its back is a surface like its front (D-282).
  const contact = (own, tgt, d) => {
    if (!own.indices.length || !tgt.indices.length) return null;
    const A = prepOf(own), B = prepOf(tgt);
    for (const [{ positions: q, indices: ix }, g] of [[own, B], [tgt, A]]) {
      for (let k = 0; k < ix.length; k++) {
        const a = 3 * ix[k], b = 3 * ix[k % 3 === 2 ? k - 2 : k + 1], e = [q[b] - q[a], q[b + 1] - q[a + 1], q[b + 2] - q[a + 2]], l = JM.hypot(...e);
        const h = l > 1e-9 && mayHit(g.all, q[a], q[a + 1], q[a + 2], e, 1) && rayScan(g, [q[a], q[a + 1], q[a + 2]], e);
        if (h && h.t < l - 1e-9) return 'overlap';
      }
    }
    let best = null;
    for (const [pts, g, dir] of [[own.positions, B, d], [tgt.positions, A, scale(d, -1)]]) {
      for (let k = 0; k < pts.length; k += 3) {
        const o = [pts[k], pts[k + 1], pts[k + 2]];
        const h = mayHit(g.all, o[0], o[1], o[2], dir, Infinity) && rayScan(g, o, dir);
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
    const B = (tgt.edges ??= new Map()).get(d.join()) ?? tgt.edges.set(d.join(), edges(tgt)).get(d.join()), mine = edges(own);
    if (!B.length) return null;
    B.span ??= [Math.min(...B.map((E) => E.x0)), Math.min(...B.map((E) => E.y0)), Math.max(1e-9, B.reduce((a, E) => a + Math.max(E.x1 - E.x0, E.y1 - E.y0), 0) / B.length) * 2];
    const [gx0, gy0, cell] = B.span, grid = new Map(); // corner and cell of all the target's edges
    const cells = (x0, x1, y0, y1, f) => { for (let i = Math.floor((x0 - gx0) / cell); i <= Math.floor((x1 - gx0) / cell); i++) for (let j = Math.floor((y0 - gy0) / cell); j <= Math.floor((y1 - gy0) / cell); j++) f(`${i},${j}`); };
    // an edge across from none of own's (their extents apart by more than the 1e-9 below) cannot pair: left out of the grid,
    // whose cell and corner stay those of all the edges, so the pairs tried come in the same order
    const X0 = Math.min(...mine.map((A) => A.x0)), X1 = Math.max(...mine.map((A) => A.x1)), Y0 = Math.min(...mine.map((A) => A.y0)), Y1 = Math.max(...mine.map((A) => A.y1));
    B.forEach((E, k) => E.x1 < X0 - 1e-9 || X1 < E.x0 - 1e-9 || E.y1 < Y0 - 1e-9 || Y1 < E.y0 - 1e-9 || cells(E.x0 - 1e-9, E.x1 + 1e-9, E.y0 - 1e-9, E.y1 + 1e-9, (c) => { if (!grid.has(c)) grid.set(c, []); grid.get(c).push(k); }));
    let best = null;
    const tried = new Int32Array(B.length).fill(-1);
    for (const [ai, A] of mine.entries()) {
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
    const tgt = soupKept([...d.target]), own = () => soup([...under(d.rec)]);
    let c = contactKept(own(), tgt, dw, contact);
    if (isObj(c) && d.align) { // turn about its own origin, at its own place, then drop again
      // a normal goes to the parent's frame by the transpose of the parent's matrix (the inverse transpose of its inverse)
      const y = norm(lin(compose([0, 0, 0], n.rotation, [1, 1, 1]), [0, 1, 0])), to = norm([0, 1, 2].map((a) => P[4 * a] * c.n[0] + P[4 * a + 1] * c.n[1] + P[4 * a + 2] * c.n[2]));
      const w = 1 + dot(y, to), ax = w < 1e-9 ? norm(Math.abs(y[0]) < 0.9 ? cross(y, [1, 0, 0]) : cross(y, [0, 1, 0])) : cross(y, to);
      n.rotation = qmul(norm([...ax, w < 1e-9 ? 0 : w]), n.rotation); n.matrix = compose(n.translation, n.rotation, n.scale);
      moveTo(d.rec, mul(P, n.matrix));
      c = contactKept(own(), tgt, dw, contact);
    }
    if (isObj(c) && c.t < d.gap) c = 'near'; // D-527: closer than the gap already; it stays
    if (isObj(c)) {
      const step = lin(F, scale(dw, c.t - d.gap));
      n.translation = n.translation.map((v, a) => v + step[a]); n.matrix = compose(n.translation, n.rotation, n.scale);
      moveTo(d.rec, mul(P, n.matrix));
    } else misses.push({ node: d.rec.i, at: d.at, why: c ?? 'miss' });
    keep(d.rec.i, n);
  }
  return misses;
}

// A drop's contact is a function of the two soups and the direction alone: kept by their content across reads, so a
// reread (another bake parameter, a clip key, a track) casts no ray again. A hash, then every number compared, as hullKept.
const CONTACTS = new Map(); // hash -> [[Float64Array of the inputs, result]]
function contactKept(own, tgt, d, contact) {
  const parts = [own.positions, own.indices, own.open, tgt.positions, tgt.indices, tgt.open, d], f = new Float64Array(parts.reduce((a, x) => a + x.length + 1, 0));
  let o = 0;
  for (const x of parts) { f[o++] = x.length; for (const v of x) f[o++] = +v; }
  const w = new Uint32Array(f.buffer);
  let h1 = 2166136261, h2 = 0x9747b28c;
  for (let i = 0; i < w.length; i++) { h1 = Math.imul(h1 ^ w[i], 16777619); h2 = Math.imul(h2 ^ w[i], 0x5bd1e995) ^ (h2 >>> 15); }
  const key = `${h1 >>> 0}:${h2 >>> 0}:${f.length}`, list = CONTACTS.get(key) ?? [];
  for (const [q, c] of list) if (q.every((x, i) => Object.is(x, f[i]))) return c;
  if (CONTACTS.size > 4096) CONTACTS.clear(); // shortcut: dropped all at once, as HULLS; an LRU when a host holds more
  const c = contact(own, tgt, d);
  list.push([f, c]); CONTACTS.set(key, list);
  return c;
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
  if (d.extensions?.[EXT]?.params?.lod?.levels === true && Array.isArray(d.extensionsUsed)) d.extensionsUsed = d.extensionsUsed.filter((e) => e !== 'MSFT_lod'); // D-599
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
    if (d.extensions?.[EXT]?.params?.lod?.levels === true && isObj(n.extensions)) delete n.extensions.MSFT_lod; // D-599: the levels' cache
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
export function bake(doc, values = {}, { uri, set, files, quick = false, morphs: search = true, instancing = false, memo = new Map(), prebuilt = false, coarse = false } = {}) {
  seedsFrom(doc, files); // f93: before the cache goes, so a rebake builds only the shapes that changed
  const d = strip(hoist(doc));
  const ownExts = [...(Array.isArray(d.extensionsUsed) ? d.extensionsUsed : [])]; // what the bake adds comes after, sorted, so a rebake of the strip is the same
  const clean = quick ? d : structuredClone(d); // the recipe without its cache, for the clip keys' bakes below
  const r = d.extensions?.[EXT];
  if (typeof set === 'string') {
    need(isObj(r?.sets?.[set]), `/extensions/${EXT}/sets`, `has no set named "${set}"`);
    values = { ...r.sets[set], ...values };
  }
  const out = read(d, values, { files, rest: quick, memo, coarse }); // coarse: draft f96 // quick (draft f31): a clip key, no shapes and no bind pose; memo: D-347, shared by the keys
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
    const so = read(d, { ...r.baked_values, ...out.sets[name] }, { files, rest: true, memo }), mats = so.materials; // materials only: no projections, physics or skin pose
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
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength); // the view only: an array may share a bigger buffer (a subarray, a deserialized cache file)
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
  const targets = quick || !search ? new Map() : morphs(d, out, used, files, memo); // draft f44 (D-232)
  const skinTargets = new Map(); // draft f55 (D-322): skinned shape -> its expression targets in bind space
  if (!quick && search) {
    const ex = expressionTargets(d, out, used, files, memo); // the bake's memo: a rebake reads only what changed
    for (const [mi, ts] of ex.meshes) targets.set(mi, [...(targets.get(mi) ?? []), ...ts]); // after the parameters'
    for (const [x, ts] of ex.skinned) skinTargets.set(x, ts);
  }
  const matByMesh = {}; // recipe mesh -> its baked material: a clip key's quick bake is lined up with this one by it
  const withMap = []; // draft f72: [primitive, its material, the map's texture, path], their materials copied once the cache is in
  // One baked mesh of recipe mesh mi evaluated as m; a level's (D-599) carries no targets and is not the mesh's own.
  const writeMesh = (mi, m, level = false) => {
    const { positions, normals, uvs, indices: all } = shapeGeo(m);
    if (!positions.length) return; // glTF needs count >= 1: an empty shape (a hidden projection, D-197) leaves its node meshless
    if (!level) meshAt[mi] = base.meshes + Object.keys(meshAt).length;
    const short = positions.length / 3 <= 65535; // glTF reserves 65535 in 16-bit indices
    const min = [0, 1, 2].map((a) => Math.min(...positions.filter((_, i) => i % 3 === a)));
    const max = [0, 1, 2].map((a) => Math.max(...positions.filter((_, i) => i % 3 === a)));
    const pos = add('accessors', { bufferView: view(positions, 34962), componentType: 5126, count: positions.length / 3,
      type: 'VEC3', min, max });
    const nor = add('accessors', { bufferView: view(normals, 34962), componentType: 5126, count: normals.length / 3, type: 'VEC3' });
    const tex = add('accessors', { bufferView: view(uvs, 34962), componentType: 5126, count: uvs.length / 2, type: 'VEC2' });
    const groups = materialGroups(m, { indices: all }); // f62 (D-370): a primitive per material, the shape's own first
    const idxs = groups.map(({ indices: ix }) => add('accessors', { bufferView: view(short ? Uint16Array.from(ix) : ix, 34963), componentType: short ? 5123 : 5125, count: ix.length, type: 'SCALAR' }));
    const mat = matIndex(m), ts = level ? undefined : targets.get(mi);
    if (!level) matByMesh[mi] = mat;
    const morph = ts && ts.map(({ dp, dn }) => ({
      POSITION: add('accessors', { bufferView: view(dp, 34962), componentType: 5126, count: dp.length / 3, type: 'VEC3', ...rangeOf(dp) }),
      ...(dn && { NORMAL: add('accessors', { bufferView: view(dn, 34962), componentType: 5126, count: dn.length / 3, type: 'VEC3' }) }) }));
    const nm = shapeGeo(m).normalMap; // draft f72 (D-457): the map as a PNG in the buffer
    const nmTex = nm && add('textures', { source: add('images', { bufferView: view(pngOf(nm.size, nm.size, nm.rgb)), mimeType: 'image/png' }) });
    const tan = groups.some((x) => anisotropic(x.m)) && { TANGENT: add('accessors', { bufferView: view(tangents({ positions, normals, uvs, indices: all }), 34962), componentType: 5126, count: positions.length / 3, type: 'VEC4' }) };
    const g = shapeGeo(m), seed = prebuilt && Object.keys(g).every((k) => SEED_FIELDS.includes(k)) && { // f93 Q-3: the shape as built, for a reader to take back
      shape: shapeKey(m), faces: add('accessors', { bufferView: view(g.faces), componentType: 5125, count: g.faces.length, type: 'SCALAR' }),
      ...(g.polys && { polys: add('accessors', { bufferView: view(g.polys), componentType: 5125, count: g.polys.length, type: 'SCALAR' }) }) };
    const meshIndex = add('meshes', { primitives: groups.map((x, k) => {
      const pm = matIndex(x.m), maps = x.m === m ? variantsOf(mi) : x.m.stub === undefined ? mapping[x.m.material] : undefined; // shortcut: a part's stub material gets no variant mappings, upgrade when a model needs them
      const prim = { attributes: { POSITION: pos, NORMAL: nor, TEXCOORD_0: tex, ...tan }, indices: idxs[k], ...(pm !== undefined && { material: pm }),
        ...(maps && { extensions: { [KHR_VARIANTS]: { mappings: maps } } }), ...(morph && { targets: morph }) };
      if (nm) withMap.push([prim, pm, nmTex, `/extensions/${EXT}/meshes/${mi}/normal_map`]);
      return prim;
    }),
      ...(ts && { weights: ts.map(() => 0), extras: { targetNames: ts.map((t) => t.name) } }) });
    if (seed) d.meshes[meshIndex].extensions[EXT] = { baked: true, ...seed };
    return meshIndex;
  };
  for (const [mi, m] of out.meshes.entries()) {
    if (!used.has(mi)) continue;
    if (quick) { matByMesh[mi] = matIndex(m); m.parts?.forEach(matIndex); continue; } // no shapes, but a stub's finished material, for clips; parts' in the same order
    writeMesh(mi, m);
  }
  out.materials.forEach((m, i) => { if (m) slots(d.materials[i], m); }); // the material cache (D-57)
  const mapCopy = {}; // draft f72 (D-460): a copy of each material with the map, so other meshes keep theirs
  for (const [prim, pm, t, at] of withMap) prim.material = mapCopy[`${pm} ${t}`] ??= (() => {
    const src = pm === undefined ? {} : structuredClone(d.materials[pm]);
    need(src.normalTexture === undefined, at, `material ${pm} has a normalTexture already`);
    return add('materials', { ...src, ...(src.name !== undefined && { name: `${src.name} (normal map)` }), normalTexture: { index: t } });
  })();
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

  // D-599: with `"levels": true` on lod, each level coarser than the baked one as MSFT_lod: per node whose mesh a level
  // changes, a baked node per level (outside the scene, the node's transform) with that level's mesh, listed in order
  // in the node's MSFT_lod.ids. A level may change shapes only: anything a quick bake writes (nodes, counts, moves,
  // materials, lights) is an error at `levels`, as is a skinned shape, a copy's own shape or a mesh's material.
  if (!quick && r.params?.lod?.levels === true) {
    const at = `/extensions/${EXT}/params/lod/levels`, P = out.params.lod, L0 = P.value;
    need(!P.live, at, 'lod is live here: no level changes a mesh, so there is nothing to write');
    const frame = (k) => { const g = bake(clean, { ...r.baked_values, lod: k }, { set: null, files, quick: true, memo }).gltf; delete g.extensions[EXT].baked_values; return g; };
    const firstDiff = (a, b, path = '') => {
      if (JSON.stringify(a) === JSON.stringify(b)) return null;
      if (!isObj(a) || !isObj(b)) return path || '/';
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) { const q = firstDiff(a[k], b[k], `${path}/${k}`); if (q) return q; }
      return path;
    };
    const J = JSON.stringify, f0 = frame(L0), byLevel = []; // evaluated meshes are plain JSON (the geometry cache keys them so)
    for (let L = L0 + 1; L <= P.max; L++) {
      const q = firstDiff(f0, frame(L));
      need(!q, at, `level ${L} changes more than shapes (${q}); a level may only change meshes (D-599)`);
      const o = read(d, { ...values, lod: L }, { files, memo }), mats = (m) => JSON.stringify([m?.material, m?.placed, m?.parts?.map((x) => x.material)]);
      need(J(o.instances.filter((x) => typeof x.mesh !== 'number').map((x) => x.mesh)) === J(out.instances.filter((x) => typeof x.mesh !== 'number').map((x) => x.mesh)), at, `level ${L} changes a copy's own shape or a placed shape (D-599)`); // shortcut: recipe meshes only, upgrade when a model needs copies' levels
      need(out.skinned.every((x) => J(o.meshes[x.mesh]) === J(out.meshes[x.mesh])), at, `level ${L} changes a shape bound to a skin (D-599)`);
      const own = {};
      for (const mi of Object.keys(meshAt).map(Number)) {
        if (J(o.meshes[mi]) === J(out.meshes[mi])) continue;
        need(mats(o.meshes[mi]) === mats(out.meshes[mi]), at, `level ${L} changes the material of mesh ${mi} (D-599)`);
        own[meshAt[mi]] = writeMesh(mi, o.meshes[mi], true) ?? null; // null: an empty shape, the level draws nothing there
      }
      byLevel.push(own);
    }
    const changed = new Set(byLevel.flatMap((own) => Object.keys(own).map(Number)));
    const count = d.nodes.length;
    for (let i = 0; i < count; i++) {
      const n = d.nodes[i];
      if (n.skin !== undefined || !changed.has(n.mesh)) continue;
      const ids = byLevel.map((own, j) => { const mesh = Object.hasOwn(own, n.mesh) ? own[n.mesh] : n.mesh;
        return add('nodes', { ...(n.name !== undefined && { name: `${n.name} lod ${L0 + 1 + j}` }), ...(mesh !== null && { mesh }), ...['translation', 'rotation', 'scale', 'matrix'].reduce((o, k) => (n[k] === undefined ? o : { ...o, [k]: n[k] }), {}) }); });
      n.extensions = { ...n.extensions, MSFT_lod: { ids } };
    }
    if (changed.size && !d.extensionsUsed.includes('MSFT_lod')) d.extensionsUsed.push('MSFT_lod');
  }

  // Draft f31 (D-153, D-155): each clip as a glTF animation. The document is baked quickly at every key; a node
  // whose translation, rotation or scale changes gets a LINEAR channel, and a material colour or factor, a light's
  // colour or intensity, or a node's visibility that changes gets a KHR_animation_pointer channel.
  // each key bakes the clean recipe: stripping the whole cached document again per key took most of a big bake
  const keyMemo = new Map(); // D-347: every key bake below reads the same recipe, so it keeps the meshes
  const states = new Map(); // by values: a track's ends are the pairwise check's single states
  const stateAt = (k, cat) => {
    const sk = JSON.stringify(k);
    if (!states.has(sk)) states.set(sk, stateOf(k, cat));
    return states.get(sk);
  };
  const stateOf = (k, cat) => {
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
  // D-598: a morph parameter's track sets its targets' weights over 0..1 (min..max): `true`, value − baked value on its
  // one target; `"morph": n`, each segment's weight at the keys (D-593), so seeking it gives the shape at every key.
  const weightsTrack = (c) => {
    const keys = c.keys, w = c.weights ?? ((v) => [v - c.v0]), names = c.weights ? keys.slice(1).map((_, j) => `${c.name} ${j}`) : [c.name];
    const input = add('accessors', { bufferView: view(new Float32Array(keys.map((v) => (v - c.lo) / (c.hi - c.lo)))), componentType: 5126, count: keys.length, type: 'SCALAR', min: [0], max: [1] });
    const samplers = [], channels = [];
    for (const bm of new Set(Object.values(meshAt))) {
      const all = d.meshes[bm].extras?.targetNames ?? [], at = names.map((nm) => all.indexOf(nm));
      if (at.every((i) => i < 0)) continue;
      const data = new Float32Array(keys.length * all.length);
      keys.forEach((v, q) => w(v).forEach((x, j) => { if (at[j] >= 0) data[q * all.length + at[j]] = x; }));
      samplers.push({ input, output: add('accessors', { bufferView: view(data), componentType: 5126, count: data.length, type: 'SCALAR' }), interpolation: 'LINEAR' });
      d.nodes.forEach((n, i) => { if (n.mesh === bm && n.skin === undefined) channels.push({ sampler: samplers.length - 1, target: { node: i, path: 'weights' } }); });
    }
    if (channels.length) add('animations', { name: `param ${c.name}`, samplers, channels, extras: { param: c.name, min: c.lo, max: c.hi } });
  };
  // D-356, D-591: a track per live parameter, time 0..1 over min..max, so a host without a reader sets the
  // parameter by seeking it; tracks of parameters clips drive are additive over the baked values, which the bake
  // checks pair by pair (D-596: only those, the pairs clips mix; n² quick bakes over every live parameter).
  if (!quick) {
    const driven = new Set(out.clips.flatMap((c) => Object.keys(c.keys[0] ?? {})));
    const tracked = Object.entries(out.params).filter(([, P]) => P.live !== false && P.track !== false && P.type !== 'color' && P.type !== 'choice' && (P.type === 'bool' || P.max > P.min));
    const ends = (P) => (P.type === 'bool' ? [false, true] : [P.min, P.max]);
    const mixed = tracked.filter(([k]) => driven.has(k));
    const base0 = mixed.length > 1 ? stateAt({}, `/extensions/${EXT}/params`) : null;
    mixed.forEach(([a, A], i) => mixed.slice(i + 1).forEach(([b, B]) => {
      for (const x of ends(A)) for (const y of ends(B)) {
        const at = `/extensions/${EXT}/params/${a}`, sa = stateAt({ [a]: x }, at), sb = stateAt({ [b]: y }, at), sab = stateAt({ [a]: x, [b]: y }, at);
        for (const [key, v0] of base0) {
          const why = notAdditive(key, v0, sa.get(key), sb.get(key), sab.get(key));
          need(!why, at, `its track and ${b}'s do not add up at ${a} = ${x}, ${b} = ${y}: ${key} ${why}; set "track": false on one of them (D-356)`);
        }
      }
    }));
    const morphed = new Map((targets.params ?? []).filter((c) => r.params[c.name].track !== false).map((c) => [c.name, c]));
    const liveTrack = new Map(tracked);
    for (const k of Object.keys(out.params)) {
      if (morphed.has(k)) { weightsTrack(morphed.get(k)); continue; }
      const P = liveTrack.get(k);
      if (!P) continue;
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
// triangles and uvs, move every baked unskinned mesh's positions along one straight line through the three (D-592: the normals by their move min to max),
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
function expressionTargets(d, out, used, files, memo = new Map()) { // D-347: meshes no expression changes are built once
  const res = new Map(), skinned = new Map(), values = Object.fromEntries(Object.entries(out.params).map(([k, p]) => [k, p.value]));
  const s0 = plain([out.skinned.map((y) => y.mesh), out.skins.map((js) => js.map((j) => j.world)), out.placement]);
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const bound = new Map(); // the baked skinned shapes at the bind pose: the same for every expression
  const atDefaults = Object.values(out.params).every((p) => plain(p.value) === plain(p.default));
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
      // the same triangles under the same matrix: every difference would be ±0, so it moves nothing (bindGeo skipped)
      const gx = x.restGeo ?? geometry(out.meshes[x.mesh]), gy = y.restGeo ?? geometry(o.meshes[y.mesh]);
      const mx = x.restGeo ? IDENTITY : x.rest ?? x.matrix, my = y.restGeo ? IDENTITY : y.rest ?? y.matrix;
      if (same(mx, my) && (gx === gy || (same(gx.indices, gy.indices) && same(gx.positions, gy.positions) && same(gx.normals, gy.normals)))) return;
      if (!bound.has(x)) bound.set(x, bindGeo(x, (mi) => geometry(out.meshes[mi])));
      const a = bound.get(x), b = bindGeo(y, (mi) => geometry(o.meshes[mi]));
      if (!same(a.g.indices, b.g.indices) || a.positions.length !== b.positions.length) no(`it changes the triangles of the shape of node ${x.node}`);
      const dp = b.positions.map((v, i) => v - a.positions[i]), dn = b.normals.map((v, i) => v - a.normals[i]);
      if (!dp.some((v) => Math.abs(v) > 1e-7) && !dn.some((v) => Math.abs(v) > 1e-7)) return;
      moved = true;
      if (!skinned.has(x)) skinned.set(x, []);
      skinned.get(x).push({ name, dp, dn: dn.some((v) => v !== 0) ? dn : null });
    });
    // at other values a look may hide what it moves (passenger's plan hides the face): then it writes no target
    if (!moved && atDefaults) no('it moves no baked mesh');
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
function morphs(d, out, used, files, memo = new Map()) {
  const r = d.extensions[EXT], base = out.params, res = new Map();
  const values = Object.fromEntries(Object.entries(base).map(([k, p]) => [k, p.value]));
  const s0 = sign(out), same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const tolOf = (A, C) => { let size = 0; for (let i = 0; i < A.length; i++) size = Math.max(size, Math.abs(A[i]), Math.abs(C[i])); return 1e-6 * size + 1e-7; };
  const cands = [];
  for (const [k, p] of Object.entries(base)) {
    const rp = r.params[k], mat = `/extensions/${EXT}/params/${k}/morph`, no = (why) => need(false, mat, why);
    if (rp.morph === undefined) continue;
    if (p.live) no('the parameter is live: a host sets it with a JIG reader, no morph target needed');
    const v0 = p.value, lo = rp.min, hi = rp.max;
    if (!(hi > lo)) no('needs max > min');
    if (rp.morph !== true) { cands.push(piecewise(k, rp.morph, v0, lo, hi, no)); continue; } // D-593
    const vs = [lo, v0 === lo || v0 === hi ? (lo + hi) / 2 : v0, hi];
    let outs;
    try { outs = vs.map((v) => (v === v0 ? out : read(d, { ...values, [k]: v }, { files, memo }))); } catch (e) { no(`the document does not read at every value: ${e.message}`); }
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
      // D-592: positions on the line; the normals' move is min to max per unit, on the line or not (renderers normalise)
      const dp = line(a.positions, b.positions, c.positions);
      if (dp === undefined) { ok = false; break; }
      const nt = tolOf(a.normals, c.normals), dn = a.normals.some((v, i) => Math.abs(c.normals[i] - v) > nt) ? a.normals.map((v, i) => (c.normals[i] - v) / (vs[2] - vs[0])) : null;
      if (dp || dn) moves.set(mi, { dp: dp ?? new Float32Array(a.positions.length), dn });
    }
    if (!ok) no('it does not move the meshes along a straight line (or changes their triangles or uvs)');
    if (!moves.size) no('it moves no baked mesh');
    cands.push({ name: k, moves, v0, lo, hi, step: (hi - lo) / 2, keys: [lo, hi], at: (m, v) => m.dp.map((x) => (v - v0) * x) });
  }
  // They add up: all moved at once (each by half its range, clamped as a read clamps) against the sum of their moves, on every mesh.
  const to = (c) => { // a piecewise one at its key nearest there (exact only at keys, D-593)
    const v = Math.min(c.hi, Math.max(c.lo, c.v0 + c.step));
    return c.weights ? c.keys.filter((x) => x !== c.v0).reduce((a, x) => (Math.abs(x - v) < Math.abs(a - v) ? x : a)) : v;
  };
  const sums = (list) => {
    let o;
    try { o = read(d, { ...values, ...Object.fromEntries(list.map((c) => [c.name, to(c)])) }, { files, memo }); } catch { return false; }
    return [...new Set(list.flatMap((c) => [...c.moves.keys()]))].every((mi) => {
      const a = geometry(out.meshes[mi]), b = o.meshes[mi] && geometry(o.meshes[mi]);
      if (!b || !same(b.indices, a.indices)) return false;
      const tol = tolOf(a.positions, b.positions);
      for (let i = 0; i < a.positions.length; i++) {
        let want = a.positions[i];
        for (const c of list) { const m = c.moves.get(mi); if (m) want += (m.sum ??= c.at(m, to(c)))[i]; }
        if (Math.abs(want - b.positions[i]) > tol) return false;
      }
      return true;
    });
  };
  need(cands.length < 2 || sums(cands), `/extensions/${EXT}/params/${cands[0]?.name}/morph`, `the morph parameters ${cands.map((c) => c.name).join(', ')} do not add up: moved at once they give other shapes than the sum of their moves`);
  for (const c of cands) for (const [mi, m] of c.moves) { if (!res.has(mi)) res.set(mi, []); res.get(mi).push(...(m.segs ? m.segs.map((g, j) => ({ name: `${c.name} ${j}`, ...g })) : [{ name: c.name, dp: m.dp, dn: m.dn }])); }
  res.params = cands; // for the tracks (D-598)
  return res;

  // D-593: `"morph": n`, n targets between n + 1 evenly spaced keys over min..max, and the baked value a key too (the
  // baked mesh is the shape there, not one between keys). Target j is the move from key j to key j + 1; at value v its
  // weight is clamp((v − key j) / (key j+1 − key j), 0, 1) minus the same at the baked value: exact at every key.
  function piecewise(k, n, v0, lo, hi, no) {
    const even = Array.from({ length: n + 1 }, (_, j) => (j === n ? hi : lo + ((hi - lo) * j) / n)).map((v) => (Math.abs(v - v0) <= 1e-9 * (hi - lo) ? v0 : v)); // 0.1 + 0.4 / 2 is the baked 0.3
    const keys = [...new Set([...even, v0])].sort((a, b) => a - b);
    let outs;
    try { outs = keys.map((v) => (v === v0 ? out : read(d, { ...values, [k]: v }, { files, memo }))); } catch (e) { no(`the document does not read at every key: ${e.message}`); }
    if (outs.some((o) => o.meshes.length !== out.meshes.length || sign(o) !== s0)) no('it changes the list of meshes, a skinned shape, a joint, physics or placement');
    const moves = new Map();
    for (const mi of used) {
      const key = plain(out.meshes[mi]);
      if (outs.every((o) => plain(o.meshes[mi]) === key)) continue;
      const g = geometry(out.meshes[mi]), gs = outs.map((o) => geometry(o.meshes[mi]));
      if (!gs.every((x) => same(x.indices, g.indices) && x.positions.length === g.positions.length)) no(`it changes the triangles of mesh ${mi} between keys`);
      const segs = keys.slice(1).map((_, j) => {
        const A = gs[j], B = gs[j + 1], nt = tolOf(A.normals, B.normals);
        return { dp: B.positions.map((x, i) => x - A.positions[i]), dn: A.normals.some((x, i) => Math.abs(B.normals[i] - x) > nt) ? B.normals.map((x, i) => x - A.normals[i]) : null };
      });
      const pt = tolOf(g.positions, gs.at(-1).positions);
      if (segs.some((s) => s.dp.some((x) => Math.abs(x) > pt) || s.dn)) moves.set(mi, { segs });
    }
    if (!moves.size) no('it moves no baked mesh');
    const c = (j, v) => Math.min(1, Math.max(0, (v - keys[j]) / (keys[j + 1] - keys[j])));
    const weights = (v) => keys.slice(1).map((_, j) => c(j, v) - c(j, v0));
    return { name: k, moves, v0, lo, hi, step: (hi - lo) / 2, keys, weights,
      at: (m, v) => { const w = weights(v), o = new Float32Array(m.segs[0].dp.length); m.segs.forEach((s, j) => { if (w[j]) for (let i = 0; i < o.length; i++) o[i] += w[j] * s.dp[i]; }); return o; } };
  }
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
// reads and within one (f93 Q-1): read makes fresh objects each time, so every shape, an operand inside a combine too,
// finds its triangles by its JSON (D-347: a change rebuilds only the shapes it reaches). The newest 256 MB are kept.
// A store (f93 Q-2: geometryStore, a disk cache of a tool) is asked before building and given what was built.
// Draft f93 Q-3..Q-6: a shape's key, the same in every reader that mirrors this one (the C# port): FNV-1a 64 over a
// canonical encoding of [GEOMETRY_VERSION, the evaluated shape]: null 0; false 1; true 2; a number 3 and its 8 bytes
// (IEEE 754, little-endian); a string 4, its UTF-8 length (uint32 LE) and bytes; an array 5, its length and items; an
// object 6, its count and each key (as a string) and value, keys sorted by UTF-16 code units, undefined values left
// out. 16 hex digits. GEOMETRY_VERSION goes up whenever a shape builds to other bytes (test/geometry_version).
export const GEOMETRY_VERSION = 2;
export function shapeKey(m) {
  let a = 0x2325, b = 0x8422, c = 0x9ce4, d = 0xcbf2; // 0xcbf29ce484222325 in 16-bit limbs, low first
  const byte = (x) => { // h ^= x; h *= 0x100000001b3 (mod 2⁶⁴): h · 0x1b3 + h · 2⁴⁰
    a ^= x;
    const t0 = a * 435; let t1 = b * 435, t2 = c * 435 + a * 256, t3 = d * 435 + b * 256;
    a = t0 % 65536; t1 += (t0 - a) / 65536; b = t1 % 65536; t2 += (t1 - b) / 65536; c = t2 % 65536; t3 += (t2 - c) / 65536; d = t3 % 65536;
  };
  const u32 = (n) => { for (let k = 0; k < 4; k++) byte(Math.floor(n / 2 ** (8 * k)) % 256); };
  const f64 = new DataView(new ArrayBuffer(8)), utf8 = new TextEncoder();
  const put = (v) => {
    if (v === null) return byte(0);
    if (v === false || v === true) return byte(v ? 2 : 1);
    if (typeof v === 'number') { byte(3); f64.setFloat64(0, v, true); for (let k = 0; k < 8; k++) byte(f64.getUint8(k)); return; }
    if (typeof v === 'string') { const u = utf8.encode(v); byte(4); u32(u.length); for (const x of u) byte(x); return; }
    if (Array.isArray(v)) { byte(5); u32(v.length); v.forEach(put); return; }
    const ks = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    byte(6); u32(ks.length);
    for (const k of ks) { put(k); put(v[k]); }
  };
  put([GEOMETRY_VERSION, m]);
  return [d, c, b, a].map((x) => x.toString(16).padStart(4, '0')).join('');
}
// Shapes a prebuilt bake carries (§7, f93): by key, as its accessors hold them; a shape with that key is taken from
// them, not built. Only these fields: a shape with others (a normal map) is never prebuilt.
const SEEDS = new Map(), SEED_FIELDS = ['positions', 'normals', 'uvs', 'indices', 'faces', 'polys'];
// The typed array an accessor holds (tightly packed, as a bake writes it), or null if it cannot be read.
function accessorArray(doc, i, files) {
  const acc = doc.accessors?.[i], bv = doc.bufferViews?.[acc?.bufferView], buf = doc.buffers?.[bv?.buffer];
  const T = { 5126: Float32Array, 5125: Uint32Array, 5123: Uint16Array }[acc?.componentType], n = { SCALAR: 1, VEC2: 2, VEC3: 3 }[acc?.type];
  if (!T || !n || !Number.isInteger(acc.count) || typeof buf?.uri !== 'string') return null;
  let bytes;
  const data = /^data:[^,]*;base64,(.*)$/s.exec(buf.uri);
  if (data) { const all = atob(data[1]); bytes = Uint8Array.from(all, (ch) => ch.charCodeAt(0)); } else bytes = files[buf.uri];
  if (!(bytes instanceof Uint8Array)) return null;
  const o = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0), len = acc.count * n * T.BYTES_PER_ELEMENT;
  if (o + len > bytes.length || (bv.byteStride !== undefined && bv.byteStride !== n * T.BYTES_PER_ELEMENT)) return null;
  return new T(bytes.slice(o, o + len).buffer);
}
// A document's prebuilt shapes into SEEDS (a cache: anything that does not read is skipped). files[uri]: a buffer's bytes.
function seedsFrom(doc, files = {}) {
  for (const mesh of Array.isArray(doc?.meshes) ? doc.meshes : []) {
    const e = mesh?.extensions?.[EXT];
    if (typeof e?.shape !== 'string' || SEEDS.has(e.shape) || !Array.isArray(mesh.primitives) || !mesh.primitives.length) continue;
    const a = mesh.primitives[0].attributes ?? {}, get = (i) => (Number.isInteger(i) ? accessorArray(doc, i, files) : null);
    const s = { positions: get(a.POSITION), normals: get(a.NORMAL), uvs: get(a.TEXCOORD_0), prims: mesh.primitives.map((p) => get(p.indices)), faces: get(e.faces), polys: e.polys === undefined ? undefined : get(e.polys) };
    const tris = s.prims.reduce((k, x) => k + (x?.length ?? NaN), 0) / 3;
    if (!s.positions || !s.normals || !s.uvs || !s.faces || s.polys === null || s.faces.length !== tris || (s.polys && s.polys.length !== tris) || s.normals.length !== s.positions.length || s.uvs.length * 3 !== s.positions.length * 2) continue;
    SEEDS.set(e.shape, s);
    if (SEEDS.size > 4096) SEEDS.delete(SEEDS.keys().next().value);
  }
}
// A shape from its seed: the primitives' triangles back in build order (materialGroups splits them by material, each in order).
function fromSeed(m, s) {
  const group = trianglesByGroup(m, s.faces), used = [...new Set(group)].sort((x, y) => x - y), next = used.map(() => 0);
  if (used.length !== s.prims.length) return null;
  const indices = new Uint32Array(s.faces.length * 3);
  group.forEach((gi, t) => { const k = used.indexOf(gi), p = s.prims[k], j = next[k]; next[k] += 3; indices[3 * t] = p[j]; indices[3 * t + 1] = p[j + 1]; indices[3 * t + 2] = p[j + 2]; });
  return { positions: s.positions, normals: s.normals, uvs: s.uvs, indices, faces: s.faces, ...(s.polys && { polys: s.polys }) };
}
const GEOMETRY = new WeakMap(), BY_KEY = new Map(), KEPT_BYTES = 256 * 2 ** 20;
let byKeyBytes = 0, STORE = null;
const bytesOf = (g) => Object.values(g).reduce((a, v) => a + (ArrayBuffer.isView(v) ? v.byteLength : 0), 0);
export function geometryStore(store) { STORE = store; } // { get(key) → shape or undefined, set(key, shape) }, or null
export function forgetShapes() { BY_KEY.clear(); byKeyBytes = 0; SEEDS.clear(); CONVEX_OF.clear(); HULLS.clear(); CONTACTS.clear(); PROJECTIONS.clear(); } // every shape kept in memory (a host short of it; tests)
export function geometry(m) {
  let g = GEOMETRY.get(m);
  if (g) return g;
  const key = JSON.stringify(m);
  g = BY_KEY.get(key);
  if (g) BY_KEY.delete(key); // re-set below, as the newest (a Map keeps insertion order)
  else {
    if (SEEDS.size) { const s = SEEDS.get(shapeKey(m)); if (s) g = fromSeed(m, s); } // f93: from a prebuilt bake
    g ??= STORE?.get(key);
    if (!g) { g = m.clip ? cutGeometry(m) : buildGeometry(m); STORE?.set(key, g); } // D-216
    byKeyBytes += bytesOf(g);
  }
  BY_KEY.set(key, g);
  for (const [k, old] of BY_KEY) { if (byKeyBytes <= KEPT_BYTES || k === key) break; BY_KEY.delete(k); byKeyBytes -= bytesOf(old); } // the least recently used go first
  GEOMETRY.set(m, g);
  return g;
}
// A shape built only to check that it can be (D-66): kept by its content, so the next read finds it built.
const checkGeometry = geometry;
function buildGeometry(m) {
  const fit = (m.uv ?? 'fit') === 'fit';
  let g;
  if (m.type === 'loft' || m.type === 'lathe') {
    const { tu, length, ...h } = (m.type === 'loft' ? loftGeometry : latheGeometry)(m, fit);
    g = shell(m.dents ? dent(h, m.dents, tu, length) : h, m.thickness, faceNamesOf({ ...m, clip: undefined, edgeBevel: undefined, faceInset: undefined }).length - 2); // f62: inside, rim
  } else if (m.type === 'extrude') g = extrudeGeometry(m, fit);
  else if (m.type === 'superellipsoid') g = superellipsoidGeometry(m, fit);
  else if (m.type === 'text') g = textGeometry(m, fit);
  else if (m.type === 'polyhedron') g = polyhedronGeometry(m, fit);
  else if (m.type === 'surface') g = surfaceGeometry(m, fit);
  else if (m.type === 'combine') g = combineGeometry(m);
  else { const b = m.radius ? roundedBoxGeometry(m.size, m.radius, fit) : boxGeometry(m.size, fit); g = { ...b, indices: Uint32Array.from(b.indices) }; }
  if (m.faceInset) g = insetGeometry(g, m.faceInset, faceNamesOf({ ...m, clip: undefined, edgeBevel: undefined, faceInset: undefined }).length); // f66, before the bevel (D-404)
  if (m.edgeBevel) g = bevelGeometry(g, m.edgeBevel, faceNamesOf({ ...m, clip: undefined, edgeBevel: undefined }).length); // f65; m.bevel is an extrude's own
  if (m.subdiv?.levels) g = subdivideGeometry(g, m.subdiv); // f67, after the bevel (D-413)
  if (m.deforms) g = deformGeometry(g, m.deforms); // f68, after the subdivision (D-426)
  const high = g;
  if (m.ratio < 1) g = reduceGeometry(g, m.ratio); // f70 (D-440)
  if (m.uv === 'unwrap') g = unwrapGeometry(g); // f71, last (D-452)
  if (m.mapSize && m.ratio < 1) g = { ...g, normalMap: { size: m.mapSize, rgb: normalBake(high, g, m.mapSize) } }; // f72 (D-455)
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
    : m.type === 'lathe' ? [...Array(m.kind === 'sphere' || m.kind === 'capsule' ? 1 : m.profile.length - 1).fill('side'), 'start', 'end', ...(m.angle ? ['from', 'to'] : [])]
    : m.type === 'extrude' ? (m.pieces || m.project ? ['front', 'back', 'wall'] : ['front', 'back', ...Array(edgeCount(m.outline)).fill('wall'), ...m.holes.flatMap((h) => Array(edgeCount(h)).fill('hole'))])
    : m.type === 'text' ? ['front', 'back', 'wall']
    : m.type === 'polyhedron' ? m.faces.map(() => 'face')
    : m.type === 'surface' ? ['top', 'bottom', 'side']
    : m.type === 'combine' ? (m.op === 'hull' || m.op === 'minkowski' || m.op === 'skin' ? [m.op] : m.of.flatMap((o) => faceNamesOf(o.shape))) : ['side']; // f63 (D-380): each operand's, in order
  const all = m.thickness ? [...names, 'inside', 'rim'] : names;
  const inset = m.faceInset ? [...all, 'inset'] : all; // f66 (D-403)
  return m.edgeBevel ? [...inset, 'bevel'] : inset; // f65 (D-395)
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
const UV = ['fit', 'meters', 'unwrap']; // f71: an atlas (D-447)

// Draft f77 (D-482..D-486): points and faces written out; a face's points counter-clockwise seen from outside.
function polyhedron(p, scope, at) {
  need(isObj(p), at, 'must be { "points": [[x, y, z], …], "faces": [[i, j, k, …], …] }');
  only(p, ['points', 'faces'], at);
  const points = expanded(p.points, scope, `${at}/points`).map(({ p: q, scope: s, at: pat }) => vec(q, 3, s, pat));
  need(points.length >= 4, `${at}/points`, 'needs at least 4 points');
  const faces = expanded(p.faces, scope, `${at}/faces`).map(({ p: f, scope: s, at: fat }) => {
    need(Array.isArray(f) && f.length >= 3, fat, 'must be a list of 3 or more point indices');
    const ix = f.map((x, k) => { const i = num(x, s, `${fat}/${k}`); need(Number.isInteger(i) && i >= 0 && i < points.length, `${fat}/${k}`, `must be a point index 0..${points.length - 1}, is ${i}`); return i; });
    need(new Set(ix).size === ix.length, fat, 'names a point twice');
    const n = newell(ix.map((i) => points[i]));
    need(Math.sqrt(dot(n, n)) > 1e-12, fat, 'has no area');
    const u = norm(n), d = dot(u, points[ix[0]]);
    ix.forEach((i, k) => need(Math.abs(dot(u, points[i]) - d) <= 1e-6, `${fat}/${k}`, `is ${Math.abs(dot(u, points[i]) - d)} m off the face's plane (faces must be flat)`));
    return ix;
  });
  need(faces.length >= 1, `${at}/faces`, 'needs at least 1 face');
  const uses = new Map(); let vol = 0; // closed and inside out: the faces were listed clockwise (OpenSCAD's way)
  for (const f of faces) f.forEach((i, k) => { const j = f[(k + 1) % f.length], key = i < j ? `${i}/${j}` : `${j}/${i}`; uses.set(key, (uses.get(key) ?? 0) + 1); if (k > 0 && k + 1 < f.length) vol += dot(points[f[0]], cross(points[i], points[f[k + 1]])); });
  need(![...uses.values()].every((c) => c === 2) || vol > 0, `${at}/faces`, 'turn inward: list each face counter-clockwise seen from outside (OpenSCAD lists them clockwise)');
  return { type: 'polyhedron', points, faces };
}
// Draft f81 (D-508..D-514): a height field as a closed solid (OpenSCAD's surface): `size` [w, d] centred on the
// origin in x and z, `height` an expression in u, v (0..1 along +x and +z) over `cells` [nx, nz] (default 32 × 32),
// or `heights` rows of numbers (row j at v = j / (rows − 1), along +x); the top at y = height, the bottom at y = 0.
function surface(v, scope, at) {
  need(isObj(v), at, 'must be { "size": [w, d], "height": expression, "cells" } or { "size", "heights": [[…], …] }');
  only(v, ['size', 'height', 'heights', 'cells'], at);
  const size = vec(v.size, 2, scope, `${at}/size`);
  size.forEach((x, a) => need(x > 0, `${at}/size/${a}`, `must be > 0, is ${x}`));
  need((v.height === undefined) !== (v.heights === undefined), at, 'needs one of "height" (an expression in u, v) or "heights" (rows of numbers)');
  let H;
  if (v.heights !== undefined) {
    need(v.cells === undefined, `${at}/cells`, 'comes from "heights"');
    const rows = list(v.heights, `${at}/heights`);
    need(rows.length >= 2 && rows.length <= 513, `${at}/heights`, 'must be 2 to 513 rows');
    H = rows.map((r, j) => { const row = list(r, `${at}/heights/${j}`); need(row.length === list(rows[0], `${at}/heights/0`).length && row.length >= 2 && row.length <= 513, `${at}/heights/${j}`, `must be as long as row 0 (2 to 513 numbers)`); return row.map((x, i) => num(x, scope, `${at}/heights/${j}/${i}`)); });
  } else {
    const cells = v.cells === undefined ? [32, 32] : vec(v.cells, 2, scope, `${at}/cells`).map((c) => Math.min(512, Math.max(1, Math.round(c))));
    for (const n of ['u', 'v']) need(!Object.hasOwn(scope, n) && !scope[USER]?.[n], `${at}/height`, `"${n}" is already a name here: the height reads u and v`);
    H = Array.from({ length: cells[1] + 1 }, (_, j) => Array.from({ length: cells[0] + 1 }, (_, i) => num(v.height, { ...scope, u: i / cells[0], v: j / cells[1] }, `${at}/height`)));
  }
  H.forEach((r, j) => r.forEach((h, i) => need(h > 0, `${at}/${v.heights !== undefined ? `heights/${j}/${i}` : 'height'}`, `must be > 0 (the base is at 0), is ${h}${v.heights === undefined ? ` at u ${i / (r.length - 1)}, v ${j / (H.length - 1)}` : ''}`)));
  return { type: 'surface', size, H };
}
function surfaceGeometry(m, fit) {
  const { size: [w, d], H } = m, nz = H.length - 1, nx = H[0].length - 1, X = (i) => -w / 2 + (w * i) / nx, Z = (j) => -d / 2 + (d * j) / nz;
  const positions = [], normals = [], uvs = [], indices = [], faces = [], polys = [];
  const quad = (a, b, c, e, f, p) => { polys.push(p ?? faces.length, p ?? faces.length); indices.push(a, b, c, a, c, e); faces.push(f, f); };
  // top: smooth normals from central differences (one-sided at the rim)
  const top = positions.length / 3;
  for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) {
    const i0 = Math.max(0, i - 1), i1 = Math.min(nx, i + 1), j0 = Math.max(0, j - 1), j1 = Math.min(nz, j + 1);
    const dx = (H[j][i1] - H[j][i0]) / (X(i1) - X(i0)), dz = (H[j1][i] - H[j0][i]) / (Z(j1) - Z(j0));
    positions.push(X(i), H[j][i], Z(j)); normals.push(...norm([0 - dx, 1, 0 - dz])); // 0 - x: no -0 on a flat top
    uvs.push(fit ? i / nx : X(i), fit ? j / nz : Z(j)); // f93: this line had slipped into the comment above, so the top had no uvs
  }
  const T = (i, j) => top + j * (nx + 1) + i;
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) quad(T(i, j), T(i, j + 1), T(i + 1, j + 1), T(i + 1, j), 0); // counter-clockwise from above
  // bottom: the same grid at y = 0, facing down
  const bot = positions.length / 3;
  for (let j = 0; j <= nz; j++) for (let i = 0; i <= nx; i++) { positions.push(X(i), 0, Z(j)); normals.push(0, -1, 0); uvs.push(fit ? i / nx : X(i), fit ? 1 - j / nz : -Z(j)); }
  const B = (i, j) => bot + j * (nx + 1) + i, p0 = faces.length;
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) quad(B(i, j), B(i + 1, j), B(i + 1, j + 1), B(i, j + 1), 1, p0);
  // sides: four walls, each one polygon, its points along the rim
  for (const [n, pts] of [[[0, 0, -1], Array.from({ length: nx + 1 }, (_, i) => [nx - i, 0])], [[1, 0, 0], Array.from({ length: nz + 1 }, (_, j) => [nx, nz - j])],
    [[0, 0, 1], Array.from({ length: nx + 1 }, (_, i) => [i, nz])], [[-1, 0, 0], Array.from({ length: nz + 1 }, (_, j) => [0, j])]]) {
    const first = positions.length / 3, k = pts.length, wp = faces.length, along = (q) => (q * (n[0] ? d : w)) / (k - 1);
    for (const [i, j] of pts) { positions.push(X(i), 0, Z(j)); normals.push(...n); }
    for (const [i, j] of pts) { positions.push(X(i), H[j][i], Z(j)); normals.push(...n); }
    const top2 = Math.max(...pts.map(([i, j]) => H[j][i]));
    for (let q = 0; q < k; q++) uvs.push(fit ? q / (k - 1) : along(q), fit ? 1 : 0);
    pts.forEach(([i, j], q) => uvs.push(fit ? q / (k - 1) : along(q), fit ? 1 - H[j][i] / top2 : -H[j][i]));
    for (let q = 0; q + 1 < k; q++) quad(first + q, first + q + 1, first + k + q + 1, first + k + q, 2, wp);
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys) };
}
const newell = (P) => P.reduce((n, p, k) => { const q = P[(k + 1) % P.length]; return [n[0] + (p[1] - q[1]) * (p[2] + q[2]), n[1] + (p[2] - q[2]) * (p[0] + q[0]), n[2] + (p[0] - q[0]) * (p[1] + q[1])]; }, [0, 0, 0]);
function polyhedronGeometry(m, fit) {
  const positions = [], normals = [], uvs = [], indices = [], faces = [], polys = [];
  m.faces.forEach((ix, f) => {
    const P = ix.map((i) => m.points[i]), n = norm(newell(P)), up = Math.abs(n[1]) > 0.999999 ? [0, 0, -1] : [0, 1, 0];
    const e1 = norm(cross(up, n)), e2 = cross(n, e1), flat = P.map((p) => [dot(p, e1), dot(p, e2)]), first = positions.length / 3, p0 = faces.length;
    P.forEach((p) => { positions.push(...p); normals.push(...n); });
    uvs.push(...planarUv(flat, fit).flat());
    const tris = triangulate([flat]);
    for (let t = 0; t < tris.length; t += 3) { indices.push(first + tris[t], first + tris[t + 1], first + tris[t + 2]); faces.push(f); polys.push(p0); }
  });
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys) };
}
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
  const positions = [], normals = [], uvs = [], indices = [], faces = [], polys = [];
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
    polys.push(faces.length, faces.length); // f67: one quad
    indices.push(first, first + 1, first + 2, first, first + 2, first + 3); faces.push(2 * a + (s < 0), 2 * a + (s < 0)); // BOX_FACES
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint16Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys) };
}

// Rounded box (D-98): each face a 6 x 6 grid whose outer two rows on each side are half the rounding (0°, 22.5°,
// 45° from the face), so faces meet at 45° with equal positions and normals. A point is the inner box's nearest
// point plus r along the normal; edges are quarter circles of BEVEL_STEPS segments, corners sphere octants.
function roundedBoxGeometry(size, r, fit = true) {
  const positions = [], normals = [], uvs = [], indices = [], faces = [], polys = [], t = JM.tan(Math.PI / 8);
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
      polys.push(faces.length, faces.length); faces.push(2 * a + (s < 0), 2 * a + (s < 0));
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys) };
}

function base64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); // chunks: an argument list has a limit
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
  only(l, ['path', 'sections', 'sides', 'steps', 'tolerance', 'angle', 'blend', 'caps', 'cap_depth', 'closed', 'dents', 'thickness', 'to', 'scale'], at);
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
  for (const [k, hi] of [['tolerance', Infinity], ['angle', 180]]) { // draft f69 (D-431): rings by curvature, opt in (D-434)
    if (l[k] === undefined) continue;
    m[k] = num(l[k], scope, `${at}/${k}`);
    need(m[k] > 0 && m[k] <= hi, `${at}/${k}`, `must be more than 0${hi < Infinity ? ` and at most ${hi}` : ''}, is ${m[k]}`);
  }
  need(!m.thickness || capKind(caps, 'start') === 'none' || capKind(caps, 'end') === 'none', `${at}/thickness`, 'needs an open end (caps "none")');
  if (l.scale !== undefined) { // draft f43 Q-3: [su, sv] at every ring's t, the name t seen in the expressions
    const sat = `${at}/scale`, two = Array.isArray(l.scale);
    need(!two || l.scale.length === 2, sat, 'must be a number, an expression, or [su, sv]');
    m.scale = evenTs(m).map((t) => { // the even rings: the kept ones are among them (D-435)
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
// Draft f76 (D-478..D-481): a list's items, an item { "repeat", "point" } one per copy, its index (and each row,
// vars) seen by the copy's point: [{ p, scope, at, j }], j the item's place in the list.
function expanded(x, scope, at) {
  const out = [];
  list(x, at).forEach((p, j) => {
    if (!isObj(p) || p.repeat === undefined) { out.push({ p, scope, at: `${at}/${j}`, j }); return; }
    only(p, ['repeat', 'point'], `${at}/${j}`);
    need(p.point !== undefined, `${at}/${j}/point`, 'is needed: the point each copy makes');
    const rep = repeat(p.repeat, scope, `${at}/${j}/repeat`);
    for (let k = 0; k < rep.count; k++) out.push({ p: p.point, scope: repeatVars(rep.vars, { ...scope, [rep.index]: k, ...rep.rows?.[k] }, `${at}/${j}/repeat/vars`), at: `${at}/${j}/point`, j });
  });
  return out;
}
function pathOf(items, closed, scope0, at, end) {
  const path = [], radius = [], from = [], arcs = []; // from: the item each point came from, for errors
  let curved = false;
  if (typeof items === 'string') { // draft f97: a points parameter's name stands for its points
    need(items in scope0 && isPointsValue(scope0[items]), at, `"${items}" is not a points parameter; a path is a list of points or a points parameter's name`);
    items = scope0[items];
  }
  expanded(items, scope0, at).forEach(({ p, scope, at: pat }) => {
    if (isObj(p)) {
      curved = true;
      const { pts: q, pieces } = p.nurbs !== undefined ? { pts: nurbsPoints(p, 3, scope, pat), pieces: [] } : curvePoints(p, scope, pat);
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
  need(!curved, at, 'a path with a corner radius takes no arc or spiral (D-99)');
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
function pointList(x, scope0, at, closed = false) {
  const pts = [], arc = [], src = [];
  expanded(x, scope0, at).forEach(({ p, scope, at: pat, j }) => {
    if (isObj(p) && p.nurbs !== undefined) { const q = nurbsPoints(p, 2, scope, pat); q.forEach((x, k) => { pts.push(k === 0 || k === q.length - 1 ? x : [...x, 0, 0]); arc.push(false); src.push(j); }); return; } // f86: inner points smooth
    if (isObj(p)) { const q = arcPoints(p, scope, pat); pts.push(...q); arc.push(...q.map((_, k) => k === 0 || k === q.length - 1)); src.push(...q.map(() => j)); return; }
    need(Array.isArray(p) && [2, 4, 6].includes(p.length), pat, 'must be [u, v], [u, v, hu, hv] or [u, v, ou, ov, iu, iv], an arc, or { "repeat", "point" }');
    pts.push(p.map((e, k) => num(e, scope, `${pat}/${k}`))); arc.push(false); src.push(j);
  });
  const join = (a, b) => { // a before b, at the same place
    const [ou, ov] = b.length >= 4 ? [b[2], b[3]] : [0, 0], [iu, iv] = inHandle(a);
    return !ou && !ov && !iu && !iv ? a.slice(0, 2) : ou === -iu && ov === -iv ? [a[0], a[1], ou, ov] : [a[0], a[1], ou, ov, iu, iv];
  };
  const same = (a, b) => Math.abs(a[0] - b[0]) <= 1e-9 && Math.abs(a[1] - b[1]) <= 1e-9;
  for (let k = pts.length - 1; k > 0; k--) if ((arc[k] || arc[k - 1]) && same(pts[k - 1], pts[k])) { pts.splice(k - 1, 2, join(pts[k - 1], pts[k])); arc.splice(k, 1); src.splice(arc[k - 1] ? k - 1 : k, 1); }
  if (closed && pts.length > 1 && src[src.length - 1] === src[0] && list(x, at)[src[0]]?.nurbs !== undefined && same(pts[pts.length - 1], pts[0])) { pts.pop(); arc.pop(); src.pop(); } // f86: a nurbs closing on itself
  if (closed && pts.length > 1 && (arc[0] || arc[pts.length - 1]) && same(pts[pts.length - 1], pts[0])) { pts[0] = join(pts.pop(), pts[0]); const last = src.pop(); if (arc[0]) src[0] = last; }
  return Object.defineProperty(pts, 'src', { value: src });
}

// Draft f86 (D-536..D-542): { "nurbs": { "degree", "points", "weights", "knots", "steps" } } in a point list (2D) or
// a path (3D): a rational B-spline (Piegl–Tiller), sampled `steps` (1..64, default 8) evenly in u per knot span,
// both ends included. degree 1..9 (default 3); weights > 0 (default 1); knots non-decreasing, as many as points +
// degree + 1, none repeated more than degree + 1 times (default clamped and uniform). Points by de Boor in
// homogeneous coordinates.
function nurbsPoints(p, dim, scope, at) {
  only(p, ['nurbs'], at);
  const v = p.nurbs, nat = `${at}/nurbs`;
  need(isObj(v), nat, 'must be { "degree", "points", "weights", "knots", "steps" }');
  only(v, ['degree', 'points', 'weights', 'knots', 'steps'], nat);
  const deg = v.degree === undefined ? 3 : num(v.degree, scope, `${nat}/degree`);
  need(Number.isInteger(deg) && deg >= 1 && deg <= 9, `${nat}/degree`, `must be a whole number 1..9, is ${deg}`);
  const P = list(v.points, `${nat}/points`).map((q, k) => vec(q, dim, scope, `${nat}/points/${k}`)), n = P.length;
  need(n >= deg + 1, `${nat}/points`, `needs at least degree + 1 (${deg + 1}) points, has ${n}`);
  const W = v.weights === undefined ? P.map(() => 1) : list(v.weights, `${nat}/weights`).map((w, k) => num(w, scope, `${nat}/weights/${k}`));
  need(W.length === n, `${nat}/weights`, `must have one weight per point (${n}), has ${W.length}`);
  W.forEach((w, k) => need(w > 0, `${nat}/weights/${k}`, `must be > 0, is ${w}`));
  const U = v.knots === undefined ? [...Array(deg + 1).fill(0), ...Array.from({ length: n - deg - 1 }, (_, k) => (k + 1) / (n - deg)), ...Array(deg + 1).fill(1)]
    : list(v.knots, `${nat}/knots`).map((u, k) => num(u, scope, `${nat}/knots/${k}`));
  need(U.length === n + deg + 1, `${nat}/knots`, `must have points + degree + 1 (${n + deg + 1}) knots, has ${U.length}`);
  U.forEach((u, k) => need(k === 0 || u >= U[k - 1], `${nat}/knots/${k}`, `must not be less than the knot before it (${U[k - 1]})`));
  U.forEach((u, k) => need(k < deg + 1 || u !== U[k - deg - 1], `${nat}/knots/${k}`, `repeats a knot more than degree + 1 (${deg + 1}) times`));
  need(U[n] > U[deg], `${nat}/knots`, 'leave the curve no span: the knots from degree to the point count are all equal');
  const steps = Math.min(64, Math.max(1, Math.round(v.steps === undefined ? 8 : num(v.steps, scope, `${nat}/steps`))));
  const H = P.map((q, k) => [...q.map((x) => x * W[k]), W[k]]); // homogeneous
  const at_ = (u, span) => { // de Boor on span (U[span] <= u <= U[span + 1])
    const d = Array.from({ length: deg + 1 }, (_, j) => [...H[span - deg + j]]);
    for (let r = 1; r <= deg; r++) for (let j = deg; j >= r; j--) {
      const i = span - deg + j, a = (u - U[i]) / (U[i + deg + 1 - r] - U[i]);
      d[j] = d[j].map((x, c) => (1 - a) * d[j - 1][c] + a * x);
    }
    const h = d[deg];
    return h.slice(0, dim).map((x) => x / h[dim]);
  };
  const out = [];
  for (let span = deg; span < n; span++) {
    if (U[span + 1] === U[span]) continue;
    for (let k = out.length ? 1 : 0; k <= steps; k++) out.push(at_(U[span] + ((U[span + 1] - U[span]) * k) / steps, span));
  }
  return out.filter((q, k) => k === 0 || dist(q, out[k - 1]) > 1e-9);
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
  if (isObj(e.outline) && REGION_OPS.some((k) => e.outline[k] !== undefined)) { // draft f79: an outline made by 2D booleans or offset
    need(e.holes === undefined, `${at}/holes`, 'cannot stand next to an outline operation: cut holes with "difference"');
    const pieces = regionOf(e.outline, scope, `${at}/outline`);
    const depth = num(e.depth, scope, `${at}/depth`);
    need(depth > 0, `${at}/depth`, `must be > 0, is ${depth}`);
    const bevel = e.bevel === undefined ? 0 : num(e.bevel, scope, `${at}/bevel`);
    need(bevel >= 0 && bevel <= depth / 2, `${at}/bevel`, `must be in 0..depth / 2 (${depth / 2}), is ${bevel}`);
    const m = { type: 'extrude', pieces, frame: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], depth, ...(bevel > 0 && { bevel }) };
    try { checkGeometry(m); } catch (err) { need(false, `${at}/outline`, `its region can't be built (${err.message.replace(/^\/: /, '')})`); }
    return m;
  }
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
// Draft f79 (D-493..D-500): outlines made by 2D booleans and offset, exactly (boolean2, on the 2⁻²⁴ m grid). A region:
// [{ outline, holes }], each loop's points on the grid, points exactly on a line dropped, a point smooth (shaded
// round, [u, v, 0, 0]) where the loop turns less than 30° there.
const REGION_OPS = ['union', 'difference', 'intersection', 'offset', 'svg'];
const KEEP2 = { union: (w) => w.some((x) => x > 0), intersection: (w) => w.every((x) => x > 0), difference: (w) => w[0] > 0 && w.slice(1).every((x) => x <= 0) };
// A region's loops as drawn (curves sampled as extrude samples them), outlines counter-clockwise, holes clockwise.
const loops2 = (pieces) => pieces.flatMap((pc) => [pc.outline, ...pc.holes].map((l, i) => { const q = flatten(l).poly; return (area(q) > 0) === (i === 0) ? q : q.reverse(); }));
function regionOf(x, scope, at) {
  const op = isObj(x) ? REGION_OPS.find((k) => x[k] !== undefined) : undefined;
  if (!op) { const pts = points(x, scope, at); return [{ outline: pts, holes: [] }]; }
  if (op === 'offset') return offsetRegion(x.offset, scope, `${at}/offset`, x);
  if (op === 'svg') { only(x, ['svg'], at); return svgRegion(x.svg, scope, `${at}/svg`); }
  only(x, [op], at);
  need(Array.isArray(x[op]) && x[op].length >= 2, `${at}/${op}`, 'must be a list of two or more outlines');
  const ops = x[op].map((o, k) => loops2(regionOf(o, scope, `${at}/${op}/${k}`)));
  return boolean2(ops, KEEP2[op], `${at}/${op}`);
}
// The 2D boolean (PLAN_PORT A2): operands are lists of loops, a point inside one where its loops wind round it more
// than 0 times; keep(w), from the operands' windings at a point, says whether the point is in the result. Each edge is
// split exactly (BigInt, on the grid) where another crosses or touches it; each part, with its windings on both sides
// (a ray to +x, or to +y for a part along x, from its middle: crossings counted half-open), is kept where keep differs
// on its two sides, facing the kept side on its left; its ends rounded to the grid, then chained by regionFrom.
function boolean2(ops, keep, at) {
  const E = [];
  ops.forEach((loops, k) => loops.forEach((l) => {
    const L = l.map((p) => [BigInt(Math.round(p[0] * GRID)), BigInt(Math.round(p[1] * GRID))]);
    L.forEach((a, j) => { const b = L[(j + 1) % L.length]; if (a[0] !== b[0] || a[1] !== b[1]) E.push({ a, b, op: k, cuts: [] }); });
  }));
  const cr = (u, v) => u[0] * v[1] - u[1] * v[0], sb = (u, v) => [u[0] - v[0], u[1] - v[1]], dt = (u, v) => u[0] * v[0] + u[1] * v[1];
  const lo = (e, q) => (e.a[q] < e.b[q] ? e.a[q] : e.b[q]), hi = (e, q) => (e.a[q] > e.b[q] ? e.a[q] : e.b[q]);
  const cut = (e, t, d) => { if (t > 0n && t < d) e.cuts.push([t, d]); }; // at a + (b − a) t / d, 0 < t / d < 1
  const byX = [...E].sort((e, f) => (lo(e, 0) < lo(f, 0) ? -1 : lo(e, 0) > lo(f, 0) ? 1 : 0));
  for (let i = 0; i < byX.length; i++) for (let j = i + 1; j < byX.length && lo(byX[j], 0) <= hi(byX[i], 0); j++) {
    const e = byX[i], f = byX[j];
    if (lo(e, 1) > hi(f, 1) || lo(f, 1) > hi(e, 1)) continue;
    const r = sb(e.b, e.a), s = sb(f.b, f.a), ca = sb(f.a, e.a);
    let d = cr(r, s);
    if (d !== 0n) {
      let t = cr(ca, s), u = cr(ca, r);
      if (d < 0n) { d = -d; t = -t; u = -u; }
      if (t >= 0n && t <= d && u >= 0n && u <= d) { cut(e, t, d); cut(f, u, d); }
    } else if (cr(ca, r) === 0n) { // on one line: each split where the other ends
      const rr = dt(r, r), ss = dt(s, s);
      cut(e, dt(ca, r), rr); cut(e, dt(sb(f.b, e.a), r), rr); cut(f, dt(sb(e.a, f.a), s), ss); cut(f, dt(sb(e.b, f.a), s), ss);
    }
  }
  const gcd = (x, y) => { x = x < 0n ? -x : x; y = y < 0n ? -y : y; while (y) [x, y] = [y, x % y]; return x; };
  const point = (e, [t, d]) => { const X = e.a[0] * d + (e.b[0] - e.a[0]) * t, Y = e.a[1] * d + (e.b[1] - e.a[1]) * t, g = gcd(gcd(X, Y), d) || 1n; return [X / g, Y / g, d / g]; };
  const parts = new Map(); // a part (two exact points) → its ends, its direction and each operand's net count along it
  for (const e of E) {
    const ts = [[0n, 1n], ...e.cuts.sort((x, y) => (x[0] * y[1] < y[0] * x[1] ? -1 : x[0] * y[1] > y[0] * x[1] ? 1 : 0)), [1n, 1n]].map((c) => point(e, c));
    for (let q = 0; q + 1 < ts.length; q++) {
      const p0 = ts[q], p1 = ts[q + 1], k0 = p0.join(','), k1 = p1.join(',');
      if (k0 === k1) continue;
      const fwd = k0 < k1, key = fwd ? `${k0}|${k1}` : `${k1}|${k0}`;
      if (!parts.has(key)) parts.set(key, { p: fwd ? p0 : p1, q: fwd ? p1 : p0, r: fwd ? sb(e.b, e.a) : sb(e.a, e.b), n: ops.map(() => 0) });
      parts.get(key).n[e.op] += fwd ? 1 : -1;
    }
  }
  // the operands' windings at a point m (X, Y, D), by a ray to +x, or to +y when `up` (the plane turned by −90°)
  const turn = (v, up) => (up ? [v[1], -v[0]] : v);
  const wind = (m, up) => {
    const M = turn(m, up), D = m[2], w = ops.map(() => 0);
    for (const e of E) {
      const a = turn(e.a, up), b = turn(e.b, up), ya = a[1] * D - M[1], yb = b[1] * D - M[1];
      if ((ya > 0n) === (yb > 0n)) continue;
      const o = (b[0] - a[0]) * (M[1] - a[1] * D) - (b[1] - a[1]) * (M[0] - a[0] * D);
      if (yb > 0n && o > 0n) w[e.op]++; else if (ya > 0n && o < 0n) w[e.op]--;
    }
    return w;
  };
  const rnd = (X, D) => { const n = 2n * X + D, d = 2n * D, f = n / d; return Number(n % d < 0n ? f - 1n : f); }; // floor(X / D + 1/2)
  const xy = new Map(), dir = new Set();
  for (const { p, q, r, n } of parts.values()) {
    const up = r[1] === 0n, m = [p[0] * q[2] + q[0] * p[2], p[1] * q[2] + q[1] * p[2], 2n * p[2] * q[2]];
    const ws = wind(m, up), left = cr(r, up ? [0n, 1n] : [1n, 0n]) > 0n; // the ray leaves to the part's left?
    const wl = left ? ws : ws.map((x, k) => x + n[k]), wr = wl.map((x, k) => x - n[k]), kl = keep(wl), kr = keep(wr);
    if (kl === kr) continue;
    const [A, B] = (kl ? [p, q] : [q, p]).map((c) => [rnd(c[0], c[2]), rnd(c[1], c[2])]), ka = A.join(','), kb = B.join(',');
    if (ka === kb) continue;
    xy.set(ka, A); xy.set(kb, B); dir.add(`${ka}|${kb}`);
  }
  return regionFrom(xy, dir, at);
}
// Directed edges (grid points, inside on the left) as regions: chained into loops, turning rightmost at a shared
// point; loops with area > 0 outlines, the others holes of the smallest outline round their first point.
function regionFrom(xy, dir, at) {
  const next = new Map();
  for (const e of dir) { const [a, b] = e.split('|'); if (!dir.has(`${b}|${a}`)) { if (!next.has(a)) next.set(a, []); next.get(a).push(b); } }
  const loops = [], ang = (a, b) => JM.atan2(xy.get(b)[1] - xy.get(a)[1], xy.get(b)[0] - xy.get(a)[0]);
  for (const s0 of [...next.keys()].sort()) {
    while (next.get(s0).length) {
      const loop = [s0];
      let prev = s0, cur = next.get(s0).shift();
      while (cur !== s0) {
        loop.push(cur);
        const outs = next.get(cur), inA = ang(prev, cur);
        let best = 0, bestTurn = Infinity; // the rightmost turn: the smallest left turn from the way in
        outs.forEach((b, j) => { let d = ang(cur, b) - inA; while (d <= -Math.PI) d += 2 * Math.PI; while (d > Math.PI) d -= 2 * Math.PI; if (d < bestTurn) { bestTurn = d; best = j; } });
        prev = cur; cur = outs.splice(best, 1)[0];
      }
      const B = loop.map((k) => xy.get(k).map(BigInt)), keep = loop.filter((_, j) => { const p = B[(j + B.length - 1) % B.length], q = B[j], r = B[(j + 1) % B.length]; return (q[0] - p[0]) * (r[1] - q[1]) - (q[1] - p[1]) * (r[0] - q[0]) !== 0n; });
      const pts = keep.map((k) => xy.get(k).map((c) => c / GRID));
      if (pts.length >= 3 && Math.abs(area(pts)) > 1e-12) loops.push(pts.map((p, j) => { // f90: slivers under 1 µm² dropped // smooth where the loop turns less than 30°
        const a = pts[(j + pts.length - 1) % pts.length], b = pts[(j + 1) % pts.length], d1 = norm(sub(p, a)), d2 = norm(sub(b, p));
        return dot(d1, d2) > JM.cos(Math.PI / 6) ? [p[0], p[1], 0, 0] : p;
      }));
    }
  }
  const outs = loops.filter((l) => area(l) > 0), holes = loops.filter((l) => area(l) < 0);
  const pieces = outs.map((outline) => ({ outline, holes: [] }));
  for (const h of holes) {
    const round = pieces.filter((pc) => inside(h[0], pc.outline)).sort((a, b) => area(a.outline) - area(b.outline))[0];
    if (round) round.holes.push(h);
  }
  need(pieces.length, at, 'leaves nothing');
  return pieces;
}
// Offset (OpenSCAD's offset): `r` rounds, `delta` keeps corners (mitred; `chamfer` cuts them). Growing: the region
// with, on each loop's outer side, every edge swept by |d| and a corner piece at each corner bulging out (round: the
// slice of a disc between the two edges' normals, its arc in ceil(angle · sides / 360°) steps; delta: the mitred
// quad; chamfer: its triangle); shrinking: the region minus the same on the inner side at each corner bulging in.
function offsetRegion(o, scope, at, whole) {
  only(whole, ['offset'], at.replace(/\/offset$/, ''));
  need(isObj(o), at, 'must be { "of": outline, "r" or "delta", "chamfer", "sides" }');
  only(o, ['of', 'r', 'delta', 'chamfer', 'sides'], at);
  need((o.r === undefined) !== (o.delta === undefined), at, 'needs one of "r" (round) or "delta" (sharp)');
  need(o.chamfer === undefined || (typeof o.chamfer === 'boolean' && o.delta !== undefined), `${at}/chamfer`, 'must be true or false, with delta');
  const d = num(o.r ?? o.delta, scope, `${at}/${o.r !== undefined ? 'r' : 'delta'}`), round = o.r !== undefined;
  const sides = Math.min(256, Math.max(3, Math.round(o.sides === undefined ? 24 : num(o.sides, scope, `${at}/sides`))));
  need(o.of !== undefined, `${at}/of`, 'is needed: the outline to offset');
  const plain = (l) => l.every((p) => p.length === 2 || (p.length === 4 && !p[2] && !p[3])), st = (l) => (plain(l) ? straightened(flat2(l)) : l);
  const region = regionOf(o.of, scope, `${at}/of`).map((pc) => ({ outline: st(pc.outline), holes: pc.holes.map(st) })); // f90: the region and its bands from the same points
  if (d === 0) return region;
  const g = Math.abs(d), sgnd = Math.sign(d), cut = [], own = [];
  for (const pc of region) for (const loop of [pc.outline, ...pc.holes]) {
    const L0 = straightened(flatten(loop).poly.map((p) => p.slice(0, 2))), L = (area(L0) > 0) === (loop === pc.outline) ? L0 : [...L0].reverse(), n = L.length; // curves as drawn; f90: points a boolean left within 1 µm of a line make sliver pieces
    own.push(L); // the region by the same points as its bands, on each loop's left (outlines counter-clockwise, holes clockwise)
    // the region's outer side of edge a→b: its right
    const out = (a, b) => { const e = norm(sub(b, a)); return [e[1], -e[0]]; };
    L.forEach((a, j) => {
      const b = L[(j + 1) % n], nn = scale(out(a, b), sgnd * g);
      cut.push([a, b, add2(b, nn), add2(a, nn)]);
      const prev = L[(j + n - 1) % n], n0 = scale(out(prev, a), sgnd * g), turn = (a[0] - prev[0]) * (b[1] - a[1]) - (a[1] - prev[1]) * (b[0] - a[0]);
      if (sgnd > 0 ? turn > 0 : turn < 0) { // a corner bulging to that side (a left turn, for growing)
        if (round) { // the slice of a disc between the two edges' normals, its arc in steps of at most a turn / sides
          const t0 = JM.atan2(n0[1], n0[0]); let dt = JM.atan2(nn[1], nn[0]) - t0;
          while (dt <= -Math.PI) dt += 2 * Math.PI; while (dt > Math.PI) dt -= 2 * Math.PI;
          const K = Math.max(1, Math.ceil(Math.abs(dt) * sides / (2 * Math.PI)));
          cut.push([a, ...Array.from({ length: K + 1 }, (_, k) => add2(a, k === 0 ? n0 : k === K ? nn : [g * JM.cos(t0 + dt * k / K), g * JM.sin(t0 + dt * k / K)]))]); // f90: ends exactly the bands' corners, no sliver between
        }
        else if (o.chamfer) cut.push([a, add2(a, n0), add2(a, nn)]);
        else { const bis = norm(add2(n0, nn)), m = scale(bis, g / Math.max(1e-6, dot(bis, norm(nn)))); cut.push([a, add2(a, n0), add2(a, m), add2(a, nn)]); }
      }
    });
  }
  const pieces = cut.filter((q) => Math.abs(area(q)) > 1e-14).map((q) => (area(q) > 0 ? q : [...q].reverse()));
  if (pieces.length === 0) return region;
  return boolean2([own, pieces], KEEP2[sgnd > 0 ? 'union' : 'difference'], at);
}
const add2 = (a, b) => [a[0] + b[0], a[1] + b[1]];
const flat2 = (l) => l.map((p) => [p[0], p[1]]);
// A loop without its points that lie within 1 µm of the line through the points beside them, between them.
function straightened(l) {
  for (let i = 0; i < l.length && l.length > 3; i++) {
    const a = l[(i + l.length - 1) % l.length], b = l[i], c = l[(i + 1) % l.length], e = [c[0] - a[0], c[1] - a[1]], len = JM.hypot(e[0], e[1]);
    if (len > 0 && Math.abs(e[0] * (b[1] - a[1]) - e[1] * (b[0] - a[0])) / len < 1e-6 && (b[0] - a[0]) * e[0] + (b[1] - a[1]) * e[1] > 0 && (c[0] - b[0]) * e[0] + (c[1] - b[1]) * e[1] > 0) { l = [...l.slice(0, i), ...l.slice(i + 1)]; i = Math.max(-1, i - 2); }
  }
  return l;
}
// Regions (pieces) as an outline in JSON again, for regionOf: one piece's outline minus its holes, several joined.
const regionJson = (pieces) => { const f = (l) => straightened(flat2(l)), one = pieces.map((pc) => (pc.holes.length ? { difference: [f(pc.outline), ...pc.holes.map(f)] } : f(pc.outline))); return one.length > 1 ? { union: one } : one[0]; };
// Draft f80 (D-501..D-507): SVG path data (SVG 1.1 §8.3) as an outline: { "d", "scale" (m per unit, default 0.001),
// "fill": "nonzero" (default) | "evenodd", "steps" (per curve, default 8) }. y is flipped (SVG's runs down). Each
// subpath is closed; curves (C S Q T, arcs A by SVG's endpoint-to-centre conversion, F.6.5) are sampled in `steps`
// even parameter steps. evenodd: the subpaths' regions folded by exclusive or; nonzero: the union of those turning as
// the largest one turns minus the union of the others.
function svgRegion(v, scope, at) {
  need(isObj(v), at, 'must be { "d": path data, "scale", "fill", "steps" }');
  only(v, ['d', 'scale', 'fill', 'steps'], at);
  need(typeof v.d === 'string', `${at}/d`, 'must be SVG path data, as a string');
  const k = v.scale === undefined ? 0.001 : num(v.scale, scope, `${at}/scale`);
  need(k > 0, `${at}/scale`, `must be > 0, is ${k}`);
  need(v.fill === undefined || ['nonzero', 'evenodd'].includes(v.fill), `${at}/fill`, 'must be "nonzero" or "evenodd"');
  const steps = Math.min(64, Math.max(1, Math.round(v.steps === undefined ? 8 : num(v.steps, scope, `${at}/steps`))));
  const subs = svgPath(v.d, steps, `${at}/d`).map((l) => l.map(([x, y]) => [x * k, -y * k])).map((l) => l.filter((p, j) => j === 0 || dist(p, l[j - 1]) > 1e-9))
    .map((l) => (l.length > 1 && dist(l[0], l[l.length - 1]) <= 1e-9 ? l.slice(0, -1) : l)).filter((l) => l.length >= 3 && Math.abs(area(l)) > 1e-14);
  need(subs.length, `${at}/d`, 'draws no area');
  const ccw = (l) => (area(l) > 0 ? l : [...l].reverse());
  if (subs.length === 1) return [{ outline: ccw(subs[0]), holes: [] }]; // one subpath: its points as drawn
  if (v.fill === 'evenodd') return boolean2([subs.map(ccw)], (w) => w[0] % 2 !== 0, at); // the subpaths folded by exclusive or: covered an odd number of times
  return boolean2([subs], (w) => w[0] !== 0, at); // D-578: SVG's nonzero, the subpaths as drawn winding round a point
}
// SVG path data to subpaths of points (user units, y down).
function svgPath(d, steps, at) {
  const tok = d.match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  need(tok.join('').length === d.replace(/[\s,]/g, '').length, at, 'has something that is not path data');
  const subs = [];
  let i = 0, cmd = null, cur = [0, 0], start = [0, 0], sub = null, lastC = null, lastQ = null;
  const isNum = (t) => t !== undefined && !/^[A-Za-z]$/.test(t), n = () => { need(isNum(tok[i]), at, `command ${cmd} needs a number at ${i}`); return +tok[i++]; };
  const flag = () => { const t = tok[i]; need(t === '0' || t === '1' || /^[01]/.test(t), at, `an arc flag must be 0 or 1`); if (t.length > 1) { tok[i] = t.slice(1); return +t[0]; } i++; return +t; };
  const to = (p) => { sub.push(p); cur = p; };
  const cubic = (p1, p2, p3) => { const p0 = cur; for (let s = 1; s <= steps; s++) { const t = s / steps, u = 1 - t; to([0, 1].map((a) => u * u * u * p0[a] + 3 * u * u * t * p1[a] + 3 * u * t * t * p2[a] + t * t * t * p3[a])); } };
  const quad = (p1, p2) => { const p0 = cur; for (let s = 1; s <= steps; s++) { const t = s / steps, u = 1 - t; to([0, 1].map((a) => u * u * p0[a] + 2 * u * t * p1[a] + t * t * p2[a])); } };
  const arc = (rx, ry, phi, large, sweep, p) => { // SVG F.6.5
    const p0 = cur;
    if (dist(p0, p) === 0) return;
    if (!rx || !ry) { to(p); return; }
    rx = Math.abs(rx); ry = Math.abs(ry);
    const f = phi * Math.PI / 180, cf = JM.cos(f), sf = JM.sin(f), dx = (p0[0] - p[0]) / 2, dy = (p0[1] - p[1]) / 2;
    const x1 = cf * dx + sf * dy, y1 = -sf * dx + cf * dy, L = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry);
    if (L > 1) { rx *= Math.sqrt(L); ry *= Math.sqrt(L); }
    const num2 = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1, co = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num2 / (rx * rx * y1 * y1 + ry * ry * x1 * x1)));
    const cx1 = co * rx * y1 / ry, cy1 = -co * ry * x1 / rx, cx = cf * cx1 - sf * cy1 + (p0[0] + p[0]) / 2, cy = sf * cx1 + cf * cy1 + (p0[1] + p[1]) / 2;
    const ang = (ux, uy, vx, vy) => JM.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    const t1 = ang(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry);
    let dt = ang((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
    if (!sweep && dt > 0) dt -= 2 * Math.PI; else if (sweep && dt < 0) dt += 2 * Math.PI;
    const K = Math.max(1, Math.ceil(steps * Math.abs(dt) / (Math.PI / 2)));
    for (let s = 1; s < K; s++) { const t = t1 + dt * s / K, ex = rx * JM.cos(t), ey = ry * JM.sin(t); to([cf * ex - sf * ey + cx, sf * ex + cf * ey + cy]); }
    to(p);
  };
  while (i < tok.length) {
    if (!isNum(tok[i])) cmd = tok[i++];
    else need(cmd && !/[Zz]/.test(cmd), at, 'starts with a number, not a command');
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase(), P = () => { const x = n(), y = n(); return rel ? [cur[0] + x, cur[1] + y] : [x, y]; };
    if (C !== 'M' && !sub) { need(subs.length, at, `draws (${cmd}) before a move (M)`); sub = [cur]; subs.push(sub); } // after Z: a new subpath at the start point
    if (C === 'M') { const p = P(); sub = [p]; subs.push(sub); cur = start = p; cmd = rel ? 'l' : 'L'; }
    else if (C === 'L') to(P());
    else if (C === 'H') { const x = n(); to([rel ? cur[0] + x : x, cur[1]]); }
    else if (C === 'V') { const y = n(); to([cur[0], rel ? cur[1] + y : y]); }
    else if (C === 'C') { const a = P(), b = P(), c = P(); cubic(a, b, c); lastC = b; }
    else if (C === 'S') { const r = lastC ? [2 * cur[0] - lastC[0], 2 * cur[1] - lastC[1]] : cur, b = P(), c = P(); cubic(r, b, c); lastC = b; }
    else if (C === 'Q') { const a = P(), c = P(); quad(a, c); lastQ = a; }
    else if (C === 'T') { const r = lastQ ? [2 * cur[0] - lastQ[0], 2 * cur[1] - lastQ[1]] : cur, c = P(); quad(r, c); lastQ = r; }
    else if (C === 'A') { const rx = n(), ry = n(), phi = n(), large = flag(), sweep = flag(), x = n(), y = n(); arc(rx, ry, phi, large, sweep, rel ? [cur[0] + x, cur[1] + y] : [x, y]); }
    else if (C === 'Z') { cur = start; sub = null; }
    if (C !== 'C' && C !== 'S') lastC = null;
    if (C !== 'Q' && C !== 'T') lastQ = null;
    if (C === 'Z' && i < tok.length && isNum(tok[i])) need(false, at, 'has numbers after Z');
  }
  return subs;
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
  const positions = [], normals = [], uvs = [], indices = [], faces = [], polys = [], h = m.depth / 2, r = m.bevel ?? 0;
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
    const p0 = faces.length; // f67: a cap is one polygon (with holes: its triangles, D-420)
    for (let k = 0; k < tris.length; k += 3) {
      polys.push(p0);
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
        polys.push(faces.length, faces.length); indices.push(first, first + 1, first + 2, first, first + 2, first + 3); faces.push(l.face(k), l.face(k));
      }
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys) };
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
  only(p, ['of', 'direction', 'cut', 'fill', 'line', 'cell', 'gap', 'coarse'], pat);
  need(p.coarse === undefined || typeof p.coarse === 'boolean', `${pat}/coarse`, 'must be true or false'); // draft f96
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
  return { type: 'extrude', project: { of: p.of, direction, cut, fill: !!p.fill, line, cell, gap, ...(p.coarse && { coarse: true }), at: pat }, depth, ...(bevel > 0 && { bevel }) };
}

// A projection's extrude, from the read tree: the shapes under every drawn copy of node `of` (placed models too),
// in the frame of the copy that draws the projection (`rec`; none: the model's). Shown shapes count; under a node with
// `project` (D-254), shapes count, shown or hidden, when it is true and never when false; a copy hidden by its own
// `visible` counts only with its own `"project": true` (D-202). Copies a repeat
// leaves out never count, nor do other projections.
const PROJECTIONS = new Map(), GEO_IDS = new WeakMap();

// Draft f96: an evaluated shape built coarse, for a quick look (a light build while a slider moves, read or bake with
// `coarse`) or a projection with `"coarse": true`: a quarter of the sides (at least 8) and steps (at least 1), no
// box rounding or extrude bevel, and none of the passes that need a fine shape first (dents, edge bevel, subdivision,
// reduce and its normal map). Its size and place are the shape's own.
export function coarseMesh(m) {
  if (!isObj(m) || m.coarse) return m;
  const c = { ...m, coarse: true };
  if (typeof c.sides === 'number' && c.sides > 8) c.sides = Math.max(8, Math.round(c.sides / 4));
  if (typeof c.steps === 'number' && c.steps > 1) c.steps = Math.max(1, Math.round(c.steps / 4));
  if (c.type === 'box') delete c.radius;
  if (c.type === 'extrude') delete c.bevel;
  if (c.type === 'combine' && Array.isArray(c.of)) c.of = c.of.map((o) => (isObj(o) && o.shape ? { ...o, shape: coarseMesh(o.shape) } : o));
  for (const k of ['dents', 'edgeBevel', 'subdiv', 'ratio', 'mapSize']) delete c[k];
  return c;
}
let geoIds = 0;
const idOf = (g) => GEO_IDS.get(g) ?? (GEO_IDS.set(g, ++geoIds), geoIds);
function projectMesh(m, rec, tree, meshes, nodeCount, skip) {
  const p = m.project;
  need(p.of < nodeCount, `${p.at}/of`, `must be a node index 0..${nodeCount - 1}`);
  const inv = invert(rec ? rec.world : IDENTITY), d = norm(p.direction), w = scale(d, -1);
  let u = sub([1, 0, 0], scale(w, w[0]));
  if (JM.hypot(...u) < 1e-6) u = sub([0, 0, -1], scale(w, -w[2])); // looking along x: u is −z
  u = norm(u);
  const v = cross(w, u), tris = [], geo = new Map(), taken = [];
  // forced: what the nearest `project` above says (D-254); without one, shown shapes count
  const take = (r, forced, shown) => {
    if (!r.drawn) return;
    const pr = r.node.jig?.project;
    if (pr !== undefined) forced = pr;
    else if (!r.node.visible) forced = false; // D-202: hidden by its own visible, a parent's project brings it not back
    const own = shown && !r.hidden, here = forced ?? own;
    if (here && r.mesh !== undefined && !skip.has(r.mesh)) {
      if (!geo.has(r.mesh)) geo.set(r.mesh, geometry(p.coarse ? coarseMesh(meshes[r.mesh]) : meshes[r.mesh])); // draft f96
      taken.push([geo.get(r.mesh), mul(inv, r.world)]);
    }
    for (const k of r.kids) take(k, forced, own);
  };
  (function find(recs) { for (const r of recs) { if (r.i === p.of && !r.foreign) take(r, undefined, true); else find(r.kids); } })(tree);
  // kept across reads by what it reads: the shapes (built shapes are the same objects while their recipe is) and their places
  const key = JSON.stringify([p, m.depth, m.bevel, u, v, w, taken.map(([g, M]) => [idOf(g), M])]), kept = PROJECTIONS.get(key);
  if (kept) return kept;
  for (const [{ positions: q, indices: ix }, M] of taken) {
    const at = (k) => {
      const x = q[3 * k], y = q[3 * k + 1], z = q[3 * k + 2];
      const s = [0, 1, 2].map((a) => M[a] * x + M[4 + a] * y + M[8 + a] * z + M[12 + a]);
      return [dot(s, u), dot(s, v), dot(s, w)];
    };
    for (let t = 0; t < ix.length; t += 3) tris.push([at(ix[t]), at(ix[t + 1]), at(ix[t + 2])]);
  }
  const pieces = tris.length ? traceRegion(tris, p) : [];
  const out = { type: 'extrude', pieces, frame: [u, v, w], depth: m.depth, ...(m.bevel && { bevel: m.bevel }) };
  try { geometry(out); } catch (err) { need(false, p.at, `its outline can't be built (${err.message.replace(/^\/: /, '')}); try a larger cell or line`); }
  if (PROJECTIONS.size > 256) PROJECTIONS.clear(); // shortcut: dropped all at once, as HULLS
  PROJECTIONS.set(key, out);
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
  const polys = new Uint32Array(indices.length / 3); // f67: each shape's own, after the ones before
  let t0 = 0;
  for (const g of gs) { const q = polysOf(g); for (let k = 0; k < q.length; k++) polys[t0 + k] = q[k] + t0; t0 += q.length; }
  return { positions: cat('positions', Float32Array), normals: cat('normals', Float32Array), uvs: cat('uvs', Float32Array), indices, faces: cat('faces', Uint32Array), polys };
}
// Draft f67 (D-414): a geometry's polygon per triangle (triangles with one number are one polygon); none given, each
// triangle is its own.
function polysOf(g) {
  return g.polys ?? Uint32Array.from({ length: g.indices.length / 3 }, (_, t) => t);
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
  only(l, ['profile', 'sides', 'caps', 'dents', 'thickness', 'angle'], at);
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
  if (l.angle !== undefined) { // draft f74 (D-470..D-474): part of a turn
    const a = num(l.angle, scope, `${at}/angle`);
    need(a > 0 && a <= 360, `${at}/angle`, `must be more than 0 and at most 360, is ${a}`);
    if (a < 360) { m.angle = a; need(!m.thickness, `${at}/thickness`, 'cannot go with an angle below 360'); }
  }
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
  const polys = Array.from({ length: indices.length / 3 }, (_, t) => t - (t % 2)); // f67: quads
  const home = (i) => (i % w === n ? i - n : i), normals = new Array(positions.length).fill(0);
  for (let k = 0; k < indices.length; k += 3) {
    const [p, q, r] = [indices[k], indices[k + 1], indices[k + 2]], f = cross(sub(at(q), at(p)), sub(at(r), at(p)));
    for (const i of [p, q, r]) for (let d = 0; d < 3; d++) normals[3 * home(i) + d] += f[d];
  }
  for (let i = 0; i < normals.length; i += 3) normals.splice(i, 3, ...norm(normals.slice(3 * home(i / 3), 3 * home(i / 3) + 3)));
  for (let j = 0; j < w; j++) { normals.splice(3 * j, 3, 0, -1, 0); normals.splice(3 * (rows * w + j), 3, 0, 1, 0); }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: new Uint32Array(indices.length / 3), polys: Uint32Array.from(polys) };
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
  const { poly, hard, starts } = profileLine(m.profile), A = (m.angle ?? 360) * Math.PI / 180, n = m.angle ? Math.max(1, Math.ceil(m.sides * m.angle / 360)) : m.sides, w = n + 1;
  const one = m.kind === 'sphere' || m.kind === 'capsule', E = one ? 1 : m.profile.length - 1, faces = [], polys = []; // f62: a strip per profile edge, then start and end
  const edgeAt = (i) => (one ? 0 : starts.findLastIndex((st) => st <= i));
  const out = area(closeOnAxis(poly)) > 0; // counter-clockwise round the solid: quads as listed face out
  const along = [0];
  for (let i = 1; i < poly.length; i++) along.push(along[i - 1] + dist(poly[i], poly[i - 1]));
  const L = along[along.length - 1], ang = (j) => (A * j) / n;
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
        tu.push([along[i] / L, j / n, A * r]);
      }
    }
    for (let i = 0; i < e - s; i++) for (let j = 0; j < n; j++) {
      const a = first + i * w + j, a1 = a + 1, b = a + w, b1 = a1 + w;
      polys.push(faces.length, faces.length); indices.push(...(out ? [a, a1, b1, a, b1, b] : [a, b1, a1, a, b, b1])); faces.push(edgeAt(s + i), edgeAt(s + i));
    }
  }
  // Flat caps at ends off the axis, facing away from the solid; coordinates as a loft cap's.
  for (const [i, end, s] of [[0, 'start', out ? -1 : 1], [poly.length - 1, 'end', out ? 1 : -1]]) {
    const [r, y] = poly[i];
    if (r < 1e-9 || capKind(m.caps, end) !== 'flat') continue;
    const k = m.angle ? n + 1 : n, ring = Array.from({ length: k }, (_, j) => [r * JM.cos(ang(j)), r * JM.sin(ang(j))]); // part of a turn: a sector, its centre last
    if (m.angle) ring.push([0, 0]);
    const first = positions.length / 3;
    for (const [u, v] of ring) { positions.push(u, y, -v); normals.push(0, s, 0); tu.push(null); }
    uvs.push(...planarUv(ring.map(([u, v]) => [s * u, v]), fit).flat());
    const p0 = faces.length, c = m.angle ? k : 0; // the fan's hub: the axis for a sector, else point 0
    for (let j = m.angle ? 0 : 1; j + 1 < k; j++) { polys.push(p0); indices.push(...(s > 0 ? [c, j, j + 1] : [c, j + 1, j]).map((q) => first + q)); faces.push(end === 'start' ? E : E + 1); } // a fan faces +y
  }
  if (m.angle) { // f74 (D-473): the cut ends, the profile closed on the axis, flat at θ = 0 (from) and θ = angle (to)
    const loop = closeOnAxis(poly).filter((p, i, l) => dist(p, l[(i + 1) % l.length]) > 1e-12), ccw = area(loop) > 0 ? loop : [...loop].reverse(), tris = triangulate([ccw]);
    for (const [th, f, nrm] of [[0, E + 2, [0, 0, 1]], [A, E + 3, [-JM.sin(A), 0, -JM.cos(A)]]]) {
      const first = positions.length / 3, cs = JM.cos(th), sn = JM.sin(th), p0 = faces.length;
      for (const [r, y] of ccw) { positions.push(r * cs, y, -r * sn); normals.push(...nrm); tu.push(null); }
      uvs.push(...planarUv(ccw.map(([r, y]) => [th ? -r : r, y]), fit).flat());
      for (let t = 0; t < tris.length; t += 3) {
        const q = [tris[t], tris[t + 1], tris[t + 2]].map((x) => first + x), P = (i) => [positions[3 * i], positions[3 * i + 1], positions[3 * i + 2]];
        if (dot(cross(sub(P(q[1]), P(q[0])), sub(P(q[2]), P(q[0]))), nrm) < 0) q.reverse();
        polys.push(p0); indices.push(...q); faces.push(f);
      }
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys), tu, length: L };
}

// Draft f27 (D-140): each dent moves the side's vertices against their undented normal by depth·f(s), s the
// distance from the dent's centre along the surface (t by `length`, u by ring length, wrapping round) over its radius.
// A vertex elsewhere at the same place (a cap's rim, the seam copy) moves with it. Normals are then summed from the
// faces again, kept apart where they were split (corners, cap edges).
const FALL = { smooth: (s) => JM.pow(1 - s * s, 2), sphere: (s) => Math.sqrt(1 - s * s), linear: (s) => 1 - s };
const posKey = (p, i) => `${Math.round(p[3 * i] * 1e6)},${Math.round(p[3 * i + 1] * 1e6)},${Math.round(p[3 * i + 2] * 1e6)}`;
function dent({ positions, normals, uvs, indices, faces, polys }, dents, tu, length) {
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
  return { positions: pos, normals: nrm, uvs, indices, faces, polys };
}

// Draft f27 (D-142): a wall w thick. The inner surface is every vertex moved inward: where faces meet at a crease (a
// cap's rim) along the mean of their normals, far enough that each face's wall is w (at most 3w), so the inner floor
// meets the inner side. A rim of flat quads joins the outer and inner surface along every open edge.
function shell(g, w, F) {
  if (!w) return g;
  const { positions: P, normals: Nm, uvs, indices: I } = g, N = P.length / 3, tris = I.length / 3; // F: the inside's face (f62), the rim's F + 1
  const faces = [...g.faces], polys = [...polysOf(g)];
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
  for (let k = 0; k < tris; k++) { faces.push(F); polys.push(polys[k] + tris); } // the inside: the outside's polygons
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
    polys.push(faces.length, faces.length); indices.push(first, first + 1, first + 2, first, first + 2, first + 3); faces.push(F + 1, F + 1);
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uv), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys) };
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

// The t of every ring a loft builds: `steps` evenly, and each section's. D-597: a section inside the curve has a ring of
// its own even where an even ring stands at its t (the band between them is flat), so the count never depends on values.
const evenTs = (m) => [...Array.from({ length: m.steps + 1 }, (_, i) => i / m.steps), ...new Set(m.sections.map((s) => s.t).filter((t) => t > 0 && t < 1))].sort((a, b) => a - b);
const ringTs = (m) => (m.tolerance || m.angle ? thinTs(m) : evenTs(m));
// Draft f69 (D-431..D-438): the even rings thinned, Douglas–Peucker over whole rings: between two kept rings (the ends
// and the sections' are always kept) the ring whose points lie farthest from the straight runs between the kept
// rings' same points is kept while that gap is over `tolerance`; then, while the path turns more than `angle`
// between them, the middle ring. Rings measured as built, dents and all (D-436, D-438).
function thinTs(m) {
  const ts = evenTs(m), curve = loftCurve(m), length = curveLength(curve), rings = new Map();
  const ring = (i) => {
    if (rings.has(i)) return rings.get(i);
    const t = ts[i], r = loftRing(m, t), f = loftFrame(curve, t), n = r.length, round = [0];
    for (let j = 1; j <= n; j++) round.push(round[j - 1] + dist(r[j % n], r[j - 1]));
    const pts = r.map(([u, v], j) => {
      let d = 0;
      for (const q of m.dents ?? []) {
        const uu = round[n] > 0 ? round[j] / round[n] : j / n, du = ((((uu - q.u) % 1) + 1.5) % 1) - 0.5;
        const sd = JM.hypot(((t - q.t) * length) / q.radius[0], (du * round[n]) / q.radius[1]);
        if (sd < 1) d += q.depth * FALL[q.falloff](sd);
      }
      const a = r[(j + n - 1) % n], b = r[(j + 1) % n], o = norm([b[1] - a[1], a[0] - b[0], 0]); // outward: the ring runs counter-clockwise
      return [0, 1, 2].map((k) => f.p[k] + (u - d * o[0]) * f.x[k] + (v - d * o[1]) * f.y[k]);
    });
    rings.set(i, { pts, z: f.z });
    return rings.get(i);
  };
  const gap = (p, a, b) => { const ab = sub(b, a), l2 = dot(ab, ab), s = l2 > 0 ? Math.min(1, Math.max(0, dot(sub(p, a), ab) / l2)) : 0; return dist(p, add3(a, scale(ab, s))); };
  const turn = (a, b) => { let s = 0; for (let i = a; i < b; i++) s += JM.acos(Math.min(1, Math.max(-1, dot(ring(i).z, ring(i + 1).z)))) * 180 / Math.PI; return s; };
  const keep = new Set([0, ts.length - 1, ...m.sections.map((x) => ts.indexOf(x.t))]);
  const span = (a, b) => {
    if (b - a < 2) return;
    let worst = -1, we = -1;
    if (m.tolerance) for (let i = a + 1; i < b; i++) {
      const A = ring(a).pts, B = ring(b).pts, e = Math.max(...ring(i).pts.map((p, j) => gap(p, A[j], B[j])));
      if (e > we) { we = e; worst = i; }
    }
    const k = m.tolerance && we > m.tolerance ? worst : m.angle && turn(a, b) > m.angle ? (a + b) >> 1 : -1;
    if (k < 0) return;
    keep.add(k); span(a, k); span(k, b);
  };
  const fixed = [...keep].sort((x, y) => x - y);
  for (let i = 0; i + 1 < fixed.length; i++) span(fixed[i], fixed[i + 1]);
  return [...keep].sort((x, y) => x - y).map((i) => ts[i]);
}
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
const LOFT_RINGS = new WeakMap(); // per evaluated loft: what every ring shares (sections sorted, spans, winding)
function loftRing(m, t) {
  let L = LOFT_RINGS.get(m);
  if (!L) { const sorted = [...m.sections].sort((a, b) => a.t - b.t); L = { sorted, spans: edgeSpans(sorted, m.sides), ccw: area(outline(sorted[0].points)) > 0 }; LOFT_RINGS.set(m, L); }
  const { points, twist } = blendAt(L.sorted, m.blend, t, m.closed), ring = turn(scaled(resample(points, L.spans), scaleAt(m, t)), twist);
  return L.ccw ? ring : [ring[0], ...ring.slice(1).reverse()];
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
  const E = spans.length, edgeOf = spans.flatMap((c, e) => Array(c).fill(e)), faces = [], polys = []; // f62: strip e per section edge, then start and end
  for (let r = 0; r < rows.length - 1; r++) for (let j = 0; j < n; j++) {
    const a = r * w + j, a1 = a + 1, b = a + w, b1 = a1 + w, f = r < r0 ? E : r >= r1 ? E + 1 : edgeOf[j];
    polys.push(faces.length, faces.length); indices.push(a, a1, b1, a, b1, b); faces.push(f, f);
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
    const p0 = faces.length;
    for (let k = 0; k < tris.length; k += 3) { polys.push(p0); indices.push(...(s < 0 ? [tris[k], tris[k + 2], tris[k + 1]] : tris.slice(k, k + 3)).map((i) => first + i)); faces.push(s < 0 ? E : E + 1); }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys), tu, length };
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
const FULL = new WeakMap(); // a section's points as numbers, per points array
function blendAt(sorted, blend, t, closed) {
  // Closed (D-93): the sections go on round the seam, two before t 0 and two after t 1, so t 0 and t 1 blend alike.
  if (closed && sorted.length > 1) {
    const k = sorted.length, sh = (s, d) => ({ ...s, t: s.t + d });
    sorted = [sh(sorted[(k - 2) % k], -1), sh(sorted[k - 1], -1), ...sorted, sh(sorted[0], 1), sh(sorted[1 % k], 1)];
  }
  const n = sorted.length, j = sorted.findIndex((s) => s.t > t);
  // The in handle is blended as its offset from the mirrored out handle, zero for symmetric points, so it leaves
  // the centripetal knots of 4-number sections as they were.
  const nums = (pts) => FULL.get(pts) ?? FULL.set(pts, pts.flatMap((p) => { const [iu, iv] = inHandle(p); return [p[0], p[1], p[2] ?? 0, p[3] ?? 0, iu + (p[2] ?? 0), iv + (p[3] ?? 0)]; })).get(pts);
  const full = (s) => nums(s.points).concat([s.twist]);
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
    : ((B) => at(j - 1, tw).map((c, q) => c + (B[q] - c) * f))(at(j, tw)));
  return out([...mix(false), ...mix(true)]);
}

// Points per edge: `sides` in all, each edge by its mean share of the perimeter over the sections (at least 1).
// D-597: `sides` split over the edges by their count, not their lengths, so a value that changes a section's shape keeps
// every ring's vertex count (a morph needs the same triangles). Edge e gets the vertices between e/E and (e+1)/E of sides.
function edgeSpans(sections, sides) {
  const E = sections[0].points.length, at = (e) => Math.floor((sides * e) / E + 1e-9); // + 1e-9: e/E of sides exact despite float error
  return Array.from({ length: E }, (_, e) => Math.max(1, at(e + 1) - at(e)));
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
// src -> its compiled form, (scope) => value, or null when it does not parse: the interpreter then gives the error, so
// an expression's errors stay as they were, in the order they were met (a name unknown before a syntax error after it).
const COMPILED = new Map();
export function evaluate(src, scope) {
  let f = COMPILED.get(src);
  if (f === undefined) { if (COMPILED.size > 50000) COMPILED.clear(); COMPILED.set(src, (f = compileExpression(src))); } // editing makes new sources forever
  const v = f ? f(scope) : interpret(src, scope);
  if (typeof v !== 'string' && ![v].flat().every(Number.isFinite)) throw new Error(`"${src}": is not a finite number`);
  return v;
}
const noText = (src, args, what) => { const t = args.find((a) => typeof a === 'string'); if (t !== undefined) throw new Error(`"${src}": ${what} takes numbers or colors, not text '${t}'`); return args; };
// A GLSL swizzle: one letter gives a number, four a vec4; letters rgba or xyzw, not both
function swizzle(src, v, s) {
  const set = /^[rgba]+$/.test(s) ? 'rgba' : /^[xyzw]+$/.test(s) ? 'xyzw' : null;
  if (!Array.isArray(v) || !set || (s.length !== 1 && s.length !== 4)) throw new Error(`"${src}": ".${s}" needs a color (vec4) and 1 or 4 of the letters rgba or xyzw`);
  const c = [...s].map((l) => v[set.indexOf(l)]);
  return c.length === 1 ? c[0] : c;
}
const ARITH = { '*': (a, b) => a * b, '/': (a, b) => a / b, '+': (a, b) => a + b, '-': (a, b) => a - b };
// A recipe function (draft f43 Q-2): its body sees its arguments, the parameters, vars and functions
function callUser(src, scope, name, user, args) {
  if (args.length !== user.args.length) throw new Error(`"${src}": ${name} takes ${user.args.length} arguments, got ${args.length}`);
  const s = Object.create(scope[ROOT]);
  user.args.forEach((a, k) => { s[a] = args[k]; });
  try { return evaluate(user.body, s); } catch (err) { throw new Error(`"${src}": in ${name}: ${err.message}`); }
}
// A built-in function f of FUNCS on its evaluated arguments.
function callBuiltin(src, scope, name, f, args) {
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
  if (name === 'distance' || name === 'bound') { // draft f83: the signed distance from a point to a recipe mesh; its box
    const n = name === 'distance' ? 4 : 3;
    if (args.length !== n) throw new Error(`"${src}": ${name} takes a mesh and ${n - 1} numbers (${name === 'distance' ? 'x, y, z' : 'axis 0..2, f: 0 min, 0.5 centre, 1 max'}), got ${args.length} arguments`);
    if (args.slice(1).some((a) => typeof a !== 'number')) throw new Error(`"${src}": ${name} takes numbers after the mesh`);
    if (!scope[HIT]) throw new Error(`"${src}": ${name} needs a document`);
    try { return scope[HIT](args[0], name === 'distance' ? args.slice(1) : args[1], args[2], name); } catch (err) { throw new Error(`"${src}": ${err.message}`); }
  }
  const arity = name === 'atan' ? [1, 2] : name === 'hash' ? [1, 2, 3] : [f.length];
  if (!arity.includes(args.length)) throw new Error(`"${src}": ${name} takes ${arity.join(' or ')} arguments, got ${args.length}`);
  noText(src, args, name);
  if (name === 'roman') { // D-212: standard subtractive form, 1..3999
    const n = args[0];
    if (!Number.isInteger(n) || n < 1 || n > 3999) throw new Error(`"${src}": roman takes a whole number 1..3999, got ${n}`);
    return f(n);
  }
  if (name === 'vec4' && args.some(Array.isArray)) throw new Error(`"${src}": vec4 takes 4 numbers`);
  if (name === 'hash' && args.some(Array.isArray)) throw new Error(`"${src}": hash takes numbers, not a color (vec4)`); // D-95: scalars only
  return name === 'vec4' || name === 'hash' ? f(...args) : each(f, args);
}
// Draft f97: a points parameter in a scope, its value refused by expressions, path_length(p) its curve's length in metres
const isPointsValue = (v) => Array.isArray(v) && Array.isArray(v[0]);
const pointsRefused = (src, t) => `"${src}": "${t}" is a points parameter: only a path takes it, as "path": "${t}"`;
function pathLength(src, scope, p) {
  try { const pr = pathOf(scope[p], false, scope, ''); return curveLength(loftCurve({ ...pr, closed: false })); }
  catch (e) { throw new Error(`"${src}": path_length(${p}): ${e.message}`); }
}
// D-212: name(p), a choice parameter's option name
function optionName(src, scope, p) {
  if (!scope[CHOICES]?.[p]) throw new Error(`"${src}": name takes a choice parameter`);
  return scope[CHOICES][p][scope[p]];
}
// Draft f21: a comparison of two numbers is 1 or 0, as a bool parameter (D-47). Draft f24 (D-115): a side of == or !=
// may be text (D-212: any text value) or a lone choice parameter. `more`: another comparison follows (an error).
function compareSides(src, a, op, b, more) {
  if (a.text !== undefined || b.text !== undefined) {
    if (op !== '==' && op !== '!=') throw new Error(`"${src}": ${op} compares numbers; text takes == or !=`);
    const name = (x, o) => {
      if (x.text !== undefined) return x.text;
      if (!x.choice) throw new Error(`"${src}": text compares with text or a choice parameter, not a number or color`);
      if (!x.options.includes(o.text)) throw new Error(`"${src}": "${o.text}" is not an option of ${x.choice} (${JSON.stringify(x.options)})`);
      return x.options[x.index];
    };
    const eq = name(a, b) === name(b, a);
    if (more) throw new Error(`"${src}": a comparison of a comparison needs parentheses`);
    return (op === '==') === eq ? 1 : 0;
  }
  if (a.choice) a = a.index;
  if (b.choice) b = b.index;
  if (Array.isArray(a) || Array.isArray(b)) throw new Error(`"${src}": ${op} compares numbers, not a color (vec4)`);
  if (more) throw new Error(`"${src}": a comparison of a comparison needs parentheses`);
  return CMP[op](a, b) ? 1 : 0;
}
const sideOf = (v) => (typeof v === 'string' ? { text: v } : v);
const sideValue = (a) => (a.choice ? a.index : a.text ?? a);
// A side's tokens are one lone name: then it may be a choice parameter (decided at evaluation, by the scope).
const loneAt = (toks, i) => { const nx = toks[i + 1]; return nx === undefined || nx in CMP || nx === ')' || nx === ','; };

// The interpreter: an expression's value read straight off its tokens. Used for the sources that do not compile.
function interpret(src, scope) {
  let toks = TOKS.get(src);
  if (!toks) { if (TOKS.size > 50000) TOKS.clear(); TOKS.set(src, (toks = src.match(TOKENS) ?? [])); }
  let i = 0;
  const peek = () => toks[i], take = () => toks[i++];
  const atom = () => {
    if (peek() === '-') { take(); return each((x) => -x, noText(src, [atom()], 'unary -')); }
    let v = primary();
    while (peek() === '.') { take(); v = swizzle(src, v, take() ?? ''); }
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
      if (isPointsValue(scope[t])) throw new Error(pointsRefused(src, t)); // draft f97
      return scope[t]; // a row's text is a string (D-112)
    }
    throw new Error(`"${src}": unexpected "${t}"`);
  };
  const args = (name) => {
    const out = [];
    if (peek() !== ')') do out.push(compare()); while (peek() === ',' && take());
    if (take() !== ')') throw new Error(`"${src}": missing ) after ${name}(`);
    return out;
  };
  const call = (name) => {
    const user = scope[USER]?.[name];
    if (user) { take(); return callUser(src, scope, name, user, args(name)); }
    const f = Object.hasOwn(FUNCS, name) ? FUNCS[name] : undefined;
    if (!f) throw new Error(`"${src}": unknown function "${name}"`);
    take(); // (
    if (name === 'name') { const p = take(); if (!scope[CHOICES]?.[p] || take() !== ')') throw new Error(`"${src}": name takes a choice parameter`); return optionName(src, scope, p); }
    if (name === 'path_length') { const p = take(); if (p === undefined || !(p in scope) || !isPointsValue(scope[p]) || take() !== ')') throw new Error(`"${src}": path_length takes a points parameter`); return pathLength(src, scope, p); }
    return callBuiltin(src, scope, name, f, args(name));
  };
  const product = () => { let v = atom(); while (peek() === '*' || peek() === '/') { const o = take(); v = each(ARITH[o], noText(src, [v, atom()], o)); } return v; };
  const sum = () => {
    let v = product();
    while (peek() === '+' || peek() === '-') {
      const o = take(), w = product();
      if (o === '+' && typeof v === 'string' && typeof w === 'string') v += w; // D-212: + joins two texts
      else v = each(ARITH[o], noText(src, [v, w], o));
    }
    return v;
  };
  const side = () => {
    const t = peek(), lone = loneAt(toks, i) && scope[CHOICES]?.[t];
    if (lone) { take(); return { choice: t, options: scope[CHOICES][t], index: scope[t] }; }
    return sideOf(sum());
  };
  const compare = () => {
    const a = side();
    if (!(peek() in CMP)) return sideValue(a);
    const op = take(), b = side();
    return compareSides(src, a, op, b, peek() in CMP);
  };
  const v = compare();
  if (i < toks.length) throw new Error(`"${src}": unexpected "${toks[i]}"`);
  return v;
}

// The same grammar, parsed once into closures over the scope; null when the source does not parse. Evaluation goes
// left to right as the interpreter's does, so values and the errors met while evaluating are the same.
function compileExpression(src) {
  const toks = src.match(TOKENS) ?? [], FAIL = {};
  let i = 0;
  const peek = () => toks[i], take = () => toks[i++], fail = () => { throw FAIL; };
  const atom = () => {
    if (peek() === '-') { take(); const a = atom(); return (s) => each((x) => -x, noText(src, [a(s)], 'unary -')); }
    let v = primary();
    while (peek() === '.') { take(); const w = v, l = take() ?? ''; v = (s) => swizzle(src, w(s), l); }
    return v;
  };
  const primary = () => {
    const t = take();
    if (t === undefined) fail();
    if (t === '(') { const v = compare(); if (take() !== ')') fail(); return v; }
    if (/^\.?\d/.test(t)) { const n = Number(t); return () => n; }
    if (t[0] === "'" && t.length > 1) { const x = t.slice(1, -1); return () => x; }
    if (/^[a-z_]/i.test(t)) {
      if (peek() === '(') return call(t);
      if (Object.hasOwn(CONSTS, t)) { const c = CONSTS[t]; return () => c; }
      return (s) => { if (!(t in s)) throw new Error(`"${src}": unknown name "${t}"`); if (isPointsValue(s[t])) throw new Error(pointsRefused(src, t)); return s[t]; };
    }
    return fail();
  };
  const call = (name) => {
    take(); // (
    if (name === 'name') { // no recipe function takes a built-in's name
      const p = take();
      if (take() !== ')') fail();
      return (s) => optionName(src, s, p);
    }
    if (name === 'path_length') { // draft f97
      const p = take();
      if (p === undefined || take() !== ')') fail();
      return (s) => { if (!(p in s) || !isPointsValue(s[p])) throw new Error(`"${src}": path_length takes a points parameter`); return pathLength(src, s, p); };
    }
    const as = [];
    if (peek() !== ')') do as.push(compare()); while (peek() === ',' && take());
    if (take() !== ')') fail();
    const f = Object.hasOwn(FUNCS, name) ? FUNCS[name] : undefined;
    return (s) => {
      const user = s[USER]?.[name];
      if (user) return callUser(src, s, name, user, as.map((g) => g(s)));
      if (!f) throw new Error(`"${src}": unknown function "${name}"`);
      return callBuiltin(src, s, name, f, as.map((g) => g(s)));
    };
  };
  const product = () => {
    let v = atom();
    while (peek() === '*' || peek() === '/') { const o = take(), a = v, b = atom(); v = (s) => { const x = a(s); return each(ARITH[o], noText(src, [x, b(s)], o)); }; }
    return v;
  };
  const sum = () => {
    let v = product();
    while (peek() === '+' || peek() === '-') {
      const o = take(), a = v, b = product();
      v = (s) => {
        const x = a(s), w = b(s);
        if (o === '+' && typeof x === 'string' && typeof w === 'string') return x + w; // D-212: + joins two texts
        return each(ARITH[o], noText(src, [x, w], o));
      };
    }
    return v;
  };
  const side = () => {
    const t = peek(), lone = loneAt(toks, i), v = sum();
    if (!lone) return (s) => sideOf(v(s));
    return (s) => { const o = s[CHOICES]?.[t]; return o ? { choice: t, options: o, index: s[t] } : sideOf(v(s)); };
  };
  const compare = () => {
    const a = side();
    if (!(peek() in CMP)) return (s) => sideValue(a(s));
    const op = take(), b = side();
    if (peek() in CMP) fail(); // a comparison of a comparison: the interpreter says so, after what comes before
    return (s) => { const x = a(s); return compareSides(src, x, op, b(s), false); };
  };
  try {
    const v = compare();
    return i < toks.length ? null : v;
  } catch (e) { if (e === FAIL) return null; throw e; }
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
// A soup's ray preparation, kept on it, with the box round all its blocks.
function prepOf(sp) {
  if (!sp.prep) {
    const p = { ...hitPrep(sp), open: sp.open }, all = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let b = 0; b < p.box.length; b += 6) for (let q = 0; q < 3; q++) { all[q] = Math.min(all[q], p.box[b + q]); all[3 + q] = Math.max(all[3 + q], p.box[b + 3 + q]); }
    sp.prep = { ...p, all };
  }
  return sp.prep;
}
// Whether o + t d, 0 <= t <= tmax, can meet the box grown by 1e-6 (rayScan grows its blocks' boxes, inside it, by 1e-9):
// false only when no rayScan hit is possible.
function mayHit(all, ox, oy, oz, d, tmax) {
  let t0 = 0, t1 = tmax;
  for (let q = 0; q < 3; q++) {
    const o = q === 0 ? ox : q === 1 ? oy : oz, lo = all[q] - 1e-6, hi = all[3 + q] + 1e-6;
    if (!d[q]) { if (o < lo || o > hi) return false; continue; }
    const a = (lo - o) / d[q], c = (hi - o) / d[q];
    t0 = Math.max(t0, Math.min(a, c)); t1 = Math.min(t1, Math.max(a, c));
    if (t0 > t1) return false;
  }
  return true;
}
const SCENE_FNS = ['hit', 'distance', 'bound']; // draft f43, f83: they read every recipe mesh
// Draft f83 (D-522..D-528): the least distance from p to the mesh's triangles, negative inside a closed mesh (inside:
// the first triangle a ray along INSIDE_RAY meets faces away from it, as drop's overlap test; the ray is oblique so
// that points on a shape's planes of symmetry, as a grid's often are, do not graze its edges).
const INSIDE_RAY = [0.9213, 0.3101, 0.2347];
// Blocks are visited nearest first and skipped once their box lies farther than the best so far.
// `cap`: no farther than this matters; a point farther from every triangle gets ±cap (the sign as above).
function meshDistance({ tri, box, n, closed }, p, cap = Infinity) {
  let best = cap, bk = -1;
  const order = [];
  for (let b = 0; b * HIT_BLOCK < n; b++) {
    const B = 6 * b;
    let dd = 0;
    for (let q = 0; q < 3; q++) { const e = Math.max(box[B + q] - p[q], 0, p[q] - box[B + 3 + q]); dd += e * e; }
    if (dd < best * best) order.push([dd, b]);
  }
  order.sort((x, y) => x[0] - y[0] || x[1] - y[1]); // nearest blocks first: the best shrinks soon
  for (const [dd, b] of order) {
    if (dd >= best * best) break;
    for (let k = b * HIT_BLOCK, end = Math.min(n, k + HIT_BLOCK); k < end; k++) {
      const K = 9 * k, ax = tri[K], ay = tri[K + 1], az = tri[K + 2];
      closestOnTriangleXYZ(p[0], p[1], p[2], ax, ay, az, ax + tri[K + 3], ay + tri[K + 4], az + tri[K + 5], ax + tri[K + 6], ay + tri[K + 7], az + tri[K + 8], CLOSEST);
      const ex = p[0] - CLOSEST[0], ey = p[1] - CLOSEST[1], ez = p[2] - CLOSEST[2];
      if (best > 1e-150 && ex * ex + ey * ey + ez * ez > best * best * (1 + 1e-12)) continue; // surely not nearer (squares far from underflow): the hypot below could not be < best
      const l = JM.hypot(ex, ey, ez);
      if (l < best) { best = l; bk = k; }
    }
  }
  if (bk < 0 && cap === Infinity) return -1;
  if (!closed || best === 0) return best;
  const h = rayScan({ tri, box, n }, p, INSIDE_RAY);
  if (!h) return best;
  const nn = cross([tri[9 * h.k + 3], tri[9 * h.k + 4], tri[9 * h.k + 5]], [tri[9 * h.k + 6], tri[9 * h.k + 7], tri[9 * h.k + 8]]);
  return dot(nn, INSIDE_RAY) > 0 ? -best : best;
}
// Draft f83: the mesh's box on axis a (0 x, 1 y, 2 z) at f (0 its least, 1 its most, between: in between).
function meshBound(g, a, f) {
  if (!(Number.isInteger(a) && a >= 0 && a <= 2)) throw new Error(`bound: the axis must be 0, 1 or 2, is ${a}`);
  let lo = Infinity, hi = -Infinity;
  for (let i = a; i < g.positions.length; i += 3) { lo = Math.min(lo, g.positions[i]); hi = Math.max(hi, g.positions[i]); }
  if (lo > hi) throw new Error('bound: the mesh is empty');
  return lo + (hi - lo) * f;
}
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
  pick: () => {}, name: () => {}, path_length: () => {}, hit: () => {}, distance: () => {}, bound: () => {}, // D-210, D-212, draft f43, f83: worked out in evaluate's call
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
  KEYS_SEEN.on?.([...keep, 'off', '/'], at); // f89: twins are JSON pointers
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
// draft f97: a points parameter's value, [[x, y, z], ...], at least 2 points of finite numbers
const isPoints = (v) => Array.isArray(v) && v.length >= 2 && v.every((q) => Array.isArray(q) && q.length === 3 && q.every((x) => typeof x === 'number' && Number.isFinite(x)));
const POINTS = 'must be a list of at least 2 points [x, y, z]';
const isColor = (c) => Array.isArray(c) && c.length === 4 && c.every((x) => typeof x === 'number' && x >= 0 && x <= 1);
// A recipe slot that sets core slot k: euler sets rotation.
const twin = (x, k) => x[k] ?? (k === 'rotation' ? x.euler : undefined) ?? (k === 'translation' || k === 'rotation' ? x.on : undefined)
  ?? (k === 'name' || k === 'mesh' ? undefined : x.floor) ?? (k === 'rotation' ? x.aim : undefined)
  ?? (k === 'translation' || (k === 'rotation' && x.drop?.align) ? x.drop : undefined); // draft f42 (D-200, D-219), f45 (D-233, D-236)
// A number in a name: whole numbers as integers, others to 6 significant digits.
const fmt = (v) => (Number.isInteger(v) ? String(v) : String(+v.toPrecision(6)));
function need(ok, at, msg) { if (!ok) throw new Error(`${at || '/'}: ${msg}`); }
// Draft f89: tools/make_schema.mjs listens here for every object's allowed keys; nothing else reads it.
export const KEYS_SEEN = { on: null };
function only(o, keys, at) {
  KEYS_SEEN.on?.(keys, at);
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
function operandMesh(g, M, base, pbase = 0) {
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
  const polys = polysOf(g);
  for (let t = 0; t < g.indices.length; t += 3) {
    const ix = det < 0 ? [g.indices[t], g.indices[t + 2], g.indices[t + 1]] : [g.indices[t], g.indices[t + 1], g.indices[t + 2]]; // D-97
    const v = ix.map(at);
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue;
    T.push({ v, c: v.map((k) => P[k].map((x) => x / GRID)), n: ix.map(nor), uv: ix.map((i) => [g.uvs[2 * i], g.uvs[2 * i + 1]]), face: base + g.faces[t / 3], poly: pbase + polys[t / 3], plane: v.map((k) => P[k]) }); // plane: three grid points on it, kept by every piece cut from it (f92)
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
  const onOpen2 = (p, a, b) => { // p strictly between a and b on their line
    if (orient2(a, b, p) !== 0) return false;
    const lt = (u, v, k) => u[k] * v.w < v[k] * u.w, k = a.x * b.w !== b.x * a.w ? 'x' : 'y';
    return lt(a, b, k) ? lt(a, p, k) && lt(p, b, k) : lt(b, p, k) && lt(p, a, k);
  };
  const right = (l) => l.reduce((m, p) => (rightOf(p, m) ? p : m), l[0]);
  let ring = loops[0];
  const holes = loops.slice(1).sort((a, b) => (rightOf(right(a), right(b)) ? -1 : rightOf(right(b), right(a)) ? 1 : 0));
  const dd = (a, b) => (a.d[0] - b.d[0]) ** 2 + (a.d[1] - b.d[1]) ** 2; // an order to try, not a decision
  holes.forEach((hole, hi) => {
    const M = right(hole), edges = [ring, ...holes.slice(hi)].flatMap((l) => l.map((p, k) => [p, l[(k + 1) % l.length]]));
    const near = ring.map((_, k) => k).sort((a, b) => dd(ring[a], M) - dd(ring[b], M) || a - b);
    const pts = [ring, ...holes.slice(hi)].flat();
    const k = near.find((k) => edges.every(([c, d]) => !crosses(M, ring[k], c, d)) && !pts.some((p) => p !== M && p !== ring[k] && onOpen2(p, M, ring[k]))); // f92: nor through a point (it may run through a hole touching only a corner)
    need(k !== undefined, '', 'a hole cannot be joined to the outline');
    const j = hole.indexOf(M);
    ring = [...ring.slice(0, k + 1), ...hole.slice(j), ...hole.slice(0, j), M, ring[k], ...ring.slice(k + 1)];
  });
  const inTri = (p, a, b, c) => orient2(a, b, p) >= 0 && orient2(b, c, p) >= 0 && orient2(c, a, p) >= 0;
  // f92: a point blocks an ear inside it or on its new edge c–a; one on the ear's own edges (a polygon that touches
  // itself, as a hole's bridge does) does not, or near-collinear runs can block every ear
  const blocks = (p, a, b, c) => inTri(p, a, b, c) && (orient2(a, b, p) > 0 || orient2(c, a, p) === 0) && (orient2(b, c, p) > 0 || orient2(c, a, p) === 0);
  const tri = (V, i) => [V[(i + V.length - 1) % V.length], V[i], V[(i + 1) % V.length]];
  const out = [], V = [...ring];
  while (V.length > 3) {
    let cut = V.findIndex((_, i) => { const [a, b, c] = tri(V, i); return orient2(a, b, c) > 0 && !V.some((x) => x !== a && x !== b && x !== c && blocks(x, a, b, c)); });
    if (cut < 0) cut = V.findIndex((_, i) => orient2(...tri(V, i)) === 0); // a flat corner
    need(cut >= 0, '', 'cannot be triangulated (its edges cross)');
    const t = tri(V, cut);
    if (orient2(...t) > 0) out.push(t);
    V.splice(cut, 1);
  }
  if (orient2(...V) > 0) out.push(V);
  return out;
}

// Whether a piece of operand k stays, by where it lies against each other operand j: inside, outside, or on its
// surface facing the same way or the other way (D-385). As the operands folded left (A op B, then op C, …): of two
// faces on each other facing the same way the first operand's stays; a difference keeps the first operand's pieces
// outside every cutter (or against one, facing away) and a cutter's inside the first and outside the other cutters.
const KEEP = {
  union: (k, j, s) => s === 'out' || (s === 'same' && k < j),
  intersection: (k, j, s) => s === 'in' || (s === 'same' && k < j),
  difference: (k, j, s) => (k === 0 ? s === 'out' || s === 'opposite' : j === 0 ? s === 'in' : s === 'out' || (s === 'same' && k < j)),
};
const RAYS = [[1000n, 371n, 193n], [-229n, 1000n, 411n], [313n, -293n, 1000n], [-1000n, -431n, 271n], [97n, 1000n, -653n]];

// The operands (closed operand meshes) combined by op in one go, no rounding between them (PLAN_PORT A4: a fold
// rounded each step's new corners, and the next step met the slivers that left): a mesh of the same form (faces kept).
// at: the combine's path.
const combineTwo = (A, B, op, at) => combineMany([A, B], op, at);
function combineMany(Ms, op, at) {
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
  const T = Ms.flatMap((M, src) => { const of = M.P.map((p) => pid(p.map(BigInt), 1n)); return M.T.map((t) => ({ ...t, v: t.v.map((i) => of[i]), src })); });
  const G = (i) => PT[i].d; // a grid point's whole numbers
  const rel = (p, q) => PT[p].X.map((x, k) => x * PT[q].w - PT[q].X[k] * PT[p].w); // (p − q) · p.w q.w
  const nrm = T.map(({ v }) => crossB(rel(v[1], v[0]), rel(v[2], v[0])));
  const flatOK = nrm.map((n) => n.some((x) => x !== 0n)); // a triangle with area (snapping can flatten one)
  const orientP = (a, b, c, d) => {
    if (PT[a].w === 1n && PT[b].w === 1n && PT[c].w === 1n && PT[d].w === 1n) return orient3d(G(a), G(b), G(c), G(d));
    // doubles first: each d is within 2⁻⁵¹ M of its point (M the largest coordinate, D the largest difference), so
    // the determinant within 18 · 2⁻⁴⁹ M D² + 48 · 2⁻⁵³ D³ < 10⁻¹² (M + D) D²; nearer 0, exactly
    const p = PT[a].d, q = PT[b].d, r = PT[c].d, o = PT[d].d;
    const ax = p[0] - o[0], ay = p[1] - o[1], az = p[2] - o[2], bx = q[0] - o[0], by = q[1] - o[1], bz = q[2] - o[2], cx = r[0] - o[0], cy = r[1] - o[1], cz = r[2] - o[2];
    const det = ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    const M = Math.max(Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]), Math.abs(q[0]), Math.abs(q[1]), Math.abs(q[2]), Math.abs(r[0]), Math.abs(r[1]), Math.abs(r[2]), Math.abs(o[0]), Math.abs(o[1]), Math.abs(o[2]));
    const D = Math.max(Math.abs(ax), Math.abs(ay), Math.abs(az), Math.abs(bx), Math.abs(by), Math.abs(bz), Math.abs(cx), Math.abs(cy), Math.abs(cz));
    if (Math.abs(det) > 1e-12 * (M + D) * D * D) return det > 0 ? 1 : -1; // NaN (a point too large for doubles) falls through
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
    const R = PT[r].d, A = PT[p].d, Q = PT[q].d;
    for (let k = 0; k < 3; k++) if (R[k] < Math.min(A[k], Q[k]) - 1 || R[k] > Math.max(A[k], Q[k]) + 1) return false; // outside their box (d within a grid step of the value)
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
  const query = boxTree(PT.map((p) => p.d), T);
  for (let i = 0; i < T.length; i++) {
    if (!flatOK[i]) continue;
    const v = T[i].v.map(G), lo = [0, 1, 2].map((a) => Math.min(...v.map((p) => p[a]))), hi = [0, 1, 2].map((a) => Math.max(...v.map((p) => p[a])));
    query(lo, hi, (j) => {
      if (j <= i || T[j].src === T[i].src || !flatOK[j]) return; // each pair of triangles of two operands once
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
  // two segments in one triangle that cross (a mesh the grid rounded can cut itself a little): each split where they do
  const det2 = (a, b, c) => a.x * (b.y * c.w - c.y * b.w) - a.y * (b.x * c.w - c.x * b.w) + a.w * (b.x * c.y - c.x * b.y), crossed = new Set();
  const crossing = (t) => {
    const ks = [...segsOf[t]];
    if (ks.length < 2) return false;
    let more = false;
    const ax = axes(t);
    for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) {
      const pk = ks[i] < ks[j] ? `${ks[i]}#${ks[j]}` : `${ks[j]}#${ks[i]}`;
      if (crossed.has(pk)) continue;
      crossed.add(pk);
      const s = segs.get(ks[i]), u = segs.get(ks[j]), srcs = (g) => new Set([...g.owners].filter((o) => o !== t).map((o) => T[o].src));
      const ss = srcs(s), su = srcs(u);
      if ([u.p, u.q].some((x) => x === s.p || x === s.q) || (ss.size === 1 && su.size === 1 && [...ss][0] === [...su][0])) continue; // one operand's cuts do not cross each other
      if ([0, 1, 2].some((k) => Math.max(PT[s.p].d[k], PT[s.q].d[k]) < Math.min(PT[u.p].d[k], PT[u.q].d[k]) - 1 || Math.max(PT[u.p].d[k], PT[u.q].d[k]) < Math.min(PT[s.p].d[k], PT[s.q].d[k]) - 1)) continue; // boxes apart
      const [a, b, c, d] = [s.p, s.q, u.p, u.q].map((k) => flat(k, ax));
      if (!(orient2(a, b, c) * orient2(a, b, d) < 0 && orient2(c, d, a) * orient2(c, d, b) < 0)) continue;
      const N = det2(c, d, a) * b.w, D = N - det2(c, d, b) * a.w, wp = PT[s.p].w, wq = PT[s.q].w;
      const r = pid(PT[s.p].X.map((x, k) => x * wq * (D - N) + PT[s.q].X[k] * wp * N), wp * wq * D);
      for (const g of [s, u]) if (!g.splits.has(r)) { g.splits.add(r); more = true; }
    }
    return more;
  };
  for (let changed = true, guard = 0; changed; guard++) {
    need(guard < 1000, at, 'could not cut the operands');
    changed = false;
    for (const t of [...busy]) {
      if (crossing(t)) changed = true;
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
  // asks, by its centre, whether it lies on each other operand, else counts that one's triangles a ray crosses.
  const side = (tri) => T[tri].src, bounds = Ms.map(() => [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]), ofSrc = Ms.map(() => []);
  T.forEach((t, k) => { if (!flatOK[k]) return; ofSrc[t.src].push(k); for (const i of t.v) for (let a = 0; a < 3; a++) { const b = bounds[t.src]; b[a] = Math.min(b[a], PT[i].d[a]); b[a + 3] = Math.max(b[a + 3], PT[i].d[a]); } });
  const up = pieces.map((_, i) => i), find = (x) => { while (up[x] !== x) x = up[x] = up[up[x]]; return x; };
  const open = new Map();
  pieces.forEach((pc, i) => pc.v.forEach((p, e) => {
    const k = ekey(p, pc.v[(e + 1) % 3]);
    if (cutEdges.has(k)) return;
    const key = `${k}|${side(pc.tri)}`;
    if (open.has(key)) up[find(i)] = find(open.get(key)); else open.set(key, i);
  }));
  const span = BigInt(Math.max(...PT.filter((p) => p.w === 1n).flatMap((p) => p.d.map(Math.abs)), 1)) * 4n;
  const where = (pc, j) => {
    const [p, q, r] = pc.v.map((i) => PT[i]);
    const X = p.X.map((x, k) => x * q.w * r.w + q.X[k] * p.w * r.w + r.X[k] * p.w * q.w), w = 3n * p.w * q.w * r.w, d = X.map((x) => Number(x) / Number(w)), b = bounds[j];
    if (d.some((x, a) => x < b[a] - 1 || x > b[a + 3] + 1)) return 'out'; // beyond its box
    const pt = PT.push({ X, w, d }) - 1; // the centre: not kept by value, used here only
    const others = ofSrc[j];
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
      const far = PT.push({ X: X.map((x, k) => x + span * dir[k] * w), w, d: d.map((x, k) => x + Number(span * dir[k])) }) - 1;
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
  const status = new Map(), statusOf = (i, j) => { const k = `${find(i)}|${j}`; if (!status.has(k)) status.set(k, where(pieces[i], j)); return status.get(k); };
  const stays = (i) => { const k = side(pieces[i].tri); return Ms.every((_, j) => j === k || KEEP[op](k, j, statusOf(i, j))); };

  // 5. The kept pieces, the cutter's turned inside out in a difference; corners rounded to the grid, points that round
  // to one grid point made one (PLAN_PORT A4: else two corners lie on each other, a pinch), and corners within 1 µm
  // (f92: faces a grid step off one another leave slivers between them; the earliest such corner, f93)
  const id = new Map(), onGrid = new Map(), P2 = [], T2 = [];
  const near = new Map(), cellOf = (g) => g.map((x) => Math.floor(x / 32)); // f92: corners within 16 grid steps (1 µm) made one, the first met
  const at2 = (i) => {
    if (!id.has(i)) {
      const p = PT[i], g = p.X.map((x) => Number(floorDiv(2n * x + p.w, 2n * p.w))), k = g.join();
      if (!onGrid.has(k)) {
        const [cx, cy, cz] = cellOf(g), side = (a, c) => (g[a] - 32 * c < 16 ? -1 : 1); // a corner within 16 steps lies in its cell or the next one on its near side, per axis
        let hit = -1;
        for (const dx of [0, side(0, cx)]) for (const dy of [0, side(1, cy)]) for (const dz of [0, side(2, cz)]) for (const j of near.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) if ((hit < 0 || j < hit) && Math.abs(P2[j][0] - g[0]) <= 16 && Math.abs(P2[j][1] - g[1]) <= 16 && Math.abs(P2[j][2] - g[2]) <= 16) hit = j; // the earliest
        if (hit < 0) { hit = P2.push(g) - 1; const c = `${cx},${cy},${cz}`; if (!near.has(c)) near.set(c, []); near.get(c).push(hit); }
        onGrid.set(k, hit);
      }
      id.set(i, onGrid.get(k));
    }
    return id.get(i);
  };
  pieces.forEach((pc, i) => {
    if (!stays(i)) return;
    const flip = side(pc.tri) > 0 && op === 'difference', t = T[pc.tri], v = (flip ? [pc.v[0], pc.v[2], pc.v[1]] : pc.v).map(at2);
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2] || P2[v[0]].join() === P2[v[1]].join() || P2[v[1]].join() === P2[v[2]].join() || P2[v[0]].join() === P2[v[2]].join()) return; // rounded to nothing
    // corners from their triangle: normals and uvs by barycentric weights
    const c = v.map((k) => P2[k].map((x) => x / GRID)), wts = c.map((p) => barycentric(t.c, p));
    const mix = (vals, b) => vals[0].map((_, k) => b[0] * vals[0][k] + b[1] * vals[1][k] + b[2] * vals[2][k]);
    T2.push({ v, c, n: wts.map((b) => { const x = norm(mix(t.n, b)); return flip ? x.map((y) => -y) : x; }), uv: wts.map((b) => mix(t.uv, b)), face: t.face, poly: pc.v === t.v ? t.poly : undefined, plane: flip ? [t.plane[0], t.plane[2], t.plane[1]] : t.plane });
  });
  // two triangles on the same corners, facing apart (a sliver the rounding closed), both go
  const pair = new Map(), turnOf = (v) => (v[0] < v[1]) + (v[1] < v[2]) + (v[2] < v[0]) === 1; // its turn, as its corners ascend or not
  for (const t of T2) { const k = [...t.v].sort((a, b) => a - b).join(); if (!pair.has(k)) pair.set(k, []); pair.get(k).push(t); }
  for (const ts of pair.values()) if (ts.length === 2 && turnOf(ts[0].v) !== turnOf(ts[1].v)) ts.forEach((t) => { t.gone = true; });
  for (let k = T2.length - 1; k >= 0; k--) if (T2[k].gone) T2.splice(k, 1);
  const way = new Map(); // closed: each edge as often one way as the other (touching operands leave two and two, D-385)
  for (const t of T2) t.v.forEach((p, e) => { const q = t.v[(e + 1) % 3], k = p < q ? `${p},${q}` : `${q},${p}`; way.set(k, (way.get(k) ?? 0) + (p < q ? 1 : -1)); });
  for (const n of way.values()) need(n === 0, at, 'could not combine the operands exactly: the grid left a sliver open (operands that share many planes)');
  // f67 (D-421): a polygon stays one only if each of its triangles is kept whole
  const had = new Map(), kept = new Map();
  for (const t of T) if (t.poly !== undefined) had.set(t.poly, (had.get(t.poly) ?? 0) + 1);
  for (const t of T2) if (t.poly !== undefined) kept.set(t.poly, (kept.get(t.poly) ?? 0) + 1);
  for (const t of T2) if (t.poly !== undefined && kept.get(t.poly) !== had.get(t.poly)) t.poly = undefined;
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
function combineGeometry(m) {
  if (m.op === 'hull') return hullGeometry(m);
  if (m.op === 'minkowski') return minkowskiGeometry(m);
  if (m.op === 'skin') return skinGeometry(m);
  let base = 0, pbase = 0;
  const meshes = m.of.map((o, k) => {
    const g = geometry(o.shape);
    solidCheck(g, `${m.at}/of/${k}`, 'an operand must be closed (D-383)');
    const mesh = operandMesh(g, o.matrix, base, pbase);
    pbase += g.indices.length / 3;
    base += faceNamesOf(o.shape).length;
    return mesh;
  });
  const g = meshOf(meshes.length > 1 ? combineMany(meshes, m.op, m.at) : meshes[0]);
  return g;
}

// Draft f78 (D-487..D-492): the convex hull of the operands' points on the booleans' grid. Points in lexicographic
// order, duplicates dropped; a first tetrahedron from the first point, the next not equal, the next not on their
// line, the next not on their plane (else an error); then each point in order: the faces it sees (orient3d < 0)
// go, and faces from each horizon edge (in the seen face's direction) to the point come in their place. Points on a
// face's plane are inside. Output: each plane (coplanar neighbours) its outline without points on a line, fanned
// from its lowest point: one polygon, flat normals, coordinates in its plane.
function hullGeometry(m) {
  const keys = new Set(), pts = [];
  m.of.forEach((o) => {
    const g = geometry(o.shape), M = o.matrix;
    for (let i = 0; i < g.positions.length; i += 3) {
      const [x, y, z] = [g.positions[i], g.positions[i + 1], g.positions[i + 2]], p = [0, 1, 2].map((a) => Math.floor((M[a] * x + M[4 + a] * y + M[8 + a] * z + M[12 + a]) * GRID + 0.5)), k = p.join();
      if (!keys.has(k)) { keys.add(k); pts.push(p); }
    }
  });
  return gridHull(pts, `${m.at}/of`, (m.uv ?? 'fit') === 'fit');
}
// The hull of grid points (whole numbers), as hullGeometry describes; `at` for a flat input's error.
function gridHull(pts, at, fit) {
  pts.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const P = pts, same = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
  const i0 = 0, i1 = P.findIndex((p) => !same(p, P[i0]));
  const line = (p) => crossB(P[i1].map((x, a) => BigInt(x - P[i0][a])), p.map((x, a) => BigInt(x - P[i0][a]))).some((c) => c !== 0n);
  const i2 = i1 < 0 ? -1 : P.findIndex(line);
  const i3 = i2 < 0 ? -1 : P.findIndex((p) => orient3d(P[i0], P[i1], P[i2], p) !== 0);
  need(i3 >= 0, at, 'is flat: its points lie on one plane, so their hull has no volume');
  const F = [], E = new Map(); // faces [a, b, c], outward: orient3d(a, b, c, inside) > 0; E: a live face's edge a/b → the face
  const face = (a, b, c) => { const k = F.push({ v: [a, b, c], alive: true, pts: [] }) - 1; E.set(`${a}/${b}`, k); E.set(`${b}/${c}`, k); E.set(`${c}/${a}`, k); };
  if (orient3d(P[i0], P[i1], P[i2], P[i3]) > 0) { face(i0, i1, i2); face(i0, i3, i1); face(i1, i3, i2); face(i2, i3, i0); }
  else { face(i0, i2, i1); face(i0, i1, i3); face(i1, i2, i3); face(i2, i0, i3); }
  const used = new Set([i0, i1, i2, i3]);
  // Conflicts (f92): each point waiting keeps one live face it sees; the faces it sees then are the ones joined to that
  // one that it sees (a convex hull's visible faces are connected). A point that sees none is inside for good.
  const sees = (f, i) => orient3d(P[F[f].v[0]], P[F[f].v[1]], P[F[f].v[2]], P[i]) < 0;
  const own = new Int32Array(P.length).fill(-1), place = (i, from) => { own[i] = -1; for (const f of from) if (F[f].alive && sees(f, i)) { F[f].pts.push(i); own[i] = f; return; } };
  P.forEach((_, i) => { if (!used.has(i)) place(i, [0, 1, 2, 3]); });
  // points in a fixed scrambled order (by i · 2654435761 mod 2³², Knuth's multiplier): in sorted order each comes out
  // extreme and the waiting points move again and again; the hull's planes are the same in any order
  const order = P.map((_, i) => i).sort((a, b) => (Math.imul(a, 2654435761) >>> 0) - (Math.imul(b, 2654435761) >>> 0) || a - b), done = new Uint8Array(P.length);
  order.forEach((i) => {
    done[i] = 1;
    const f0 = own[i];
    if (used.has(i) || f0 < 0) return;
    const seen = new Set([f0]);
    for (const stack = [f0]; stack.length;) {
      const f = stack.pop(), v = F[f].v;
      v.forEach((a, q) => { const o = E.get(`${v[(q + 1) % 3]}/${a}`); if (o !== undefined && !seen.has(o) && sees(o, i)) { seen.add(o); stack.push(o); } });
    }
    const gone = [...seen].sort((a, b) => a - b).map((f) => F[f]), dir = new Set(), n0 = F.length;
    for (const f of gone) { f.alive = false; f.v.forEach((a, q) => { const k = `${a}/${f.v[(q + 1) % 3]}`; dir.add(k); E.delete(k); }); }
    for (const f of gone) f.v.forEach((a, q) => { const b = f.v[(q + 1) % 3]; if (!dir.has(`${b}/${a}`)) face(a, b, i); });
    const fresh = Array.from({ length: F.length - n0 }, (_, k) => n0 + k);
    for (const f of gone) for (const j of f.pts) if (!done[j]) place(j, fresh); // a point beyond a face that went sees a new face, if any (they cover what went)
  });
  const T = F.filter((f) => f.alive).map((f) => f.v), byEdge = new Map();
  T.forEach((v, t) => v.forEach((a, q) => byEdge.set(`${a}/${v[(q + 1) % 3]}`, t)));
  const group = new Array(T.length).fill(-1);
  T.forEach((v, t) => { // coplanar neighbours: one polygon, numbered by its first triangle
    if (group[t] >= 0) return;
    group[t] = t;
    for (const stack = [t]; stack.length;) {
      const u = stack.pop();
      T[u].forEach((a, q) => {
        const o = byEdge.get(`${T[u][(q + 1) % 3]}/${a}`);
        if (o !== undefined && group[o] < 0 && T[o].every((x) => orient3d(P[v[0]], P[v[1]], P[v[2]], P[x]) === 0)) { group[o] = t; stack.push(o); }
      });
    }
  });
  const positions = [], normals = [], uvs = [], indices = [], faces = [], polys = [];
  const met = (k) => P[k].map((x) => x / GRID);
  for (const g0 of [...new Set(group)]) {
    const ts = T.map((_, t) => t).filter((t) => group[t] === g0), [a, b, c] = T[g0].map(met), n = norm(cross(sub(b, a), sub(c, a)));
    const up = Math.abs(n[1]) > 0.999999 ? [0, 0, -1] : [0, 1, 0], e1 = norm(cross(up, n)), e2 = cross(n, e1), at = new Map();
    // the plane's outline (its convex boundary, from its lowest point), points exactly on a line dropped, as a fan
    const inner = new Set(ts.flatMap((t) => T[t].map((x, q) => `${x}/${T[t][(q + 1) % 3]}`))), next = new Map();
    for (const t of ts) T[t].forEach((x, q) => { const y = T[t][(q + 1) % 3]; if (!inner.has(`${y}/${x}`)) next.set(x, y); });
    const start = Math.min(...next.keys()), ring = [start];
    for (let k = next.get(start); k !== start; k = next.get(k)) ring.push(k);
    const B = (k) => P[k].map(BigInt), vs = ring.filter((k, j) => { const p = B(ring[(j + ring.length - 1) % ring.length]), q = B(k), r = B(ring[(j + 1) % ring.length]); return crossB(q.map((x, i) => x - p[i]), r.map((x, i) => x - q[i])).some((c) => c !== 0n); });
    const flat = vs.map((k) => { const p = met(k); return [dot(p, e1), dot(p, e2)]; }), uv = planarUv(flat, fit), p0 = faces.length;
    vs.forEach((k, j) => { at.set(k, positions.length / 3); positions.push(...met(k)); normals.push(...n); uvs.push(...uv[j]); });
    for (let j = 1; j + 1 < vs.length; j++) { indices.push(at.get(vs[0]), at.get(vs[j]), at.get(vs[j + 1])); faces.push(0); polys.push(p0); }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys) };
}
// Draft f92 (D-579..D-584): a closed shape (an operand mesh) cut into convex parts, exactly: while a connected part has
// a reflex edge (the far corner of the triangle beside it more than 1 µm outside the other's plane, exact; a piece's
// plane is the one of the triangle it was cut from), the part is cut by that plane: intersected (§5.12, exact) with each half-space, a prism with one face in the
// plane (corners on the grid, from a reduced basis of the plane's grid points). The first reflex edge in triangle
// order goes first. Each convex part's points; more than 256 parts is an error.
const CONVEX_PARTS = 256, REFLEX_TOL = 16n, CONVEX_OF = new Map(); // CONVEX_OF: a shape's parts by [shape, placing], the newest 64 // 16 grid steps ≈ 0.95 µm, as convex to 1 µm
function convexParts(mesh, at) {
  const out = [], todo = [{ H: [], part: mesh }]; // the half-spaces cutting a part out of the shape, and the part
  while (todo.length) {
    const { H, part } = todo.pop();
    if (!part.T.length) continue;
    const cut = reflexPlane(part);
    if (cut) {
      for (const side of [1, -1]) { // cut from the part (small, fast); where the grid's rounding left that too thin to cut, the shape cut by every half-space in one pass
        const H2 = [...H, [cut, side]];
        let next;
        try { next = combineMany([part, halfSpace(mesh, cut, side)], 'intersection', at); } catch { next = combineMany([mesh, ...H2.map(([c, sd]) => halfSpace(mesh, c, sd))], 'intersection', at); }
        todo.push({ H: H2, part: next });
      }
      continue;
    }
    for (const c of components(part)) out.push([...new Set(c.T.flatMap((t) => t.v))].map((i) => part.P[i]));
    need(out.length <= CONVEX_PARTS, at, `is cut into more than ${CONVEX_PARTS} convex parts`);
  }
  // points of different parts within 16 grid steps of one another made one, the first met (parts in order, points in
  // order): cuts that meet near one line leave corners a step or two apart, and their sums would leave slivers
  const seen = new Map(), cell = (p) => p.map((x) => Math.floor(x / 32));
  return out.map((pts) => pts.map((p) => {
    const [cx, cy, cz] = cell(p);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (const q of seen.get(`${cx + dx},${cy + dy},${cz + dz}`) ?? []) if (Math.abs(q[0] - p[0]) <= 16 && Math.abs(q[1] - p[1]) <= 16 && Math.abs(q[2] - p[2]) <= 16) return q;
    const k = `${cx},${cy},${cz}`;
    if (!seen.has(k)) seen.set(k, []);
    seen.get(k).push(p);
    return p;
  }));
}
// A mesh's connected parts (triangles joined by corners).
function components({ P, T }) {
  const up = P.map((_, i) => i), root = (i) => (up[i] === i ? i : (up[i] = root(up[i])));
  for (const t of T) { up[root(t.v[1])] = root(t.v[0]); up[root(t.v[2])] = root(t.v[0]); }
  const by = new Map();
  for (const t of T) { const r = root(t.v[0]); if (!by.has(r)) by.set(r, []); by.get(r).push(t); }
  return [...by.values()].map((T2) => ({ P, T: T2 }));
}
// The cut for the deepest reflex edge (the far corner beside it furthest outside the plane of the triangle the piece
// was cut from; its three grid points, so a sliver the grid left never sets a plane; ties: the first in triangle
// order): the plane through the edge's ends and its end plus the two planes' unit normals summed (× 2²⁰, rounded to
// the grid), splitting the reflex angle, else either triangle's plane: the first that leaves corners more than 1 µm on
// both sides (else the next reflex edge); as [a, b, c] (BigInt), or null if none.
function reflexPlane({ P, T }) {
  const B = (i) => P[i].map(BigInt), sb = (x, y) => [x[0] - y[0], x[1] - y[1], x[2] - y[2]], far = new Map(), of = new Map();
  for (const t of T) t.v.forEach((a, e) => { far.set(`${a},${t.v[(e + 1) % 3]}`, t.v[(e + 2) % 3]); of.set(`${a},${t.v[(e + 1) % 3]}`, t); });
  const unit = (t) => { const [a, b, c] = t.plane.map((x) => x.map(BigInt)), n = crossB(sb(b, a), sb(c, a)).map(Number), l = Math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]); return n.map((x) => x / l); };
  const reflex = [];
  for (const t of T) for (let e = 0; e < 3; e++) {
    const key = `${t.v[(e + 1) % 3]},${t.v[e]}`, d = far.get(key);
    if (d === undefined) continue;
    const [a, b, c] = t.plane.map((x) => x.map(BigInt)), n = crossB(sb(b, a), sb(c, a)), h = dotB(n, sb(B(d), a));
    if (h > 0n && h * h > REFLEX_TOL * REFLEX_TOL * dotB(n, n)) reflex.push({ t, e, u: of.get(key), depth: Number(h) / Math.sqrt(Number(dotB(n, n))) });
  }
  reflex.sort((x, y) => y.depth - x.depth); // stable: ties stay in triangle order
  const pts = [...new Set(T.flatMap((t) => t.v))].map(B);
  const splits = ([a, b, c]) => { // corners more than 1 µm on each side, else the cut takes nothing off
    const n = crossB(sb(b, a), sb(c, a)), lim = REFLEX_TOL * REFLEX_TOL * dotB(n, n);
    let lo = false, hi = false;
    for (const p of pts) { const h = dotB(n, sb(p, a)); if (h * h > lim) { if (h > 0n) hi = true; else lo = true; } if (lo && hi) return true; }
    return false;
  };
  for (const { t, e, u } of reflex) {
    const p = B(t.v[e]), q = B(t.v[(e + 1) % 3]), m = unit(t).map((x, k) => BigInt(Math.round((x + unit(u)[k]) * 2 ** 20)));
    const cut = [[p, q, p.map((x, k) => x + m[k])], t.plane.map((x) => x.map(BigInt)), u.plane.map((x) => x.map(BigInt))].find(splits);
    if (cut) return cut;
  }
  return null; // reflex edges that no cut through them splits: within the grid's reach of convex
}
// The half-space on `side` (−1: behind the normal, +1: in front) of plane [a, b, c], as a closed operand mesh covering
// the shape: a square in the plane round a from a reduced basis of its grid points, and the same square moved 4 D
// (D the part's box diagonal, on the grid) along the axis nearest the normal.
function halfSpace({ P, T }, [a, b, c], side) {
  const used = [...new Set(T.flatMap((t) => t.v))].map((i) => P[i]), lo = [0, 1, 2].map((k) => Math.min(...used.map((p) => p[k]))), hi = [0, 1, 2].map((k) => Math.max(...used.map((p) => p[k])));
  const D = Math.ceil(Math.sqrt(lo.reduce((s, x, k) => s + (hi[k] - x) * (hi[k] - x), 0))) + 1;
  const sb = (x, y) => [x[0] - y[0], x[1] - y[1], x[2] - y[2]];
  let p = sb(b, a), q = sb(c, a); // the plane's grid points a + i p + j q, the basis reduced (Lagrange) to short, square-ish steps
  const n = crossB(p, q);
  if (dotB(p, p) > dotB(q, q)) [p, q] = [q, p];
  for (;;) {
    const pp = dotB(p, p), m = floorDiv(2n * dotB(p, q) + pp, 2n * pp);
    q = q.map((c, k) => c - m * p[k]);
    if (dotB(q, q) >= pp) break;
    [p, q] = [q, p];
  }
  const len = (x) => Math.sqrt(Number(dotB(x, x))), Kp = BigInt(Math.ceil((2.4 * D) / len(p)) + 1), Kq = BigInt(Math.ceil((2.4 * D) / len(q)) + 1);
  const sq = [[-1n, -1n], [1n, -1n], [1n, 1n], [-1n, 1n]].map(([s, t]) => a.map((c, k) => c + s * Kp * p[k] + t * Kq * q[k]));
  const ax = n.map((c) => (c < 0n ? -c : c)), k = ax[0] >= ax[1] && ax[0] >= ax[2] ? 0 : ax[1] >= ax[2] ? 1 : 2, push = [0n, 0n, 0n];
  push[k] = BigInt(4 * D) * (n[k] > 0n ? 1n : -1n) * BigInt(side);
  const V = [...sq, ...sq.map((c) => c.map((x, j) => x + push[j]))].map((c) => c.map(Number));
  let F = [[0, 1, 2], [0, 2, 3], [4, 6, 5], [4, 7, 6], [0, 4, 5], [0, 5, 1], [1, 5, 6], [1, 6, 2], [2, 6, 7], [2, 7, 3], [3, 7, 4], [3, 4, 0]];
  const vol = F.reduce((s2, [x, y, z]) => s2 + dotB(V[x].map(BigInt), crossB(V[y].map(BigInt), V[z].map(BigInt))), 0n);
  if (vol < 0n) F = F.map(([x, y, z]) => [x, z, y]);
  const g = { positions: Float64Array.from(V.flat().map((x) => x / GRID)), normals: new Float64Array(24), uvs: new Float64Array(16), indices: Uint32Array.from(F.flat()), faces: new Uint32Array(12) };
  return operandMesh(g, IDENTITY, 0);
}
// Draft f82 (D-515..D-521): the Minkowski sum of the first operand and each later one (a tool), on the grid. A tool
// counts as the convex hull of its points, placed by its own matrix (a tool off its origin moves the result). The
// shape: convex to 1 µm (every point within 1 µm inside every triangle's plane) gives the hull of every sum of a shape
// point and a point of each tool; a union combine is summed part by part (a sum distributes over a union) and the
// sums joined (exact booleans); any other shape is an error. One face, `minkowski`.
function minkowskiGeometry(m) {
  const tools = m.of.slice(1).map((o) => operandMesh(geometry(o.shape), o.matrix, 0).P), fit = (m.uv ?? 'fit') === 'fit';
  const parts = (shape, M, at) => {
    if (shape.type === 'combine' && shape.op === 'union') return shape.of.flatMap((o, k) => parts(o.shape, mul(M, o.matrix), `${at}/of/${k}`));
    const key = JSON.stringify([shape, M]); // f93 Q-1: a shape's parts do not depend on the tool
    if (CONVEX_OF.has(key)) { const c = CONVEX_OF.get(key); CONVEX_OF.delete(key); CONVEX_OF.set(key, c); return c; }
    const c = convexOf(shape, M, at);
    CONVEX_OF.set(key, c);
    if (CONVEX_OF.size > 64) CONVEX_OF.delete(CONVEX_OF.keys().next().value);
    return c;
  };
  const convexOf = (shape, M, at) => {
    const g = geometry(shape), P = [], T = [];
    for (let i = 0; i < g.positions.length; i += 3) { const [x, y, z] = [g.positions[i], g.positions[i + 1], g.positions[i + 2]]; P.push([0, 1, 2].map((a) => M[a] * x + M[4 + a] * y + M[8 + a] * z + M[12 + a])); }
    const det = M[0] * (M[5] * M[10] - M[9] * M[6]) - M[4] * (M[1] * M[10] - M[9] * M[2]) + M[8] * (M[1] * M[6] - M[5] * M[2]);
    for (let t = 0; t < g.indices.length; t += 3) T.push(det < 0 ? [g.indices[t], g.indices[t + 2], g.indices[t + 1]] : [g.indices[t], g.indices[t + 1], g.indices[t + 2]]);
    const convex = T.every((v) => { const c = cross(sub(P[v[1]], P[v[0]]), sub(P[v[2]], P[v[0]])), l = Math.sqrt(dot(c, c)); if (!l) return true; const n = scale(c, 1 / l), d = dot(n, P[v[0]]); return P.every((p) => dot(n, p) - d <= 1e-6); });
    if (convex) return [P.map((p) => p.map((x) => Math.floor(x * GRID + 0.5)))];
    solidCheck(g, at, 'a concave minkowski shape must be closed'); // f92: cut into convex parts
    return convexParts(operandMesh(g, M, 0), at);
  };
  const sums = parts(m.of[0].shape, m.of[0].matrix, `${m.at}/of/0`).map((pts) => {
    for (const B of tools) { const out = new Map(); for (const a of pts) for (const b of B) { const q = [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; out.set(q.join(), q); } pts = [...out.values()]; }
    return gridHull(pts, `${m.at}/of/0`, fit);
  });
  let pbase = 0;
  let acc = sums.map((g) => { const mesh = operandMesh(g, IDENTITY, 0, pbase); pbase += g.indices.length / 3; return mesh; });
  const g = sums.length === 1 ? sums[0] : meshOf(combineMany(acc, 'union', m.at));
  return { ...g, faces: new Uint32Array(g.faces.length) }; // one face (D-519)
}
// Draft f88 (D-550..D-556): one skin over the operands (G2 voxel remesh): Surface Nets (Gibson 1998) on a grid of
// spacing `voxel` over the operands' box grown by voxel + blend, of the field min over the operands of their signed
// distance (meshDistance, negative inside; each must be closed), the min smoothed by `blend` (quadratic smooth min).
// A vertex per cell the surface crosses, at the mean of its edges' crossings (linear); a quad per grid edge it crosses,
// split 0-1-2, 0-2-3, facing out. Normals: the triangles' areas summed at each vertex. One face `skin`, uv 0 (unwrap
// for a texture, §5.5.1). At most 160 cells along an axis.
// A tunnel thinner than a voxel through a cell face leaves an edge with four triangles: its first end is split, one
// copy per fan of triangles joined round it by edges with two, each copy moved voxel / 100 toward its fan's middle.
function untunnel(positions, indices, h) {
  const n = () => positions.length / 3, key = (a, b) => (a < b ? a * 2 ** 26 + b : b * 2 ** 26 + a), count = new Map(), at = new Map();
  for (let t = 0; t < indices.length; t += 3) for (let q = 0; q < 3; q++) {
    const a = indices[t + q], b = indices[t + (q + 1) % 3], k = key(a, b);
    count.set(k, (count.get(k) ?? 0) + 1);
    if (!at.has(a)) at.set(a, []);
    at.get(a).push(t);
  }
  const done = new Set();
  for (const [k, c] of count) {
    const v = Math.floor(k / 2 ** 26);
    if (c <= 2 || done.has(v)) continue;
    done.add(v);
    const ts = at.get(v), up = ts.map((_, i) => i), root = (i) => (up[i] === i ? i : (up[i] = root(up[i])));
    const others = (t) => [0, 1, 2].map((q) => indices[t + q]).filter((x) => x !== v);
    ts.forEach((t, i) => ts.forEach((u, j) => { if (j > i && others(t).some((x) => others(u).includes(x) && count.get(key(v, x)) === 2)) up[root(i)] = root(j); }));
    const fans = new Map();
    ts.forEach((t, i) => { if (!fans.has(root(i))) fans.set(root(i), []); fans.get(root(i)).push(t); });
    if (fans.size < 2) continue;
    const p = positions.slice(3 * v, 3 * v + 3);
    [...fans.values()].forEach((fan, f) => {
      const mid = [0, 1, 2].map((a) => fan.reduce((s, t) => s + [0, 1, 2].reduce((s2, q) => s2 + positions[3 * indices[t + q] + a], 0) / 3, 0) / fan.length);
      const d = norm(sub(mid, p)), w = f === 0 ? v : n();
      if (f > 0) positions.push(0, 0, 0);
      for (let a = 0; a < 3; a++) positions[3 * w + a] = p[a] + (d[a] * h) / 100;
      for (const t of fan) for (let q = 0; q < 3; q++) if (indices[t + q] === v) indices[t + q] = w;
    });
  }
}
const CELL_EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]]; // corner k at (k & 1, k >> 1 & 1, k >> 2)
const CELL_FACES = [[0, 2, 6, 4], [1, 3, 7, 5], [0, 1, 5, 4], [2, 3, 7, 6], [0, 1, 3, 2], [4, 5, 7, 6]]; // each face's corners in turn
function skinGeometry(m) {
  const ops = m.of.map((o, k) => {
    const g = geometry(o.shape), M = o.matrix, P = new Float64Array(g.positions.length);
    solidCheck(g, `${m.at}/of/${k}`, 'a skin operand must be closed');
    for (let i = 0; i < P.length; i += 3) for (let a = 0; a < 3; a++) P[i + a] = M[a] * g.positions[i] + M[4 + a] * g.positions[i + 1] + M[8 + a] * g.positions[i + 2] + M[12 + a];
    const det = M[0] * (M[5] * M[10] - M[9] * M[6]) - M[4] * (M[1] * M[10] - M[9] * M[2]) + M[8] * (M[1] * M[6] - M[5] * M[2]);
    const I = det < 0 ? g.indices.map((_, t) => g.indices[t - (t % 3) + [0, 2, 1][t % 3]]) : g.indices;
    return { ...hitPrep({ positions: P, indices: I }), closed: true, P };
  });
  const { voxel: h, blend: k } = m, lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const o of ops) for (let i = 0; i < o.P.length; i += 3) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], o.P[i + a]); hi[a] = Math.max(hi[a], o.P[i + a]); }
  // the grid starts 0.3183 voxel off the box, so faces on round coordinates do not lie on grid planes (signs at 0 flicker)
  const pad = h + k, N = [0, 1, 2].map((a) => Math.ceil((hi[a] - lo[a] + 2 * pad) / h) + 2), o0 = lo.map((x) => x - pad - 0.3183 * h);
  N.forEach((n, a) => need(n - 1 <= 160, `${m.at}/voxel`, `is too small: ${n - 1} cells along ${'xyz'[a]} (at most 160)`));
  const smin = (a, b) => { if (!k) return Math.min(a, b); const e = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - (e * e * k) / 4; };
  const F = new Float64Array(N[0] * N[1] * N[2]), id = (i, j, l) => (l * N[1] + j) * N[0] + i, X = (i, a) => o0[a] + i * h;
  for (let l = 0; l < N[2]; l++) for (let j = 0; j < N[1]; j++) for (let i = 0; i < N[0]; i++) {
    const p = [X(i, 0), X(j, 1), X(l, 2)];
    F[id(i, j, l)] = ops.reduce((acc, o) => smin(acc, meshDistance(o, p, 2 * pad)), Infinity); // farther than 2 (voxel + blend): its sign is enough
  }
  const inside = (i, j, l) => F[id(i, j, l)] < 0, V = new Map(), positions = [];
  const vert = (i, j, l, e) => { // the cell from grid point (i, j, l) to (i + 1, j + 1, l + 1): a vertex per patch of it (PLAN_PORT A3), the one of its edge e
    const c = id(i, j, l);
    if (!V.has(c)) {
      const f = (k) => F[id(i + (k & 1), j + ((k >> 1) & 1), l + (k >> 2))], cut = CELL_EDGES.map(([a, b]) => (f(a) < 0) !== (f(b) < 0));
      const up = CELL_EDGES.map((_, k) => k), root = (k) => (up[k] === k ? k : (up[k] = root(up[k])));
      for (const ring of CELL_FACES) { // the patches meet across the cell's faces: a face cut at 4 edges pairs them round the corners its centre (the corners' mean) is not with
        const es = ring.map((k, q) => CELL_EDGES.findIndex(([a, b]) => (a === k && b === ring[(q + 1) % 4]) || (b === k && a === ring[(q + 1) % 4])));
        const on = es.filter((k) => cut[k]);
        if (on.length === 2) up[root(on[0])] = root(on[1]);
        else if (on.length === 4) {
          const mid = ring.reduce((sum, k) => sum + f(k), 0) < 0, q0 = (f(ring[0]) < 0) !== mid ? 0 : 1; // ring[q0] stands apart: its two edges are one patch
          up[root(es[(q0 + 3) % 4])] = root(es[q0]); up[root(es[(q0 + 1) % 4])] = root(es[(q0 + 2) % 4]);
        }
      }
      const at = new Map();
      CELL_EDGES.forEach(([a, b], k) => {
        if (!cut[k]) return;
        const r = root(k), pa = [i + (a & 1), j + ((a >> 1) & 1), l + (a >> 2)], pb = [i + (b & 1), j + ((b >> 1) & 1), l + (b >> 2)], fa = f(a), t = fa / (fa - f(b));
        if (!at.has(r)) at.set(r, [0, 0, 0, 0]);
        const s = at.get(r);
        for (let q = 0; q < 3; q++) s[q] += X(pa[q] + (pb[q] - pa[q]) * t, q);
        s[3]++;
      });
      const ids = new Map();
      for (const [r, s] of at) { ids.set(r, positions.length / 3); positions.push(s[0] / s[3], s[1] / s[3], s[2] / s[3]); }
      V.set(c, CELL_EDGES.map((_, k) => (cut[k] ? ids.get(root(k)) : -1)));
    }
    return V.get(c)[e];
  };
  const indices = [];
  for (let l = 1; l < N[2] - 1; l++) for (let j = 1; j < N[1] - 1; j++) for (let i = 1; i < N[0] - 1; i++) {
    const s0 = inside(i, j, l);
    for (const [a, cells] of [[0, [[0, -1, -1], [0, 0, -1], [0, 0, 0], [0, -1, 0]]], [1, [[-1, 0, -1], [-1, 0, 0], [0, 0, 0], [0, 0, -1]]], [2, [[-1, -1, 0], [0, -1, 0], [0, 0, 0], [-1, 0, 0]]]]) {
      const q = [i, j, l]; q[a]++;
      if (q[a] >= N[a] || s0 === inside(...q)) continue;
      const v = cells.map(([di, dj, dl]) => { const c0 = -di | (-dj << 1) | (-dl << 2); return vert(i + di, j + dj, l + dl, CELL_EDGES.findIndex(([x, y]) => x === c0 && y === (c0 | (1 << a)))); });
      if (s0) indices.push(v[0], v[1], v[2], v[0], v[2], v[3]); else indices.push(v[0], v[2], v[1], v[0], v[3], v[2]);
    }
  }
  untunnel(positions, indices, h);
  const normals = new Float64Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map((q) => [positions[3 * indices[t + q]], positions[3 * indices[t + q] + 1], positions[3 * indices[t + q] + 2]]), n = cross(sub(b, a), sub(c, a));
    for (let q = 0; q < 3; q++) for (let e = 0; e < 3; e++) normals[3 * indices[t + q] + e] += n[e];
  }
  for (let v = 0; v < normals.length; v += 3) { const n = norm([normals[v], normals[v + 1], normals[v + 2]]); normals.set(n, v); }
  const nt = indices.length / 3;
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(positions.length / 3 * 2), indices: new Uint32Array(indices), faces: new Uint32Array(nt), polys: Uint32Array.from({ length: nt }, (_, t) => t) };
}
// Draft f63: a combine's record (D-378..D-384): { type: 'combine', op, of: [{ shape, matrix }], at }, with parts for
// the operands' materials, their faces numbered after the operands before them (D-380).
const OPS = ['union', 'difference', 'intersection', 'hull', 'minkowski', 'skin'], COMBINING = [];
function combineShape(c, scope, at, materialNames, recipe) {
  need(isObj(c), at, 'must be an object');
  only(c, ['op', 'of', ...(c.op === 'skin' ? ['voxel', 'blend'] : [])], at);
  need(OPS.includes(c.op), `${at}/op`, `must be one of ${OPS.map((o) => `"${o}"`).join(', ')}`);
  let skin;
  if (c.op === 'skin') { // draft f88 (D-550..D-556)
    const voxel = num(c.voxel, scope, `${at}/voxel`), blend = c.blend === undefined ? 0 : num(c.blend, scope, `${at}/blend`);
    need(voxel > 0, `${at}/voxel`, `must be > 0 (metres: the grid's spacing), is ${voxel}`);
    need(blend >= 0, `${at}/blend`, `must be ≥ 0, is ${blend}`);
    skin = { voxel, blend };
  }
  const least = c.op === 'hull' || c.op === 'skin' ? 1 : 2; // f78 (D-487): a hull of one shape is its convex skin
  need(Array.isArray(c.of) && c.of.length >= least, `${at}/of`, `must be a list of ${least === 1 ? 'one' : 'two'} or more operands`);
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
    if (c.op === 'hull' || c.op === 'minkowski' || c.op === 'skin') return { type: 'combine', op: c.op, of, at, ...skin }; // D-490, D-519, D-555: the operands' materials give way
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
  need(OPS.includes(c.op) && c.op !== 'skin', `${at}/op`, `must be one of ${OPS.filter((o) => o !== 'skin').map((o) => `"${o}"`).join(', ')} (a skin is a mesh's combine, D-556)`);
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
    const m = { type: 'combine', op, of: list, at, ...(op !== 'hull' && op !== 'minkowski' && parts.length && { parts }) }; // D-490, D-519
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
  const positions = [], normals = [], uvs = [], indices = [], faces = [], polys = [], first = new Map(); // t.poly: any key; none: a polygon of its own
  acc.T.forEach((t, k) => {
    for (let q = 0; q < 3; q++) { positions.push(...t.c[q]); normals.push(...t.n[q]); uvs.push(...t.uv[q]); }
    indices.push(indices.length, indices.length + 1, indices.length + 2); faces.push(t.face);
    if (t.poly !== undefined && !first.has(t.poly)) first.set(t.poly, k);
    polys.push(t.poly === undefined ? k : first.get(t.poly));
  });
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys) };
}
// Draft f64 (D-387, D-388): a shape cut by its clips in order; a capping clip on a closed shape intersects it with the
// clip's region (or takes the region away, a box keeping its outside) by the boolean core, the region's faces as one
// face `cap` after the shape's own; on an open shape it cuts as any clip.
function cutGeometry(m) {
  const built = buildGeometry(m);
  let g = built, F = faceNamesOf({ ...m, clip: undefined }).length;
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
  return g.normalMap || !built.normalMap ? g : { ...g, normalMap: built.normalMap }; // a cut keeps the texture coordinates the map was baked for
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
const bevelGeometry = (g, bev, F) => clamped(g, bev.width, (w) => bevelAt(g, bev, F, w));
// build(width), or at the widest width that fits, found by halving (D-397, D-405); g if none does
function clamped(g, width, build) {
  const tryAt = (w) => { try { return build(w); } catch (e) { if (e === TOO_WIDE) return null; throw e; } };
  const full = tryAt(width);
  if (full) return full;
  let lo = 0, hi = width, best = g;
  for (let i = 0; i < 24; i++) { const mid = (lo + hi) / 2, r = tryAt(mid); if (r) { lo = mid; best = r; } else hi = mid; }
  return best;
}
// g's corners welded to 1 µm: points P, and its triangles T ({ v: points, ix: g's indices, face }) less the degenerate
function welded(g) {
  const P = [], ids = new Map(), T = [];
  const id = (i) => { const k = posKey(g.positions, i); if (!ids.has(k)) ids.set(k, P.push([g.positions[3 * i], g.positions[3 * i + 1], g.positions[3 * i + 2]]) - 1); return ids.get(k); };
  for (let t = 0; t < g.indices.length; t += 3) {
    const ix = [g.indices[t], g.indices[t + 1], g.indices[t + 2]], v = ix.map(id);
    if (v[0] !== v[1] && v[1] !== v[2] && v[0] !== v[2]) T.push({ v, ix, face: g.faces[t / 3], t: t / 3 });
  }
  return { P, T };
}
// Loops of points in one plane (xy: point -> [x, y]; outlines counter-clockwise, holes clockwise) as triangles of
// points, each outline with the holes inside it; null if the triangles do not cover the loops' area (crossed loops).
function fillLoops(loops, xy) {
  const area2 = (l) => l.reduce((s, j, i) => { const p = xy(j), q = xy(l[(i + 1) % l.length]); return s + p[0] * q[1] - q[0] * p[1]; }, 0);
  const outers = loops.filter((l) => area2(l) > 0), holes = loops.filter((l) => area2(l) <= 0);
  const inside = (p, l) => { let r = false; for (let i = 0, k = l.length - 1; i < l.length; k = i++) { const a = xy(l[i]), b = xy(l[k]); if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) r = !r; } return r; };
  const out = [];
  let total = 0;
  for (const o of outers) {
    const group = [o, ...holes.filter((h) => inside(xy(h[0]), o) && !outers.some((o2) => o2 !== o && inside(xy(h[0]), o2) && inside(xy(o2[0]), o)))];
    let tris;
    try { tris = triangulate(group.map((l) => l.map(xy))); } catch { return null; } // loops that cross: too wide (the clamp narrows it)
    const ids = group.flat();
    for (let i = 0; i < tris.length; i += 3) { const c = [ids[tris[i]], ids[tris[i + 1]], ids[tris[i + 2]]]; total += area2(c); out.push(c); }
  }
  const want = loops.reduce((s, l) => s + area2(l), 0);
  return Math.abs(total - want) <= 1e-9 * Math.max(1, Math.abs(want)) && want > 0 ? out : null;
}
function bevelAt(g, { edges, segments: n, profile, at }, F, w) {
  const { P, T } = welded(g), polys = polysOf(g);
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
  const out = [], tri = (c, face, nn, uv, poly) => out.push({ i: c, c: c.map((j) => P[j]), face, n: nn, uv, poly });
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
      tri(c, face, t.ix.map((i) => [g.normals[3 * i], g.normals[3 * i + 1], g.normals[3 * i + 2]]), t.ix.map((i) => [g.uvs[2 * i], g.uvs[2 * i + 1]]), `o${polys[t.t]}`);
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
    // texture coordinates: the face's own mapping, from its largest triangle (an affine map of the plane)
    const tb = own[big].t, U = tb.ix.map((i) => [g.uvs[2 * i], g.uvs[2 * i + 1]]), X = tb.v.map(flat2);
    const d1 = sub(X[1], X[0]), d2 = sub(X[2], X[0]), det = d1[0] * d2[1] - d1[1] * d2[0];
    const uvAt = (j) => { const p = sub(flat2(j), X[0]), s = (p[0] * d2[1] - p[1] * d2[0]) / det, r = (d1[0] * p[1] - d1[1] * p[0]) / det; return [0, 1].map((a) => U[0][a] + s * (U[1][a] - U[0][a]) + r * (U[2][a] - U[0][a])); };
    const tris = fillLoops(loops, flat2);
    if (!tris) throw TOO_WIDE;
    for (const c of tris) tri(c, face, [N, N, N], c.map(uvAt), `f${face}`); // f67: the face again one polygon (with holes: its triangles)
  }
  const smooth = [];
  for (const d of chosen) {
    const [a, b] = d.split('/').map(Number), [x, y] = dir.get(`${a}/${b}`) !== undefined ? [prof.get(`${a}/${b}`).slice().reverse(), prof.get(`${b}/${a}`)] : [];
    for (let i = 0; i < n; i++) { const q = `s${smooth.length}`; smooth.push(Object.assign([y[i], x[i], x[i + 1]], { poly: q }), Object.assign([y[i], x[i + 1], y[i + 1]], { poly: q })); } // f67: quads
  }
  extra.forEach(([poly, face], k) => {
    if (face !== F) return; // a face's own fill: with its face above
    const m = poly.length > 3 ? add(scale(poly.reduce((s, j) => add3(s, P[j]), [0, 0, 0]), 1 / poly.length)) : null, q = `c${k}`; // f67: one polygon round its middle
    for (let i = 0; i < poly.length; i++) if (m !== null) smooth.push(Object.assign([m, poly[i], poly[(i + 1) % poly.length]], { poly: q })); else if (i > 0 && i + 1 < poly.length) smooth.push(Object.assign([poly[0], poly[i], poly[i + 1]], { poly: q }));
  });
  const acc = new Map(); // smooth normals over the bevel's own triangles
  for (const c of smooth) { const nt = cross(sub(P[c[1]], P[c[0]]), sub(P[c[2]], P[c[0]])); for (const j of c) acc.set(j, add3(acc.get(j) ?? [0, 0, 0], nt)); }
  for (const c of smooth) tri([...c], F, c.map((j) => norm(acc.get(j))), [[0, 0], [0, 0], [0, 0]], c.poly);
  return meshOf({ T: out });
}
// Draft f90 (D-564..D-570): an inset past the clamp (`"clamp": false`). The region (outline and holes, in the plane's
// e1, e2) shrinks by the exact 2D offset (f79, mitred: `delta` −width), so it may narrow, split into pieces or vanish;
// the ring (region minus what is left) is face F, flat in the plane; what is left keeps its faces, moved `depth`
// along N on straight walls of face F (none at depth 0). Texture coordinates by the face under each triangle.
function insetSplit(loops, xy, under, N, e1, e2, d0, { width, depth, at }, F, P, tri, poly) {
  const json = (l) => l.map((j) => xy(j));
  const outers = loops.filter((l) => area(json(l)) > 0), holes = loops.filter((l) => area(json(l)) <= 0);
  const region = { difference: [outers.length > 1 ? { union: outers.map(json) } : json(outers[0]), ...holes.map(json)] };
  const R = holes.length ? region : region.difference[0];
  let left = (() => { try { return regionOf({ offset: { of: R, delta: -width } }, {}, `${at}/width`); } catch (e) { if (/leaves nothing/.test(e.message)) return []; throw e; } })();
  let ring = left.length ? (() => { try { return regionOf({ difference: [R, regionJson(left)] }, {}, `${at}/width`); } catch (e) { if (/leaves nothing/.test(e.message)) return []; throw e; } })() : regionOf(R, {}, `${at}/width`);
  const rim = loops.flat(), at3 = (p, h) => add3(add3(scale(e1, p[0]), scale(e2, p[1])), scale(N, d0 + h));
  const put = (p, h) => { // a point on the old outline is that point (the grid moved it by up to 2⁻²⁴ m), so the walls beside still meet it
    if (h === 0) for (const j of rim) { const q = xy(j); if (Math.abs(q[0] - p[0]) <= 1e-6 && Math.abs(q[1] - p[1]) <= 1e-6) return j; }
    return P.push(at3(p, h)) - 1;
  };
  const fill = (pc, h, face) => {
    const L = [pc.outline, ...pc.holes].map((l) => l.map((p) => put(p, h)));
    const tris = fillLoops(L, (j) => [dot(P[j], e1), dot(P[j], e2)]);
    need(tris, `${at}/width`, 'leaves a piece that cannot be filled');
    for (const c of tris) { const { t, uv } = under(c); tri(c, face ?? t.face, [N, N, N], uv, `${poly}/${face ?? t.face}`); }
    return L;
  };
  const st = (pcs) => pcs.map((pc) => ({ outline: straightened(flat2(pc.outline)), holes: pc.holes.map((h) => straightened(flat2(h))) })); // no points the booleans left on a line: they would be T-junctions
  ring = st(ring); left = st(left);
  for (const pc of ring) fill(pc, 0, F);
  for (const pc of left) {
    const top = fill(pc, depth);
    if (depth === 0) continue;
    [pc.outline, ...pc.holes].forEach((l, i) => l.forEach((p, q) => { // walls, facing out of what is left
      const r = (q + 1) % l.length, a = put(p, 0), b = put(l[r], 0), at2 = top[i][q], bt = top[i][r];
      const n = norm(scale(cross(sub(P[b], P[a]), N), Math.sign(depth))), len = dist(P[a], P[b]), uv = [[0, 0], [len, 0], [len, Math.abs(depth)], [0, Math.abs(depth)]];
      tri([a, b, bt], F, [n, n, n], [uv[0], uv[1], uv[2]], `w${poly}/${i}/${q}`); tri([a, bt, at2], F, [n, n, n], [uv[0], uv[2], uv[3]], `w${poly}/${i}/${q}`); // (b − a) × depth N: out either way
    }));
  }
}
// Draft f66 (D-398..D-409): each entry in order insets its flat faces. Touching faces in one plane are one region
// (each face its own with `individual`); a region's outline loops (holes too) move `width` into it, where the edges'
// moved lines meet, and `depth` along its normal; the region is triangulated again inside them, each triangle in the
// face under its middle, texture coordinates by that face's mapping; the ring between old and new outline is the face
// `inset` (F), flat per quad, u along the outline, v across. Too wide (an edge would turn round, loops cross): clamped.
function insetGeometry(g, entries, F) {
  for (const e of entries) { const h = g; g = e.split ? insetAt(h, e, F, e.width) : e.width > 0 ? clamped(h, e.width, (w) => insetAt(h, e, F, w)) : insetAt(h, e, F, 0); }
  return g;
}
function insetAt(g, { faces, depth, individual, split, at }, F, w) {
  const { P, T } = welded(g), sel = new Set(faces), S = [], polys = polysOf(g);
  T.forEach((t, k) => { if (sel.has(t.face)) S.push(k); });
  need(S.length, `${at}/faces`, 'reaches no triangles of the shape');
  const area = (t) => cross(sub(P[t.v[1]], P[t.v[0]]), sub(P[t.v[2]], P[t.v[0]]));
  const plane = new Map(); // face -> its normal
  for (const k of S) plane.set(T[k].face, add3(plane.get(T[k].face) ?? [0, 0, 0], area(T[k])));
  const at0 = new Map(); // face -> a point of it
  for (const [f, a] of plane) plane.set(f, norm(a));
  for (const k of S) {
    const t = T[k], N = plane.get(t.face);
    if (!at0.has(t.face)) at0.set(t.face, P[t.v[0]]);
    need(dot(norm(area(t)), N) >= 1 - 1e-9 && t.v.every((j) => Math.abs(dot(sub(P[j], at0.get(t.face)), N)) <= 1e-6), `${at}/faces`,
      `reaches face ${t.face}, which is not flat: only flat faces can be inset`);
  }
  const dir = new Map(); // "a/b" -> the selected triangle with edge a->b
  for (const k of S) T[k].v.forEach((a, q) => dir.set(`${a}/${T[k].v[(q + 1) % 3]}`, dir.has(`${a}/${T[k].v[(q + 1) % 3]}`) ? -1 : k));
  const up = new Map(S.map((k) => [k, k])), root = (k) => { while (up.get(k) !== k) k = up.get(k); return k; };
  for (const k of S) T[k].v.forEach((a, q) => {
    const o = dir.get(`${T[k].v[(q + 1) % 3]}/${a}`), f = T[k].face;
    if (o === undefined || o < 0 || dir.get(`${a}/${T[k].v[(q + 1) % 3]}`) < 0) return;
    if (individual ? T[o].face === f : dot(plane.get(T[o].face), plane.get(f)) >= 1 - 1e-9) { const r1 = root(k), r2 = root(o); if (r1 !== r2) up.set(Math.max(r1, r2), Math.min(r1, r2)); }
  });
  const regions = new Map(); // lowest triangle -> its region's triangles
  for (const k of S) { const r = root(k); if (!regions.has(r)) regions.set(r, []); regions.get(r).push(k); }
  const out = [], add = (p) => P.push(p) - 1, tri = (c, face, n, uv, poly) => out.push({ c: c.map((j) => P[j]), face, n, uv, poly });
  const where = (v) => `[${P[v].map((c) => +c.toFixed(4)).join(', ')}]`;
  const gone = new Set(S);
  T.forEach((t, k) => { if (!gone.has(k)) tri(t.v, t.face, t.ix.map((i) => [g.normals[3 * i], g.normals[3 * i + 1], g.normals[3 * i + 2]]), t.ix.map((i) => [g.uvs[2 * i], g.uvs[2 * i + 1]]), `o${polys[t.t]}`); });
  for (const R of regions.values()) {
    const N = plane.get(T[R[0]].face), ax = Math.abs(N[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], e1 = norm(cross(ax, N)), e2 = cross(N, e1);
    const xy = (j) => [dot(P[j], e1), dot(P[j], e2)];
    const bary = (t, p) => { const [a, b, c] = t.v.map(xy), d1 = sub(b, a), d2 = sub(c, a), det = d1[0] * d2[1] - d1[1] * d2[0], r = sub(p, a), s = (r[0] * d2[1] - r[1] * d2[0]) / det, u = (d1[0] * r[1] - d1[1] * r[0]) / det; return [1 - s - u, s, u]; };
    const under = (c) => { // the region's triangle under a new triangle's middle, and the new corners' uvs by its mapping
      const mid = scale(c.map(xy).reduce((s, p) => [s[0] + p[0], s[1] + p[1]], [0, 0]), 1 / 3);
      const k = R.reduce((b, x) => (Math.min(...bary(T[x], mid)) > Math.min(...bary(T[b], mid)) ? x : b), R[0]), t = T[k], U = t.ix.map((i) => [g.uvs[2 * i], g.uvs[2 * i + 1]]);
      return { t, uv: c.map((j) => { const b = bary(t, xy(j)); return [0, 1].map((a) => b[0] * U[0][a] + b[1] * U[1][a] + b[2] * U[2][a]); }) };
    };
    const count = new Map(), next = new Map(); // the outline: edges not matched by an edge the other way
    for (const k of R) for (let q = 0; q < 3; q++) { const c = T[k].v, a = `${c[q]}/${c[(q + 1) % 3]}`, b = `${c[(q + 1) % 3]}/${c[q]}`; if (count.get(b)) count.set(b, count.get(b) - 1); else count.set(a, (count.get(a) ?? 0) + 1); }
    for (const [d, m] of count) if (m) { const [a, b] = d.split('/').map(Number); need(m === 1 && !next.has(a), `${at}/faces`, `reaches a region whose outline touches itself at ${where(a)}`); next.set(a, b); }
    const loops = [], seen = new Set();
    for (const a of next.keys()) if (!seen.has(a)) { const l = []; for (let j = a; !seen.has(j); j = next.get(j)) { seen.add(j); l.push(j); } loops.push(l); }
    if (split) { insetSplit(loops, xy, under, N, e1, e2, dot(P[loops[0][0]], N), { width: w, depth, at }, F, P, tri, `r${R[0]}`); continue; }
    const inner = loops.map((l) => l.map((v, i) => { // the region is left of each edge, seen from N
      const s1 = cross(N, norm(sub(P[v], P[l[(i + l.length - 1) % l.length]]))), s2 = cross(N, norm(sub(P[l[(i + 1) % l.length]], P[v]))), den = 1 + dot(s1, s2);
      if (w > 0 && !(den > 1e-9)) throw TOO_WIDE; // an outline that turns straight back
      return add(add3(P[v], add3(w > 0 ? scale(add3(s1, s2), w / den) : [0, 0, 0], scale(N, depth))));
    }));
    loops.forEach((l, i) => l.forEach((v, q) => { const b = (q + 1) % l.length; if (!(dot(sub(P[l[b]], P[v]), sub(P[inner[i][b]], P[inner[i][q]])) > 0)) throw TOO_WIDE; }));
    const tris = fillLoops(inner, xy);
    if (!tris) throw TOO_WIDE;
    for (const c of tris) { const { t, uv } = under(c); tri(c, t.face, [N, N, N], uv, `r${R[0]}/${t.face}`); } // f67: the region's part of a face, one polygon
    loops.forEach((l, i) => {
      let u = 0;
      l.forEach((a, q) => {
        const r = (q + 1) % l.length, b = l[r], a2 = inner[i][q], b2 = inner[i][r], len = dist(P[a], P[b]);
        const n = norm(cross(sub(P[b], P[a]), sub(P[b2], P[a]))), uv = [[u, 0], [u + len, 0], [u + len, dist(P[b], P[b2])], [u, dist(P[a], P[a2])]];
        tri([a, b, b2], F, [n, n, n], [uv[0], uv[1], uv[2]], `q${out.length}`); tri([a, b2, a2], F, [n, n, n], [uv[0], uv[2], uv[3]], `q${out.length - 1}`);
        u += len;
      });
    });
  }
  return meshOf({ T: out });
}
// Draft f67 (D-410..D-420): Catmull–Clark, `levels` times, on the cage's polygons (triangles with one polygon number
// whose outline is one simple loop; otherwise each triangle, D-420), with semi-sharp creases (DeRose et al. 1998): an
// edge of sharpness s is split at its middle while s >= 1, blended by s below 1, its halves s − 1; a vertex with two
// sharp edges follows them (6v + a + b) / 8, with more stays, blended by their mean sharpness below 1. Open borders are
// infinitely sharp, a corner with two border edges and no others stays (edgeAndCorner, D-416). Texture coordinates
// are linear in each polygon (D-417); each polygon keeps its face (D-419). Normals: averaged, split along edges whose
// sharpness reached the last level (D-418).
function subdivideGeometry(g, { levels, creases, at }) {
  const { P, T } = welded(g), pg = polysOf(g), where = (v) => `[${P[v].map((c) => +c.toFixed(4)).join(', ')}]`;
  const uvOf = (t, q) => [g.uvs[2 * t.ix[q]], g.uvs[2 * t.ix[q] + 1]];
  const groups = new Map();
  for (const t of T) { const k = pg[t.t]; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
  let polys = [];
  for (const ts of groups.values()) {
    const next = new Map(), count = new Map(), uv = new Map();
    for (const t of ts) for (let q = 0; q < 3; q++) {
      const a = t.v[q], b = t.v[(q + 1) % 3];
      if (!uv.has(a)) uv.set(a, uvOf(t, q));
      if (count.get(`${b}/${a}`)) count.set(`${b}/${a}`, count.get(`${b}/${a}`) - 1); else count.set(`${a}/${b}`, (count.get(`${a}/${b}`) ?? 0) + 1);
    }
    let simple = true;
    for (const [d, m] of count) if (m) { const [a, b] = d.split('/').map(Number); if (m > 1 || next.has(a)) simple = false; next.set(a, b); }
    const loop = [];
    if (simple && next.size) for (let j = next.keys().next().value; loop.length <= next.size && !(loop.length && j === loop[0]); j = next.get(j)) loop.push(j);
    if (simple && loop.length === next.size && loop.length >= 3) polys.push({ v: loop, uv: loop.map((j) => uv.get(j)), face: ts[0].face });
    else for (const t of ts) polys.push({ v: t.v, uv: [0, 1, 2].map((q) => uvOf(t, q)), face: t.face });
  }
  const ekey = (a, b) => (a < b ? `${a}/${b}` : `${b}/${a}`);
  let pts = P, sharp = new Map(); // edge -> sharpness left: Infinity a border, -Infinity none
  const edgesOf = () => {
    const E = new Map();
    polys.forEach((p, i) => p.v.forEach((a, q) => { const b = p.v[(q + 1) % p.v.length], k = ekey(a, b); if (!E.has(k)) E.set(k, { a, b, ps: [] }); E.get(k).ps.push(i); }));
    return E;
  };
  let E = edgesOf();
  const used = creases.map(() => false), by = new Map();
  for (const [k, e] of E) {
    need(e.ps.length <= 2, at, `the shape is not one surface at ${where(e.a)}: an edge of more than two polygons`);
    if (e.ps.length === 1) { sharp.set(k, Infinity); continue; }
    const f = polys[e.ps[0]].face, h = polys[e.ps[1]].face;
    sharp.set(k, -Infinity);
    if (f === h) continue; // inside one face: no name (D-392)
    creases.forEach((c, j) => {
      if (!((c.A.includes(f) && c.B.includes(h)) || (c.A.includes(h) && c.B.includes(f)))) return;
      used[j] = true;
      need(!by.has(k), c.at, `reaches an edge at ${where(e.a)} that "${by.get(k)}" reaches already`);
      by.set(k, c.at.split('/').pop()); sharp.set(k, c.s);
    });
  }
  used.forEach((u, j) => need(u, creases[j].at, 'meets no edge of the shape: those faces do not touch'));
  const avg = (list) => scale(list.reduce(add3, [0, 0, 0]), 1 / list.length), lerp = (a, b, s) => add3(a, scale(sub(b, a), s));
  for (let level = 0; level < levels; level++) {
    const fp = polys.map((p) => avg(p.v.map((j) => pts[j]))), np = pts.slice(), ep = new Map(), nsharp = new Map();
    const around = pts.map(() => []); // vertex -> its edges
    for (const [k, e] of E) {
      const s = sharp.get(k), mid = scale(add3(pts[e.a], pts[e.b]), 0.5);
      around[e.a].push(k); around[e.b].push(k);
      const smooth = e.ps.length === 2 ? avg([pts[e.a], pts[e.b], fp[e.ps[0]], fp[e.ps[1]]]) : mid;
      ep.set(k, np.push(s >= 1 ? mid : s > 0 ? lerp(smooth, mid, s) : smooth) - 1);
    }
    pts.forEach((V, v) => {
      const ks = around[v];
      if (!ks.length) return;
      const hard = ks.filter((k) => sharp.get(k) > 0), border = ks.filter((k) => sharp.get(k) === Infinity);
      const ps = [...new Set(ks.flatMap((k) => E.get(k).ps))], n = ks.length;
      const soft = border.length ? V : scale(add3(add3(avg(ps.map((i) => fp[i])), scale(avg(ks.map((k) => { const e = E.get(k); return scale(add3(pts[e.a], pts[e.b]), 0.5); })), 2)), scale(V, n - 3)), 1 / n);
      let rule = soft;
      if (border.length === 2 && n === 2) rule = V; // a corner of the border
      else if (hard.length === 2) { const o = hard.map((k) => { const e = E.get(k); return pts[e.a === v ? e.b : e.a]; }); rule = scale(add3(scale(V, 6), add3(o[0], o[1])), 1 / 8); }
      else if (hard.length > 2) rule = V;
      const vs = hard.length >= 2 ? hard.reduce((s, k) => s + sharp.get(k), 0) / hard.length : 0;
      np[v] = hard.length < 2 ? soft : vs >= 1 ? rule : lerp(soft, rule, vs);
    });
    const fid = fp.map((p) => np.push(p) - 1), next = [];
    const avg2 = (l) => [0, 1].map((a) => l.reduce((x, u) => x + u[a], 0) / l.length); // texture coordinates
    polys.forEach((p, i) => {
      const m = p.v.length, cuv = avg2(p.uv);
      for (let q = 0; q < m; q++) {
        const a = p.v[q], b = p.v[(q + 1) % m], z = p.v[(q + m - 1) % m];
        const e1 = ep.get(ekey(a, b)), e0 = ep.get(ekey(z, a)), mid = (x, y) => avg2([x, y]);
        next.push({ v: [a, e1, fid[i], e0], uv: [p.uv[q], mid(p.uv[q], p.uv[(q + 1) % m]), cuv, mid(p.uv[(q + m - 1) % m], p.uv[q])], face: p.face });
        const s = sharp.get(ekey(a, b));
        nsharp.set(ekey(a, e1), s === Infinity ? s : s - 1); nsharp.set(ekey(e1, b), s === Infinity ? s : s - 1);
        nsharp.set(ekey(e1, fid[i]), -Infinity);
      }
    });
    pts = np; polys = next; sharp = nsharp; E = edgesOf();
  }
  // triangles, each quad split 0-2; normals averaged per vertex over the corners not parted by a sharp edge
  const tris = polys.flatMap((p, i) => [[0, 1, 2], [0, 2, 3]].map((c) => ({ v: c.map((q) => p.v[q]), uv: c.map((q) => p.uv[q]), face: p.face, poly: i })));
  const corner = new Map(), up = [], root = (x) => { while (up[x] !== x) x = up[x] = up[up[x]]; return x; };
  tris.forEach((t, k) => t.v.forEach((v, q) => { up.push(up.length); corner.set(`${k}/${q}`, up.length - 1); }));
  const byEdge = new Map();
  tris.forEach((t, k) => t.v.forEach((a, q) => { const b = t.v[(q + 1) % 3], key = ekey(a, b); if (!byEdge.has(key)) byEdge.set(key, []); byEdge.get(key).push([k, q]); }));
  for (const [key, list] of byEdge) {
    if (list.length !== 2 || sharp.get(key) >= 0) continue; // a border, or a crease sharp to the end
    const [[k1, q1], [k2, q2]] = list, a1 = tris[k1].v[q1], b1 = tris[k1].v[(q1 + 1) % 3];
    for (const v of [a1, b1]) { const x = root(corner.get(`${k1}/${tris[k1].v.indexOf(v)}`)), y = root(corner.get(`${k2}/${tris[k2].v.indexOf(v)}`)); if (x !== y) up[Math.max(x, y)] = Math.min(x, y); }
  }
  const sum = new Map();
  tris.forEach((t, k) => { const n = cross(sub(pts[t.v[1]], pts[t.v[0]]), sub(pts[t.v[2]], pts[t.v[0]])); t.v.forEach((_, q) => { const r = root(corner.get(`${k}/${q}`)); sum.set(r, add3(sum.get(r) ?? [0, 0, 0], n)); }); });
  return meshOf({ T: tris.map((t, k) => ({ c: t.v.map((j) => pts[j]), n: t.v.map((_, q) => norm(sum.get(root(corner.get(`${k}/${q}`))))), uv: t.uv, face: t.face, poly: t.poly })) });
}
// Draft f68 (D-423..D-430): each deformer in order, a map of space in the shape's frame. Along the axis a (from
// `origin`) s, across it u and v as a loft's section lies (v up made square to a, −z when a is y; u = v × a). Bend
// (Barr 1984): the range [from, to] (default the shape's extent along a) becomes an arc of `bend` degrees toward
// `toward`, radius (to − from) / angle; twist: (u, v) turned by the angle times the share of the range, from u toward
// v; taper: u, v scaled from 1 at `from` to su, sv at `to`; past the range each carries on as the range's end leaves
// it (D-428). Path: s becomes arc length along the path, (u, v) the section point in the loft's frame there (§5.2);
// past the ends along the end tangent (D-429). Normals by the inverse-transpose Jacobian, from central differences
// of 1 µm (D-430).
function deformGeometry(g, deforms) {
  let P = Float64Array.from(g.positions), N = Float64Array.from(g.normals);
  for (const d of deforms) {
    if (d.kind === 'lattice') { // f73 (D-463..D-468): p + Σ Bernstein weights of the clamped box coordinates × the moves
      let lo = d.from, hi = d.to;
      if (!lo || !hi) {
        const l = [Infinity, Infinity, Infinity], h = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < P.length; i += 3) for (let a = 0; a < 3; a++) { l[a] = Math.min(l[a], P[i + a]); h[a] = Math.max(h[a], P[i + a]); }
        lo ??= l; hi ??= h;
      }
      const bern = (n, i, t) => { let c = 1; for (let k = 0; k < i; k++) c = c * (n - k) / (k + 1); for (let k = 0; k < i; k++) c *= t; for (let k = 0; k < n - i; k++) c *= 1 - t; return c; };
      const map = (p) => {
        const c = [0, 1, 2].map((a) => (hi[a] > lo[a] ? Math.min(1, Math.max(0, (p[a] - lo[a]) / (hi[a] - lo[a]))) : 0));
        let q = p;
        for (const { ijk, by } of d.moves) q = add3(q, scale(by, bern(d.n[0] - 1, ijk[0], c[0]) * bern(d.n[1] - 1, ijk[1], c[1]) * bern(d.n[2] - 1, ijk[2], c[2])));
        return q;
      };
      ({ P, N } = mapped(P, N, map));
      continue;
    }
    const A = DIRS[d.axis], V = d.axis === 'y' ? [0, 0, -1] : [0, 1, 0], U = cross(V, A), o = d.origin;
    const local = (p) => { const r = sub(p, o); return [dot(r, A), dot(r, U), dot(r, V)]; };
    const world = (s, u, v) => add3(o, add3(scale(A, s), add3(scale(U, u), scale(V, v))));
    let from = d.from, to = d.to;
    if (d.kind !== 'path' && (from === undefined || to === undefined)) {
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < P.length; i += 3) { const s = local([P[i], P[i + 1], P[i + 2]])[0]; lo = Math.min(lo, s); hi = Math.max(hi, s); }
      from ??= lo; to ??= hi;
      need(from < to, `${d.at}/to`, `must be more than from: the shape's extent along ${d.axis} is ${from}..${to}`);
    }
    const L = to - from, th = (d.angle ?? 0) * Math.PI / 180;
    let map;
    if (d.kind === 'bend') {
      const B = DIRS[d.toward], R = L / th;
      map = (p) => {
        const r = sub(p, o), s = dot(r, A), w = dot(r, B), rest = sub(r, add3(scale(A, s), scale(B, w)));
        const c = Math.min(Math.max(s, from), to), f = th * (c - from) / L, sn = JM.sin(f), cs = JM.cos(f);
        return add3(o, add3(rest, add3(scale(A, from + (R - w) * sn + (s - c) * cs), scale(B, R - (R - w) * cs + (s - c) * sn))));
      };
      if (th === 0) map = null;
    } else if (d.kind === 'twist') map = th === 0 ? null : (p) => {
      const [s, u, v] = local(p), c = Math.min(Math.max(s, from), to), f = th * (c - from) / L, sn = JM.sin(f), cs = JM.cos(f);
      return world(s, u * cs - v * sn, u * sn + v * cs);
    };
    else if (d.kind === 'taper') map = (p) => {
      const [s, u, v] = local(p), k = (Math.min(Math.max(s, from), to) - from) / L;
      return world(s, u * (1 + (d.scale[0] - 1) * k), v * (1 + (d.scale[1] - 1) * k));
    };
    else map = (p) => {
      const [s, u, v] = local(p), c = Math.min(Math.max(s, 0), d.length), f = loftFrame(d.curve, c / d.length);
      return add3(f.p, add3(scale(f.z, s - c), add3(scale(f.x, u), scale(f.y, v))));
    };
    if (!map) continue;
    ({ P, N } = mapped(P, N, map));
  }
  return { ...g, positions: Float32Array.from(P), normals: Float32Array.from(N) };
}
function mapped(P, N, map) { // positions through map, normals by the inverse-transpose Jacobian (D-430)
  const Q = new Float64Array(P.length), M = new Float64Array(N.length), h = 1e-6;
  for (let i = 0; i < P.length; i += 3) {
    const p = [P[i], P[i + 1], P[i + 2]], q = map(p);
    Q.set(q, i);
    const J = [0, 1, 2].map((a) => { const e = [0, 0, 0]; e[a] = h; return scale(sub(map(add3(p, e)), map(sub(p, e))), 1 / (2 * h)); }); // columns
    const n = [N[i], N[i + 1], N[i + 2]], cof = [cross(J[1], J[2]), cross(J[2], J[0]), cross(J[0], J[1])]; // rows of the cofactor matrix: J^-T up to det J
    M.set(norm(add3(scale(cof[0], n[0]), add3(scale(cof[1], n[1]), scale(cof[2], n[2])))), i);
  }
  return { P: Q, N: M };
}
// Draft f70 (D-439..D-446): half-edge collapses, cheapest first by Garland–Heckbert's quadric (the planes of the
// triangles round a place, with planes square to each locked edge, weighted 1000, holding it), until round(ratio ×
// triangles) are left or no collapse is allowed. Places are positions welded to 1 µm. An edge is locked where the
// shape is open, between two faces, or where the corners' normals or texture coordinates differ across it at both
// its ends (a seam; at one end only, that end is a pole, which stays as no collapse fits all its sides) (D-442); a
// place on no locked edge may move to any neighbour, one on two locked edges only along them, any other stays. A
// collapse is refused if a triangle would turn over or the surface would stop being one (the link condition). Ties go
// to the lower places. Vertices keep their attributes; the triangles left keep their faces (D-443..D-446).
function reduceGeometry(g, ratio) {
  const nT = g.indices.length / 3, ix = Array.from(g.indices), pos = new Map(), at = []; // at: vertex -> place
  for (let i = 0; i < g.positions.length / 3; i++) { const k = posKey(g.positions, i); if (!pos.has(k)) pos.set(k, pos.size); at.push(pos.get(k)); }
  const P = []; at.forEach((p, i) => { P[p] ??= [g.positions[3 * i], g.positions[3 * i + 1], g.positions[3 * i + 2]]; });
  const attr = (i) => `${g.normals[3 * i]},${g.normals[3 * i + 1]},${g.normals[3 * i + 2]},${g.uvs[2 * i]},${g.uvs[2 * i + 1]}`;
  const alive = new Array(nT).fill(true), tris = P.map(() => new Set()); // place -> its triangles
  const pl = (t) => [0, 1, 2].map((q) => at[ix[3 * t + q]]);
  for (let t = 0; t < nT; t++) { const v = pl(t); if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) alive[t] = false; else v.forEach((p) => tris[p].add(t)); }
  let count = alive.filter(Boolean).length;
  const target = Math.round(ratio * count), ekey = (a, b) => (a < b ? `${a}/${b}` : `${b}/${a}`);
  const Q = P.map(() => new Array(10).fill(0)), addQ = (q, n, d, w) => { const [a, b, c] = n, r = [a * a, a * b, a * c, a * d, b * b, b * c, b * d, c * c, c * d, d * d]; for (let k = 0; k < 10; k++) q[k] += w * r[k]; };
  const err = (q, [x, y, z]) => q[0] * x * x + 2 * q[1] * x * y + 2 * q[2] * x * z + 2 * q[3] * x + q[4] * y * y + 2 * q[5] * y * z + 2 * q[6] * y + q[7] * z * z + 2 * q[8] * z + q[9];
  const tn = (v) => cross(sub(P[v[1]], P[v[0]]), sub(P[v[2]], P[v[0]]));
  const edges = new Map(); // edge -> its triangles
  for (let t = 0; t < nT; t++) if (alive[t]) {
    const v = pl(t), n = norm(tn(v));
    v.forEach((p) => addQ(Q[p], n, -dot(n, P[p]), 1));
    v.forEach((a, q) => { const k = ekey(a, v[(q + 1) % 3]); if (!edges.has(k)) edges.set(k, []); edges.get(k).push(t); });
  }
  const locked = new Set(), lockedAt = P.map(() => []);
  for (const [k, ts] of edges) {
    const [a, b] = k.split('/').map(Number);
    let lock = ts.length !== 2 || g.faces[ts[0]] !== g.faces[ts[1]];
    if (!lock) lock = [a, b].every((p) => { const c = ts.map((t) => ix[3 * t + pl(t).indexOf(p)]); return c[0] !== c[1] && attr(c[0]) !== attr(c[1]); }); // a seam: both ends differ (one end alone is a pole)
    if (!lock) continue;
    locked.add(k); lockedAt[a].push(b); lockedAt[b].push(a);
    const n = norm(tn(pl(ts[0]))), e = norm(sub(P[b], P[a])), m = norm(cross(e, n)); // a plane square to the face, through the edge
    for (const p of [a, b]) addQ(Q[p], m, -dot(m, P[a]), 1000);
  }
  const ver = P.map(() => 0), heap = [];
  const less = (x, y) => x[0] < y[0] || (x[0] === y[0] && (x[1] < y[1] || (x[1] === y[1] && x[2] < y[2])));
  const push = (e) => { heap.push(e); for (let i = heap.length - 1; i > 0;) { const j = (i - 1) >> 1; if (!less(heap[i], heap[j])) break; [heap[i], heap[j]] = [heap[j], heap[i]]; i = j; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; for (let i = 0; ;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && less(heap[l], heap[m])) m = l; if (r < heap.length && less(heap[r], heap[m])) m = r; if (m === i) break; [heap[i], heap[m]] = [heap[m], heap[i]]; i = m; } } return top; };
  const ring = (p) => { const s = new Set(); for (const t of tris[p]) for (const q of pl(t)) if (q !== p) s.add(q); return s; };
  const canMove = (u, v) => { const L = lockedAt[u]; return L.length === 0 || (L.length === 2 && locked.has(ekey(u, v))); };
  const offer = (u) => { for (const v of ring(u)) if (canMove(u, v)) push([err(Q[u], P[v]) + err(Q[v], P[v]), u, v, ver[u], ver[v]]); };
  P.forEach((_, u) => offer(u));
  const collapse = (u, v) => {
    const gone = [...tris[u]].filter((t) => pl(t).includes(v)), stay = [...tris[u]].filter((t) => !gone.includes(t));
    if (!gone.length) return false;
    const common = [...ring(u)].filter((x) => ring(v).has(x)); // the link condition: as many shared neighbours as triangles on the edge
    if (common.length !== gone.length) return false;
    const map = new Map(); // u's corner attributes -> v's vertex on that side
    for (const t of gone) {
      const v3 = pl(t), a = attr(ix[3 * t + v3.indexOf(u)]), j = ix[3 * t + v3.indexOf(v)];
      if (map.has(a) && attr(map.get(a)) !== attr(j)) return false; // one side of u onto two different corners of v (a pole)
      map.set(a, j);
    }
    for (const t of stay) {
      const v3 = pl(t), before = tn(v3), after = tn(v3.map((x) => (x === u ? v : x)));
      if (!(dot(before, after) > 0) || !map.has(attr(ix[3 * t + v3.indexOf(u)]))) return false; // turned over; a side with no vertex of v
    }
    for (const t of gone) { alive[t] = false; for (const p of pl(t)) tris[p].delete(t); count--; }
    for (const t of stay) { const q = pl(t).indexOf(u); ix[3 * t + q] = map.get(attr(ix[3 * t + q])); tris[v].add(t); }
    tris[u].clear();
    for (const w of lockedAt[u]) { lockedAt[w] = lockedAt[w].filter((x) => x !== u); if (w !== v) { lockedAt[w].push(v); lockedAt[v].push(w); locked.add(ekey(w, v)); } }
    lockedAt[v] = lockedAt[v].filter((x) => x !== u);
    for (let k = 0; k < 10; k++) Q[v][k] += Q[u][k];
    ver[u]++; ver[v]++;
    for (const w of ring(v)) ver[w]++;
    offer(v); for (const w of ring(v)) offer(w);
    return true;
  };
  while (count > target && heap.length) {
    const [, u, v, vu, vv] = pop();
    if (vu !== ver[u] || vv !== ver[v] || !tris[u].size) continue;
    collapse(u, v);
  }
  const keep = [], faces = [];
  for (let t = 0; t < nT; t++) if (alive[t]) { keep.push(ix[3 * t], ix[3 * t + 1], ix[3 * t + 2]); faces.push(g.faces[t]); }
  const used = new Map(), positions = [], normals = [], uvs = [];
  const indices = keep.map((i) => { if (!used.has(i)) { used.set(i, used.size); positions.push(g.positions[3 * i], g.positions[3 * i + 1], g.positions[3 * i + 2]); normals.push(g.normals[3 * i], g.normals[3 * i + 1], g.normals[3 * i + 2]); uvs.push(g.uvs[2 * i], g.uvs[2 * i + 1]); } return used.get(i); });
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces) };
}
// Draft f71 (D-447..D-454): one atlas. Charts: from each face's lowest triangle not yet in one, its neighbours across
// shared edges (places to 1 µm) of the same face whose normals are within the limit of the first's, breadth first
// (66°, D-449). Each chart flattened by LSCM (Lévy et al. 2002): two places pinned, the farthest apart along the
// chart's longest extent, the rest by conjugate gradients on the normal equations; a chart with a triangle turned
// over is grown again inside itself at half the limit (D-454). Each chart scaled to its own area (one density, D-450),
// turned so +y runs up the image (−z on a chart facing up or down, D-453), boxes packed MaxRects (best short side,
// turned 90° only where unturned fits nowhere), the atlas grown by 1.05 until all fit with 1/256 of it between
// charts (D-451), and the whole fitted to 0..1.
function unwrapGeometry(g) {
  const nT = g.indices.length / 3, place = [], ids = new Map();
  for (let i = 0; i < g.positions.length / 3; i++) { const k = posKey(g.positions, i); if (!ids.has(k)) ids.set(k, ids.size); place.push(ids.get(k)); }
  const P = []; place.forEach((p, i) => { P[p] ??= [g.positions[3 * i], g.positions[3 * i + 1], g.positions[3 * i + 2]]; });
  const tv = (t) => [0, 1, 2].map((q) => place[g.indices[3 * t + q]]), N = [], area = [];
  for (let t = 0; t < nT; t++) { const v = tv(t), c = cross(sub(P[v[1]], P[v[0]]), sub(P[v[2]], P[v[0]])), l = JM.hypot(...c); area.push(l / 2); N.push(l > 0 ? scale(c, 1 / l) : [0, 0, 0]); }
  const byEdge = new Map(), ek = (a, b) => (a < b ? `${a}/${b}` : `${b}/${a}`);
  for (let t = 0; t < nT; t++) if (area[t] > 0) tv(t).forEach((a, q, v) => { const k = ek(a, v[(q + 1) % 3]); if (!byEdge.has(k)) byEdge.set(k, []); byEdge.get(k).push(t); });
  const grow = (ts, limit) => { // charts of the triangles ts (sorted), as lists of triangles
    const mine = new Set(ts), seen = new Set(), out = [], c = JM.cos(limit * Math.PI / 180);
    for (const s of ts) {
      if (seen.has(s)) continue;
      const chart = [s], n0 = N[s];
      seen.add(s);
      for (let i = 0; i < chart.length; i++) for (const [a, b] of tv(chart[i]).map((x, q, v) => [x, v[(q + 1) % 3]])) {
        const two = byEdge.get(ek(a, b));
        if (two.length !== 2) continue;
        const o = two[0] === chart[i] ? two[1] : two[0];
        if (mine.has(o) && !seen.has(o) && g.faces[o] === g.faces[s] && dot(N[o], n0) >= c) { seen.add(o); chart.push(o); }
      }
      out.push(chart.sort((x, y) => x - y));
    }
    return out;
  };
  const flat = (chart) => { // LSCM: place -> [u, v]; null when a triangle turns over
    const pl = [...new Set(chart.flatMap(tv))].sort((x, y) => x - y), at = new Map(pl.map((p, i) => [p, i])), n = pl.length;
    if (chart.length === 1) { const v = tv(chart[0]), e1 = norm(sub(P[v[1]], P[v[0]])), e2 = cross(N[chart[0]], e1); return new Map(v.map((p) => [p, [dot(sub(P[p], P[v[0]]), e1), dot(sub(P[p], P[v[0]]), e2)]])); }
    let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of pl) { lo = lo.map((x, a) => Math.min(x, P[p][a])); hi = hi.map((x, a) => Math.max(x, P[p][a])); }
    const ax = [0, 1, 2].reduce((m, a) => (hi[a] - lo[a] > hi[m] - lo[m] ? a : m), 0);
    let p0 = pl[0], p1 = pl[0];
    for (const p of pl) { if (P[p][ax] < P[p0][ax]) p0 = p; if (P[p][ax] > P[p1][ax]) p1 = p; }
    const pin = new Map([[p0, [0, 0]], [p1, [dist(P[p0], P[p1]), 0]]]);
    const rows = []; // [[var index (2·place + 0 u / 1 v), coefficient], …] per equation
    for (const t of chart) {
      const v = tv(t), e1 = norm(sub(P[v[1]], P[v[0]])), e2 = cross(N[t], e1), q = v.map((p) => [dot(sub(P[p], P[v[0]]), e1), dot(sub(P[p], P[v[0]]), e2)]), w = 1 / Math.sqrt(2 * area[t]);
      const W = [0, 1, 2].map((j) => { const k = (j + 1) % 3, l = (j + 2) % 3; return [(q[l][0] - q[k][0]) * w, (q[l][1] - q[k][1]) * w]; });
      rows.push(v.flatMap((p, j) => [[2 * at.get(p), W[j][0]], [2 * at.get(p) + 1, -W[j][1]]]));
      rows.push(v.flatMap((p, j) => [[2 * at.get(p), W[j][1]], [2 * at.get(p) + 1, W[j][0]]]));
    }
    const fixed = (x) => pin.has(pl[x >> 1]), fval = (x) => pin.get(pl[x >> 1])[x & 1];
    const b = new Float64Array(2 * n), x = new Float64Array(2 * n);
    for (const r of rows) { let c = 0; for (const [i, a] of r) if (fixed(i)) c += a * fval(i); for (const [i, a] of r) if (!fixed(i)) b[i] -= a * c; }
    const mul = (y) => { const o = new Float64Array(2 * n); for (const r of rows) { let c = 0; for (const [i, a] of r) if (!fixed(i)) c += a * y[i]; for (const [i, a] of r) if (!fixed(i)) o[i] += a * c; } return o; };
    let r = Float64Array.from(b), d = Float64Array.from(b), rr = r.reduce((s2, y) => s2 + y * y, 0);
    const stop = rr * 1e-24;
    for (let it = 0; it < 4 * n && rr > stop; it++) { // conjugate gradients
      const Ad = mul(d), a = rr / d.reduce((s2, y, i) => s2 + y * Ad[i], 0);
      for (let i = 0; i < 2 * n; i++) { x[i] += a * d[i]; r[i] -= a * Ad[i]; }
      const r2 = r.reduce((s2, y) => s2 + y * y, 0), beta = r2 / rr;
      for (let i = 0; i < 2 * n; i++) d[i] = r[i] + beta * d[i];
      rr = r2;
    }
    const uv = new Map(pl.map((p, i) => [p, pin.get(p) ?? [x[2 * i], x[2 * i + 1]]]));
    for (const t of chart) { const v = tv(t).map((p) => uv.get(p)); if (!((v[1][0] - v[0][0]) * (v[2][1] - v[0][1]) - (v[2][0] - v[0][0]) * (v[1][1] - v[0][1]) > 0)) return null; }
    return uv;
  };
  const charts = [], todo = [], all = [...Array(nT).keys()].filter((t) => area[t] > 0);
  for (const c of grow(all, 66)) todo.push([c, 66]);
  while (todo.length) {
    const [c, limit] = todo.shift(), uv = flat(c);
    if (uv) { charts.push({ tris: c, uv }); continue; }
    for (const part of grow(c, limit / 2)) todo.push([part, limit / 2]);
  }
  const add2 = (a, b) => [a[0] + b[0], a[1] + b[1]];
  for (const ch of charts) { // one density, then +y up the image (v down): mirrored, so the image reads unmirrored from outside, then the uv gradient of height turned to (0, −1)
    for (const [p, [x, y]] of ch.uv) ch.uv.set(p, [x, -y]);
    let a2 = 0, a3 = 0, gy = [0, 0], gz = [0, 0];
    for (const t of ch.tris) {
      const v = tv(t), u = v.map((p) => ch.uv.get(p)), d1 = sub(u[1], u[0]), d2 = sub(u[2], u[0]), det = d1[0] * d2[1] - d1[1] * d2[0];
      a2 -= det / 2; a3 += area[t];
      const grad = (h) => { const h1 = h(P[v[1]]) - h(P[v[0]]), h2 = h(P[v[2]]) - h(P[v[0]]); return [(h1 * d2[1] - h2 * d1[1]) / det * area[t], (h2 * d1[0] - h1 * d2[0]) / det * area[t]]; };
      gy = add2(gy, grad((p) => p[1])); gz = add2(gz, grad((p) => -p[2]));
    }
    const k = Math.sqrt(a3 / a2), gv = JM.hypot(...gy) > 1e-6 * a3 ? gy : gz, l = JM.hypot(...gv) || 1, c = -gv[1] / l, s2 = -gv[0] / l; // turn gv onto (0, −1)
    for (const [p, [x, y]] of ch.uv) ch.uv.set(p, [k * (c * x - s2 * y), k * (s2 * x + c * y)]);
    const xs = [...ch.uv.values()];
    ch.lo = [Math.min(...xs.map((q) => q[0])), Math.min(...xs.map((q) => q[1]))];
    ch.size = [Math.max(...xs.map((q) => q[0])) - ch.lo[0], Math.max(...xs.map((q) => q[1])) - ch.lo[1]];
  }
  const order = charts.map((_, i) => i).sort((i, j) => Math.max(...charts[j].size) - Math.max(...charts[i].size) || i - j);
  let S = Math.sqrt(charts.reduce((s2, ch) => s2 + ch.size[0] * ch.size[1], 0)) * 1.1 || 1;
  for (;; S *= 1.05) { // MaxRects, best short side fit
    const m = S / 256;
    let free = [[0, 0, S, S]], ok = true;
    for (const i of order) {
      const ch = charts[i];
      let best = null;
      for (const turned of [false, true]) {
        const [w, h] = turned ? [ch.size[1] + m, ch.size[0] + m] : [ch.size[0] + m, ch.size[1] + m];
        free.forEach((f, k) => { if (w <= f[2] && h <= f[3]) { const sc = Math.min(f[2] - w, f[3] - h); if (!best || sc < best.sc) best = { sc, x: f[0], y: f[1], w, h, turned, k }; } });
        if (best) break;
      }
      if (!best) { ok = false; break; }
      Object.assign(ch, { x: best.x, y: best.y, turned: best.turned });
      const r = [best.x, best.y, best.w, best.h], next = [];
      for (const f of free) {
        if (r[0] >= f[0] + f[2] || r[0] + r[2] <= f[0] || r[1] >= f[1] + f[3] || r[1] + r[3] <= f[1]) { next.push(f); continue; }
        if (r[0] > f[0]) next.push([f[0], f[1], r[0] - f[0], f[3]]);
        if (r[0] + r[2] < f[0] + f[2]) next.push([r[0] + r[2], f[1], f[0] + f[2] - r[0] - r[2], f[3]]);
        if (r[1] > f[1]) next.push([f[0], f[1], f[2], r[1] - f[1]]);
        if (r[1] + r[3] < f[1] + f[3]) next.push([f[0], r[1] + r[3], f[2], f[1] + f[3] - r[1] - r[3]]);
      }
      free = next.filter((a, i) => !next.some((b2, j) => j !== i && a[0] >= b2[0] && a[1] >= b2[1] && a[0] + a[2] <= b2[0] + b2[2] && a[1] + a[3] <= b2[1] + b2[3] && (j < i || a.some((x, q) => x !== b2[q]))));
    }
    if (ok) break;
  }
  const positions = [], normals = [], uvs = [], indices = [], faces = [], polys = [], made = new Map(), src = polysOf(g);
  charts.forEach((ch, c) => {
    const m = S / 512; // half the margin round each chart
    const at = (p) => { const [x, y] = ch.uv.get(p), lx = x - ch.lo[0], ly = y - ch.lo[1]; return ch.turned ? [(ch.x + m + ly) / S, (ch.y + m + ch.size[0] - lx) / S] : [(ch.x + m + lx) / S, (ch.y + m + ly) / S]; };
    for (const t of ch.tris) {
      for (let q = 0; q < 3; q++) {
        const i = g.indices[3 * t + q], k = `${place[i]}/${c}/${g.normals[3 * i]},${g.normals[3 * i + 1]},${g.normals[3 * i + 2]}`; // one vertex per place, chart and normal
        if (!made.has(k)) { made.set(k, positions.length / 3); positions.push(g.positions[3 * i], g.positions[3 * i + 1], g.positions[3 * i + 2]); normals.push(g.normals[3 * i], g.normals[3 * i + 1], g.normals[3 * i + 2]); uvs.push(...at(place[i])); }
        indices.push(made.get(k));
      }
      faces.push(g.faces[t]); polys.push(src[t]);
    }
  });
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices), faces: Uint32Array.from(faces), polys: Uint32Array.from(polys) };
}
// Draft f72 (D-455..D-462): the high shape's normals as a tangent-space map on the low shape's atlas. Each texel whose
// centre lies in a low triangle (texel centres (x + ½, y + ½) / size in uv; the first triangle in order wins) casts a
// ray from the interpolated position along the normalised interpolated normal, out and in, to the nearest high
// triangle within 1.5 × the largest distance of a high vertex to the low shape (D-458); the hit's interpolated,
// normalised normal h is written as the t with t.x·T + t.y·B + t.z·N ∝ h, normalised, where N and T are the
// interpolated normal and MikkTSpace tangent and B = w·N × T (the per-pixel convention of MikkTSpace); a miss writes
// (0, 0, 1) (D-462). Bytes are round((c + 1) / 2 × 255). Empty texels then take the rounded mean of their filled
// 8 neighbours, all at once per pass, until none are empty (D-459).
function normalBake(high, low, size) {
  const pts = (g) => Array.from({ length: g.positions.length / 3 }, (_, i) => [g.positions[3 * i], g.positions[3 * i + 1], g.positions[3 * i + 2]]);
  const tri = (g) => Array.from({ length: g.indices.length / 3 }, (_, t) => ({ v: [g.indices[3 * t], g.indices[3 * t + 1], g.indices[3 * t + 2]] }));
  const HP = pts(high), HT = tri(high), LP = pts(low), LT = tri(low), hTree = boxTree(HP, HT), lTree = boxTree(LP, LT);
  const nOf = (g, i) => [g.normals[3 * i], g.normals[3 * i + 1], g.normals[3 * i + 2]];
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of HP) { lo = lo.map((x, a) => Math.min(x, p[a])); hi = hi.map((x, a) => Math.max(x, p[a])); }
  const diag = Math.sqrt(dot(sub(hi, lo), sub(hi, lo))) || 1;
  let far = 0; // the largest distance of a high vertex to the low shape
  for (const p of HP) {
    let best = Infinity;
    for (let r = diag / 1024; best === Infinity; r *= 2) {
      const look = (R) => lTree(p.map((x) => x - R), p.map((x) => x + R), (t) => { const [a, b, c] = LT[t].v.map((i) => LP[i]), q = closestOnTriangle(p, a, b, c), d = sub(p, q); best = Math.min(best, dot(d, d)); });
      look(r);
      if (best !== Infinity) { best = Infinity; look(r * Math.sqrt(3)); } // within r·√3 the nearest is surely met
      if (r > 4 * diag) break;
    }
    if (best !== Infinity) far = Math.max(far, Math.sqrt(best));
  }
  const reach = 1.5 * far || diag * 1e-6;
  const tan = mikkTangents(low), rgb = new Uint8Array(3 * size * size), filled = new Uint8Array(size * size);
  const put = (k, t) => { const l = Math.sqrt(dot(t, t)); for (let a = 0; a < 3; a++) rgb[3 * k + a] = Math.round((t[a] / l + 1) / 2 * 255); filled[k] = 1; };
  for (const { v } of LT) {
    const U = v.map((i) => [low.uvs[2 * i] * size, low.uvs[2 * i + 1] * size]);
    const area = (U[1][0] - U[0][0]) * (U[2][1] - U[0][1]) - (U[2][0] - U[0][0]) * (U[1][1] - U[0][1]);
    if (!area) continue;
    const x0 = Math.max(0, Math.floor(Math.min(...U.map((u) => u[0])))), x1 = Math.min(size - 1, Math.ceil(Math.max(...U.map((u) => u[0]))));
    const y0 = Math.max(0, Math.floor(Math.min(...U.map((u) => u[1])))), y1 = Math.min(size - 1, Math.ceil(Math.max(...U.map((u) => u[1]))));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const k = y * size + x;
      if (filled[k]) continue;
      const c = [x + 0.5, y + 0.5], e = (a, b) => ((U[b][0] - U[a][0]) * (c[1] - U[a][1]) - (c[0] - U[a][0]) * (U[b][1] - U[a][1])) / area;
      const w = [e(1, 2), e(2, 0), e(0, 1)];
      if (w.some((x2) => x2 < 0)) continue;
      const mix = (f) => { const r = [0, 0, 0]; v.forEach((i, j) => { const q = f(i); for (let a = 0; a < 3; a++) r[a] += w[j] * q[a]; }); return r; };
      const P = mix((i) => LP[i]), N = mix((i) => nOf(low, i)), T = mix((i) => [tan[4 * i], tan[4 * i + 1], tan[4 * i + 2]]), B = scale(cross(N, T), tan[4 * v[0] + 3]);
      const dir = scale(N, 1 / Math.sqrt(dot(N, N)));
      let hit = null;
      hTree(P.map((x2, a) => Math.min(x2 - reach * dir[a], x2 + reach * dir[a])), P.map((x2, a) => Math.max(x2 - reach * dir[a], x2 + reach * dir[a])), (t) => {
        const h = rayTriangle(P, dir, ...HT[t].v.map((i) => HP[i]));
        if (h && Math.abs(h[0]) <= reach && (!hit || Math.abs(h[0]) < Math.abs(hit.s) || (Math.abs(h[0]) === Math.abs(hit.s) && t < hit.t))) hit = { s: h[0], b: h, t };
      });
      if (!hit) { put(k, [0, 0, 1]); continue; }
      const hv = HT[hit.t].v, hb = [1 - hit.b[1] - hit.b[2], hit.b[1], hit.b[2]], hn = [0, 0, 0];
      hv.forEach((i, j) => { const q = nOf(high, i); for (let a = 0; a < 3; a++) hn[a] += hb[j] * q[a]; });
      const det = dot(T, cross(B, N)); // t = [T B N]⁻¹ hn by Cramer's rule
      put(k, det ? [dot(hn, cross(B, N)) / det, dot(T, cross(hn, N)) / det, dot(T, cross(B, hn)) / det] : [0, 0, 1]);
    }
  }
  if (!filled.some(Boolean)) { for (let k = 0; k < size * size; k++) put(k, [0, 0, 1]); return rgb; }
  for (;;) { // dilation
    const next = [];
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const k = y * size + x;
      if (filled[k]) continue;
      const sum = [0, 0, 0];
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = x + dx, Y = y + dy, j = Y * size + X;
        if ((dx || dy) && X >= 0 && Y >= 0 && X < size && Y < size && filled[j]) { n++; for (let a = 0; a < 3; a++) sum[a] += rgb[3 * j + a]; }
      }
      if (n) next.push([k, sum.map((x2) => Math.round(x2 / n))]);
    }
    if (!next.length) break;
    for (const [k, c] of next) { rgb.set(c, 3 * k); filled[k] = 1; }
  }
  return rgb;
}
function closestOnTriangle(p, a, b, c) { // Ericson 2004, 5.1.5
  const ab = sub(b, a), ac = sub(c, a), ap = sub(p, a), d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a;
  const bp = sub(p, b), d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return add3(a, scale(ab, d1 / (d1 - d3)));
  const cp = sub(p, c), d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return add3(a, scale(ac, d2 / (d2 - d6)));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return add3(b, scale(sub(c, b), (d4 - d3) / ((d4 - d3) + (d5 - d6))));
  const den = 1 / (va + vb + vc);
  return add3(a, add3(scale(ab, vb * den), scale(ac, vc * den)));
}
// closestOnTriangle on plain numbers into out (meshDistance runs it per grid point per triangle): the same operations
// in the same order, so the same bits (a dot product starts from 0, as dot's reduce does).
const CLOSEST = new Float64Array(3);
function closestOnTriangleXYZ(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz, out) {
  const put = (x, y, z) => { out[0] = x; out[1] = y; out[2] = z; };
  const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az, apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = 0 + abx * apx + aby * apy + abz * apz, d2 = 0 + acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) return put(ax, ay, az);
  const bpx = px - bx, bpy = py - by, bpz = pz - bz, d3 = 0 + abx * bpx + aby * bpy + abz * bpz, d4 = 0 + acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) return put(bx, by, bz);
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) { const t = d1 / (d1 - d3); return put(ax + abx * t, ay + aby * t, az + abz * t); }
  const cpx = px - cx, cpy = py - cy, cpz = pz - cz, d5 = 0 + abx * cpx + aby * cpy + abz * cpz, d6 = 0 + acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) return put(cx, cy, cz);
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) { const t = d2 / (d2 - d6); return put(ax + acx * t, ay + acy * t, az + acz * t); }
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const t = (d4 - d3) / ((d4 - d3) + (d5 - d6)); return put(bx + (cx - bx) * t, by + (cy - by) * t, bz + (cz - bz) * t); }
  const den = 1 / (va + vb + vc), s = vb * den, w = vc * den;
  return put(ax + (abx * s + acx * w), ay + (aby * s + acy * w), az + (abz * s + acz * w));
}
function rayTriangle(o, d, a, b, c) { // Möller–Trumbore on the whole line: [s, β, γ] or null
  const e1 = sub(b, a), e2 = sub(c, a), pv = cross(d, e2), det = dot(e1, pv);
  if (!det) return null;
  const tv = sub(o, a), u = dot(tv, pv) / det;
  if (u < 0 || u > 1) return null;
  const qv = cross(tv, e1), v = dot(d, qv) / det;
  if (v < 0 || u + v > 1) return null;
  return [dot(e2, qv) / det, u, v];
}
// MikkTSpace (Mikkelsen 2008) with its default settings, on texture coordinates (u, 1 − v) as glTF's +Y up asks: per
// triangle the directions of rising s and t; per corner the s direction made square to the vertex normal, normalised,
// weighted by the corner's angle between its two edges made square to the normal; summed per vertex and normalised;
// w = +1 where the triangle's (s, t) area is positive, else −1. shortcut: a vertex is one group (the reference splits a
// vertex whose triangles disagree in orientation or are not joined round it); upgrade when a shape has mirrored charts.
export function mikkTangents({ positions, normals, uvs, indices }) {
  const n = positions.length / 3, acc = new Float64Array(3 * n), w = new Float64Array(n).fill(1);
  const P = (i) => [positions[3 * i], positions[3 * i + 1], positions[3 * i + 2]], N = (i) => [normals[3 * i], normals[3 * i + 1], normals[3 * i + 2]], S = (i) => [uvs[2 * i], 1 - uvs[2 * i + 1]];
  const unit = (v) => { const l = Math.sqrt(dot(v, v)); return l > 0 ? scale(v, 1 / l) : v; };
  for (let t = 0; t < indices.length; t += 3) {
    const v = [indices[t], indices[t + 1], indices[t + 2]], p = v.map(P), st = v.map(S);
    const d1 = sub(p[1], p[0]), d2 = sub(p[2], p[0]), t21 = sub(st[1], st[0]), t31 = sub(st[2], st[0]);
    const area = t21[0] * t31[1] - t21[1] * t31[0], os = unit(sub(scale(d1, t31[1]), scale(d2, t21[1])));
    const sign = area > 0 ? 1 : -1;
    for (let q = 0; q < 3; q++) {
      const nv = N(v[q]), flat = (x) => unit(sub(x, scale(nv, dot(nv, x))));
      const e1 = flat(sub(p[(q + 1) % 3], p[q])), e2 = flat(sub(p[(q + 2) % 3], p[q]));
      const angle = JM.acos(Math.max(-1, Math.min(1, dot(e1, e2)))), ts = flat(os);
      for (let a = 0; a < 3; a++) acc[3 * v[q] + a] += angle * ts[a];
      w[v[q]] = sign;
    }
  }
  const out = new Float32Array(4 * n);
  for (let i = 0; i < n; i++) { const t = unit([acc[3 * i], acc[3 * i + 1], acc[3 * i + 2]]); out.set([...t, w[i]], 4 * i); }
  return out;
}
// Draft f72 (D-457): a PNG (RGB, 8 bits, no interlace), every row filtered Sub (1), compressed by one fixed-Huffman
// deflate block: LZ77 greedy over a 32 KiB window, a 3-byte hash ((b0 << 10) ^ (b1 << 5) ^ b2) & 0x7fff whose chain
// of earlier places (nearest first) is searched 64 deep for the longest match of 3..258 bytes (the first found on a
// tie); zlib header 78 01.
function pngOf(w, h, rgb) {
  const raw = new Uint8Array(h * (3 * w + 1));
  for (let y = 0; y < h; y++) {
    const r = y * (3 * w + 1);
    raw[r] = 1;
    for (let x = 0; x < 3 * w; x++) raw[r + 1 + x] = (rgb[3 * w * y + x] - (x >= 3 ? rgb[3 * w * y + x - 3] : 0)) & 255;
  }
  const z = zlibFixed(raw), out = [137, 80, 78, 71, 13, 10, 26, 10];
  const u32 = (x) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255];
  const chunk = (type, data) => { const body = [...type].map((c) => c.charCodeAt(0)).concat(Array.from(data)); out.push(...u32(data.length)); for (const b of body) out.push(b); out.push(...u32(crc32(body))); };
  chunk('IHDR', [...u32(w), ...u32(h), 8, 2, 0, 0, 0]);
  chunk('IDAT', z);
  chunk('IEND', []);
  return Uint8Array.from(out);
}
function crc32(bytes) {
  let c = ~0;
  for (const b of bytes) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
function zlibFixed(data) {
  const out = [0x78, 0x01];
  let bits = 0, nb = 0;
  const put = (v, n) => { bits |= v << nb; nb += n; while (nb >= 8) { out.push(bits & 255); bits >>>= 8; nb -= 8; } };
  const rev = (v, n) => { let r = 0; for (let k = 0; k < n; k++) r = (r << 1) | ((v >> k) & 1); return r; };
  const lit = (c) => (c < 144 ? put(rev(0x30 + c, 8), 8) : c < 256 ? put(rev(0x190 + c - 144, 9), 9) : c < 280 ? put(rev(c - 256, 7), 7) : put(rev(0xc0 + c - 280, 8), 8));
  const LB = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const LE = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  const DB = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const DE = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  const code = (B, x) => { let k = B.length - 1; while (B[k] > x) k--; return k; };
  put(1, 1); put(1, 2); // the last block, fixed codes
  const head = new Int32Array(0x8000).fill(-1), prev = new Int32Array(data.length).fill(-1), n = data.length;
  const hash = (i) => ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
  const insert = (i) => { if (i + 2 < n) { const h = hash(i); prev[i] = head[h]; head[h] = i; } };
  for (let i = 0; i < n;) {
    let len = 0, dist = 0;
    if (i + 2 < n) {
      for (let j = head[hash(i)], k = 0; j >= 0 && i - j <= 32768 && k < 64; j = prev[j], k++) {
        let l = 0;
        while (l < 258 && i + l < n && data[j + l] === data[i + l]) l++;
        if (l > len) { len = l; dist = i - j; }
      }
    }
    if (len >= 3) {
      const c = code(LB, len); lit(257 + c); put(len - LB[c], LE[c]);
      const dc = code(DB, dist); put(rev(dc, 5), 5); put(dist - DB[dc], DE[dc]);
      for (let k = 0; k < len; k++) insert(i + k);
      i += len;
    } else { lit(data[i]); insert(i); i++; }
  }
  lit(256);
  if (nb) out.push(bits & 255);
  let a = 1, b = 0;
  for (const x of data) { a = (a + x) % 65521; b = (b + a) % 65521; }
  out.push((b >>> 8) & 255, b & 255, (a >>> 8) & 255, a & 255);
  return out;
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
