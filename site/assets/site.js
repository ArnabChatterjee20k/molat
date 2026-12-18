// Shared by every page: copy buttons, controls that only work with JavaScript, and the docs search.
(() => {
  for (const element of document.querySelectorAll("[data-js-only]")) element.hidden = false;

  // A copy button copies the text of the element its data-copy-target names, then says so.
  for (const button of document.querySelectorAll("[data-copy-target]")) {
    const label = button.querySelector("[data-copy-label]") ?? button;
    const idleText = label.textContent;
    let resetTimer = 0;
    button.addEventListener("click", () => {
      const target = document.getElementById(button.dataset.copyTarget);
      if (!target) return;
      const show = (text) => {
        label.textContent = text;
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => (label.textContent = idleText), 2500);
      };
      if (!navigator.clipboard) return show("Copy failed");
      navigator.clipboard.writeText(target.textContent).then(
        () => show(button.dataset.copiedLabel ?? "Copied"),
        () => show("Copy failed"),
      );
    });
  }

  // Docs search: filters page titles and section headings from search-index.js.
  const input = document.getElementById("docs-search-input");
  const results = document.getElementById("docs-search-results");
  const index = window.MOLAT_SEARCH_INDEX;
  if (!input || !results || !Array.isArray(index)) return;
  const root = document.documentElement.dataset.siteRoot ?? "";
  const entries = [];
  for (const page of index) {
    entries.push({ text: page.title, page: page.group, href: page.href });
    for (const heading of page.headings) entries.push({ text: heading.text, page: page.title, href: `${page.href}#${heading.id}` });
  }

  const render = () => {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    results.replaceChildren();
    if (words.length === 0) {
      results.hidden = true;
      return;
    }
    const matches = entries.filter((entry) => {
      const text = `${entry.text} ${entry.page}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
    for (const entry of matches.slice(0, 8)) {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = root + entry.href;
      const title = document.createElement("span");
      title.textContent = entry.text;
      const page = document.createElement("span");
      page.className = "result-page";
      page.textContent = entry.page;
      link.append(title, page);
      item.append(link);
      results.append(item);
    }
    if (matches.length === 0) {
      const item = document.createElement("li");
      item.className = "result-empty";
      item.textContent = "No page matches.";
      results.append(item);
    }
    results.hidden = false;
  };

  input.addEventListener("input", render);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      input.value = "";
      render();
    } else if (event.key === "Enter") {
      const first = results.querySelector("a");
      if (first) location.href = first.href;
    } else if (event.key === "ArrowDown") {
      const first = results.querySelector("a");
      if (first) {
        event.preventDefault();
        first.focus();
      }
    }
  });
  results.addEventListener("keydown", (event) => {
    const links = [...results.querySelectorAll("a")];
    const at = links.indexOf(document.activeElement);
    if (at < 0) return;
    if (event.key === "ArrowDown" && at < links.length - 1) {
      event.preventDefault();
      links[at + 1].focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      (at === 0 ? input : links[at - 1]).focus();
    } else if (event.key === "Escape") {
      input.focus();
      input.value = "";
      render();
    }
  });
  document.addEventListener("click", (event) => {
    if (!results.hidden && !results.contains(event.target) && event.target !== input) results.hidden = true;
  });
  document.addEventListener("keydown", (event) => {
    const target = event.target;
    const isTyping = target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    if (event.key === "/" && !isTyping && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      input.focus();
    }
  });
})();
