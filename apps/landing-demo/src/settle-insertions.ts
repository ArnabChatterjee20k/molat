// The moment a suggested addition is accepted with the pointer: its green lets go and the words stay, as ordinary text.

const LETTING_GO = { duration: 520, easing: "cubic-bezier(0.23, 1, 0.32, 1)" } as const;

/**
 * Remembers how a suggestion's added words look, and returns what plays once they are accepted. It draws over the
 * text, in `place`, and never in the editor: the words themselves are plain, and can be typed in, at once.
 */
export function settleInsertions(place: HTMLElement, suggestion: string): () => void {
  const ghosts: HTMLElement[] = [];
  const underlines: HTMLElement[] = [];
  const origin = place.getBoundingClientRect();
  const put = (element: HTMLElement, { x, y, width, height }: { x: number; y: number; width: number; height: number }): void => {
    element.setAttribute("aria-hidden", "true");
    Object.assign(element.style, { left: `${x - origin.x}px`, top: `${y - origin.y}px`, width: `${width}px`, height: `${height}px` });
  };
  for (const words of place.querySelectorAll<HTMLElement>(`ins[data-suggestion="${CSS.escape(suggestion)}"]`)) {
    const block = words.closest<HTMLElement>("[data-block-id]")!;
    const ghost = block.cloneNode(true) as HTMLElement;
    for (const element of [ghost, ...ghost.querySelectorAll("[data-block-id]")]) element.removeAttribute("data-block-id");
    ghost.classList.add("letting-go");
    put(ghost, block.getBoundingClientRect());
    ghosts.push(ghost);
    const thickness = Number.parseFloat(getComputedStyle(words).fontSize) * 0.05;
    for (const { x, y, width, height } of words.getClientRects()) {
      const underline = document.createElement("span");
      underline.className = "letting-go-line";
      put(underline, { x, y: y + height * 0.86, width, height: Math.max(2, thickness) });
      underlines.push(underline);
    }
  }
  return () => {
    place.append(...ghosts, ...underlines);
    const playing = [
      ...ghosts.map((ghost) => ghost.animate([{ opacity: 1 }, { opacity: 0 }], LETTING_GO)),
      ...underlines.map((underline) => underline.animate([{ transform: "scaleX(1)" }, { transform: "scaleX(0)" }], LETTING_GO)),
    ];
    for (const animation of playing) animation.addEventListener("finish", () => (animation.effect as KeyframeEffect).target?.remove());
  };
}
