// The landing page: loading the live demo, the suggestion and comment mocks, and the code tabs.
(() => {
  // ---- Code tabs: one panel per example; the pressed tab shows its panel.
  const tabButtons = [...document.querySelectorAll("[data-code-tab]")];
  const codeCopy = document.getElementById("code-copy");
  for (const button of tabButtons) {
    button.addEventListener("click", () => {
      for (const other of tabButtons) {
        const isPicked = other === button;
        other.setAttribute("aria-pressed", String(isPicked));
        document.getElementById(`code-${other.dataset.codeTab}`).hidden = !isPicked;
      }
      if (codeCopy) codeCopy.dataset.copyTarget = `code-${button.dataset.codeTab}-text`;
    });
  }

  // ---- Suggestion mock: accept or reject, then show it again.
  const review = document.querySelector("[data-review]");
  if (review) {
    const setReview = (state) => {
      for (const part of review.querySelectorAll("[data-review-show]")) part.hidden = !part.dataset.reviewShow.split(" ").includes(state);
    };
    review.querySelector("[data-review-accept]").addEventListener("click", () => setReview("accepted"));
    review.querySelector("[data-review-reject]").addEventListener("click", () => setReview("rejected"));
    review.querySelector("[data-review-reset]").addEventListener("click", () => setReview("pending"));
  }

  // ---- Comment thread mock: resolve and reopen.
  const thread = document.querySelector("[data-thread]");
  if (thread) {
    const setResolved = (isResolved) => {
      thread.querySelector("[data-thread-open]").hidden = isResolved;
      thread.querySelector("[data-thread-resolved]").hidden = !isResolved;
    };
    thread.querySelector("[data-thread-resolve]").addEventListener("click", () => setResolved(true));
    thread.querySelector("[data-thread-reopen]").addEventListener("click", () => setResolved(false));
  }

  // ---- The live demo: the real editor, built from apps/landing-demo into demo/. It loads when its box comes near
  // the viewport; until then, and if it can't load, the box shows the document as plain HTML.
  const demo = document.querySelector("[data-demo]");
  if (!demo) return;
  const loadDemo = async () => {
    try {
      const { startLiveDemo } = await import("../demo/live-demo.js");
      await startLiveDemo(demo);
    } catch (error) {
      console.error(error);
      for (const part of demo.querySelectorAll("[data-js-only]")) part.hidden = true;
      document.querySelector("[data-demo-note]").textContent = "The live editor could not load. Reload the page to try again.";
    }
  };
  const nearViewport = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      nearViewport.disconnect();
      loadDemo();
    },
    { rootMargin: "400px 0px" },
  );
  nearViewport.observe(demo);
})();
