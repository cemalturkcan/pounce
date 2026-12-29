import type { Frame } from "playwright-core";

function paints(asked: Node | Element[], words: string) {
  type Box = Pick<DOMRect, "left" | "top" | "right" | "bottom">;
  const look = {
    above(node: Element) {
      const root = node.getRootNode();
      return (
        node.assignedSlot ?? node.parentElement ?? (root instanceof ShadowRoot ? root.host : null)
      );
    },
    plain: (text: string) =>
      text
        .replace(/[\u200b\u00ad]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase(),
    wide: ({ left, top, right, bottom }: Box) => right - left > 1 && bottom - top > 1,
    cuts: (overflow: string) => overflow === "hidden" || overflow === "clip",
    coloured(node: Element) {
      const { webkitTextFillColor, backgroundClip } = getComputedStyle(node);
      return backgroundClip.includes("text") || !/^rgba\(.*, 0\)$/.test(webkitTextFillColor);
    },
  };

  function uncut(from: Element, start: Box) {
    const box = { left: start.left, top: start.top, right: start.right, bottom: start.bottom };
    let position = "static";
    for (let node: Element | null = from; node; node = look.above(node)) {
      const style = getComputedStyle(node);
      const moved = style.transform !== "none" || style.filter !== "none";
      const free =
        !moved &&
        (position === "fixed" || (position === "absolute" && style.position === "static"));
      if (free || style.display === "contents") continue;
      position = style.position;
      if (style.display === "inline" || node === document.body || node === document.documentElement)
        continue;
      const edge = node.getBoundingClientRect();
      if (style.overflowX !== "visible" && !look.wide(edge)) return false;
      if (look.cuts(style.overflowX)) {
        box.left = Math.max(box.left, edge.left);
        box.right = Math.min(box.right, edge.right);
      }
      if (look.cuts(style.overflowY)) {
        box.top = Math.max(box.top, edge.top);
        box.bottom = Math.min(box.bottom, edge.bottom);
      }
      if (!look.wide(box)) return false;
    }
    return true;
  }

  function opaque(node: Element): boolean {
    const over = look.above(node);
    if (getComputedStyle(node).display === "contents") return !over || opaque(over);
    return node.checkVisibility({ opacityProperty: true });
  }

  const boxPaints = (node: Element) =>
    opaque(node) &&
    getComputedStyle(node).visibility === "visible" &&
    uncut(node, node.getBoundingClientRect());

  const wanted = look.plain(words);
  const range = new Range();

  function painted(text: Text, node: Element) {
    range.selectNodeContents(text);
    const boxes = [...range.getClientRects()];
    return (
      !boxes.length ||
      (opaque(node) && look.coloured(node) && boxes.some((box) => uncut(node, box)))
    );
  }

  function wordsPaint(element: Element) {
    if (element instanceof HTMLOptionElement) {
      const list = element.closest("select");
      if (list && !list.multiple && list.size <= 1)
        return element.selected && look.plain(element.label).includes(wanted) && boxPaints(list);
    }
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)
      return (
        look.plain(element.value).includes(wanted) && boxPaints(element) && look.coloured(element)
      );
    if (!opaque(element)) return false;
    let rendered = look.plain(
      element instanceof HTMLElement ? element.innerText : (element.textContent ?? ""),
    );
    for (const node of [element, ...element.querySelectorAll("*")]) {
      if (!rendered.includes(wanted)) return false;
      if (getComputedStyle(node).visibility !== "visible") continue;
      for (const text of node.childNodes)
        if (text instanceof Text && look.plain(text.data) && !painted(text, node))
          rendered = look.plain(rendered.replace(look.plain(text.data), () => " "));
    }
    return rendered.includes(wanted);
  }

  return Array.isArray(asked)
    ? asked.some(wordsPaint)
    : asked instanceof Element && boxPaints(asked);
}

async function framePaints(frame: Frame): Promise<boolean> {
  const parent = frame.parentFrame();
  if (!parent) return true;
  const holder = await frame.frameElement();
  try {
    return (await holder.evaluate(paints, "")) && (await framePaints(parent));
  } finally {
    await holder.dispose();
  }
}

export const showsWords = async (frame: Frame, words: string) =>
  (await frame.getByText(words).evaluateAll(paints, words)) && framePaints(frame);
