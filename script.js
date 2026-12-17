/* ============================================================
   Hedwig Owl — script.js

   This file is split into three parts:
   1. MOCK DATA + DATA ACCESS  -- everything that talks to "the backend".
      Right now that's a fake in-memory array, but every place that
      touches it goes through getFiles(), so swapping this for a real
      API later only means rewriting that one function.
   2. RENDERING  -- turns file objects into DOM cards.
   3. STATE + EVENTS -- sorting, date search, and progressive scroll
      loading, all working together on top of parts 1 and 2.
   ============================================================ */

(function () {
  "use strict";

  /* ==========================================================
     1. REAL DATA ACCESS -- fetches Hedwig's actual report manifest
     ========================================================== */

  // Your repo's public raw-file base URL. If the repo or branch name
  // ever changes, this is the one line to update.
  const REPO_BASE_URL = "https://raw.githubusercontent.com/soumya-rathod2411/hedwigOwl/main/";
  const MANIFEST_URL = REPO_BASE_URL + "reports/index.json";

  // The manifest is fetched once and cached here. archiveFetchPromise
  // makes sure that even if getFiles() is called multiple times before
  // the first fetch finishes (e.g. the initial load firing right as
  // the scroll observer also fires), only one network request ever
  // goes out -- everyone just waits on the same promise.
  let archiveFetchPromise = null;

  // The original (GitHub) source of the report list. Kept as a fallback now
  // that Supabase is the main source (see fetchArchive below).
  function fetchArchiveFromGitHub() {
    let archiveFetchPromise;   // local: caching is done by fetchArchive()

    archiveFetchPromise = // Cache-bust by the minute so a freshly pushed report shows up without
    // waiting on the browser/CDN to expire its old copy of index.json.
    fetch(MANIFEST_URL + "?v=" + Math.floor(Date.now() / 60000))
      .then((res) => {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then((manifest) => {
        if (!Array.isArray(manifest)) {
          throw new Error("Manifest was not a list as expected");
        }

        // Security: only trust entries that actually look like a real
        // Hedwig report. This isn't about distrusting your own pipeline
        // -- it's a cheap, defense-in-depth check so that if this JSON
        // file is ever malformed, corrupted, or (once the repo is
        // public) someone with write access ever pushes something
        // unexpected, the site can't be made to build a link to an
        // arbitrary filename/path instead of a real report.
        const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
        const PDF_PATTERN = /^hedwig_report_\d{4}-\d{2}-\d{2}\.pdf$/;
        const TXT_PATTERN = /^hedwig_report_\d{4}-\d{2}-\d{2}\.txt$/;

        return manifest
          .filter((entry) =>
            entry &&
            typeof entry.date === "string" && DATE_PATTERN.test(entry.date) &&
            typeof entry.pdf === "string" && PDF_PATTERN.test(entry.pdf) &&
            typeof entry.txt === "string" && TXT_PATTERN.test(entry.txt)
          )
          .map((entry) => ({
            id: entry.pdf,
            name: "Hedwig Report",
            type: "pdf",
            date: entry.date,
            url: REPO_BASE_URL + "reports/txt/" + entry.txt,
            pdfUrl: REPO_BASE_URL + "reports/pdf/" + entry.pdf
          }));
      });

    return archiveFetchPromise;
  }

  /* ---- Supabase (main source once configured) ----
     Fill these two in after the Supabase setup. Both are SAFE to be public:
     the URL is just an address, and the "anon / publishable" key can only
     READ reports (the database rules forbid it from changing anything).
     NEVER put the secret / service key here. Leave them "" to keep using
     GitHub only. */
  const SUPABASE_URL = "https://nhrsblmsgfunjwyqfknw.supabase.co";        // e.g. "https://abcdefgh.supabase.co"
  const SUPABASE_ANON_KEY = "sb_publishable_YGWlkKFKRSoZxE2jKYsacA_u38Eq3wC";   // the public read-only key

  const SUPABASE_ON =
    /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(SUPABASE_URL) && SUPABASE_ANON_KEY.length > 20;

  function supabaseHeaders() {
    const h = { apikey: SUPABASE_ANON_KEY };
    if (SUPABASE_ANON_KEY.startsWith("eyJ")) h.Authorization = "Bearer " + SUPABASE_ANON_KEY;
    return h;
  }

  function fetchArchiveFromSupabase() {
    const url = SUPABASE_URL + "/rest/v1/reports?select=report_date,pdf_path&order=report_date.desc&limit=1000";
    return fetch(url, { headers: supabaseHeaders() })
      .then((res) => {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then((rows) => {
        if (!Array.isArray(rows) || rows.length === 0) throw new Error("Supabase returned no reports");
        const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
        const PDF_PATTERN = /^hedwig_report_\d{4}-\d{2}-\d{2}\.pdf$/;
        return rows
          .filter((r) =>
            r && DATE_PATTERN.test(String(r.report_date)) && PDF_PATTERN.test(String(r.pdf_path)))
          .map((r) => {
            const pdfUrl = SUPABASE_URL + "/storage/v1/object/public/reports-pdf/" + r.pdf_path;
            return {
              id: r.pdf_path,
              name: "Hedwig Report",
              type: "pdf",
              date: r.report_date,
              source: "supabase",
              url: pdfUrl,
              pdfUrl: pdfUrl
            };
          });
      });
  }

  // Supabase first; if it is not configured, paused, or empty, fall back to
  // the GitHub copy so the site never goes blank.
  function fetchArchive() {
    if (archiveFetchPromise) return archiveFetchPromise;
    archiveFetchPromise = SUPABASE_ON
      ? fetchArchiveFromSupabase().catch((err) => {
          console.error("Supabase list failed, using GitHub instead:", err);
          return fetchArchiveFromGitHub();
        })
      : fetchArchiveFromGitHub();
    return archiveFetchPromise;
  }

  // The single function every part of the UI calls to get files.
  // options:
  //   sort:   "newest" | "oldest"
  //   date:   "YYYY-MM-DD" or null  -- if set, only that date is returned
  //   offset: number of files to skip (for pagination)
  //   limit:  max number of files to return
  function getFiles(options) {
    const { sort, date, offset, limit } = options;

    return fetchArchive()
      .then((archive) => {
        let results = archive.slice();

        if (date) {
          results = results.filter((f) => f.date === date);
        }

        results.sort((a, b) => {
          if (sort === "oldest") return a.date.localeCompare(b.date);
          return b.date.localeCompare(a.date); // "newest" default
        });

        const page = results.slice(offset, offset + limit);

        return {
          files: page,
          total: results.length,
          hasMore: offset + limit < results.length
        };
      })
      .catch((err) => {
        console.error("Hedwig archive fetch failed:", err);
        // A failed fetch and a genuinely empty archive need to look
        // different to the person using the site -- this flag lets
        // the rendering code tell them apart.
        return { files: [], total: 0, hasMore: false, error: true };
      });
  }

  /* ==========================================================
     2. RENDERING
     ========================================================== */

  // One small inline SVG per file type: an envelope with a wax-seal
  // emblem, in the same antique gold/charcoal line-art style as the
  // header logo. The seal holds a plain letter monogram per file type
  // (an original mark, not any trademarked crest) so cards stay easy
  // to tell apart at a glance.
  const FILE_ICONS = {
    pdf: fileIconSVG("P"),
    docx: fileIconSVG("D"),
    xlsx: fileIconSVG("X"),
    png: fileIconSVG("I")
  };

  function fileIconSVG(monogram) {
    return `
      <svg class="file-icon" viewBox="0 0 36 32" aria-hidden="true">
        <!-- envelope body -->
        <rect x="2" y="6" width="32" height="23" rx="1.5"
              fill="#F3ECD9" stroke="#C9A227" stroke-width="1.2" />
        <!-- envelope flap -->
        <path d="M2 7l16 12L34 7" fill="none" stroke="#C9A227" stroke-width="1.2"
              stroke-linejoin="round" />
        <!-- wax seal -->
        <circle cx="18" cy="19" r="6.4" fill="#8B2E22" stroke="#6E2419" stroke-width="0.6" />
        <circle cx="18" cy="19" r="4.6" fill="none" stroke="#C9A227" stroke-width="0.5" opacity="0.6" />
        <text x="18" y="21.5" text-anchor="middle" font-family="Cormorant Garamond, serif"
              font-weight="600" font-size="7" fill="#EFE4C8">${monogram}</text>
      </svg>
    `;
  }

  function formatDisplayDate(dateStr) {
    const d = new Date(dateStr + "T00:00:00");
    return d.toLocaleDateString("en-US", {
      month: "long",
      day: "numeric",
      year: "numeric"
    });
  }

  // ---- Read / unread marks, remembered on this device only ----
  // localStorage can be blocked or empty (private window etc.), so every
  // access is wrapped in try/catch and the site works fine without it.
  const READ_KEY = "hedwigOwlRead";
  function loadReadSet() {
    try {
      const arr = JSON.parse(localStorage.getItem(READ_KEY) || "[]");
      return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : []);
    } catch (e) { return new Set(); }
  }
  function saveReadSet(set) {
    try { localStorage.setItem(READ_KEY, JSON.stringify(Array.from(set))); } catch (e) {}
  }
  const readSet = loadReadSet();

  function createFileCard(file) {
    const card = document.createElement("a");
    card.className = "file-card";
    // The link points at the plain-text report (browsers display .txt, they
    // never download it), so it still works if JS fails. Normally the click
    // is intercepted and the report opens in the in-site reader instead.
    card.href = file.url;
    card.target = "_blank";
    card.rel = "noopener noreferrer";
    card.addEventListener("click", (ev) => {
      ev.preventDefault();
      // Taps on the little circle only toggle "read" -- they never open the report.
      if (ev.target.closest(".read-toggle")) return;
      openReader(file);
    });

    const tick = document.createElement("button");
    tick.type = "button";
    tick.className = "read-toggle";
    tick.setAttribute("aria-label", "Mark this report as read");
    tick.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    function paintRead() {
      const isRead = readSet.has(file.id);
      tick.classList.toggle("is-read", isRead);
      card.classList.toggle("is-read", isRead);
      tick.setAttribute("aria-pressed", String(isRead));
    }
    tick.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      toggleRead(file);
    });
    paintRead();
    card.appendChild(tick);

    // Icon markup is always one of our own fixed SVG strings (never
    // built from file data), so it's safe as innerHTML.
    const iconWrap = document.createElement("span");
    iconWrap.innerHTML = FILE_ICONS[file.type] || FILE_ICONS.pdf;
    card.appendChild(iconWrap.firstElementChild);

    // file.name and the formatted date DO come from data (the fetched
    // manifest) -- textContent is used instead of innerHTML for these
    // specifically so that even if that data ever contained HTML/script
    // content, it would just display as plain text, never execute.
    const info = document.createElement("div");
    info.className = "file-info";

    const nameEl = document.createElement("p");
    nameEl.className = "file-name";
    nameEl.textContent = file.name;

    const dateEl = document.createElement("p");
    dateEl.className = "file-date";
    dateEl.textContent = formatDisplayDate(file.date);

    info.appendChild(nameEl);
    info.appendChild(dateEl);
    card.appendChild(info);

    const chevronWrap = document.createElement("span");
    chevronWrap.innerHTML = `
      <svg class="file-chevron" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.5"
              stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    `;
    card.appendChild(chevronWrap.firstElementChild);

    return card;
  }

  /* ==========================================================
     3. STATE + EVENTS
     ========================================================== */

  const grid = document.getElementById("file-grid");            // "All reports" (read)
  const unreadGrid = document.getElementById("unread-grid");
  const unreadEmpty = document.getElementById("unread-empty");
  const unreadCount = document.getElementById("unread-count");
  const readEmpty = document.getElementById("read-empty");
  const endMessage = document.getElementById("end-message");
  const emptyMessage = document.getElementById("empty-message");
  const errorMessage = document.getElementById("error-message");
  const viewMoreBtn = document.getElementById("view-more-btn");
  const dateInput = document.getElementById("date-search-input");
  const sortButtons = document.querySelectorAll(".sort-btn");
  const mainSections = document.getElementById("report-sections");

  const BATCH_SIZE = 9;

  const state = {
    sort: "newest",
    date: null,
    showAllRead: false,   // "View more" on the All reports list
    files: []             // every report that matches the current sort/date
  };

  // Fetches the (sorted, date-filtered) list once, then splits it by read state.
  function reload() {
    getFiles({ sort: state.sort, date: state.date, offset: 0, limit: Infinity })
      .then((result) => {
        if (result.error) {
          errorMessage.hidden = false;
          mainSections.hidden = true;
          return;
        }
        errorMessage.hidden = true;
        mainSections.hidden = false;
        state.files = result.files;
        render();
      });
  }

  // Draws the two lists from state.files + the current read marks.
  // Unticked reports sit under "Unread reports" (top); ticking one moves it
  // down into "All reports", and unticking sends it back up.
  function render() {
    unreadGrid.textContent = "";
    grid.textContent = "";

    const unread = state.files.filter((f) => !readSet.has(f.id));
    const read = state.files.filter((f) => readSet.has(f.id));

    unread.forEach((f) => unreadGrid.appendChild(createFileCard(f)));
    unreadCount.textContent = unread.length ? "(" + unread.length + ")" : "";
    unreadEmpty.hidden = unread.length > 0;

    const shown = state.showAllRead ? read : read.slice(0, BATCH_SIZE);
    shown.forEach((f) => grid.appendChild(createFileCard(f)));
    readEmpty.hidden = read.length > 0;

    viewMoreBtn.hidden = state.showAllRead || read.length <= BATCH_SIZE;
    endMessage.hidden = !(read.length > BATCH_SIZE && state.showAllRead);

    emptyMessage.hidden = state.files.length > 0;
    if (state.files.length === 0) {
      unreadEmpty.hidden = true;
      readEmpty.hidden = true;
    }
  }

  // Called by a card's circle. Updates instantly and saves on this device.
  function toggleRead(file) {
    const nowRead = !readSet.has(file.id);
    if (nowRead) readSet.add(file.id); else readSet.delete(file.id);
    saveReadSet(readSet);
    render();
  }

  // ---- Sort buttons ----
  sortButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const newSort = btn.getAttribute("data-sort");
      if (newSort === state.sort) return;
      sortButtons.forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      state.sort = newSort;
      state.showAllRead = false;
      reload();
    });
  });

  // ---- Date search ----
  dateInput.addEventListener("change", () => {
    state.date = dateInput.value || null;
    state.showAllRead = false;
    reload();
  });

  // ---- View more button (All reports list) ----
  viewMoreBtn.addEventListener("click", () => {
    state.showAllRead = true;
    render();
  });

  // ---- In-site report reader ----
  const readerEl = document.getElementById("reader");
  const readerBody = document.getElementById("reader-body");
  const readerTitle = document.getElementById("reader-title");
  let lastFocused = null;
  let currentFile = null;   // the report open in the reader (what Download saves)

  // Adds text to a parent, turning **bold** pieces into <strong>. Built
  // with createElement/textContent only, so report text can never inject HTML.
  function addInline(parent, text) {
    text.split("**").forEach((piece, i) => {
      if (!piece) return;
      if (i % 2 === 1) {
        const b = document.createElement("strong");
        b.textContent = piece;
        parent.appendChild(b);
      } else {
        parent.appendChild(document.createTextNode(piece));
      }
    });
  }

  const LABEL_PATTERN = /^(What happened|Why you should care|Impact|What to do|Source):\s*(.*)$/;

  function renderReportText(text) {
    readerBody.textContent = "";
    let list = null;
    text.split("\n").forEach((raw, idx) => {
      const line = raw.trim();
      if (idx < 2 || /^=+$/.test(line) || !line) { list = null; return; } // skip title block
      if (line.startsWith("## ")) {
        list = null;
        const h = document.createElement("h2");
        h.textContent = line.slice(3);
        readerBody.appendChild(h);
      } else if (line.startsWith("- ") || line.startsWith("* ")) {
        if (!list) { list = document.createElement("ul"); readerBody.appendChild(list); }
        const li = document.createElement("li");
        addInline(li, line.slice(2));
        list.appendChild(li);
      } else if (line.startsWith("**") && line.endsWith("**") && line.length > 4) {
        list = null;
        const h = document.createElement("h3");
        h.textContent = line.slice(2, -2);
        readerBody.appendChild(h);
      } else {
        list = null;
        const p = document.createElement("p");
        const m = LABEL_PATTERN.exec(line);
        if (m) {
          const lab = document.createElement("span");
          lab.className = "reader-label";
          lab.textContent = m[1] + ": ";
          p.appendChild(lab);
          addInline(p, m[2]);
        } else if (/^(No |none )/i.test(line)) {
          p.className = "reader-note";
          addInline(p, line);
        } else {
          addInline(p, line);
        }
        readerBody.appendChild(p);
      }
    });
  }

  // Gets the report's text. Reports that came from Supabase keep their text in
  // the database; if that fails (or the report came from GitHub) the .txt copy
  // in the repo is used.
  function loadReportText(file) {
    const fromGitHub = () => {
      const txtUrl = file.source === "supabase"
        ? REPO_BASE_URL + "reports/txt/" + file.id.replace(/\.pdf$/, ".txt")
        : file.url;
      return fetch(txtUrl + "?v=" + Math.floor(Date.now() / 60000)).then((res) => {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.text();
      });
    };
    if (file.source !== "supabase") return fromGitHub();
    const url = SUPABASE_URL + "/rest/v1/reports?report_date=eq." + encodeURIComponent(file.date) + "&select=body_text";
    return fetch(url, { headers: supabaseHeaders() })
      .then((res) => {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then((rows) => {
        if (!Array.isArray(rows) || !rows[0] || typeof rows[0].body_text !== "string") {
          throw new Error("no text for this report");
        }
        return rows[0].body_text;
      })
      .catch((err) => {
        console.error("Supabase text failed, using GitHub copy:", err);
        return fromGitHub();
      });
  }

  function openReader(file) {
    lastFocused = document.activeElement;
    readerTitle.textContent = "Report \u2014 " + formatDisplayDate(file.date);
    currentFile = file;
    readerBody.textContent = "Loading report\u2026";
    readerEl.hidden = false;
    document.body.classList.add("reader-open");
    document.getElementById("reader-close").focus();

    loadReportText(file)
      .then(renderReportText)
      .catch((err) => {
        console.error("Hedwig report fetch failed:", err);
        readerBody.textContent = "Couldn't load this report right now. Please try again.";
      });
  }

  // Saves the PDF of the report that is open. The file is fetched and handed to
  // the browser as a same-origin blob, so it always saves as a real .pdf named
  // like hedwig_report_2026-12-14.pdf (a plain cross-site link can't set that).
  // If the fetch fails, the PDF opens in a new tab instead.
  const downloadBtn = document.getElementById("reader-download");
  downloadBtn.addEventListener("click", () => {
    if (!currentFile) return;
    const file = currentFile;
    downloadBtn.disabled = true;
    fetch(file.pdfUrl)
      .then((res) => { if (!res.ok) throw new Error("HTTP " + res.status); return res.blob(); })
      .then((blob) => {
        const pdf = new Blob([blob], { type: "application/pdf" });
        const url = URL.createObjectURL(pdf);
        const a = document.createElement("a");
        a.href = url;
        a.download = file.id;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      })
      .catch((err) => {
        console.error("Hedwig PDF download failed:", err);
        window.open(file.pdfUrl, "_blank", "noopener");
      })
      .finally(() => { downloadBtn.disabled = false; });
  });

  function closeReader() {
    readerEl.hidden = true;
    document.body.classList.remove("reader-open");
    if (lastFocused && lastFocused.focus) lastFocused.focus();
  }

  document.getElementById("reader-close").addEventListener("click", closeReader);
  readerEl.addEventListener("click", (ev) => {
    if (ev.target.getAttribute("data-close")) closeReader();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !readerEl.hidden) closeReader();
  });

  // ---- Initial load ----
  reload();
})();
