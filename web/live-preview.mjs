// Shows typed text in Canvas's page preview at once: the server render that replaces it takes seconds.
// Preview HTML wraps each printed prop in <!-- canvas-prop-start-<uuid>/<prop> --> … <!-- canvas-prop-end-… -->.
const LAYOUT = /\/canvas\/api\/v0\/layout(-content-template|-pattern)?\//;
const MAX_VALUES = 50; // per prop

export function createLivePreview(getDocument) {
  // "<uuid>/<prop>" → trimmed values the server or the editor had for it
  const known = new Map();

  function remember(id, value) {
    const values = known.get(id) ?? new Set();
    values.delete(value.trim());
    values.add(value.trim());
    if (values.size > MAX_VALUES) values.delete(values.values().next().value);
    known.set(id, values);
  }

  function show(doc, id, value) {
    const walker = doc.createTreeWalker(doc, 128); // NodeFilter.SHOW_COMMENT
    for (let start = walker.nextNode(); start; start = walker.nextNode()) {
      if (start.data.trim() !== `canvas-prop-start-${id}`) continue;
      const nodes = [];
      let n = start.nextSibling;
      for (; n && !(n.nodeType === 8 && n.data.trim() === `canvas-prop-end-${id}`); n = n.nextSibling) nodes.push(n);
      if (!n) continue;
      // The server renders an emptied prop as nothing at all: give typing a text node again.
      if (!nodes.length && known.get(id)?.has("")) nodes.push(start.parentNode.insertBefore(doc.createTextNode(""), n));
      if (nodes.length !== 1 || nodes[0].nodeType !== 3) continue;
      // One text node showing a known value proves the prop renders one to one (not rich text or transformed).
      const [, lead, text, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(nodes[0].data);
      if (known.get(id)?.has(text)) nodes[0].data = lead + value.trim() + trail;
    }
  }

  return {
    /** Remember the values a layout response holds. */
    response(path, { status, body }) {
      try {
        if (status !== 200 || !LAYOUT.test(path.split("?")[0])) return;
        const { model } = JSON.parse(new TextDecoder().decode(body));
        for (const [uuid, component] of Object.entries(model ?? {})) {
          for (const [prop, value] of Object.entries(component?.resolved ?? {})) {
            if (typeof value === "string") remember(`${uuid}/${prop}`, value);
          }
        }
      } catch {} // never fail the request
    },
    /** Apply a layout PATCH's text props to the previews. */
    edit(path, bodyBytes) {
      try {
        if (!LAYOUT.test(path.split("?")[0])) return;
        const { componentInstanceUuid, model } = JSON.parse(new TextDecoder().decode(bodyBytes));
        const frames = [...(getDocument()?.querySelectorAll("iframe[data-canvas-preview]") ?? [])];
        for (const [prop, value] of Object.entries(model?.resolved ?? {})) {
          if (typeof value !== "string") continue;
          const id = `${componentInstanceUuid}/${prop}`;
          for (const frame of frames) if (frame.contentDocument) show(frame.contentDocument, id, value);
          remember(id, value);
        }
      } catch {} // never fail the request
    },
  };
}
