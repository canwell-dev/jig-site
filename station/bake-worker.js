// Builds a station model at given values in the browser, off the page's thread, with jig2's reader (copied to jig/ by
// tools/site.mjs). Two ways:
// - read (as jig2's viewer draws): the read's visible instances, each a shape and its finished materials; a shape's
//   vertices are sent once (the page keeps them by key), so a change sends only the shapes it changed. Out:
//   { id, kind: 'read', shapes: [{ key, positions, normals, uvs, indices, groups }], instances: [{ key, mats, matrix }], materials, ms }
//   A placed model's textures come inline: each texture slot's { index } gets `texture`, its read placedTextures entry
//   ({ image: { uri }, sampler }), the uri from the models' folder.
// - bake, for what the read path doesn't draw (the document's own textures, placed plain glTF): the glTF text. Out: { id, kind: 'gltf', gltf, ms }
// In: { id, name, values, warm, fresh, light } (warm: a first build at the defaults, its shapes sent ahead; fresh: the
// page holds no shapes, send them all; light: built coarse, jig2 draft f96, for while a slider moves). Or out { id, error }.
import { bake, read, loadFiles, geometry, materialGroups, shapeKey } from './jig/jig.js';

// For a look only: no tracks for live parameters, no lower levels of detail. (Clips stay: a node can `use` one.)
// Placed models' copies too. The page's copies of the sources are not changed.
const lean = (doc) => {
  const r = doc?.extensions?.JIG_recipe;
  if (r) for (const p of Object.values(r.params ?? {})) { delete p.live; delete p.levels; }
  return doc;
};
const TEXTURE = /"(baseColorTexture|normalTexture|metallicRoughnessTexture|occlusionTexture|emissiveTexture)"/;
let loaded = null, memos = {}, sent = new Set(); // per model on show: kept shapes (a memo for coarse, one for full), and the keys the page has
onmessage = async ({ data: { id, name, values, warm, fresh, light = false } }) => {
  try {
    if (loaded?.name !== name) {
      const url = new URL(`src/${name}.jig`, location.href), doc = lean(await (await fetch(url)).json());
      const files = await loadFiles(doc, async (f, bin) => {
        const r = await fetch(new URL(f, url));
        if (!r.ok) throw new Error(`${f}: ${r.status}`);
        return bin ? r.arrayBuffer() : r.text();
      });
      for (const f of Object.values(files)) lean(f);
      loaded = { name, doc, files }; memos = { false: new Map(), true: new Map() }; sent = new Set();
    }
    if (fresh) sent = new Set();
    const t0 = performance.now(), { doc, files } = loaded, memo = memos[light], out = read(doc, values, { files, memo, coarse: light });
    if (out.assets?.length || TEXTURE.test(JSON.stringify(doc.materials ?? []))) {
      const { gltf } = bake(doc, values, { files, memo, morphs: false, coarse: light });
      return postMessage(warm ? { id, warm: true } : { id, kind: 'gltf', gltf: JSON.stringify(gltf), ms: performance.now() - t0 });
    }
    const shapes = [], transfer = [], materials = [], matIndex = new Map(), keyOf = new Map();
    const mat = (x) => { // a finished glTF material (a stub's, from out.placed; an own one from the document), by index into materials
      let m = x.placed !== undefined ? out.placed[x.placed] : x.material !== undefined ? doc.materials?.[x.material] : null;
      if (x.placed !== undefined && TEXTURE.test(JSON.stringify(m))) { // its textures inline, so the page needs no index
        m = structuredClone(m);
        for (const slot of [m.pbrMetallicRoughness?.baseColorTexture, m.pbrMetallicRoughness?.metallicRoughnessTexture, m.normalTexture, m.occlusionTexture, m.emissiveTexture])
          if (slot) slot.texture = out.placedTextures[slot.index];
      }
      const s = JSON.stringify(m ?? null);
      if (!matIndex.has(s)) matIndex.set(s, materials.push(m ?? null) - 1);
      return matIndex.get(s);
    };
    const shape = (m, g, key) => { // vertices, and with parts a group per material (as jig2's viewer, shapeGeometry)
      let indices = g.indices, groups = null;
      if (m.parts) {
        indices = new Uint32Array(g.indices.length); groups = []; let at = 0;
        for (const x of materialGroups(m, g)) { indices.set(x.indices, at); groups.push([at, x.indices.length, x.m === m ? 0 : m.parts.indexOf(x.m) + 1]); at += x.indices.length; }
      } else indices = Uint32Array.from(indices);
      const s = { key, positions: Float32Array.from(g.positions), normals: Float32Array.from(g.normals), uvs: Float32Array.from(g.uvs), indices, groups };
      shapes.push(s); transfer.push(s.positions.buffer, s.normals.buffer, s.uvs.buffer, s.indices.buffer);
    };
    const instances = out.instances.map((inst, n) => {
      const m = out.meshes[inst.mesh], mats = (m.parts ? [m, ...m.parts] : [m]).map(mat);
      let key;
      if (inst.deformed) { key = `deformed ${n}`; shape(m, inst.deformed, key); } // a blended shape's own vertices, not kept
      else {
        if (!keyOf.has(inst.mesh)) keyOf.set(inst.mesh, shapeKey(m) + (m.parts ? JSON.stringify(m.parts.map((p) => [p.material, p.placed])) : ''));
        key = keyOf.get(inst.mesh);
        if (!sent.has(key)) { sent.add(key); shape(m, geometry(m), key); }
      }
      return { key, mats, matrix: inst.matrix };
    });
    postMessage({ id, kind: 'read', warm, shapes, instances, materials, ms: performance.now() - t0 }, transfer);
  } catch (e) {
    postMessage({ id, error: e.message });
  }
};
