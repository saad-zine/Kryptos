/**
 * Floating UI helpers for a layout that applies CSS `zoom` to <html>.
 * Floating UI measures viewport pixels, while floating elements are laid out
 * inside the zoomed root's local coordinate space.
 */

export function getEffectiveZoom(element: HTMLElement) {
  let zoom = 1;
  let node: HTMLElement | null = element;
  while (node) {
    const value = Number.parseFloat(getComputedStyle(node).zoom);
    if (Number.isFinite(value) && value > 0) zoom *= value;
    node = node.parentElement;
  }
  return zoom;
}

export function createLayoutAnchor(element: HTMLElement) {
  return {
    contextElement: element,
    getBoundingClientRect() {
      const rect = element.getBoundingClientRect();
      const zoom = getEffectiveZoom(element) || 1;
      return {
        x: rect.x / zoom,
        y: rect.y / zoom,
        width: rect.width / zoom,
        height: rect.height / zoom,
        top: rect.top / zoom,
        right: rect.right / zoom,
        bottom: rect.bottom / zoom,
        left: rect.left / zoom,
      };
    },
  };
}
