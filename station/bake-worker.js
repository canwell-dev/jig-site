// Bakes a station model at given values in the browser (jig2's reader, copied to jig/ by tools/site.mjs), off the
// page's thread. In: { id, name, values }. Out: { id, gltf } (glTF JSON text, buffers as data: URIs) or { id, error }.
import { bake, loadFiles } from './jig/jig.js';

const docs = new Map(), memo = new Map(); // memo: shapes kept between bakes, so a slider move rebuilds only what changed
onmessage = async ({ data: { id, name, values } }) => {
  try {
    if (!docs.has(name)) {
      const url = new URL(`src/${name}.jig`, location.href), doc = await (await fetch(url)).json();
      const files = await loadFiles(doc, async (f, bin) => {
        const r = await fetch(new URL(f, url));
        if (!r.ok) throw new Error(`${f}: ${r.status}`);
        return bin ? r.arrayBuffer() : r.text();
      });
      docs.set(name, { doc, files });
    }
    const { doc, files } = docs.get(name), t0 = performance.now();
    const { gltf } = bake(doc, values, { files, memo });
    postMessage({ id, gltf: JSON.stringify(gltf), ms: performance.now() - t0 });
  } catch (e) {
    postMessage({ id, error: e.message });
  }
};
