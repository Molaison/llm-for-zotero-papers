import { t } from "../../../utils/i18n";
import { createElement } from "../../../utils/domHelpers";

export function mountPaperControls(
  doc: Document,
  historyBar: HTMLElement,
  contextPreviews: HTMLElement,
  paperPreview: HTMLElement,
) {
  const remoteHistoryBtn = createElement(
    doc,
    "button",
    "llm-btn-icon llm-remote-history-btn",
    {
      id: "llm-remote-history",
      type: "button",
      title: t("Sync remote conversation"),
    },
  );
  remoteHistoryBtn.setAttribute("aria-label", t("Sync remote conversation"));
  remoteHistoryBtn.style.display = "none";
  const restoreHistoryBtn = createElement(
    doc,
    "button",
    "llm-btn-icon llm-restore-history-btn",
    {
      id: "llm-restore-history",
      type: "button",
      title: t("Restore local history"),
      textContent: "↶",
    },
  );
  restoreHistoryBtn.setAttribute("aria-label", t("Restore local history"));
  restoreHistoryBtn.style.display = "none";
  remoteHistoryBtn.textContent = "↻";
  historyBar.append(remoteHistoryBtn, restoreHistoryBtn);
  const sourceControl = createElement(doc, "details", "llm-source-control", {
    id: "llm-source-control",
  });
  sourceControl.hidden = true;
  const sourceToggle = createElement(
    doc,
    "summary",
    "llm-toolbar-icon llm-source-toggle",
    {
      title: t("Paper sources"),
      id: "llm-source-toggle",
    },
  );
  sourceToggle.setAttribute("aria-label", t("Paper sources"));
  sourceToggle.setAttribute("aria-controls", "llm-paper-context-preview");
  sourceToggle.setAttribute("aria-expanded", "false");
  const sourceBody = createElement(doc, "div", "llm-source-body");
  sourceBody.append(paperPreview);
  const paperHeading = createElement(doc, "span", "llm-paper-heading", {
    id: "llm-paper-heading",
    textContent: t("Paper sources"),
  });
  const paperMode = createElement(doc, "span", "llm-paper-mode", {
    id: "llm-paper-mode",
  });
  sourceToggle.append(paperHeading, paperMode);
  sourceControl.append(sourceToggle, sourceBody);
  const paperBar = createElement(doc, "div", "llm-paper-bar", {
    id: "llm-paper-bar",
  });
  paperBar.hidden = true;
  const pdfModes = createElement(doc, "div", "llm-pdf-modes", {
    id: "llm-pdf-modes",
  });
  pdfModes.hidden = true;
  pdfModes.setAttribute("role", "group");
  pdfModes.setAttribute("aria-label", t("Paper sources"));
  paperBar.append(sourceControl, pdfModes);
  contextPreviews.prepend(paperBar);
  sourceControl.addEventListener("toggle", () =>
    sourceToggle.setAttribute("aria-expanded", String(sourceControl.open)),
  );
  sourceControl.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Escape" && sourceControl.open) {
      event.preventDefault();
      event.stopPropagation();
      sourceControl.open = false;
      sourceToggle.focus();
    }
  });
}
