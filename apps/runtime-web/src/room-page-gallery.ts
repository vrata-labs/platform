import { t, type RuntimeLocale } from "./i18n/i18n.js";

export type PageImage = { id: string; alt: string };

export function createPageGallery(list: HTMLOListElement, file: HTMLInputElement,
  readImage: (id: string) => Promise<Blob>, getLocale: () => RuntimeLocale) {
  type Row = {
    id: string; element: HTMLLIElement; alt: HTMLInputElement; src?: string;
    label: HTMLSpanElement; up: HTMLButtonElement; down: HTMLButtonElement; remove: HTMLButtonElement;
  };
  const rows: Row[] = [];

  function refresh(): void {
    const locale = getLocale();
    for (const [index, row] of rows.entries()) {
      row.label.textContent = t("pageAdmin.imageAlt", { number: index + 1 }, locale);
      row.up.disabled = index === 0;
      row.down.disabled = index === rows.length - 1;
      row.up.textContent = t("pageAdmin.imageUp", {}, locale);
      row.down.textContent = t("pageAdmin.imageDown", {}, locale);
      row.remove.textContent = t("pageAdmin.imageRemove", {}, locale);
    }
  }

  function release(row: Row): void {
    if (row.src) URL.revokeObjectURL(row.src);
    row.element.remove();
  }

  function append(images: PageImage[]): void {
    const doc = list.ownerDocument;
    for (const { id, alt } of images) {
      const element = doc.createElement("li");
      const label = doc.createElement("label");
      const caption = doc.createElement("span");
      const input = doc.createElement("input");
      input.type = "text";
      input.maxLength = 180;
      input.value = alt;
      const preview = doc.createElement("img");
      preview.alt = "";
      preview.hidden = true;
      const actions = doc.createElement("div");
      const makeButton = (action: () => void) => {
        const button = doc.createElement("button");
        button.type = "button";
        button.addEventListener("click", action);
        actions.append(button);
        return button;
      };
      function move(delta: number) {
        const index = rows.indexOf(row);
        const other = rows[index + delta];
        if (!other) return;
        rows.splice(index, 1);
        rows.splice(index + delta, 0, row);
        if (delta < 0) other.element.before(element);
        else other.element.after(element);
        refresh();
        const moved = delta < 0 ? row.up : row.down;
        (moved.disabled ? row.alt : moved).focus();
      }
      const row: Row = {
        id, element, alt: input, label: caption,
        up: makeButton(() => move(-1)), down: makeButton(() => move(1)),
        remove: makeButton(() => {
          const index = rows.indexOf(row);
          rows.splice(index, 1);
          release(row);
          refresh();
          (rows[index]?.alt ?? rows[index - 1]?.alt ?? file).focus();
        })
      };
      label.append(caption, input);
      element.append(preview, label, actions);
      list.append(element);
      rows.push(row);
      void readImage(id).then(blob => {
        if (!rows.includes(row) || blob.type !== "image/webp") return;
        row.src = URL.createObjectURL(blob);
        preview.src = row.src;
        preview.hidden = false;
      }).catch(() => { /* Keep the editable caption if the preview is unavailable. */ });
    }
    refresh();
  }

  return {
    append, refresh,
    setImages(images: PageImage[]) {
      for (const row of rows.splice(0)) release(row);
      append(images);
    },
    draft: (): PageImage[] => rows.map(row => ({ id: row.id, alt: row.alt.value }))
  };
}
