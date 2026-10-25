// Walks Preact vnode trees in node, without a DOM: what the browser would build, as data.
type Node = { type: unknown; props: Record<string, any> };

const isNode = (x: unknown): x is Node => typeof x === "object" && x !== null && "type" in x && "props" in x;

/** The output of a component vnode: a function component is called; a class component is constructed (not mounted, so its first state) and rendered. */
function expand(x: Node): unknown {
  const T = x.type as any;
  if (!T.prototype?.render) return T(x.props);
  const c = new T(x.props);
  return c.render(c.props, c.state);
}

/** Every vnode under `root` (itself first), components expanded (function components called, class components rendered). */
export function walk(root: unknown): Node[] {
  const out: Node[] = [];
  const visit = (x: unknown): void => {
    if (Array.isArray(x)) return x.forEach(visit);
    if (!isNode(x)) return;
    if (typeof x.type === "function") return visit(expand(x));
    out.push(x);
    visit(x.props.children);
  };
  visit(root);
  return out;
}

/** The text children under `root`, joined (what textContent would read). */
export function textOf(root: unknown): string {
  if (Array.isArray(root)) return root.map(textOf).join("");
  if (typeof root === "string" || typeof root === "number") return String(root);
  if (!isNode(root)) return "";
  if (typeof root.type === "function") return textOf(expand(root));
  return textOf(root.props.children);
}

/** Every string that reaches the DOM as text, with the element it sits in. */
export function texts(root: unknown): { parent: string; text: string }[] {
  const out: { parent: string; text: string }[] = [];
  for (const n of walk(root)) {
    const kids = ([] as unknown[]).concat(n.props.children ?? []).flat(Infinity);
    for (const k of kids) if (typeof k === "string") out.push({ parent: String(n.type), text: k });
  }
  return out;
}
