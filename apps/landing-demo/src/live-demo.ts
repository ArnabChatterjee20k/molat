/** Puts the real editor in the landing page's demo box. The editor and its styles load here, not with the page. */
export async function startLiveDemo(box: HTMLElement): Promise<void> {
  const { mountDemo } = await import("./mount-demo.ts");
  mountDemo(box);
}
