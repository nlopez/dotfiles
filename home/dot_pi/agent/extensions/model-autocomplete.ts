import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type SelectItem, type SelectListLayoutOptions } from "@earendil-works/pi-tui";

// Widens Pi's /model argument autocomplete list beyond SelectList's hardcoded
// 32-column (30-char label) cap and middle-truncates only when a model ID
// genuinely exceeds the available terminal width.
const PRIMARY_COLUMN_GAP = 2;
const MIN_PRIMARY_COLUMN_WIDTH = 12;
// SelectList only renders descriptions when remainingWidth > 10 (MIN_DESCRIPTION_WIDTH).
const MIN_DESCRIPTION_COLUMN_WIDTH = 11;
// SelectList reserves 2 columns for the cursor prefix and 2 columns right safety margin.
const SELECT_LIST_ROW_OVERHEAD = 4;

type MeasureFn = (text: string) => number;

type PatchableSelectList = {
  filteredItems?: SelectItem[];
  layout?: SelectListLayoutOptions;
  getVisibleRange?: () => { startIndex: number; endIndex: number };
  render?: (width: number) => string[];
};

type PatchableEditor = {
  createAutocompleteList?: (prefix: string, items: SelectItem[]) => unknown;
  getLines?: () => string[];
  getCursor?: () => { line: number; col: number };
};

const patchedEditors = new WeakSet<object>();

export function isModelArgumentContext(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  prefix: string,
): boolean {
  if (cursorLine !== 0 || prefix.startsWith("@")) return false;
  const beforeCursor = (lines[0] ?? "").slice(0, cursorCol).trimStart();
  return /^\/model\s/.test(beforeCursor);
}

function takePrefix(text: string, budget: number, measure: MeasureFn): string {
  if (budget <= 0) return "";
  let out = "";
  let used = 0;
  for (const ch of Array.from(text)) {
    const width = measure(ch);
    if (used + width > budget) break;
    out += ch;
    used += width;
  }
  return out;
}

function takeSuffix(text: string, budget: number, measure: MeasureFn): string {
  if (budget <= 0) return "";
  const chars = Array.from(text);
  let out = "";
  let used = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i]!;
    const width = measure(ch);
    if (used + width > budget) break;
    out = ch + out;
    used += width;
  }
  return out;
}

export function truncateModelId(text: string, maxWidth: number, measure: MeasureFn = visibleWidth): string {
  if (maxWidth <= 0) return "";
  if (measure(text) <= maxWidth) return text;
  if (maxWidth === 1) return "…";

  const lastSlash = text.lastIndexOf("/");
  if (lastSlash > 0) {
    const tail = text.slice(lastSlash);
    const tailWidth = measure(tail);
    if (tailWidth + 1 <= maxWidth) {
      const headBudget = maxWidth - tailWidth - 1;
      return `${takePrefix(text.slice(0, lastSlash), headBudget, measure)}…${tail}`;
    }
  }

  const available = maxWidth - 1;
  const headBudget = Math.floor(available * 0.25);
  const tailBudget = available - headBudget;
  return `${takePrefix(text, headBudget, measure)}…${takeSuffix(text, tailBudget, measure)}`;
}

export function modelPrimaryColumnWidth(
  items: readonly SelectItem[],
  width: number,
  measure: MeasureFn = visibleWidth,
): number {
  const widestLabel = items.reduce((max, item) => Math.max(max, measure(item.label || item.value)), 0);
  const hasDescription = items.some((item) => Boolean(item.description?.trim()));
  const desired = Math.max(MIN_PRIMARY_COLUMN_WIDTH, widestLabel + PRIMARY_COLUMN_GAP);
  if (!hasDescription || width <= 40) return desired;
  const maxWithDescription = Math.max(
    MIN_PRIMARY_COLUMN_WIDTH,
    width - SELECT_LIST_ROW_OVERHEAD - MIN_DESCRIPTION_COLUMN_WIDTH,
  );
  return Math.min(desired, maxWithDescription);
}

export function enhanceModelSelectList(list: unknown, measure: MeasureFn = visibleWidth): void {
  if (!list || typeof list !== "object") return;
  const selectList = list as PatchableSelectList;
  if (!Array.isArray(selectList.filteredItems) || typeof selectList.render !== "function") return;

  const originalRender = selectList.render.bind(selectList);
  selectList.render = (width: number) => {
    const items = selectList.filteredItems ?? [];
    const range = typeof selectList.getVisibleRange === "function" ? selectList.getVisibleRange() : undefined;
    const visible = range ? items.slice(range.startIndex, range.endIndex) : items;
    const columnWidth = modelPrimaryColumnWidth(visible.length > 0 ? visible : items, width, measure);
    selectList.layout = {
      ...selectList.layout,
      minPrimaryColumnWidth: columnWidth,
      maxPrimaryColumnWidth: columnWidth,
      truncatePrimary: ({ text, maxWidth }) => truncateModelId(text, maxWidth, measure),
    };
    return originalRender(width);
  };
}

export function patchEditorAutocomplete(editor: unknown, measure: MeasureFn = visibleWidth): void {
  if (!editor || typeof editor !== "object" || patchedEditors.has(editor)) return;
  const target = editor as PatchableEditor;
  if (
    typeof target.createAutocompleteList !== "function" ||
    typeof target.getLines !== "function" ||
    typeof target.getCursor !== "function"
  ) {
    return;
  }

  patchedEditors.add(editor);
  const originalCreate = target.createAutocompleteList.bind(target);
  target.createAutocompleteList = (prefix: string, items: SelectItem[]) => {
    const list = originalCreate(prefix, items);
    const cursor = target.getCursor!();
    if (isModelArgumentContext(target.getLines!(), cursor.line, cursor.col, prefix)) {
      enhanceModelSelectList(list, measure);
    }
    return list;
  };
}

export default function modelAutocompleteExtension(pi: ExtensionAPI) {
  let installedFactory: ReturnType<ExtensionContext["ui"]["getEditorComponent"]> | undefined;

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    const previous = ctx.ui.getEditorComponent();
    if (previous && previous === installedFactory) return;

    const factory: NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>> = (
      tui,
      theme,
      keybindings,
    ) => {
      const editor =
        previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
      patchEditorAutocomplete(editor);
      return editor;
    };
    installedFactory = factory;
    ctx.ui.setEditorComponent(factory);
  });
}
