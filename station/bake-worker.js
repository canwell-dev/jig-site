// Bakes a station model at given values in the browser (jig2's reader, copied to jig/ by tools/site.mjs), off the
// page's thread. In: { id, name, values, warm }. Out: { id, gltf, ms } (glTF JSON text, buffers as data: URIs),
// { id, warm: true } after a warm-up (shapes built and kept, nothing sent), or { id, error }.
import { bake, loadFiles } from './jig/jig.js';

// For a look only: no tracks for live parameters, no lower levels of detail, no clips (three.js is shown one state);
// about half the bake. Placed models' copies too. The page's copies of the sources are not changed.
const lean = (doc) => {
  const r = doc?.extensions?.JIG_recipe;
  if (r) { for (const p of Object.values(r.params ?? {})) { delete p.live; delete p.levels; } delete r.clips; }
  return doc;
};
let loaded = null, memo = new Map(); // memo: the shapes of the model on show, kept between bakes; a new model starts afresh
onmessage = async ({ data: { id, name, values, warm } }) => {
  try {
    if (loaded?.name !== name) {
      const url = new URL(`src/${name}.jig`, location.href), doc = lean(await (await fetch(url)).json());
      const files = await loadFiles(doc, async (f, bin) => {
        const r = await fetch(new URL(f, url));
        if (!r.ok) throw new Error(`${f}: ${r.status}`);
        return bin ? r.arrayBuffer() : r.text();
      });
      for (const f of Object.values(files)) lean(f);
      loaded = { name, doc, files }; memo = new Map();
    }
    const t0 = performance.now(), { gltf } = bake(loaded.doc, values, { files: loaded.files, memo, morphs: false });
    postMessage(warm ? { id, warm: true } : { id, gltf: JSON.stringify(gltf), ms: performance.now() - t0 });
  } catch (e) {
    postMessage({ id, error: e.message });
  }
};
