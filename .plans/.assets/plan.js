// Small enhancements shared by DESIGN.html and STATUS.html.
// Every document stays complete and readable with this file missing.
(() => {
  buildRail();
  buildTrack();
  wireCopyButtons();

  // Contents list, built from the headings so nobody has to maintain it by hand.
  function buildRail() {
    const rail = document.querySelector(".rail");
    if (!rail) return;
    const headings = [...document.querySelectorAll("main h2[id], main .phase h3[id]")];
    if (!headings.length) { rail.remove(); return; }

    const list = document.createElement("ol");
    const links = new Map();
    for (const heading of headings) {
      const li = document.createElement("li");
      if (heading.tagName === "H3") li.className = "sub";
      const a = document.createElement("a");
      a.href = "#" + heading.id;
      const numeral = heading.querySelector(".numeral");
      a.textContent = numeral
        ? `${numeral.textContent}. ${heading.textContent.trim().slice(numeral.textContent.length).trim()}`
        : heading.textContent.trim();
      li.append(a);
      list.append(li);
      links.set(heading, a);
    }
    const inner = document.createElement("div");
    inner.className = "rail-inner";
    inner.append(list);
    rail.append(inner);

    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        for (const a of links.values()) a.classList.remove("here");
        links.get(entry.target).classList.add("here");
      }
    }, { rootMargin: "0px 0px -75% 0px" });
    headings.forEach((h) => observer.observe(h));
  }

  // Joins the stops with a stepped line and marks the first phase that isn't done.
  function buildTrack() {
    const track = document.querySelector(".track");
    if (!track) return;
    const stops = [...track.querySelectorAll("li")];
    stops.forEach((li, i) => {
      li.style.setProperty("--i", i);
      li.style.setProperty("--n", stops.length);
    });

    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.classList.add("track-line");
    svg.setAttribute("aria-hidden", "true");
    track.prepend(svg);

    const current = stops.find((li) => li.dataset.state !== "done") ?? stops.at(-1);
    current.classList.add("current");

    const draw = () => {
      svg.replaceChildren();
      const origin = track.getBoundingClientRect();
      const centres = stops.map((li) => {
        const box = li.querySelector(".waypoint").getBoundingClientRect();
        return { x: box.left + box.width / 2 - origin.left, y: box.top + box.height / 2 - origin.top };
      });

      for (let i = 0; i < centres.length - 1; i++) {
        const a = centres[i], b = centres[i + 1];
        const path = document.createElementNS(NS, "path");
        path.setAttribute("d", `M${a.x} ${a.y} H${(a.x + b.x) / 2} V${b.y} H${b.x}`);
        path.setAttribute("class", stops[i].dataset.state === "done" ? "done" : "ahead");
        svg.append(path);
      }
    };

    draw();
    window.addEventListener("resize", draw);
    if (document.fonts?.ready) document.fonts.ready.then(draw);
  }

  function wireCopyButtons() {
    for (const block of document.querySelectorAll(".prompt")) {
      const pre = block.querySelector("pre");
      if (!pre) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "copy";
      button.textContent = "Copy prompt";
      button.addEventListener("click", async () => {
        const text = pre.textContent.trim();
        let copied = true;
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          copied = copyWithSelection(pre);
        }
        button.textContent = copied ? "Copied" : "Select and copy by hand";
        setTimeout(() => { button.textContent = "Copy prompt"; }, 2000);
      });
      block.append(button);
    }
  }

  function copyWithSelection(element) {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    try { return document.execCommand("copy"); } catch { return false; }
  }
})();
