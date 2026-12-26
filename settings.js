(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.DevHubSettings = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const STATUSES = ["진행중", "초안", "완료", "상시"];

  const normalize = (value) =>
    String(value ?? "")
      .normalize("NFKC")
      .toLocaleLowerCase("ko-KR")
      .trim();

  const escapeHtml = (value) =>
    String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");

  function createRows(data) {
    const projectMap = new Map(data.projects.map((project) => [project.id, project.label]));
    return data.sections.flatMap((section) =>
      section.cards.map((card) => {
        const current = {
          visible: card.share !== false,
          status: card.status,
          pinned: Boolean(card.pinned),
        };
        return {
          url: card.url,
          title: card.title,
          description: card.description || "",
          project: card.project,
          projectLabel: projectMap.get(card.project) || card.project,
          section: section.id,
          sectionLabel: section.label,
          visible: current.visible,
          status: current.status,
          pinned: current.pinned,
          original: current,
        };
      })
    );
  }

  function isChanged(row) {
    return (
      row.visible !== row.original.visible ||
      row.status !== row.original.status ||
      row.pinned !== row.original.pinned
    );
  }

  function summarize(rows) {
    return rows.reduce(
      (summary, row) => {
        summary.total += 1;
        summary[row.visible ? "visible" : "hidden"] += 1;
        if (isChanged(row)) summary.changed += 1;
        return summary;
      },
      { total: 0, visible: 0, hidden: 0, changed: 0 }
    );
  }

  function filterRows(rows, filters) {
    const query = normalize(filters.query);
    return rows.filter((row) => {
      if (filters.project !== "all" && row.project !== filters.project) return false;
      if (filters.section !== "all" && row.section !== filters.section) return false;
      if (filters.status !== "all" && row.status !== filters.status) return false;
      if (filters.visibility === "visible" && !row.visible) return false;
      if (filters.visibility === "hidden" && row.visible) return false;
      if (!query) return true;
      return normalize(
        [row.title, row.description, row.url, row.projectLabel, row.sectionLabel].join(" ")
      ).includes(query);
    });
  }

  function buildSavePayload(rows, fingerprint) {
    return {
      fingerprint,
      cards: rows.map((row) => ({
        url: row.url,
        visible: row.visible,
        status: row.status,
        pinned: row.pinned,
      })),
    };
  }

  function initialize() {
    const rootElement = document.querySelector("#settings-app");
    if (!rootElement) return;

    const elements = {
      loading: document.querySelector("#settings-loading"),
      error: document.querySelector("#settings-error"),
      rows: document.querySelector("#settings-rows"),
      empty: document.querySelector("#settings-empty"),
      total: document.querySelector("#count-total"),
      visible: document.querySelector("#count-visible"),
      hidden: document.querySelector("#count-hidden"),
      changed: document.querySelector("#count-changed"),
      changeLabel: document.querySelector("#change-label"),
      search: document.querySelector("#settings-search"),
      project: document.querySelector("#filter-project"),
      section: document.querySelector("#filter-section"),
      status: document.querySelector("#filter-status"),
      visibility: document.querySelector("#filter-visibility"),
      reset: document.querySelector("#reset-settings"),
      save: document.querySelector("#save-settings"),
      commit: document.querySelector("#commit-settings"),
      toast: document.querySelector("#settings-toast"),
    };
    let data = null;
    let rows = [];
    let fingerprint = "";
    let savedPendingCommit = false;

    const showToast = (message, kind = "success") => {
      elements.toast.textContent = message;
      elements.toast.dataset.kind = kind;
      elements.toast.hidden = false;
      window.clearTimeout(showToast.timer);
      showToast.timer = window.setTimeout(() => {
        elements.toast.hidden = true;
      }, 3200);
    };

    const filters = () => ({
      query: elements.search.value,
      project: elements.project.value,
      section: elements.section.value,
      status: elements.status.value,
      visibility: elements.visibility.value,
    });

    const renderSummary = () => {
      const summary = summarize(rows);
      elements.total.textContent = summary.total;
      elements.visible.textContent = summary.visible;
      elements.hidden.textContent = summary.hidden;
      elements.changed.textContent = summary.changed;
      elements.changeLabel.textContent = summary.changed
        ? `${summary.changed}개 변경됨`
        : "변경 없음";
      elements.reset.disabled = summary.changed === 0;
      elements.save.disabled = summary.changed === 0;
      elements.commit.disabled = summary.changed > 0 || !savedPendingCommit;
    };

    const renderRows = () => {
      const visibleRows = filterRows(rows, filters());
      const groups = new Map();
      visibleRows.forEach((row) => {
        if (!groups.has(row.section)) groups.set(row.section, []);
        groups.get(row.section).push(row);
      });
      elements.rows.innerHTML = [...groups.entries()]
        .map(([sectionId, sectionRows]) => {
          const sectionLabel = sectionRows[0]?.sectionLabel || sectionId;
          const body = sectionRows
            .map(
              (row) => `
                <tr class="settings-row${isChanged(row) ? " is-changed" : ""}" data-url="${escapeHtml(
                  row.url
                )}">
                  <td data-label="공개">
                    <label class="switch-control">
                      <input type="checkbox" data-field="visible" ${row.visible ? "checked" : ""} />
                      <span aria-hidden="true"></span>
                      <b>${row.visible ? "공개" : "숨김"}</b>
                    </label>
                  </td>
                  <td class="document-cell" data-label="문서">
                    <strong>${escapeHtml(row.title)}</strong>
                    <span>${escapeHtml(row.url)}</span>
                  </td>
                  <td data-label="프로젝트"><span class="plain-chip">${escapeHtml(
                    row.projectLabel
                  )}</span></td>
                  <td data-label="상태">
                    <select data-field="status" aria-label="${escapeHtml(row.title)} 상태">
                      ${STATUSES.map(
                        (status) =>
                          `<option value="${status}" ${status === row.status ? "selected" : ""}>${status}</option>`
                      ).join("")}
                    </select>
                  </td>
                  <td data-label="고정">
                    <label class="pin-control" title="허브 상단 고정">
                      <input type="checkbox" data-field="pinned" ${row.pinned ? "checked" : ""} />
                      <span aria-hidden="true">★</span><b>${row.pinned ? "고정" : "일반"}</b>
                    </label>
                  </td>
                </tr>`
            )
            .join("");
          return `
            <section class="settings-section" aria-labelledby="section-${escapeHtml(sectionId)}">
              <div class="settings-section-head">
                <h2 id="section-${escapeHtml(sectionId)}">${escapeHtml(sectionLabel)}</h2>
                <span>${sectionRows.length}</span>
              </div>
              <div class="settings-table-frame">
                <table>
                  <thead><tr><th>공개</th><th>문서</th><th>프로젝트</th><th>상태</th><th>고정</th></tr></thead>
                  <tbody>${body}</tbody>
                </table>
              </div>
            </section>`;
        })
        .join("");
      elements.empty.hidden = visibleRows.length !== 0;
      renderSummary();
    };

    const fillFilters = () => {
      elements.project.innerHTML =
        '<option value="all">모든 프로젝트</option>' +
        data.projects
          .map(
            (project) =>
              `<option value="${escapeHtml(project.id)}">${escapeHtml(project.label)}</option>`
          )
          .join("");
      elements.section.innerHTML =
        '<option value="all">모든 섹션</option>' +
        data.sections
          .map(
            (section) =>
              `<option value="${escapeHtml(section.id)}">${escapeHtml(section.label)}</option>`
          )
          .join("");
    };

    const requestJson = async (url, options = {}) => {
      const response = await fetch(url, options);
      const body = await response.json().catch(() => ({ error: "응답을 읽을 수 없습니다." }));
      if (!response.ok) throw new Error(body.error || `요청 실패 (${response.status})`);
      return body;
    };

    elements.rows.addEventListener("change", (event) => {
      const control = event.target.closest("[data-field]");
      const rowElement = event.target.closest("[data-url]");
      if (!control || !rowElement) return;
      const row = rows.find((item) => item.url === rowElement.dataset.url);
      if (!row) return;
      if (control.dataset.field === "status") row.status = control.value;
      else row[control.dataset.field] = control.checked;
      savedPendingCommit = false;
      renderRows();
    });

    [elements.search, elements.project, elements.section, elements.status, elements.visibility].forEach(
      (control) => control.addEventListener(control === elements.search ? "input" : "change", renderRows)
    );

    elements.reset.addEventListener("click", () => {
      rows.forEach((row) => Object.assign(row, row.original));
      savedPendingCommit = false;
      renderRows();
    });

    elements.save.addEventListener("click", async () => {
      elements.save.disabled = true;
      try {
        const result = await requestJson("api/save", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(buildSavePayload(rows, fingerprint)),
        });
        data = result.data;
        fingerprint = result.fingerprint;
        rows = createRows(data);
        savedPendingCommit = result.changed;
        fillFilters();
        renderRows();
        showToast(result.changed ? "저장했습니다." : "바뀐 내용이 없습니다.");
      } catch (error) {
        showToast(error.message, "error");
        renderSummary();
      }
    });

    elements.commit.addEventListener("click", async () => {
      elements.commit.disabled = true;
      try {
        const result = await requestJson("api/commit", { method: "POST" });
        savedPendingCommit = false;
        renderSummary();
        showToast(result.committed ? `Git 반영 완료 · ${result.commit}` : result.message);
      } catch (error) {
        showToast(error.message, "error");
        renderSummary();
      }
    });

    window.addEventListener("beforeunload", (event) => {
      if (!summarize(rows).changed) return;
      event.preventDefault();
      event.returnValue = "";
    });

    requestJson("api/state")
      .then((state) => {
        data = state.data;
        fingerprint = state.fingerprint;
        rows = createRows(data);
        fillFilters();
        elements.loading.hidden = true;
        rootElement.hidden = false;
        renderRows();
      })
      .catch((error) => {
        elements.loading.hidden = true;
        elements.error.hidden = false;
        elements.error.textContent = `로컬 설정 서버로 열어주세요. ${error.message}`;
      });
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initialize, { once: true });
    } else {
      initialize();
    }
  }

  return { STATUSES, createRows, isChanged, summarize, filterRows, buildSavePayload };
});

