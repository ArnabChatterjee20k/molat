// Loads the live pieces of the landing page: the real editor, built from apps/landing-demo into demo/. The first
// screen's loads once the page is painted, the others when they come near the viewport. Until then, and if they
// can't load, each piece shows its document as plain HTML.
(() => {
  const pieces = [...document.querySelectorAll("[data-live]")];
  const load = async (piece) => {
    try {
      const { startLivePiece } = await import("../demo/live-demo.js");
      await startLivePiece(piece);
      piece.dataset.ready = "";
    } catch (error) {
      console.error(error);
      piece.dataset.failed = "";
      for (const control of piece.querySelectorAll("[data-live-control]")) control.hidden = true;
      piece.querySelector("[data-live-failure]").hidden = false;
    }
  };
  const nearViewport = new IntersectionObserver(
    (entries) => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        nearViewport.unobserve(target);
        load(target);
      }
    },
    { rootMargin: "600px 0px" },
  );
  // Two frames: the first paints the page.
  requestAnimationFrame(() => requestAnimationFrame(() => pieces.forEach((piece) => nearViewport.observe(piece))));
})();
