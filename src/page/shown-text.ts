import type { Frame, Page } from "playwright-core";

function holdsText(starts: Element[], wanted: string) {
  const range = new Range();

  function drawn(text: Text) {
    if (!text.data.trim()) return true;
    range.selectNodeContents(text);
    return range.getClientRects().length > 0;
  }

  function shown(element: Element): string {
    const { display, visibility, contentVisibility } = getComputedStyle(element);
    if (contentVisibility === "hidden") return "";
    if (display !== "contents" && !element.checkVisibility({ opacityProperty: true })) return "";
    const visible = visibility === "visible";
    if (element instanceof HTMLInputElement)
      return visible && /^(submit|button)$/.test(element.type) ? element.value : "";
    const slotted = element instanceof HTMLSlotElement ? element.assignedNodes() : [];
    let nodes = slotted.length ? slotted : [...(element.shadowRoot ?? element).childNodes];
    if (element instanceof HTMLDetailsElement && !element.open)
      nodes = [...element.children].filter((child) => child.localName === "summary").slice(0, 1);
    return nodes
      .map((node) => {
        if (node instanceof Element) return shown(node);
        return node instanceof Text && visible && drawn(node) ? node.data : "";
      })
      .join("");
  }

  const [text = "", ...texts] = [wanted.trim(), ...starts.map(shown)].map((one) =>
    one
      .replace(/[\u200b\u00ad]/g, "")
      .replace(/\s+/g, " ")
      .toLowerCase(),
  );
  return texts.some((one) => one.includes(text));
}

export const showsText = (scope: Page | Frame, text: string) =>
  scope.locator(":root").or(scope.getByText(text)).evaluateAll(holdsText, text);
