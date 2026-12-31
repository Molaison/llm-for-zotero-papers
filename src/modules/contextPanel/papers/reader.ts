import { isMagpieBase } from "../../../utils/providerPresets";
import {
  isEffortAuto,
  type EffortControl,
} from "../setupHandlers/controllers/modelEffortSlider";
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

/** Both the picker slider and the paper shortcut write through EffortControl. */
export function syncPaperEffort(
  body: Element,
  apiBase: string | undefined,
  control: EffortControl | null,
  refresh: () => void,
) {
  const bar = body.querySelector<HTMLElement>("#llm-paper-bar");
  if (!bar) return;
  let label = bar.querySelector<HTMLLabelElement>(".llm-paper-effort");
  if (!isMagpieBase(apiBase) || !control?.levels.length) {
    label?.remove();
    return;
  }
  if (!label) {
    label = createElement(bar.ownerDocument, "label", "llm-paper-effort", {
      textContent: t("Thinking effort"),
    });
    const select = createElement(
      bar.ownerDocument,
      "select",
      "llm-paper-effort-select",
      { id: "llm-paper-effort" },
    );
    select.setAttribute("aria-label", t("Thinking effort"));
    label.append(select);
    bar.append(label);
  }
  const select = label.querySelector("select")!;
  const choices = control.auto
    ? [control.auto, ...control.levels]
    : control.levels;
  const signature = JSON.stringify(choices);
  if (select.dataset.choices !== signature) {
    select.replaceChildren(
      ...choices.map(({ value, label }) =>
        createElement(bar.ownerDocument, "option", undefined, {
          value,
          textContent: value === "auto" ? t("Auto") : label,
        }),
      ),
    );
    select.dataset.choices = signature;
  }
  select.value =
    isEffortAuto(control) && control.auto
      ? control.auto.value
      : control.current;
  select.onchange = () => {
    if (!choices.some((c) => c.value === select.value)) return;
    control.select(select.value);
    refresh();
  };
}
